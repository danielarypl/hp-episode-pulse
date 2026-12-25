import { describe, expect, it } from 'vitest';

import { foldPosts, houseCup, keepRecent, sentimentSeries, walls } from '../src/aggregate.js';
import { parseJson, wellFormed } from '../src/llm.js';
import type { Location, Post } from '../src/types.js';

const post = (over: Partial<Post>): Post => ({
    platform: 'x',
    id: Math.random().toString(36).slice(2),
    url: 'https://x.com/a/status/1',
    author: 'a',
    text: 'The new Snape is brilliant and the Great Hall looks amazing',
    createdAt: '2026-12-26T10:00:00.000Z',
    likes: 10,
    comments: 2,
    shares: 1,
    views: 100,
    engagement: 17,
    relevant: true,
    sentiment: 0.8,
    topic: 'casting',
    characters: [],
    episode: null,
    ...over,
});

describe('foldPosts', () => {
    it('counts every post for volume but only scored relevant posts for sentiment', () => {
        const history = foldPosts({}, [
            post({ sentiment: 0.8 }),
            post({ sentiment: -0.6, topic: 'faithfulness' }),
            post({ relevant: false }),
            post({ relevant: null, sentiment: null }),
        ]);
        const x = history['2026-12-26'].platforms.x!;
        expect(x.volume).toBe(4);
        expect(x.scored).toBe(3);
        expect(x.relevant).toBe(2);
        expect(x.sentimentSum).toBeCloseTo(0.2);
        expect(x.positive).toBe(1);
        expect(x.negative).toBe(1);
        expect(x.topics.casting?.n).toBe(1);
    });

    it('splits character attitudes by episode window', () => {
        const history = foldPosts({}, [
            post({ episode: 2, characters: [{ name: 'Severus Snape', attitude: 'like' }] }),
            // Untagged, in the double bill's window: counts for both episodes.
            post({ characters: [{ name: 'Severus Snape', attitude: 'dislike' }] }),
        ]);
        const d = history['2026-12-26'];
        expect(d.characters['Severus Snape']).toEqual({ like: 1, dislike: 1, neutral: 0 });
        expect(d.episodes['2'].characters['Severus Snape']).toEqual({ like: 1, dislike: 1, neutral: 0 });
        expect(d.episodes['1'].characters['Severus Snape']).toEqual({ like: 0, dislike: 1, neutral: 0 });
    });

    it('stops counting posts for an episode once the next one airs', () => {
        const history = foldPosts({}, [
            post({
                createdAt: '2027-01-05T10:00:00.000Z',
                episode: 1,
                characters: [{ name: 'Severus Snape', attitude: 'like' }],
            }),
            post({ createdAt: '2027-01-05T10:00:00.000Z', characters: [{ name: 'Draco Malfoy', attitude: 'like' }] }),
        ]);
        const d = history['2027-01-05'];
        expect(d.episodes['1']).toBeUndefined();
        expect(d.episodes['3'].characters['Draco Malfoy']).toEqual({ like: 1, dislike: 0, neutral: 0 });
    });
});

describe('keepRecent', () => {
    it('keeps every post of an open episode window and only the biggest older ones', () => {
        const now = new Date('2027-01-03T12:00:00Z'); // the premiere's window is still open, 9 days in
        const kept = keepRecent(
            [
                post({ id: 'premiere', createdAt: '2026-12-25T09:00:00.000Z', engagement: 0 }),
                post({ id: 'premiere', createdAt: '2026-12-25T09:00:00.000Z', engagement: 0 }),
                post({ id: 'old-small', createdAt: '2026-12-10T09:00:00.000Z', engagement: 1 }),
                post({ id: 'old-big', createdAt: '2026-12-10T09:00:00.000Z', engagement: 9 }),
                post({ id: 'too-old', createdAt: '2026-11-01T09:00:00.000Z', engagement: 99 }),
            ],
            now,
            1,
        );
        expect(kept.map((p) => p.id)).toEqual(['old-big', 'premiere']);
    });
});

describe('houseCup', () => {
    it('gives a house one point per like and shows dislikes without subtracting them', () => {
        const cup = houseCup({
            'Severus Snape': { like: 5, dislike: 3, neutral: 1 },
            'Draco Malfoy': { like: 1, dislike: 0, neutral: 0 },
            'Hermione Granger': { like: 4, dislike: 0, neutral: 2 },
        });
        expect(cup.houses[0]).toEqual({ house: 'Slytherin', points: 6, dislikes: 3 });
        expect(cup.houses.find((h) => h.house === 'Gryffindor')?.points).toBe(4);
        expect(cup.characters[0].name).toBe('Severus Snape');
        expect(cup.characters[0].likeShare).toBeCloseTo(5 / 8);
    });
});

