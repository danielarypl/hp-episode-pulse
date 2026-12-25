import { Actor, log } from 'apify';
import { Orchestrator } from 'apify-orchestrator';

import {
    foldPosts,
    houseCup,
    keepRecent,
    mergeTallies,
    sentimentSeries,
    topicDetails,
    voices,
    walls,
} from './aggregate.js';
import type { Step } from './budget.js';
import { Budget, STEPS } from './budget.js';
import { discoverLocations } from './collectors/discover.js';
import type { EpisodeSnapshot } from './collectors/episodes.js';
import { collectEpisodes, collectNews, readArticles } from './collectors/episodes.js';
import type { PlaceSnapshot } from './collectors/places.js';
import { collectPlaces, HP_REVIEW, reviewBaseline } from './collectors/places.js';
import type { OfficialPost, SocialWindow } from './collectors/social.js';
import { collectOfficialPosts, collectSocial, mentionsSeries } from './collectors/social.js';
import { collectTrends, isPersonalQuery } from './collectors/trends.js';
import {
    addDays,
    CONFIG,
    episodesFor,
    episodeWindow,
    freshEpisodes,
    freshUntil,
    isoDay,
    letterOpensAt,
    newsFitsEpisode,
    releasedEpisodes,
} from './config.js';
import type { FanState } from './fan.js';
import { countYoutube, emptyFan, fanView, HASHTAG_VIEWS, recordHashtags } from './fan.js';
import { SUB_RUNS } from './run.js';
import { scorePosts, storylines, summarizeNews, summarizePlaces } from './score.js';
import { ratingPoint, Store } from './store.js';
import type { Episode, Location, NewsArticle, Platform, Post, Review } from './types.js';
import { PLATFORMS } from './types.js';
import type { UsageRecord } from './usage.js';
import { mergeUsage, track } from './usage.js';

interface Input {
    mode?: 'daily' | 'social' | 'rebuild';
    /** Social mode: run even if the last update was too recent. */
    force?: boolean;
    day?: string;
    platforms?: Platform[];
    maxPostsPerPlatform?: number;
    maxScoredPerPlatform?: number;
    trendsRange?: string;
    refreshPlaces?: 'auto' | 'always' | 'never';
    storeName?: string;
}

await Actor.init();
let aborting = false;
Actor.on('aborting', async () => {
    aborting = true;
    log.warning('Run is aborting; stopping after the current step');
    await Actor.exit();
});

const input = (await Actor.getInput<Input>()) ?? {};
const mode = input.mode ?? 'daily';
const today = isoDay(new Date());
// The daily run (06:00 UTC) collects the UTC day that just ended.
const day = input.day ?? addDays(today, -1);
const platforms = (input.platforms?.length ? input.platforms : [...PLATFORMS]).filter((p) => PLATFORMS.includes(p));
if (input.maxPostsPerPlatform) CONFIG.social.perPlatformMax = input.maxPostsPerPlatform;

const orchestrator = new Orchestrator({
    enableLogs: true,
    persistenceSupport: 'kvs',
    persistencePrefix: 'ORCH-',
    abortAllRunsOnGracefulAbort: true,
});
const client = await orchestrator.apifyClient({ name: 'MAIN' });
const store = await Store.open(input.storeName ?? 'hp-episode-pulse');
log.info(`Mode ${mode}, day ${day}, platforms ${platforms.join(', ')}, store "${store.name}"`);

// ---------- social cadence: hourly, every 15 minutes while an episode is fresh ----------
interface SocialState {
    lastRun: string | null;
    /** End of the last window collected; the next update starts a little before it. */
    cursor: string | null;
    officialAt: string | null;
    official: OfficialPost[];
    storylinesAt: string | null;
    /** Last update per slow feed (youtube, instagram, tiktok, facebookComments). */
    feedAt?: Record<string, string>;
    /** Last IMDb and Rotten Tomatoes refresh by a social update (fresh episodes only). */
    ratingsAt?: string | null;
    /** Last Google News refresh by a social update (fresh episodes only). */
    newsAt?: string | null;
    /** When posts dropped by the old size limit were read back from the archive (done once). */
    recoveredAt?: string | null;
}
const now = new Date();
const { live } = CONFIG.social;
const liveEpisode = CONFIG.episodes.find((e) => {
    const start = new Date(e.airsAt).getTime();
    return now.getTime() >= start && now.getTime() < start + (e.liveHours ?? live.hoursAfterAir) * 3600_000;
});
const minutesSince = (isoTime: string | null) =>
    isoTime ? (now.getTime() - new Date(isoTime).getTime()) / 60_000 : Infinity;
