import { CONFIG, episodesFor, episodeWindow } from './config.js';
import type { Platform, Post, Topic } from './types.js';
import { PLATFORMS, TOPICS } from './types.js';

/** Per-day, per-platform counters. Sums (not averages) so days can be merged and re-merged safely. */
export interface PlatformDay {
    volume: number;
    scored: number;
    relevant: number;
    engagement: number;
    sentimentSum: number;
    positive: number;
    negative: number;
    topics: Partial<Record<Topic, { n: number; sentimentSum: number }>>;
}

export interface CharacterTally {
    like: number;
    dislike: number;
    neutral: number;
}

export interface DayStats {
    platforms: Partial<Record<Platform, PlatformDay>>;
    characters: Record<string, CharacterTally>;
    /** Same counters, split by the episode a post reacts to (LLM tag). */
    episodes: Record<
        string,
        { posts: number; sentimentSum: number; scored: number; characters: Record<string, CharacterTally> }
    >;
}

const emptyPlatform = (): PlatformDay => ({
    volume: 0,
    scored: 0,
    relevant: 0,
    engagement: 0,
    sentimentSum: 0,
    positive: 0,
    negative: 0,
    topics: {},
});
const emptyTally = (): CharacterTally => ({ like: 0, dislike: 0, neutral: 0 });

/** Get `obj[key]`, creating it with `make()` first when missing. */
function ensure<V>(obj: Record<string, V>, key: string, make: () => V): V {
    // eslint-disable-next-line no-param-reassign -- filling the caller's accumulator is the point
    if (!(key in obj)) obj[key] = make();
    return obj[key];
}

export function dayKey(p: Post) {
    return p.createdAt ? p.createdAt.slice(0, 10) : '';
}

const daysBack = (now: Date, n: number) => new Date(now.getTime() - n * 864e5).toISOString();

/**
 * Which posts stay in the store. All of the last 8 days and of an episode window that is still open, because the week's
 * numbers and the letters are counted from them; from before that, the most-engaged `olderMax` of the last 35 days.
 */
export function keepRecent(posts: Post[], now: Date, olderMax = 6000) {
    const open = CONFIG.episodes
        .map((e) => episodeWindow(e.number))
        .filter((w) => w.start <= now.getTime() && now.getTime() < w.end)
        .map((w) => new Date(w.start).toISOString());
    const allFrom = [daysBack(now, 8), ...open].sort()[0];
    const byKey = new Map<string, Post>();
    for (const p of posts) if (!byKey.has(`${p.platform}:${p.id}`)) byKey.set(`${p.platform}:${p.id}`, p);
    const sorted = [...byKey.values()].sort((a, b) => b.engagement - a.engagement);
    const older = sorted.filter((p) => p.createdAt < allFrom && p.createdAt >= daysBack(now, 35)).slice(0, olderMax);
    return [...sorted.filter((p) => p.createdAt >= allFrom), ...older].sort((a, b) => b.engagement - a.engagement);
}

/** Fold posts into per-day stats (posts are counted on their own createdAt day). */
export function foldPosts(history: Record<string, DayStats>, posts: Post[]) {
    for (const p of posts) {
        const day = dayKey(p);
        if (!day) continue;
        const d = ensure(history, day, () => ({ platforms: {}, characters: {}, episodes: {} }));
        const pd = ensure(d.platforms as Record<string, PlatformDay>, p.platform, emptyPlatform);
        pd.volume++;
        pd.engagement += p.engagement;
        if (p.relevant == null) continue;
        pd.scored++;
        if (!p.relevant) continue;
        pd.relevant++;
        const s = p.sentiment ?? 0;
        pd.sentimentSum += s;
        if (s >= 0.25) pd.positive++;
        if (s <= -0.25) pd.negative++;
        const t = ensure(pd.topics as Record<string, { n: number; sentimentSum: number }>, p.topic ?? 'other', () => ({
            n: 0,
            sentimentSum: 0,
        }));
        t.n++;
        t.sentimentSum += s;
        for (const c of p.characters ?? []) ensure(d.characters, c.name, emptyTally)[c.attitude]++;
        for (const epNo of episodesFor(p)) {
            const e = ensure(d.episodes, String(epNo), () => ({
                posts: 0,
                sentimentSum: 0,
                scored: 0,
                characters: {},
            }));
            e.posts++;
            e.scored++;
            e.sentimentSum += s;
            for (const c of p.characters ?? []) ensure(e.characters, c.name, emptyTally)[c.attitude]++;
        }
    }
    return history;
}

/** House Cup: a house earns a point for every post that likes one of its characters. Dislikes are shown, not subtracted. */
export function houseCup(tallies: Record<string, CharacterTally>) {
    const characters = CONFIG.characters
        .map((c) => ({ name: c.name, house: c.house, ...(tallies[c.name] ?? emptyTally()) }))
        .map((c) => ({
            ...c,
            mentions: c.like + c.dislike + c.neutral,
            likeShare: c.like + c.dislike ? c.like / (c.like + c.dislike) : null,
        }))
        .sort((a, b) => b.like - a.like || b.mentions - a.mentions);
    const houses = ['Gryffindor', 'Slytherin', 'Ravenclaw', 'Hufflepuff'].map((h) => ({
        house: h,
        points: characters.filter((c) => c.house === h).reduce((a, c) => a + c.like, 0),
        dislikes: characters.filter((c) => c.house === h).reduce((a, c) => a + c.dislike, 0),
    }));
    return { houses: houses.sort((a, b) => b.points - a.points), characters };
}

