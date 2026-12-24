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

/** The Google Maps place a snapshot was read from. Snapshots from before 24 December 2026 carry it only in `mapsUrl`. */
export function placeIdOf(p: { placeId?: string | null; mapsUrl?: string | null }): string | null {
    return p.placeId ?? /[?&]query_place_id=([\w-]+)/.exec(p.mapsUrl ?? '')?.[1] ?? null;
}

/**
 * Where a place's review count started: the first snapshot of the same Google Maps place as the latest one.
 * A search by name can land on another place of the same name (a Millennium Bridge in Denver); counting growth
 * from that would show a jump that never happened.
 */
export function reviewBaseline(
    log: { date: string; places: PlaceSnapshot[] }[],
    latest: PlaceSnapshot,
): { firstTracked: string | null; reviewsAtStart: number | null } {
    const id = placeIdOf(latest);
    for (const day of log) {
        const snap = day.places.find((x) => x.name === latest.name && x.reviews != null);
        if (!snap) continue;
        if (id && placeIdOf(snap) !== id) continue;
        return { firstTracked: day.date, reviewsAtStart: snap.reviews };
    }
    return { firstTracked: null, reviewsAtStart: null };
}

/** Pair each location with its Google Maps result: by place ID when the location has one, else by its search string. */
export function matchPlaces(locations: Location[], items: Record<string, unknown>[]): PlaceSnapshot[] {
    const byId = new Map<string, Record<string, unknown>>();
    const bySearch = new Map<string, Record<string, unknown>>();
    for (const i of items) {
        for (const id of [str(i.inputPlaceId), str(i.placeId)]) if (id && !byId.has(id)) byId.set(id, i);
        const search = str(i.searchString);
        if (search && !bySearch.has(search)) bySearch.set(search, i);
    }
    return locations.map((l) => {
        const hit = l.placeId ? byId.get(l.placeId) : bySearch.get(l.search);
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
            // The place Google returned, kept so growth is only ever counted within one place.
            placeId: (hit && str(hit.placeId)) || l.placeId,
            recentReviews: reviews,
            reviewsChecked: hit ? all.length : 0,
            seriesMentions: hit ? reviews.length : null,
        };
    });
}

/**
 * Rating, review count and, of the newest reviews, those that mention Harry Potter. Slow-moving, so it runs weekly.
 * Locations with a `placeId` are read by that ID; the rest are searched by name. The Actor takes either place IDs
 * or search strings in one run, not both, so they go out as two runs.
 */
export async function collectPlaces(
    client: ExtendedApifyClient,
    budget: Budget,
    locations: Location[],
): Promise<PlaceSnapshot[]> {
    const options = {
        language: 'en',
        maxReviews: REVIEWS_CHECKED,
        reviewsSort: 'newest',
        // Google's keyword filter would return only Harry Potter reviews, but the Actor ignores it for now,
        // so the reviews are also filtered in matchPlaces.
        reviewsFilterString: 'Harry Potter',
        maxImages: 0,
        scrapePlaceDetailPage: false,
    };
    const pinned = locations.filter((l) => l.placeId);
    const searched = locations.filter((l) => !l.placeId);
    const [byId, bySearch] = await Promise.all([
        pinned.length
            ? runActor<Record<string, unknown>>(
                  client,
                  budget,
                  'places',
                  'compass/crawler-google-places',
                  { ...options, placeIds: pinned.map((l) => l.placeId) },
                  'places-ids',
              )
            : [],
        searched.length
            ? runActor<Record<string, unknown>>(
                  client,
                  budget,
                  'places',
                  'compass/crawler-google-places',
                  { ...options, searchStringsArray: searched.map((l) => l.search), maxCrawledPlacesPerSearch: 1 },
                  'places',
              )
            : [],
    ]);
    return matchPlaces(locations, [...byId, ...bySearch]);
}