describe('sentimentSeries', () => {
    it('averages sentiment over relevant posts and ranks topics by share', () => {
        const history = foldPosts({}, [
            post({ sentiment: 1, topic: 'visuals' }),
            post({ sentiment: 0, topic: 'visuals', platform: 'reddit' }),
            post({ sentiment: -1, topic: 'rowling' }),
        ]);
        const { series, topics } = sentimentSeries(history, '2026-12-01');
        expect(series).toHaveLength(1);
        expect(series[0].all).toBe(0);
        expect(series[0].volume).toBe(3);
        expect(topics[0]).toMatchObject({ topic: 'visuals', posts: 2 });
        expect(topics[0].share).toBeCloseTo(2 / 3);
    });
});

describe('walls', () => {
    it('keeps the most-engaged posts per platform and drops irrelevant ones', () => {
        const w = walls(
            [post({ engagement: 5 }), post({ engagement: 50 }), post({ engagement: 99, relevant: false })],
            1,
        );
        expect(w.x).toHaveLength(1);
        expect(w.x![0].likes).toBe(10);
        expect(w.reddit).toHaveLength(0);
    });
});

describe('wellFormed', () => {
    it('drops half of a split emoji and keeps whole ones', () => {
        expect(wellFormed('wand 🪄 ok')).toBe('wand 🪄 ok');
        expect(wellFormed('wand 🪄'.slice(0, 6))).toBe('wand ');
    });
});