export function mergeTallies(list: Record<string, CharacterTally>[]) {
    const out: Record<string, CharacterTally> = {};
    for (const t of list)
        for (const [k, v] of Object.entries(t)) {
            const o = ensure(out, k, emptyTally);
            o.like += v.like;
            o.dislike += v.dislike;
            o.neutral += v.neutral;
        }
    return out;
}

/** Daily sentiment series per platform and overall, plus topic shares over the whole window. */
export function sentimentSeries(history: Record<string, DayStats>, from: string) {
    const days = Object.keys(history)
        .filter((d) => d >= from)
        .sort();
    const series = days.map((day) => {
        const row: Record<string, unknown> = { date: day };
        let sum = 0;
        let rel = 0;
        let vol = 0;
        for (const p of PLATFORMS) {
            const pd = history[day].platforms[p];
            if (!pd) continue;
            row[p] = pd.relevant ? Number((pd.sentimentSum / pd.relevant).toFixed(3)) : null;
            row[`${p}Volume`] = pd.volume;
            sum += pd.sentimentSum;
            rel += pd.relevant;
            vol += pd.volume;
        }
        row.all = rel ? Number((sum / rel).toFixed(3)) : null;
        row.volume = vol;
        return row;
    });
    const topicTotals: Record<string, { n: number; sentimentSum: number }> = {};
    for (const day of days)
        for (const pd of Object.values(history[day].platforms)) {
            for (const [t, v] of Object.entries(pd!.topics)) {
                const o = ensure(topicTotals, t, () => ({ n: 0, sentimentSum: 0 }));
                o.n += v!.n;
                o.sentimentSum += v!.sentimentSum;
            }
        }
    const total = Object.values(topicTotals).reduce((a, v) => a + v.n, 0);
    const topics = TOPICS.map((t) => ({
        topic: t,
        posts: topicTotals[t]?.n ?? 0,
        share: total ? (topicTotals[t]?.n ?? 0) / total : 0,
        sentiment: topicTotals[t]?.n ? topicTotals[t].sentimentSum / topicTotals[t].n : null,
    }))
        .filter((t) => t.posts > 0)
        .sort((a, b) => b.posts - a.posts);
    return { series, topics };
}

/** Per topic, this week's warm, mixed and cold counts and the most-engaged posts, for the topic explorer. */
export function topicDetails(posts: Post[]) {
    const out: Record<string, { warm: number; mixed: number; cold: number; examples: ReturnType<typeof wallPost>[] }> =
        {};
    const scored = posts.filter((p) => p.relevant !== false && p.sentiment != null && p.topic);
    for (const t of TOPICS) {
        const ps = scored.filter((p) => p.topic === t);
        if (!ps.length) continue;
        out[t] = {
            warm: ps.filter((p) => p.sentiment! >= 0.2).length,
            mixed: ps.filter((p) => p.sentiment! > -0.2 && p.sentiment! < 0.2).length,
            cold: ps.filter((p) => p.sentiment! <= -0.2).length,
            examples: ps
                .filter((p) => p.text.length > 30)
                .sort((a, b) => b.engagement - a.engagement)
                .slice(0, 3)
                .map(wallPost),
        };
    }
    return out;
}

/**
 * Voices with reach: creators with a big following who posted about the series, one card each (their most-engaged post).
 * Official studio and network accounts are left out, so the list is critics, fan accounts and creators people can tag.
 */
/** Studio and network accounts. "hbo*" matches every name that starts with "hbo" (HBO Max Latam, HBO Max UK...). */
export function isOfficialAccount(name: string) {
    const n = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    return CONFIG.social.voices.officialAccounts.some((a) =>
        a.endsWith('*') ? n.startsWith(a.slice(0, -1)) : n === a,
    );
}

export function voices(posts: Post[], limit = 12) {
    const { minFollowers } = CONFIG.social.voices;
    const isOfficial = isOfficialAccount;
    const best = new Map<string, Post>();
    for (const p of posts) {
        if (p.relevant === false || (p.followers ?? 0) < minFollowers || !p.author) continue;
        const key = `${p.platform}:${p.author.toLowerCase()}`;
        if (isOfficial(p.author)) continue;
        const prev = best.get(key);
        if (!prev || p.engagement > prev.engagement) best.set(key, p);
    }
    return [...best.values()]
        .sort((a, b) => (b.followers ?? 0) - (a.followers ?? 0))
        .slice(0, limit)
        .map((p) => ({ ...wallPost(p), followers: p.followers ?? 0 }));
}

/** The wall: the most-engaged relevant posts per platform. */
export function walls(posts: Post[], perPlatform = 12) {
    const out: Partial<Record<Platform, ReturnType<typeof wallPost>[]>> = {};
    for (const p of PLATFORMS) {
        out[p] = posts
            .filter((x) => x.platform === p && x.relevant !== false && (x.text.length > 15 || !!x.media))
            .sort((a, b) => b.engagement - a.engagement)
            .slice(0, perPlatform)
            .map(wallPost);
    }
    return out;
}

function wallPost(p: Post) {
    return {
        platform: p.platform,
        url: p.url,
        author: p.author,
        community: p.community ?? null,
        text: p.text.length > 1200 ? `${p.text.slice(0, 1200).replace(/\s+\S*$/, '')}…` : p.text,
        createdAt: p.createdAt,
        likes: p.likes,
        comments: p.comments,
        shares: p.shares,
        views: p.views,
        sentiment: p.sentiment ?? null,
        topic: p.topic ?? null,
        lang: p.lang ?? null,
        textEn: p.textEn ?? null,
        replyTo: p.replyTo ?? null,
        media: p.media ?? null,
        avatar: p.avatar ?? null,
    };
}