let social = await store.read<SocialState>('social-state', {
    lastRun: null,
    cursor: null,
    officialAt: null,
    official: [],
    storylinesAt: null,
});

if (mode === 'social' && !input.force) {
    const every = liveEpisode ? live.everyMinutes : live.normalEveryMinutes;
    // One schedule fires every 15 minutes; outside episode windows only one run an hour does any work.
    if (minutesSince(social.lastRun) < every - 3) {
        log.info(
            `Social update not due (last ${Math.round(minutesSince(social.lastRun))} min ago, every ${every} min). Exiting.`,
        );
        await Actor.exit();
    }
}

// Fresh episodes (letter open, first two days): a social update also refreshes ratings and press reviews every few hours.
const freshNow = freshEpisodes(now);
// While IMDb has published no score yet, look every hour, so the letter fills in soon after the first one appears.
const unrated =
    mode === 'social' &&
    (await Promise.all(freshNow.map(async (e) => store.episode(e.number)))).some(
        (rec) => rec.ratings[rec.ratings.length - 1]?.imdbRating == null,
    );
const everyMinutes = CONFIG.letters.ratingsEveryHours * 60;
const freshDue = (at: string | null | undefined, every: number) =>
    mode === 'social' && freshNow.length > 0 && (!!input.force || minutesSince(at ?? null) >= every - 5);
const ratingsDue = freshDue(social.ratingsAt, unrated ? 60 : everyMinutes);
const newsDue = freshDue(social.newsAt, everyMinutes);
function budgetSteps(): readonly Step[] {
    if (mode !== 'social') return STEPS;
    return ['social', 'llm', ...(ratingsDue ? ['episodes' as const] : []), ...(newsDue ? ['news' as const] : [])];
}
const budget = await Budget.create(client, Actor.getEnv().actorRunId ?? undefined, budgetSteps());

// Runs share one store; a lock keeps an hourly update from writing over the daily run, and the other way round.
const runId = Actor.getEnv().actorRunId ?? `local-${now.getTime()}`;
for (let waited = 0; ; waited += 30) {
    const lock = await store.read<{ runId: string; at: string } | null>('lock', null);
    if (!lock || lock.runId === runId || minutesSince(lock.at) > 30) break;
    if (mode === 'social' || waited >= 900) {
        log.info(
            `Store is busy with run ${lock.runId} (since ${lock.at}). Exiting; the next update picks up from here.`,
        );
        await Actor.exit();
    }
    await new Promise<void>((resolve) => {
        setTimeout(resolve, 30_000);
    });
}
await store.write('lock', { runId, at: now.toISOString() });
const releaseLock = async () => store.write('lock', null);

const released = releasedEpisodes(now);
const history = await store.history();
// Posts stored before the keyword check existed (or before it was tightened) are dropped here too, and so are
// Reddit posts without a subreddit: they come from an earlier source that searched all of Reddit.
const onTopic = (p: Post) => mentionsSeries(p) && (p.platform !== 'reddit' || !!p.community);
let recent = (await store.recentPosts()).filter(onTopic);
if (!social.recoveredAt) {
    const archived = (await store.archivedPosts(25_000)).filter(
        (p) => p.relevant !== false && p.createdAt && onTopic(p),
    );
    const before = recent.length;
    recent = keepRecent([...recent, ...archived], now);
    social = { ...social, recoveredAt: now.toISOString() };
    log.info(`Recovered posts from the archive: ${before} kept before, ${recent.length} now`);
}
let placesLog = await store.places();
let trends = await store.read<Awaited<ReturnType<typeof collectTrends>> | null>('trends', null);
let seriesNews = await store.read<Awaited<ReturnType<typeof collectNews>>>('series-news', []);
let fan = await store.read<FanState>('fan', emptyFan());
// First run with fan counts: start from the YouTube videos already kept, so the chart is not empty.
if (!fan.youtube.since) {
    const counted = countYoutube(fan, recent);
    fan = { ...counted, youtube: { ...counted.youtube, since: today } };
}

