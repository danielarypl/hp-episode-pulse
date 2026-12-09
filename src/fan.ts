import { isOfficialAccount } from './aggregate.js';
import { episodeFor } from './config.js';
import type { Post } from './types.js';

/**
 * What fans make about the series: the TikTok hashtags' total views, read once a day, and new fan videos on YouTube,
 * counted when they first arrive. Studio and network channels are left out, so the YouTube count is fans and creators.
 */
export interface VideoCount {
    videos: number;
    reactions: number;
}
export interface FanState {
    hashtags: Record<string, { date: string; views: number }[]>;
    youtube: { days: Record<string, VideoCount>; episodes: Record<string, VideoCount>; since: string | null };
}
export const emptyFan = (): FanState => ({ hashtags: {}, youtube: { days: {}, episodes: {}, since: null } });

/** Total views per hashtag, as TikTok reports them on the hashtag page; filled by the TikTok feed when it runs. */
export const HASHTAG_VIEWS: Record<string, number> = {};

// Reactions, reviews, recaps and breakdowns, in the languages the series is discussed in most.
const REACTION =
    /\b(react|reacci[oó]n|rea[cç][aã]o|reag|reakti|reazion|tepk|review|rese[nñ]a|resenha|recensione|critique|cr[ií]tica|kritik|recap|breakdown|explained|analy|analiz|an[aá]lis|thoughts|opini|first look|easter egg|hidden detail)/i;

export const isReaction = (title: string) => REACTION.test(title);

const bump = (c: VideoCount | undefined, reaction: boolean): VideoCount => ({
    videos: (c?.videos ?? 0) + 1,
    reactions: (c?.reactions ?? 0) + (reaction ? 1 : 0),
});

/** Count new YouTube videos by fans: per day of upload and per episode. Each video is counted once, when first seen. */
export function countYoutube(state: FanState, posts: Post[]): FanState {
    const days = { ...state.youtube.days };
    const episodes = { ...state.youtube.episodes };
    for (const p of posts) {
        if (p.platform !== 'youtube' || p.relevant === false || !p.createdAt || isOfficialAccount(p.author)) continue;
        const reaction = isReaction(p.text.split('\n')[0]);
        const day = p.createdAt.slice(0, 10);
        days[day] = bump(days[day], reaction);
        const ep = episodeFor(p);
        if (ep) episodes[String(ep)] = bump(episodes[String(ep)], reaction);
    }
    return { ...state, youtube: { ...state.youtube, days, episodes } };
}

/** Keep one reading per hashtag per day (the latest), for the last 120 days. */
export function recordHashtags(state: FanState, views: Record<string, number>, day: string): FanState {
    const hashtags = { ...state.hashtags };
    for (const [tag, n] of Object.entries(views)) {
        if (!(n > 0)) continue;
        hashtags[tag] = [...(hashtags[tag] ?? []).filter((x) => x.date !== day), { date: day, views: n }]
            .sort((x, y) => x.date.localeCompare(y.date))
            .slice(-120);
    }
    return { ...state, hashtags };
}

/** What the page shows. */
export function fanView(state: FanState, today: string, days = 28) {
    const from = new Date(Date.parse(`${today}T00:00:00Z`) - (days - 1) * 864e5).toISOString().slice(0, 10);
    return {
        tiktok: Object.entries(state.hashtags)
            .map(([tag, curve]) => ({ tag, views: curve[curve.length - 1]?.views ?? 0, curve }))
            .sort((a, b) => b.views - a.views),
        youtube: {
            since: state.youtube.since,
            days: Object.entries(state.youtube.days)
                .filter(([d]) => d >= from && d <= today)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([date, c]) => ({ date, ...c })),
            episodes: state.youtube.episodes,
        },
    };
}
