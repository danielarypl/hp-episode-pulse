import { Actor } from 'apify';

import type { DayStats } from './aggregate.js';
import type { EpisodeSnapshot } from './collectors/episodes.js';
import type { PlaceSnapshot } from './collectors/places.js';
import type { NewsArticle, Post, Review } from './types.js';

export interface RatingPoint {
    date: string;
    imdbRating: number | null;
    imdbVotes: number;
    tomatometer: number | null;
    criticReviews: number;
    popcornmeter: number | null;
    /** Rotten Tomatoes critics on the whole season: usually there long before any single episode has a score. */
    seasonTomatometer?: number | null;
    seasonCriticReviews?: number;
}

export interface EpisodeRecord {
    number: number;
    /** Official title, from IMDb; missing while IMDb still has a placeholder such as "Episode #1.3". */
    title?: string;
    ratings: RatingPoint[];
    reviews: Review[];
    news: NewsArticle[];
    newsDigest: string | null;
    newsUpdated: string | null;
}

/**
 * Everything the Actor keeps between daily runs lives in one named key-value store
 * (named storages survive the data-retention period), plus one named dataset with every scored post.
 */
export class Store {
    private constructor(
        private readonly kv: Awaited<ReturnType<typeof Actor.openKeyValueStore>>,
        private readonly posts: Awaited<ReturnType<typeof Actor.openDataset>>,
        readonly name: string,
    ) {}

    static async open(name: string) {
        return new Store(await Actor.openKeyValueStore(name), await Actor.openDataset(`${name}-posts`), name);
    }

    get storeId() {
        return this.kv.id;
    }

    /** A link that opens one record without a token: signed with the store's own key, so the store can stay private. */
    publicUrl(key: string) {
        return this.kv.getPublicUrl(key);
    }

    async read<T>(key: string, fallback: T): Promise<T> {
        return ((await this.kv.getValue<T>(key)) ?? fallback) as T;
    }

    async write(key: string, value: unknown) {
        await this.kv.setValue(key, value);
    }

    history = async () => this.read<Record<string, DayStats>>('history', {});
    seen = async () => this.read<string[]>('seen-posts', []);
    places = async () => this.read<{ date: string; places: PlaceSnapshot[] }[]>('places', []);
    episode = async (n: number) =>
        this.read<EpisodeRecord>(`episode-${n}`, {
            number: n,
            ratings: [],
            reviews: [],
            news: [],
            newsDigest: null,
            newsUpdated: null,
        });

    /** Recent relevant posts kept whole for walls and per-episode views (what is kept: `keepRecent`). */
    recentPosts = async () => this.read<Post[]>('recent-posts', []);

    /** The newest posts in the archive dataset, newest first. */
    async archivedPosts(max: number) {
        const out: Post[] = [];
        while (out.length < max) {
            const limit = Math.min(5000, max - out.length);
            const { items } = await this.posts.getData({ desc: true, offset: out.length, limit });
            out.push(...(items as unknown as Post[]));
            if (items.length < limit) break;
        }
        return out;
    }

    async addPosts(newPosts: Post[]) {
        if (newPosts.length) await this.posts.pushData(newPosts);
    }
}

export function ratingPoint(date: string, s: EpisodeSnapshot): RatingPoint {
    return {
        date,
        imdbRating: s.imdb.rating,
        imdbVotes: s.imdb.votes,
        tomatometer: s.rt.tomatometer,
        criticReviews: s.rt.criticReviews,
        popcornmeter: s.rt.popcornmeter,
        seasonTomatometer: s.rt.seasonTomatometer,
        seasonCriticReviews: s.rt.seasonCriticReviews,
    };
}