/** Today's rating point and any new reviews, merged into an episode's stored record. */
async function saveRatings(snap: EpisodeSnapshot) {
    const rec = await store.episode(snap.number);
    if (snap.title) rec.title = snap.title;
    const point = ratingPoint(today, snap);
    // A scraper that failed this time must not blank out a score read earlier today.
    const before = rec.ratings.find((r) => r.date === today);
    if (before && point.imdbRating == null)
        Object.assign(point, { imdbRating: before.imdbRating, imdbVotes: before.imdbVotes });
    if (before && point.tomatometer == null)
        Object.assign(point, {
            tomatometer: before.tomatometer,
            criticReviews: Math.max(before.criticReviews, point.criticReviews),
        });
    point.popcornmeter ??= before?.popcornmeter ?? null;
    if (before?.seasonTomatometer != null && point.seasonTomatometer == null)
        Object.assign(point, {
            seasonTomatometer: before.seasonTomatometer,
            seasonCriticReviews: before.seasonCriticReviews,
        });
    rec.ratings = [...rec.ratings.filter((r) => r.date !== today), point];
    const byKey = new Map<string, Review>(rec.reviews.map((r) => [r.url ?? r.text, r]));
    for (const r of snap.reviews) byKey.set(r.url ?? r.text, r);
    rec.reviews = [...byKey.values()];
    await store.write(`episode-${snap.number}`, rec);
}

/** Reviews of the series since a release date; episodes that air together share one search. */
const seriesReviews = new Map<string, Promise<NewsArticle[]>>();

/**
 * Google News for one episode: articles that name it, and reviews of the series that came out while it was the newest.
 * Two searches, because Google returns far fewer articles when both are joined with OR.
 */
async function episodeArticles(e: Episode, label: string) {
    const since = e.releaseDate;
    if (!seriesReviews.has(since))
        seriesReviews.set(
            since,
            collectNews(client, budget, [CONFIG.news.reviewQuery], since, `news-reviews-${since}-${label}`, 50),
        );
    const query = CONFIG.news.episodeQuery.replace('{n}', String(e.number));
    const [named, general] = await Promise.all([
        collectNews(client, budget, [query], since, `news-e${e.number}-${label}`, 30),
        seriesReviews.get(since)!,
    ]);
    const byTitle = new Map([...named, ...general].map((a) => [a.title.toLowerCase(), a]));
    // Copies: a double bill's episodes share articles, and each letter summarises its own.
    return [...byTitle.values()].filter((a) => newsFitsEpisode(a, e.number)).map((a) => ({ ...a }));
}

/** Merge new articles into an episode's record, read and summarise them, and refresh its press digest. */
async function saveNews(e: Episode, found: NewsArticle[], label: string) {
    const rec = await store.episode(e.number);
    const urls = new Map(rec.news.map((a) => [a.url, a]));
    const titles = new Set(rec.news.map((a) => a.title.toLowerCase()));
    for (const a of found) if (!urls.has(a.url) && !titles.has(a.title.toLowerCase())) urls.set(a.url, a);
    rec.news = [...urls.values()].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
    await readArticles(client, budget, rec.news, `read-e${e.number}-${label}`);
    rec.newsDigest =
        (await summarizeNews(budget, rec.news, `episode ${e.number} of the HBO Harry Potter series`)) ?? rec.newsDigest;
    rec.news = rec.news.map((a) => ({ ...a, body: a.summary ? '' : a.body }));
    rec.newsUpdated = today;
    await store.write(`episode-${e.number}`, rec);
}

