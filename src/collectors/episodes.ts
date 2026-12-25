import type { ExtendedApifyClient } from 'apify-orchestrator';

import type { Budget } from '../budget.js';
import { CONFIG, officialTitle, seasonReviewFits } from '../config.js';
import { get, num, runActor, str } from '../run.js';
import type { Episode, NewsArticle, Review } from '../types.js';

type Item = Record<string, unknown>;

export interface EpisodeSnapshot {
    number: number;
    title?: string;
    imdb: { rating: number | null; votes: number };
    rt: {
        tomatometer: number | null;
        criticReviews: number;
        popcornmeter: number | null;
        audienceRatings: number;
        seasonTomatometer: number | null;
        seasonCriticReviews: number;
    };
    reviews: Review[];
}

// RT critics give a fresh or rotten verdict, not a score: fresh = 1, rotten = 0.
const CRITIC_SENTIMENT: Record<string, number> = { positive: 1, negative: 0 };

const nullable = (v: unknown) => (v == null || v === '' ? null : num(v));

/** IMDb ratings for every episode (one call), then reviews and RT pages for released episodes only. */
export async function collectEpisodes(
    client: ExtendedApifyClient,
    budget: Budget,
    released: Episode[],
): Promise<{ episodes: EpisodeSnapshot[]; seasonAudience: Review[] }> {
    if (released.length === 0) return { episodes: [], seasonAudience: [] };
    const rtEpisodeUrl = (n: number) => `${CONFIG.series.rottenTomatoesUrl}/e${String(n).padStart(2, '0')}`;

    const [imdbEpisodes, rtPages, ...imdbReviewSets] = await Promise.all([
        runActor<Item>(
            client,
            budget,
            'episodes',
            'logiover/imdb-scraper',
            { mode: 'episodes', titleId: CONFIG.series.imdbId, maxResults: 20 },
            'imdb-episodes',
        ),
        runActor<Item>(
            client,
            budget,
            'episodes',
            'omkar-cloud/rotten-tomatoes-movie-scraper',
            {
                titles: [CONFIG.series.rottenTomatoesUrl, ...released.map((e) => rtEpisodeUrl(e.number))],
                maxTitles: released.length + 1,
            },
            'rt-pages',
        ),
        ...released.map(async (e) =>
            runActor<Item>(
                client,
                budget,
                'episodes',
                'logiover/imdb-scraper',
                { mode: 'reviews', titleId: e.imdbId, maxResults: 25 },
                `imdb-reviews-e${e.number}`,
            ),
        ),
    ]);

    const rtByEpisode = new Map<number, Item>();
    let season: Item | undefined;
    for (const p of rtPages) {
        const n = nullable(p.episode_number);
        if (n == null) season = p;
        else rtByEpisode.set(n, p);
    }

    const criticReviews = (page: Item | undefined) =>
        ((page?.critic_reviews as Item[]) ?? []).map((r): Review => ({
            source: 'rt-critic',
            author: [str(get(r, 'critic.name')), str(get(r, 'publication.name'))].filter(Boolean).join(', '),
            text: str(r.quote),
            rating: CRITIC_SENTIMENT[str(r.sentiment)] ?? null,
            date: str(r.date) || null,
            url: str(r.review_link) || undefined,
        }));
    const seasonAudience = ((season?.audience_reviews as Item[]) ?? [])
        .map((r): Review => ({
            source: 'rt-audience',
            author: str(get(r, 'reviewer.name') ?? get(r, 'user.name') ?? r.name),
            text: str(r.text ?? r.quote ?? r.review),
            rating: nullable(r.rating ?? r.score),
            date: str(r.date ?? r.creation_date) || null,
        }))
        .filter((r) => r.text);
    const seasonReviews = [...criticReviews(season), ...seasonAudience].filter((r) => r.text);

    const episodes = released.map((e, idx): EpisodeSnapshot => {
        const im = imdbEpisodes.find((x) => str(x.id) === e.imdbId);
        const rt = rtByEpisode.get(e.number);
        const imdbReviews = (imdbReviewSets[idx] ?? []).map((r): Review => ({
            source: 'imdb',
            author: str(r.author),
            text: [str(r.summary), str(r.text)].filter(Boolean).join(' — ').slice(0, 1500),
            rating: nullable(r.authorRating),
            date: str(r.submissionDate) || null,
            url: `https://www.imdb.com/review/${str(r.id)}/`,
        }));
        return {
            number: e.number,
            title: officialTitle(str(im?.title)),
            imdb: { rating: nullable(im?.aggregateRating), votes: num(im?.voteCount) },
            rt: {
                tomatometer: nullable(rt?.tomatometer),
                criticReviews: num(get(rt, 'scores.critics.all.review_count')),
                popcornmeter: nullable(rt?.popcornmeter),
                audienceRatings: num(get(rt, 'scores.audience.all.rating_count')),
                seasonTomatometer: nullable(season?.tomatometer),
                seasonCriticReviews: num(get(season, 'scores.critics.all.review_count')),
            },
            reviews: [
                ...criticReviews(rt),
                ...imdbReviews,
                ...seasonReviews.filter((r) => seasonReviewFits(r.date, e.number)),
            ],
        };
    });

    return { episodes, seasonAudience };
}

