import { log } from 'apify';
import type { ExtendedApifyClient } from 'apify-orchestrator';

import type { Budget } from '../budget.js';
import { addDays, CONFIG, isoDay } from '../config.js';
import { HASHTAG_VIEWS } from '../fan.js';
import { get, num, runActor, str } from '../run.js';
import { standby } from '../standby.js';
import type { Platform, Post } from '../types.js';
import { track } from '../usage.js';

type Item = Record<string, unknown>;

/** The stretch of time one social update covers, and how many posts it may take per network. */
export interface SocialWindow {
    since: string; // ISO
    until: string; // ISO
    max: number;
    /** Short label for child Run names, e.g. 2026-12-25T21-15. */
    label: string;
    /** Use the Actors' "only new since last time" modes (scheduled social updates). */
    monitor?: boolean;
}

/** A usable preview image, or nothing. */
const pick = (image: string, video: boolean) => (/^https:\/\//.test(image) ? { image, video } : null);

/** An official HBO post about the series, kept so the fans' comments under it can be read. */
export interface OfficialPost {
    url: string;
    page: string;
    title: string;
    time: string;
}

const iso = (v: unknown) => {
    if (typeof v === 'number') return new Date(v > 1e12 ? v : v * 1000).toISOString();
    const d = new Date(str(v));
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
};

function post(platform: Platform, p: Omit<Post, 'platform' | 'engagement'>): Post {
    return { platform, ...p, text: p.text.trim().slice(0, 2000), engagement: p.likes + p.comments * 2 + p.shares * 3 };
}

/**
 * Networks collected by a normal Actor run. Each input asks for posts in the window (to the day where the Actor
 * only takes dates). Field names follow each Actor's output, checked against test runs on 1-2 Dec 2026.
 * X and Threads go through server Actors instead (below), so an update takes seconds.
 */
type BatchPlatform = Exclude<Platform, 'x' | 'threads'>;
const SOURCES: Record<
    BatchPlatform,
    { actor: string; input: (w: SocialWindow) => Item | Item[]; map: (i: Item) => Post | null }
> = {
    facebook: {
        // Apify's Facebook Search Scraper, posts mode: Facebook's own search, the only way to discover posts by keyword.
        actor: 'apify/facebook-search-scraper',
        input: ({ max }) => ({
            categories: CONFIG.social.queries.filter((q) => !q.startsWith('#')),
            searchType: 'posts',
            resultsLimit: max,
        }),
        map: (i) =>
            post('facebook', {
                id: str(i.postId),
                url: str(i.url),
                author: str(get(i, 'user.name')) || str(get(i, 'pageName.name')),
                text: str(i.text),
                createdAt: iso(i.time ?? i.timestamp),
                likes: num(i.likes ?? i.topReactionsCount),
                comments: num(i.comments),
                shares: num(i.shares),
                views: 0,
                media: pick(str(get(i, 'media.0.thumbnail')), str(get(i, 'media.0.__typename')) === 'Video'),
                avatar: str(get(i, 'user.profilePic')) || null,
            }),
    },
    instagram: {
        actor: 'apify/instagram-hashtag-scraper',
        input: ({ max }) => ({
            hashtags: CONFIG.social.hashtags,
            resultsLimit: Math.ceil(max / CONFIG.social.hashtags.length),
            resultsType: 'posts',
        }),
        map: (i) =>
            post('instagram', {
                id: str(i.id),
                url: str(i.url),
                author: str(i.ownerUsername),
                text: str(i.caption),
                createdAt: iso(i.timestamp),
                likes: num(i.likesCount),
                comments: num(i.commentsCount),
                shares: 0,
                views: num(i.videoPlayCount ?? i.igPlayCount),
                media: pick(str(i.displayUrl), i.type === 'Video'),
            }),
    },
    tiktok: {
        actor: 'clockworks/tiktok-scraper',
        input: ({ max }) => ({
            hashtags: CONFIG.social.hashtags,
            resultsPerPage: Math.ceil(max / CONFIG.social.hashtags.length),
            shouldDownloadVideos: false,
            shouldDownloadCovers: false,
            shouldDownloadSubtitles: false,
        }),
        map: (i) =>
            post('tiktok', {
                id: str(i.id),
                url: str(i.webVideoUrl),
                author: str(get(i, 'authorMeta.name')),
                text: str(i.text),
                createdAt: iso(i.createTimeISO ?? i.createTime),
                likes: num(i.diggCount),
                comments: num(i.commentCount),
                shares: num(i.shareCount),
                views: num(i.playCount),
                media: pick(str(get(i, 'videoMeta.coverUrl')), true),
                avatar: str(get(i, 'authorMeta.avatar')) || null,
                followers: num(get(i, 'authorMeta.fans')) || null,
            }),
    },
    youtube: {
        actor: 'streamers/youtube-scraper',
        input: ({ max }) => ({
            searchQueries: CONFIG.social.queries.slice(0, 2),
            maxResults: Math.min(25, Math.ceil(max / 2)),
            sortingOrder: 'date',
            dateFilter: 'today',
            maxResultsShorts: 10,
            maxResultStreams: 0,
        }),
        map: (i) =>
            post('youtube', {
                id: str(i.id),
                url: str(i.url),
                author: str(i.channelName),
                text: `${str(i.title)}\n${str(i.text)}`,
                createdAt: iso(i.date),
                likes: num(i.likes),
                comments: num(i.commentsCount),
                shares: 0,
                views: num(i.viewCount),
                media: pick(str(i.thumbnailUrl), true),
                followers: num(i.numberOfSubscribers) || null,
            }),
    },
    reddit: {
        // Whole-site search returned loose matches (reality shows, dating posts). The series' own subreddit,
        // plus HBO posts from the main Harry Potter subreddit, are on topic by construction.
        actor: 'apify/reddit-scraper',
        input: ({ max }) => [
            {
                scrapeMode: 'posts',
                communityNames: CONFIG.social.subreddits,
                communitySort: 'new',
                maxPostsPerCommunity: Math.ceil(max / 2),
            },
            {
                scrapeMode: 'posts',
                communityNames: CONFIG.social.subredditsFiltered.communities,
                communityQueries: [CONFIG.social.subredditsFiltered.query],
                communitySort: 'new',
                maxPostsPerCommunity: Math.ceil(max / 2),
            },
        ],
        map: (i) =>
            post('reddit', {
                id: str(i.id),
                url: str(i.url),
                author: str(i.authorName),
                community: str(i.communityName),
                text: `${str(i.title)}\n${str(i.body)}`.trim(),
                createdAt: iso(i.createdAt),
                likes: num(i.score),
                comments: num(i.commentCount),
                shares: 0,
                views: 0,
                media: i.postHint === 'image' ? pick(str(i.contentUrl), false) : pick(str(i.thumbnailUrl), !!i.isVideo),
            }),
    },
};

const ACTORS = CONFIG.characters.map((c) => c.actor).filter((a): a is string => !!a);
const FRANCHISE = /harry\s*potter|hogwart|#?harrypotter/i;
// Series words in the languages that show up most in the feeds (English, Spanish, Portuguese, French, German, Polish, Czech).
const SERIES =
    /\b(hbo|series|show|tv|episode|ep\.?\s?\d|season|trailer|teaser|clip|cast|casting|premiere|reboot|adaptation|max|s[ée]rie|serial|seri[áa]l|staffel|folge|temporada|epis[óo]dio|episodio|[ée]pisode|odcinek|zwiastun|estreia|estreno)\b|#harrypotterhbo|#harrypotterseries/i;
const ACTOR_RE = new RegExp(`\\b(${ACTORS.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');

// ---------- server Actors: X and Threads answer over HTTP in seconds ----------

const X_PRICE = 0.004; // apidojo/x-api, per request (20 tweets)
const THREADS_PRICE = 0.0014; // lergassy/threads-scraper, per post

/** X: newest tweets matching the series' queries, page by page until the window's start. */
async function collectX(budget: Budget, w: SocialWindow): Promise<Post[]> {
    const past = Date.now() - new Date(w.until).getTime() > 60 * 60_000;
    const query = past
        ? `${CONFIG.social.xQuery} since:${isoDay(new Date(w.since))} until:${isoDay(new Date(w.until))}`
        : CONFIG.social.xQuery;
    const out: Post[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < Math.ceil(w.max / 20) + 1; page++) {
        if (!(await budget.hasRoom('social'))) break;
        budget.addDirectCost('social', X_PRICE);
        track('apidojo/x-api', 1, X_PRICE);
        const res = await standby<{ data?: { tweets?: Item[]; cursor?: string } }>('apidojo/x-api', '/search', {
            query: { query, sort: 'Latest', cursor },
        });
        const tweets = res.data?.tweets ?? [];
        for (const t of tweets) {
            if (t.type && t.type !== 'tweet') continue;
            out.push(
                post('x', {
                    id: str(t.id),
                    url: str(t.url ?? t.twitterUrl),
                    author: str(get(t, 'author.userName')),
                    text: str(t.fullText ?? t.text),
                    createdAt: iso(t.createdAt),
                    likes: num(t.likeCount),
                    comments: num(t.replyCount),
                    shares: num(t.retweetCount) + num(t.quoteCount),
                    views: num(t.viewCount),
                    media: pick(
                        str(get(t, 'extendedEntities.media.0.media_url_https')),
                        ['video', 'animated_gif'].includes(str(get(t, 'extendedEntities.media.0.type'))),
                    ),
                    avatar: str(get(t, 'author.profilePicture')) || null,
                    followers: num(get(t, 'author.followers')) || null,
                }),
            );
        }
        const oldest = out[out.length - 1]?.createdAt ?? '';
        cursor = res.data?.cursor;
        if (!tweets.length || !cursor || (oldest && oldest < w.since)) break;
    }
    return out;
}

/** Threads: the "recent" search page for each query. */
async function collectThreads(budget: Budget, w: SocialWindow): Promise<Post[]> {
    if (!(await budget.hasRoom('social'))) return [];
    const res = await standby<{ rows?: Item[]; charged?: { post?: number } }>('lergassy/threads-scraper', '/', {
        body: {
            keywords: CONFIG.social.queries,
            mode: 'search',
            searchTypes: ['recent'],
            expandQueries: false,
            strictKeywordMatch: true,
            maxPosts: Math.ceil(w.max / CONFIG.social.queries.length),
            lastDays: 2,
            includeViews: false,
            includeContacts: false,
            includeRunSummary: false,
            // Threads as a logged-out visitor only: no third-party data provider, no paid unblocking route.
            allowExternalProviders: false,
            allowUnblocker: false,
        },
    });
    const threadsCost = (res.charged?.post ?? res.rows?.length ?? 0) * THREADS_PRICE;
    budget.addDirectCost('social', threadsCost);
    track('lergassy/threads-scraper', 1, threadsCost);
    return (res.rows ?? [])
        .filter((i) => i.type === 'post' && !i.isRepost)
        .map((i) =>
            post('threads', {
                id: str(i.id),
                url: str(i.url),
                author: str(i.username),
                text: str(i.text),
                createdAt: iso(i.createdAt),
                likes: num(i.likeCount),
                comments: num(i.replyCount),
                shares: num(i.repostCount) + num(i.quoteCount),
                views: num(i.viewCount),
                media: pick(str(i.imageUrl) || str(get(i, 'images.0.url')), !!i.videoUrl || i.mediaType === 'video'),
                avatar: str(i.profilePicUrl) || null,
                followers: num(i.followerCount ?? i.followersCount) || null,
            }),
        );
}

// ---------- Facebook: fans' comments under HBO's own posts about the series (Apify-maintained Actors) ----------

/** HBO's recent posts about the series. Slow-moving, so the caller refreshes it every few hours. */
export async function collectOfficialPosts(
    client: ExtendedApifyClient,
    budget: Budget,
    label: string,
): Promise<OfficialPost[]> {
    const items = await runActor<Item>(
        client,
        budget,
        'social',
        'apify/facebook-posts-scraper',
        {
            startUrls: CONFIG.social.officialFacebookPages.map((url) => ({ url })),
            resultsLimit: 15,
            onlyPostsNewerThan: '14 days',
        },
        `social-facebook-official-${label}`,
    );
    const byUrl = new Map<string, OfficialPost>();
    for (const i of items) {
        const text = str(i.text);
        if (!FRANCHISE.test(text) && !/#harrypotterhbo/i.test(text)) continue;
        const url = str(i.url);
        if (url && !byUrl.has(url))
            byUrl.set(url, {
                url,
                page: str(i.pageName) === 'hbomax' ? 'HBO Max' : str(i.pageName),
                title: text.slice(0, 140),
                time: iso(i.time),
            });
    }
    return [...byUrl.values()].sort((a, b) => b.time.localeCompare(a.time));
}

async function collectOfficialComments(
    client: ExtendedApifyClient,
    budget: Budget,
    w: SocialWindow,
    official: OfficialPost[],
): Promise<Post[]> {
    const targets = official.slice(0, 6);
    if (!targets.length) return [];
    const items = await runActor<Item>(
        client,
        budget,
        'social',
        'apify/facebook-comments-scraper',
        {
            startUrls: targets.map((p) => ({ url: p.url })),
            resultsLimit: Math.ceil(w.max / 2),
            viewOption: 'RANKED_UNFILTERED',
            includeNestedComments: false,
            onlyCommentsNewerThan: isoDay(new Date(w.since)),
        },
        `social-facebook-comments-${w.label}`,
    );
    const byUrl = new Map(targets.map((p) => [p.url, p]));
    return items.map((i) => {
        const parent = byUrl.get(str(i.facebookUrl));
        return post('facebook', {
            id: str(i.id),
            url: str(i.commentUrl),
            author: str(i.profileName),
            text: str(i.text),
            createdAt: iso(i.date),
            likes: num(i.likesCount),
            comments: num(i.commentsCount),
            shares: 0,
            views: 0,
            replyTo: `${parent?.page ?? 'HBO'}: ${parent?.title ?? str(i.postTitle)}`.slice(0, 160),
            avatar: str(i.profilePicture) || null,
        });
    });
}

/**
 * Keyword gate before anything is stored or shown: the post must name the franchise together with a sign it is
 * about the series (HBO, episode, trailer, cast...), or name one of the series' actors. Search feeds (Reddit, X,
 * Facebook, Threads, YouTube) return loose matches, such as dating posts that mention liking Harry Potter.
 * Hashtag feeds (Instagram, TikTok) already carry a series hashtag, so naming the franchise is enough there.
 * The LLM's `relevant` flag then filters again when it runs.
 */
export function mentionsSeries(p: Post) {
    // Comments under HBO's own posts about the series are on topic by construction.
    if (p.replyTo) return true;
    // A subreddit name counts as context: "HarryPotteronHBO" -> "Harry Potteron HBO".
    const text = `${p.text} ${(p.community ?? '').replace(/([a-z])([A-Z])/g, '$1 $2')}`;
    if (ACTOR_RE.test(text)) return true;
    if (!FRANCHISE.test(text)) return false;
    return p.platform === 'instagram' || p.platform === 'tiktok' || SERIES.test(text);
}

/**
 * Collect the window's posts from every network in parallel. Each source fails soft. Hashtag feeds ignore dates
 * and reach back days, so posts from the last week are kept; the caller drops posts it has already seen.
 */
export async function collectSocial(
    client: ExtendedApifyClient,
    budget: Budget,
    w: SocialWindow,
    platforms: Platform[],
    official: OfficialPost[] = [],
) {
    const safe = async (name: string, f: () => Promise<Post[]>) => {
        try {
            return await f();
        } catch (err) {
            log.warning(`[social] ${name} failed: ${(err as Error).message}`);
            return [];
        }
    };
    const batch = async (p: BatchPlatform) => {
        const src = SOURCES[p];
        const inputs = [src.input(w)].flat();
        const runs = await Promise.all(
            inputs.map(async (input, n) =>
                runActor<Item>(
                    client,
                    budget,
                    'social',
                    src.actor,
                    input,
                    `social-${p}-${w.label}${inputs.length > 1 ? `-${n + 1}` : ''}`,
                ),
            ),
        );
        // TikTok hashtag feeds carry the hashtag's total views on every item.
        if (p === 'tiktok')
            for (const i of runs.flat()) {
                const tag = str(get(i, 'searchHashtag.name')).toLowerCase();
                const views = num(get(i, 'searchHashtag.views'));
                if (tag && views) HASHTAG_VIEWS[tag] = Math.max(HASHTAG_VIEWS[tag] ?? 0, views);
            }
        return runs
            .flat()
            .map(src.map)
            .filter((x): x is Post => !!x);
    };
    // Fans' comments under HBO's posts have their own cadence, so they run whether or not the search feed does.
    const feeds: (Platform | 'facebook-comments')[] = [...platforms, ...(official.length ? ['facebook-comments' as const] : [])];
    const results = await Promise.all(
        feeds.map(async (p) => {
            let posts: Post[];
            if (p === 'facebook-comments')
                posts = await safe('facebook comments', async () => collectOfficialComments(client, budget, w, official));
            else if (p === 'x') posts = await safe('x', async () => collectX(budget, w));
            else if (p === 'threads') posts = await safe('threads', async () => collectThreads(budget, w));
            else posts = await batch(p);
            const floor = addDays(isoDay(new Date(w.since)), -6);
            const ceil = new Date(new Date(w.until).getTime() + 60 * 60_000).toISOString();
            const kept = posts
                .filter((x) => !!x.id && x.text.length > 0)
                .filter(mentionsSeries)
                .filter((x) => !x.createdAt || (x.createdAt >= floor && x.createdAt <= ceil));
            log.info(`[social] ${p}: ${posts.length} collected, ${kept.length} kept`);
            return kept;
        }),
    );
    const seen = new Set<string>();
    return results.flat().filter((p) => {
        const k = `${p.platform}:${p.id}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}