/** Drop posts seen before, score the new ones, fold them into the daily history and the rolling week. */
async function takePosts(posts: Post[]) {
    const seen = new Set(await store.seen());
    const fresh = posts.filter((p) => !seen.has(`${p.platform}:${p.id}`));
    log.info(`Social: ${posts.length} posts collected, ${fresh.length} new`);
    const scored = await scorePosts(budget, fresh, input.maxScoredPerPlatform ?? 150);
    foldPosts(history, scored);
    fan = countYoutube(fan, scored);
    await store.addPosts(scored);
    await Actor.pushData(scored);
    for (const p of scored) seen.add(`${p.platform}:${p.id}`);
    await store.write('seen-posts', [...seen].slice(-60000));
    recent = keepRecent([...recent, ...scored.filter((p) => p.relevant !== false)], now);
    return scored;
}

function windowLabel(d: Date) {
    return d.toISOString().slice(0, 16).replace(':', '-');
}

/** HBO's own posts about the series, refreshed every few hours (every hour during an episode window). */
async function officialPosts() {
    if (!platforms.includes('facebook')) return social.official;
    if (minutesSince(social.officialAt) >= (liveEpisode ? 60 : 360)) {
        const fresh = await collectOfficialPosts(client, budget, windowLabel(now));
        if (fresh.length) social = { ...social, official: fresh, officialAt: now.toISOString() };
    }
    return social.official;
}

if (mode === 'social') {
    const since = social.cursor
        ? new Date(new Date(social.cursor).getTime() - 10 * 60_000)
        : new Date(now.getTime() - 2 * 3600_000);
    const w: SocialWindow = {
        since: since.toISOString(),
        until: now.toISOString(),
        max: liveEpisode ? live.perRunMax.live : live.perRunMax.normal,
        label: windowLabel(now),
    };
    log.info(
        `Social update ${liveEpisode ? `(episode ${liveEpisode.number} window, every ${live.everyMinutes} min)` : '(hourly)'}: ${w.since} to ${w.until}`,
    );
    // Outside episode windows the slow feeds update every few hours; inside, every run takes everything.
    const feedAt = { ...social.feedAt };
    const due = (feed: string) =>
        !!liveEpisode || minutesSince(feedAt[feed] ?? null) >= (live.slowEveryMinutes[feed] ?? 0) - 3;
    const runNow = platforms.filter((p) => due(p));
    const commentsNow = platforms.includes('facebook') && due('facebookComments');
    for (const f of [...runNow, ...(commentsNow ? ['facebookComments'] : [])]) feedAt[f] = now.toISOString();
    log.info(`Feeds this update: ${runNow.join(', ')}${commentsNow ? ', facebook comments' : ''}`);
    if (ratingsDue) log.info(`Ratings refresh for episode ${freshNow.map((e) => e.number).join(', ')}`);
    if (newsDue) log.info(`Press refresh for episode ${freshNow.map((e) => e.number).join(', ')}`);
    const [posts, ratings, press] = await Promise.all([
        collectSocial(client, budget, { ...w, monitor: true }, runNow, commentsNow ? await officialPosts() : []),
        ratingsDue ? collectEpisodes(client, budget, freshNow) : Promise.resolve(null),
        newsDue ? Promise.all(freshNow.map(async (e) => episodeArticles(e, w.label))) : Promise.resolve(null),
    ]);
    social = { ...social, feedAt };
    if (aborting) process.exit(0);
    await takePosts(posts);
    if (ratings) {
        for (const snap of ratings.episodes) await saveRatings(snap);
        if (ratings.seasonAudience.length)
            await store.write('season-audience-reviews', ratings.seasonAudience.slice(0, 50));
        social = { ...social, ratingsAt: now.toISOString() };
    }
    if (press) {
        for (const [idx, e] of freshNow.entries()) await saveNews(e, press[idx], w.label);
        // Nothing found means Google News failed: try again on the next update.
        if (press.some((found) => found.length)) social = { ...social, newsAt: now.toISOString() };
    }
    social = { ...social, lastRun: now.toISOString(), cursor: w.until };
}