describe('parseJson', () => {
    it('reads JSON wrapped in a code fence and returns null on garbage', () => {
        expect(parseJson<{ a: number }>('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
        expect(parseJson('no json here')).toBeNull();
    });
});

describe('fan counts', async () => {
    const { countYoutube, emptyFan, isReaction, recordHashtags } = await import('../src/fan.js');
    it('spots reactions and reviews in several languages', () => {
        expect(isReaction('Harry Potter HBO: FINAL TRAILER Reaction')).toBe(true);
        expect(isReaction('HARRY POTTER DİZİSİ - FİNAL FRAGMAN TEPKİ')).toBe(true);
        expect(isReaction('Analizando las nuevas fotos de la serie')).toBe(true);
        expect(isReaction('Harry Potter and the Philosopher’s Stone | Official Final Trailer')).toBe(false);
    });
    it('counts fan videos once per day and leaves out studio channels', () => {
        const post = (id: string, author: string, text: string) =>
            ({ platform: 'youtube', id, author, text, createdAt: '2026-12-08T10:00:00Z', relevant: true }) as never;
        const s = countYoutube(emptyFan(), [
            post('1', 'Some Fan', 'Final trailer reaction'),
            post('2', 'Another Fan', 'Hogwarts set tour'),
            post('3', 'HBO Max', 'Official trailer'),
        ]);
        expect(s.youtube.days['2026-12-08']).toEqual({ videos: 2, reactions: 1 });
    });
    it('keeps one hashtag reading per day', () => {
        let s = recordHashtags(emptyFan(), { harrypotterhbo: 5 }, '2026-12-08');
        s = recordHashtags(s, { harrypotterhbo: 6 }, '2026-12-08');
        s = recordHashtags(s, { harrypotterhbo: 9 }, '2026-12-09');
        expect(s.hashtags.harrypotterhbo).toEqual([
            { date: '2026-12-08', views: 6 },
            { date: '2026-12-09', views: 9 },
        ]);
    });
});

describe('rising searches', async () => {
    const { isPersonalQuery } = await import('../src/collectors/trends.js');
    it('leaves out questions about the cast’s private lives', () => {
        for (const q of [
            'where is dominic mclaughlin from',
            'dominic mclaughlin where is he from',
            'arabella stanton wiki',
            'arabella stanton wikipedia',
            'arabella stanton wikipédia',
            'arabella stanton âge',
            'arabella stanton bio',
            'arabella stanton eyes',
        ])
            expect(isPersonalQuery(q), q).toBe(true);
        for (const q of [
            'harry potter hbo final trailer',
            'ron weasley',
            'draco malfoy actor new',
            'where was harry potter filmed',
        ])
            expect(isPersonalQuery(q), q).toBe(false);
    });
});

describe('episode times', async () => {
    const { releasedEpisodes } = await import('../src/config.js');
    const out = (t: string) => releasedEpisodes(new Date(t)).map((e) => e.number);
    it('counts an episode as out from the hour it airs', () => {
        expect(out('2026-12-25T07:59:00Z')).toEqual([]);
        expect(out('2026-12-25T08:00:00Z')).toEqual([1, 2]);
        expect(out('2027-01-04T00:30:00Z')).toEqual([1, 2]);
        expect(out('2027-01-04T01:00:00Z')).toEqual([1, 2, 3]);
    });

    it('opens a letter two hours after its episode airs and refreshes ratings for two days', async () => {
        const { freshEpisodes, letterOpensAt } = await import('../src/config.js');
        const fresh = (t: string) => freshEpisodes(new Date(t)).map((e) => e.number);
        expect(new Date(letterOpensAt({ airsAt: '2026-12-25T08:00:00Z' })).toISOString()).toBe(
            '2026-12-25T10:00:00.000Z',
        );
        expect(fresh('2026-12-25T09:59:00Z')).toEqual([]);
        expect(fresh('2026-12-25T10:00:00Z')).toEqual([1, 2]);
        expect(fresh('2026-12-27T07:59:00Z')).toEqual([1, 2]);
        expect(fresh('2026-12-27T08:00:00Z')).toEqual([]);
        expect(fresh('2027-01-04T03:00:00Z')).toEqual([3]);
    });
});

describe('episode details', async () => {
    const { officialTitle, seasonReviewFits } = await import('../src/config.js');
    it('uses the official title and skips IMDb placeholders', () => {
        expect(officialTitle('The Boy Who Lived')).toBe('The Boy Who Lived');
        expect(officialTitle('Episode #1.3')).toBeUndefined();
        expect(officialTitle('Episode 3')).toBeUndefined();
        expect(officialTitle('')).toBeUndefined();
    });
    it('puts a season review in the letters of the episodes out that week', () => {
        const at = (date: string) => [1, 2, 3, 4].filter((n) => seasonReviewFits(date, n));
        expect(at('2026-12-24')).toEqual([]);
        expect(at('2026-12-25')).toEqual([1, 2]);
        expect(at('2027-01-04')).toEqual([3]);
    });
});

describe('wholeSentences', async () => {
    const { wholeSentences } = await import('../src/score.js');
    it('cuts at the end of a sentence', () => {
        expect(wholeSentences('One two. Three four.', 50)).toBe('One two. Three four.');
        expect(wholeSentences('One two. Three four.', 14)).toBe('One two.');
        expect(wholeSentences('One two three', 9)).toBe('One two…');
    });
});

describe('press articles', async () => {
    const { episodesInTitle, newsFitsEpisode } = await import('../src/config.js');
    it('reads episode numbers from headlines', () => {
        expect(episodesInTitle('Harry Potter Review: Episodes 1 & 2 Recap')).toEqual([1, 2]);
        expect(episodesInTitle('‘Harry Potter’ Ep 1-2 review: Hogwarts looks magical')).toEqual([1, 2]);
        expect(episodesInTitle('A deep dive into the Philosopher’s Stone Episode One')).toEqual([1]);
        expect(episodesInTitle('Two perfect episodes of the new Harry Potter')).toEqual([]);
    });
    it('gives a review that names no episode to the episodes that aired last', () => {
        const at = (title: string, publishedAt: string) =>
            [1, 2, 3].filter((n) => newsFitsEpisode({ title, publishedAt }, n));
        expect(at('Harry Potter review – full of magical thrills', '2026-12-25T07:59:00Z')).toEqual([1, 2]);
        expect(at('How to watch the new series', '2026-12-24T20:00:00Z')).toEqual([]);
        expect(at('Harry Potter episode 2 recap', '2026-12-25T09:00:00Z')).toEqual([2]);
        expect(at('Harry Potter review', '2027-01-04T00:30:00Z')).toEqual([3]);
        expect(at('Harry Potter episode 1 recap', '2027-01-06T00:00:00Z')).toEqual([1]);
    });
});

describe('filming places', async () => {
    const { matchPlaces, placeIdOf, reviewBaseline } = await import('../src/collectors/places.js');
    const { CONFIG } = await import('../src/config.js');
    const loc = (over: Partial<Location>): Location => ({
        name: 'Millennium Bridge',
        search: 'Millennium Bridge, London',
        lat: 51.51,
        lng: -0.098,
        area: 'London',
        kind: 'film',
        filmNote: null,
        seriesNote: null,
        source: null,
        episodes: [],
        ...over,
    });
    const london = 'ChIJkYISzKsEdkgRHE5RL_zqXL0';
    const denver = 'ChIJUWIAkcF4bIcRAuxzDUKP2WE';
    const url = (id: string) =>
        `https://www.google.com/maps/search/?api=1&query=Millennium%20Bridge&query_place_id=${id}`;
    const item = (over: Record<string, unknown>) => ({
        title: 'Millennium Bridge',
        placeId: london,
        totalScore: 4.6,
        reviewsCount: 18548,
        url: url(london),
        location: { lat: 51.5, lng: -0.09 },
        reviews: [],
        ...over,
    });

    it('reads a pinned place by its ID and ignores a same-named search result', () => {
        const [snap] = matchPlaces(
            [loc({ placeId: london })],
            [
                item({
                    placeId: denver,
                    reviewsCount: 801,
                    searchString: 'Millennium Bridge, London',
                    url: url(denver),
                }),
                item({ inputPlaceId: london, searchString: `place_id:${london}` }),
            ],
        );
        expect(snap.reviews).toBe(18548);
        expect(snap.placeId).toBe(london);
    });

    it('matches a place without an ID by its search string, and leaves a missing place empty', () => {
        const snaps = matchPlaces(
            [
                loc({ name: 'Malham Cove', search: 'Malham Cove North Yorkshire', lat: null, lng: null }),
                loc({ placeId: london }),
            ],
            [item({ placeId: 'ChIJmalham', reviewsCount: 6859, searchString: 'Malham Cove North Yorkshire' })],
        );
        expect(snaps[0].reviews).toBe(6859);
        expect(snaps[0].lat).toBe(51.5);
        expect(snaps[1].reviews).toBeNull();
        expect(snaps[1].mapsUrl).toBeNull();
        expect(snaps[1].placeId).toBe(london);
        expect(snaps[0].placeId).toBe('ChIJmalham');
    });

    it('keeps only reviews that mention Harry Potter but counts all that were read', () => {
        const [snap] = matchPlaces(
            [loc({ placeId: london })],
            [
                item({
                    inputPlaceId: london,
                    reviews: [
                        {
                            text: 'The bridge the Death Eaters destroy in Harry Potter, lovely walk',
                            stars: 5,
                            publishedAtDate: '2026-12-20T10:00:00Z',
                        },
                        {
                            text: 'Nice view of St Paul’s from the middle of the bridge',
                            stars: 4,
                            publishedAtDate: '2026-12-19T10:00:00Z',
                        },
                    ],
                }),
            ],
        );
        expect(snap.reviewsChecked).toBe(2);
        expect(snap.recentReviews).toHaveLength(1);
        expect(snap.seriesMentions).toBe(1);
    });

    it('reads the place ID of an old snapshot from its Maps link', () => {
        expect(placeIdOf({ mapsUrl: url(london) })).toBe(london);
        expect(placeIdOf({ placeId: denver, mapsUrl: url(london) })).toBe(denver);
        expect(placeIdOf({ mapsUrl: null })).toBeNull();
    });

    it('counts review growth only from snapshots of the same Google Maps place', () => {
        const snap = (id: string | null, reviews: number | null) => ({
            ...matchPlaces([loc({})], [])[0],
            reviews,
            mapsUrl: id ? url(id) : null,
        });
        const log = [
            { date: '2026-12-03', places: [snap(denver, 801)] },
            { date: '2026-12-07', places: [snap(london, 18483)] },
            { date: '2026-12-21', places: [snap(london, 18548)] },
        ];
        expect(reviewBaseline(log, { ...snap(null, 18560), placeId: london })).toEqual({
            firstTracked: '2026-12-07',
            reviewsAtStart: 18483,
        });
        // A place Google no longer matches has no ID: fall back to the first count under its name.
        expect(reviewBaseline(log, snap(null, null))).toEqual({ firstTracked: '2026-12-03', reviewsAtStart: 801 });
        // A place seen for the first time today has no earlier snapshot of itself.
        expect(reviewBaseline(log, { ...snap(null, 5), placeId: 'ChIJnew' })).toEqual({
            firstTracked: null,
            reviewsAtStart: null,
        });
    });

    it('gives every listed place its own valid place ID', () => {
        const ids = CONFIG.locations.map((l) => l.placeId);
        for (const id of ids) expect(id).toMatch(/^(ChIJ|GhIJ)[\w-]{23}$/);
        expect(new Set(ids).size).toBe(ids.length);
        expect(new Set(CONFIG.locations.map((l) => l.name)).size).toBe(CONFIG.locations.length);
    });
});