/**
 * Google News articles (headline, publisher, date and the publisher's own URL). Bodies are read separately with
 * `readArticles`, only for articles not summarised yet. Queries use Google's own syntax and several are joined with OR. Do not quote
 * a whole query: an exact phrase such as "harry potter hbo episode 1 review" matches almost no headline.
 */
export async function collectNews(
    client: ExtendedApifyClient,
    budget: Budget,
    queries: string[],
    since: string,
    runName: string,
    max = 30,
): Promise<NewsArticle[]> {
    const items = await runActor<Item>(
        client,
        budget,
        'news',
        'lhotanova/google-news-scraper',
        {
            query: queries.length > 1 ? queries.map((q) => `(${q})`).join(' OR ') : queries[0],
            language: 'US:en',
            dateFrom: since,
            maxItems: max,
            fetchArticleDetails: true,
            fetchArticlePage: false,
        },
        runName,
    );
    const seen = new Set<string>();
    return items
        .map((a) => ({
            title: str(a.title),
            publisher: str(a.source),
            url: str(a.loadedUrl) || str(a.link),
            publishedAt: str(a.publishedAt),
            body: '',
        }))
        .filter((a) => {
            const key = a.title.toLowerCase();
            if (!a.title || seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

/**
 * Read article pages and fill in `body`. Plain HTTP first (fast and cheap; most news sites render server-side),
 * then a browser pass for pages that came back nearly empty.
 */
export async function readArticles(
    client: ExtendedApifyClient,
    budget: Budget,
    articles: NewsArticle[],
    runName: string,
) {
    const todo = articles.filter(
        (a) => !a.body && !a.summary && /^https?:\/\//.test(a.url) && !a.url.includes('news.google.com'),
    );
    if (todo.length === 0) return;
    const read = async (urls: string[], crawlerType: string, name: string) => {
        const pages = await runActor<Item>(
            client,
            budget,
            'news',
            'apify/website-content-crawler',
            {
                startUrls: urls.map((url) => ({ url })),
                crawlerType,
                maxCrawlDepth: 0,
                maxCrawlPages: urls.length,
                saveMarkdown: false,
                saveHtml: false,
                removeCookieWarnings: true,
            },
            name,
        );
        const byUrl = new Map<string, string>();
        for (const p of pages) {
            const text = str(p.text).slice(0, 8000);
            byUrl.set(str(p.url), text);
            byUrl.set(str(get(p, 'crawl.loadedUrl')), text);
        }
        for (const a of todo) if (!a.body) a.body = byUrl.get(a.url) ?? '';
    };
    await read(
        todo.map((a) => a.url),
        'cheerio',
        `${runName}-http`,
    );
    const thin = todo.filter((a) => a.body.length < 600).slice(0, 15);
    if (thin.length)
        await read(
            thin.map((a) => a.url),
            'playwright:adaptive',
            `${runName}-browser`,
        );
}