if (mode === 'daily') {
    const placesMode = input.refreshPlaces ?? 'auto';
    const refreshPlaces =
        placesMode === 'always' ||
        (placesMode === 'auto' &&
            (new Date(`${today}T00:00:00Z`).getUTCDay() === 1 ||
                placesLog.length === 0 ||
                // Two days after each episode, when the press has written about where it was filmed.
                CONFIG.episodes.some((e) => addDays(e.releaseDate, 2) === today)));
    // Episodes still collecting: released, and within four weeks of release.
    const watchEpisodes = released.filter((e) => e.releaseDate >= addDays(today, -28));

    // Independent sources run in parallel; each one fails soft.
    const [trendsRes, posts, epRes, places, newsRes, ...episodeNews] = await Promise.all([
        collectTrends(client, budget, input.trendsRange ?? 'today 3-m'),
        // Hourly social updates cover the day when they run; the daily run is the fallback.
        minutesSince(social.lastRun) > 180
            ? (async () =>
                  collectSocial(
                      client,
                      budget,
                      {
                          since: `${day}T00:00:00.000Z`,
                          until: `${addDays(day, 1)}T00:00:00.000Z`,
                          max: CONFIG.social.perPlatformMax,
                          label: day,
                      },
                      platforms,
                      await officialPosts(),
                  ))()
            : Promise.resolve<Post[]>([]),
        collectEpisodes(client, budget, watchEpisodes),
        // Weekly: look for new series filming locations in the news, then refresh every place (old and new).
        refreshPlaces
            ? (async () => {
                  const tracked = [...CONFIG.locations, ...(await store.read<Location[]>('series-locations', []))];
                  const found = await discoverLocations(client, budget, tracked, released, today);
                  if (found.length)
                      await store.write('series-locations', [...tracked.filter((l) => l.discoveredOn), ...found]);
                  // Discovered places that repeat another one stay known to the search, so they are not found again.
                  const merged = new Set((CONFIG.mergedLocations ?? []).map((n) => n.toLowerCase()));
                  const snaps = await collectPlaces(
                      client,
                      budget,
                      [...tracked, ...found].filter((l) => !merged.has(l.name.toLowerCase())),
                  );
                  await summarizePlaces(budget, snaps);
                  return snaps;
              })()
            : Promise.resolve<PlaceSnapshot[] | null>(null),
        collectNews(client, budget, CONFIG.news.queries, addDays(today, -2), `news-series-${day}`, 20),
        ...watchEpisodes.map(async (e) => episodeArticles(e, day)),
    ]);
    if (aborting) process.exit(0);
    if (trendsRes.pulse.length) trends = trendsRes;
    // A failed Google Maps run comes back with no matches; keep the last good snapshot on the page instead.
    const matched = places?.filter((p) => p.mapsUrl).length ?? 0;
    if (places && matched >= places.length / 2)
        placesLog = [...placesLog.filter((p) => p.date !== today), { date: today, places }].slice(-60);
    else if (places)
        log.warning(`Places: only ${matched} of ${places.length} matched on Google Maps; snapshot not stored`);

    // Social: drop posts seen before, score the new ones, fold them into the daily history.
    if (posts.length) await takePosts(posts);

    // Series-level news: keep a rolling month, summarise what is new.
    const known = new Map(seriesNews.map((a) => [a.url, a]));
    for (const a of newsRes) if (!known.has(a.url)) known.set(a.url, a);
    seriesNews = [...known.values()]
        .filter((a) => a.publishedAt.slice(0, 10) >= addDays(today, -30))
        .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
    await readArticles(client, budget, seriesNews.slice(0, 20), `read-series-${day}`);
    await summarizeNews(budget, seriesNews.slice(0, 20), 'the HBO Harry Potter series');
    // Bodies are only needed for summarising; keep the stored record small.
    seriesNews = seriesNews.map((a) => ({ ...a, body: a.summary ? '' : a.body }));

    // Episodes: one rating point per day, merged reviews and articles, a fresh press digest.
    for (const [idx, e] of watchEpisodes.entries()) {
        const snap = epRes.episodes.find((s) => s.number === e.number);
        if (snap) await saveRatings(snap);
        await saveNews(e, episodeNews[idx] ?? [], day);
    }
    if (epRes.seasonAudience.length) await store.write('season-audience-reviews', epRes.seasonAudience.slice(0, 50));
}

