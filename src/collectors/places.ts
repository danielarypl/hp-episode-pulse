import type { ExtendedApifyClient } from 'apify-orchestrator';

import type { Budget } from '../budget.js';
import { get, num, runActor, str } from '../run.js';
import type { Location } from '../types.js';

export interface PlaceReview {
    text: string;
    stars: number | null;
    date: string | null;
}

export interface PlaceSnapshot extends Location {
    rating: number | null;
    reviews: number | null;
    mapsUrl: string | null;
    recentReviews: PlaceReview[];
    /** LLM, from the newest reviews. */
    summary?: string | null;
    seriesMentions?: number | null;
    /** How many of the newest reviews were read; `recentReviews` keeps only those that mention Harry Potter. */
    reviewsChecked?: number;
}

const REVIEWS_CHECKED = 30;
/** A review about Harry Potter rather than general visitor feedback. */
export const HP_REVIEW = /harry\s*potter|hogwarts|platform\s*9|wizard|hagrid|dumbledore|quidditch|diagon|\bhbo\b/i;

/** Rating, review count and, of the newest reviews, those that mention Harry Potter. Slow-moving, so it runs weekly. */
export async function collectPlaces(
    client: ExtendedApifyClient,
    budget: Budget,
    locations: Location[],
): Promise<PlaceSnapshot[]> {
    const items = await runActor<Record<string, unknown>>(
        client,
        budget,
        'places',
        'compass/crawler-google-places',
        {
            searchStringsArray: locations.map((l) => l.search),
            maxCrawledPlacesPerSearch: 1,
            language: 'en',
            maxReviews: REVIEWS_CHECKED,
            reviewsSort: 'newest',
            // Google's keyword filter would return only Harry Potter reviews, but the Actor ignores it for now,
            // so the reviews are also filtered below.
            reviewsFilterString: 'Harry Potter',
            maxImages: 0,
            scrapePlaceDetailPage: false,
        },
        'places',
    );
    const bySearch = new Map(items.map((i) => [str(i.searchString), i]));
    return locations.map((l) => {
        const hit = bySearch.get(l.search);
        const all = ((hit?.reviews as Record<string, unknown>[]) ?? [])
            .map((r) => ({
                text: str(r.textTranslated || r.text)
                    .replace(/<br\s*\/?>/gi, ' ')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 600),
                stars: r.stars == null ? null : num(r.stars),
                date: str(r.publishedAtDate).slice(0, 10) || null,
            }))
            .filter((r) => r.text.length > 20);
        const reviews = all.filter((r) => HP_REVIEW.test(r.text));
        return {
            ...l,
            // Places found in the news arrive without coordinates; Google Maps supplies them.
            lat: l.lat ?? (hit ? num(get(hit, 'location.lat')) || null : null),
            lng: l.lng ?? (hit ? num(get(hit, 'location.lng')) || null : null),
            rating: hit?.totalScore == null ? null : num(hit.totalScore),
            reviews: hit?.reviewsCount == null ? null : num(hit.reviewsCount),
            mapsUrl: hit ? str(hit.url) || null : null,
            recentReviews: reviews,
            reviewsChecked: hit ? all.length : 0,
            seriesMentions: hit ? reviews.length : null,
        };
    });
}
