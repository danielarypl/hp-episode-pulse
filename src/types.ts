export const PLATFORMS = ['facebook', 'instagram', 'tiktok', 'x', 'youtube', 'threads', 'reddit'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const TOPICS = [
    'casting',
    'faithfulness',
    'visuals',
    'story',
    'characters',
    'release',
    'rowling',
    'films',
    'merch',
    'other',
] as const;
export type Topic = (typeof TOPICS)[number];

export type Attitude = 'like' | 'dislike' | 'neutral';

/** One social post after normalisation, before and after LLM scoring. */
export interface Post {
    platform: Platform;
    id: string;
    url: string;
    author: string;
    text: string;
    createdAt: string; // ISO
    likes: number;
    comments: number;
    shares: number;
    views: number;
    engagement: number;
    /** Reddit: the subreddit the post or comment is in. */
    community?: string;
    /** Facebook comments: the official post they answer, e.g. "HBO Max: The Hogwarts Express is about to depart." */
    replyTo?: string;
    /** A photo or a video's cover image, shown on the wall. CDN links expire after some days; the page hides broken ones. */
    media?: { image: string; video: boolean } | null;
    avatar?: string | null;
    /** The author's followers or subscribers, where the network shows them (X, TikTok, YouTube, Threads). */
    followers?: number | null;
    // Filled in by the LLM step. `null` = not scored (budget, sampling or LLM failure).
    relevant?: boolean | null;
    sentiment?: number | null; // -1..1
    topic?: Topic | null;
    characters?: { name: string; attitude: Attitude }[];
    episode?: number | null; // the episode the post discusses, if it is clearly one
    lang?: string | null; // ISO 639-1, from the LLM
    textEn?: string | null; // English translation when `lang` is not English
}

export interface Character {
    name: string;
    house: 'Gryffindor' | 'Slytherin' | 'Ravenclaw' | 'Hufflepuff';
    actor: string | null;
}

export interface Episode {
    number: number;
    imdbId: string;
    releaseDate: string; // YYYY-MM-DD (UTC)
    /** When the episode goes out (UTC). Social updates run every few minutes for `liveHours` after it. */
    airsAt: string;
    liveHours?: number;
}

export interface SeriesConfig {
    series: { name: string; imdbId: string; rottenTomatoesUrl: string; premiere: string };
    episodes: Episode[];
    /**
     * Episode letters: a letter opens `opensAfterHours` after its episode airs. From then on, for `freshHours`
     * after the episode aired, social updates also refresh IMDb and Rotten Tomatoes every `ratingsEveryHours`;
     * after that the daily run keeps them current.
     */
    letters: { opensAfterHours: number; ratingsEveryHours: number; freshHours: number };
    trends: { pulseTerm: string; terms: string[]; shopping: { label: string; gprop: string }[] };
    social: {
        queries: string[];
        hashtags: string[];
        /** Subreddits about the series: every new post counts. */
        subreddits: string[];
        /** Broader subreddits: only posts matching the query count. */
        subredditsFiltered: { communities: string[]; query: string };
        perPlatformMax: number;
        /** X search query (X search operators). */
        xQuery: string;
        /** Official pages whose posts about the series are read for fans' comments. */
        officialFacebookPages: string[];
        live: {
            hoursAfterAir: number;
            everyMinutes: number;
            normalEveryMinutes: number;
            perRunMax: { normal: number; live: number };
            /** Slower feeds outside episode windows: hashtag and "today" feeds return the same posts for hours. */
            slowEveryMinutes: Record<string, number>;
        };
        /** "Voices with reach": creators with a big following who posted about the series. */
        voices: {
            minFollowers: number;
            days: number;
            /** Official studio and network accounts, left out of the voices. A trailing * matches a name prefix. */
            officialAccounts: string[];
        };
    };
    news: {
        queries: string[];
        episodeQuery: string;
        reviewQuery: string;
        locationQueries: string[];
        episodeLocationQuery: string;
    };
    characters: Character[];
    locations: Location[];
    /** Names of places found by the news search that repeat a tracked place; they are not collected or shown. */
    mergedLocations?: string[];
}

export interface NewsArticle {
    title: string;
    publisher: string;
    url: string;
    publishedAt: string;
    body: string;
    summary?: string;
    verdict?: 'positive' | 'mixed' | 'negative' | null;
    /** False when the LLM found no review or recap in it (viewing guides, cast lists); kept so it is not read again. */
    review?: boolean;
}

export interface Review {
    source: 'imdb' | 'rt-critic' | 'rt-audience';
    author: string;
    text: string;
    rating: number | null;
    date: string | null;
    url?: string;
}

/** A place on the map: a film location, a series location, both, or a fan spot. */
export interface Location {
    name: string;
    /** Google Maps search string. */
    search: string;
    /** Google Maps place ID. When set, the place is read by this ID and `search` is not used. */
    placeId?: string;
    lat: number | null;
    lng: number | null;
    /** Map label; places in one area share one seal. */
    area: string;
    kind: 'film' | 'series' | 'both' | 'fan';
    filmNote: string | null;
    seriesNote: string | null;
    source: string | null;
    /** Series episodes known to use this place. */
    episodes: number[];
    /** Set for places found by the weekly news search rather than listed in config. */
    discoveredOn?: string;
}