// ---------- build the page data (also the whole job of mode "rebuild") ----------
await store.write('history', history);
await store.write('recent-posts', recent);
fan = recordHashtags(fan, HASHTAG_VIEWS, today);
await store.write('fan', fan);
await store.write('places', placesLog);
if (trends) await store.write('trends', trends);
await store.write('series-news', seriesNews);

const weekFrom = addDays(today, -7);
const weekPosts = recent.filter((p) => p.createdAt.slice(0, 10) >= weekFrom);
const { series, topics } = sentimentSeries(history, addDays(today, -60));
const dayKeys = Object.keys(history).sort();
const allTallies = mergeTallies(dayKeys.map((d) => history[d].characters));
const weekTallies = mergeTallies(dayKeys.filter((d) => d >= weekFrom).map((d) => history[d].characters));

// Storylines cost an LLM call each, so they refresh daily and every few hours from social updates.
const savedStorylines = await store.read<NonNullable<Awaited<ReturnType<typeof storylines>>>>(
    'dashboard-storylines',
    [],
);
const refreshStorylines =
    mode === 'daily' ||
    (mode === 'social' &&
        (savedStorylines.length === 0 || minutesSince(social.storylinesAt) >= (liveEpisode ? 60 : 360)));
if (refreshStorylines) social = { ...social, storylinesAt: now.toISOString() };
interface EpisodeSocial {
    posts: number;
    sentiment: number | null;
    houseCup: ReturnType<typeof houseCup>;
    wall: ReturnType<typeof walls>;
    /** Signed link to the letter's full wall (top 40 posts per network and the voices), loaded when the letter opens. */
    wallUrl?: string;
    storylines: unknown[];
}
const previous = await store.read<{ episodes?: { number: number; social?: EpisodeSocial }[] } | null>(
    'dashboard',
    null,
);

const episodes = [];
for (const e of CONFIG.episodes) {
    const isOut = released.includes(e);
    const opens = letterOpensAt(e);
    const rec = isOut ? await store.episode(e.number) : null;
    const press = (rec?.news ?? []).filter((a) => a.review !== false);
    const win = episodeWindow(e.number);
    // Once the next episode airs, this letter's social side is final: keep what it showed at that moment.
    const prevSocial = previous?.episodes?.find((x) => x.number === e.number)?.social;
    const frozen = isOut && now.getTime() >= win.end && !!prevSocial && prevSocial.posts > 0;
    let epSocial: EpisodeSocial;
    if (frozen) {
        epSocial = prevSocial!;
    } else {
        const epPosts = isOut ? recent.filter((p) => episodesFor(p).includes(e.number)) : [];
        // Counted from the posts themselves (kept 35 days, longer than any window), so a change in how posts are
        // assigned to episodes also applies to the ones already collected.
        const tallies = mergeTallies(
            Object.values(foldPosts({}, epPosts)).map((d) => d.episodes[String(e.number)]?.characters ?? {}),
        );
        if (isOut) {
            const videos = countYoutube(emptyFan(), epPosts).youtube.episodes[String(e.number)];
            if (videos) fan.youtube.episodes[String(e.number)] = videos;
        }
        const scored = epPosts.filter((p) => p.relevant);
        // The full wall is a record of its own, so the page data stays small: 8 letters × 280 posts would triple it.
        let wallUrl: string | undefined;
        if (isOut) {
            const key = `episode-wall-${e.number}`;
            await store.write(key, {
                walls: walls(epPosts, 40),
                voices: voices(epPosts),
                byPlatform: Object.fromEntries(
                    PLATFORMS.map((p) => [p, epPosts.filter((x) => x.platform === p && x.relevant !== false).length]),
                ),
            });
            wallUrl = store.publicUrl(key);
        }
        epSocial = {
            posts: epPosts.length,
            sentiment: scored.length ? scored.reduce((a, p) => a + (p.sentiment ?? 0), 0) / scored.length : null,
            houseCup: houseCup(tallies),
            wall: walls(epPosts, 6),
            wallUrl,
            storylines:
                refreshStorylines && isOut && now.getTime() < win.end
                    ? ((await storylines(budget, epPosts, `episode ${e.number}`)) ?? prevSocial?.storylines ?? [])
                    : (prevSocial?.storylines ?? []),
        };
    }
    episodes.push({
        number: e.number,
        title: rec?.title ?? null,
        releaseDate: e.releaseDate,
        airsAt: e.airsAt,
        released: isOut,
        open: now.getTime() >= opens,
        opensAt: new Date(opens).toISOString(),
        // Until then IMDb and Rotten Tomatoes refresh every few hours; the letter says so.
        freshUntil: new Date(freshUntil(e)).toISOString(),
        ratingsEveryHours: CONFIG.letters.ratingsEveryHours,
        // Posts, storylines and the House Cup stop here; ratings, reviews and news keep updating for four weeks.
        collectedUntil: new Date(win.end).toISOString(),
        ratings: rec?.ratings ?? [],
        reviews: (rec?.reviews ?? []).slice(0, 80),
        news: {
            count: press.length,
            digest: rec?.newsDigest ?? null,
            articles: press.map(({ body, review, ...a }) => a),
        },
        social: epSocial,
    });
}

/** Latest snapshot of each place, with how its review count has grown since we started tracking that place. */
function placesView() {
    const latest = placesLog[placesLog.length - 1]?.places ?? [];
    return latest.map(({ recentReviews, ...p }) => {
        return {
            ...p,
            ...reviewBaseline(placesLog, { ...p, recentReviews }),
            // Only reviews about Harry Potter are shown (snapshots from before this rule kept every review).
            quotes: (recentReviews ?? []).filter((r) => r.text.length > 40 && HP_REVIEW.test(r.text)).slice(0, 2),
            reviewsSampled: p.reviewsChecked ?? recentReviews?.length ?? 0,
            seriesMentions:
                p.reviewsChecked != null
                    ? p.seriesMentions
                    : (recentReviews ?? []).filter((r) => HP_REVIEW.test(r.text)).length,
        };
    });
}

function seasonPhase(out: number) {
    if (out === 0) return 'baseline';
    return out < CONFIG.episodes.length ? 'season' : 'after';
}

const newStorylines = refreshStorylines ? await storylines(budget, weekPosts, 'in the last 7 days') : null;
// A failed call keeps the storylines we have, and the next update tries again.
if (refreshStorylines && !newStorylines) social = { ...social, storylinesAt: null };
const storyList = newStorylines ?? savedStorylines;
const details = topicDetails(weekPosts);

// This orchestrator's own compute, read near the end of the Run (the last seconds are not counted).
try {
    const ownRunId = Actor.getEnv().actorRunId;
    const self = ownRunId ? await client.run(ownRunId).get() : undefined;
    if (self?.usageTotalUsd) track('orchestrator', 1, self.usageTotalUsd);
} catch (err) {
    log.debug(`Could not read own Run cost: ${(err as Error).message}`);
}
const usage = mergeUsage(await store.read<UsageRecord | null>('usage', null), new Date());
await store.write('usage', usage);

const dashboard = {
    generatedAt: new Date().toISOString(),
    // The page polls for new data; during an episode window it checks more often.
    live: liveEpisode ? { episode: liveEpisode.number, everyMinutes: live.everyMinutes } : null,
    day,
    series: CONFIG.series,
    phase: seasonPhase(released.length),
    pulse: { term: CONFIG.trends.pulseTerm, curve: trends?.pulse ?? [], topCountries: trends?.topCountries ?? [] },
    // Filtered again here so queries stored before a filter change never reach the page.
    rising: (trends?.rising ?? []).filter((r) => !isPersonalQuery(r.query)),
    shopping: trends?.shopping ?? [],
    social: {
        series,
        topics: topics.map((t) => ({ ...t, ...(details[t.topic] ?? { warm: 0, mixed: 0, cold: 0, examples: [] }) })),
        walls: walls(weekPosts, 40),
        voices: voices(recent.filter((p) => p.createdAt.slice(0, 10) >= addDays(today, -CONFIG.social.voices.days))),
        storylines: storyList,
        week: {
            posts: weekPosts.length,
            byPlatform: Object.fromEntries(PLATFORMS.map((p) => [p, weekPosts.filter((x) => x.platform === p).length])),
        },
    },
    houseCup: { allTime: houseCup(allTallies), week: houseCup(weekTallies) },
    fan: fanView(fan, today),
    episodes,
    news: seriesNews.slice(0, 20).map(({ body, ...a }) => a),
    places: placesView(),
    costs: budget.summary(),
    usage,
    sources: [...new Set(SUB_RUNS.map((r) => r.actor))],
};
await store.write('fan', fan); // again: the letters above recount their episodes' videos
if (refreshStorylines) await store.write('dashboard-storylines', dashboard.social.storylines);
await store.write('social-state', social);
await store.write('dashboard', dashboard);
await Actor.setValue('dashboard', dashboard);

// A short digest for AI agents. The full dashboard is over the size an MCP tool returns inline (256 KB).
const pulseCurve = dashboard.pulse.curve;
const pulseMean = pulseCurve.reduce((a, p) => a + p.value, 0) / Math.max(1, pulseCurve.length);
const pulseLast = pulseCurve[pulseCurve.length - 1] ?? null;
const summary = {
    generatedAt: dashboard.generatedAt,
    page: 'https://wizardwatch.apify.tools/',
    fullData: 'https://wizardwatch.apify.tools/api/dashboard',
    series: CONFIG.series,
    searchInterest: {
        latest: pulseLast,
        vsThreeMonthAverage: pulseLast ? Number((pulseLast.value / pulseMean).toFixed(2)) : null,
        topCountries: dashboard.pulse.topCountries.slice(0, 5),
    },
    risingSearches: dashboard.rising.slice(0, 8).map((r) => ({ query: r.query, growth: r.label })),
    social: {
        postsLast7Days: dashboard.social.week.posts,
        byNetwork: dashboard.social.week.byPlatform,
        // -1 (cold) to +1 (warm), all networks, last 7 days that have a score
        moodByDay: dashboard.social.series.slice(-7).map((d) => ({ date: d.date, mood: d.all, posts: d.volume })),
        topics: dashboard.social.topics.slice(0, 6).map((t) => ({ topic: t.topic, posts: t.posts, mood: t.sentiment })),
        storylines: dashboard.social.storylines.map((x) => ({ title: x.title, summary: x.summary, mood: x.sentiment })),
    },
    tiktokHashtagViews: dashboard.fan.tiktok.map((t) => ({ tag: `#${t.tag}`, views: t.views })),
    youtubeFanVideosByDay: dashboard.fan.youtube.days.slice(-7),
    youtubeFanVideosByEpisode: dashboard.fan.youtube.episodes,
    episodes: episodes.map((e) => {
        const last = e.ratings[e.ratings.length - 1];
        return {
            number: e.number,
            airsAt: e.airsAt,
            released: e.released,
            imdb: last?.imdbRating ?? null,
            imdbVotes: last?.imdbVotes ?? null,
            rottenTomatoes: last?.tomatometer ?? null,
            audienceScore: last?.popcornmeter ?? null,
            posts: e.social?.posts ?? 0,
            mood: e.social?.sentiment ?? null,
            storylines: ((e.social?.storylines ?? []) as { title: string }[]).map((x) => x.title),
            reviewArticles: e.news.count,
        };
    }),
};
await store.write('summary', summary);
await Actor.setValue(
    'SUB_DATASETS',
    SUB_RUNS.map((r) => ({
        name: r.actor,
        status: r.status,
        resultUrl: `https://console.apify.com/storage/datasets/${r.datasetId}`,
    })),
);

await releaseLock();
await budget.reconcile();
log.info(
    `Done. Spent $${budget.spent.toFixed(3)}. Page data in store "${store.name}" (id ${store.storeId}), record "dashboard".`,
);
await Actor.exit();
