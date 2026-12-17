import type { ExtendedApifyClient } from 'apify-orchestrator';

import type { Budget } from '../budget.js';
import { CONFIG } from '../config.js';
import { num, runActor, str } from '../run.js';

export interface TrendPoint {
    date: string;
    value: number;
}
export interface RisingQuery {
    term: string;
    query: string;
    /** % growth over the period; Google labels anything above +5000% "Breakout". */
    growthPct: number;
    breakout: boolean;
    label: string;
}
export interface TrendsResult {
    pulse: TrendPoint[];
    terms: Record<string, TrendPoint[]>;
    rising: RisingQuery[];
    topCountries: { country: string; value: number }[];
    shopping: { label: string; property: 'shopping' | 'web'; curve: TrendPoint[] }[];
}

// Questions about the actors' private lives and looks, several of them children. Never shown on a public page.
// Word edges are spelled out because \b doesn't count accented letters (âge, età).
const PERSONAL = new RegExp(
    '(?<![\\p{L}\\d])(black|white|race|ethnicity|height|tall|weight|age|how old|old is|born|married|wife|husband|girlfriend|boyfriend|' +
        'dating|parents|religion|gay|net worth|instagram|veneers|teeth|hair|eyes?|eye colou?r|looks|ugly|hot|cute|body|face|skin|accent|years old|' +
        'where (?:is|are|was) .+ from|is he from|is she from|wiki\\S*|bio|biography|real name|family|siblings?|sister|brother|mother|father|school|birthday|' +
        // the same questions in the languages Google Trends surfaces most for this series
        'edad|idade|âge|alter|età|wiek|věk|leeftijd|altura|estatura|taille|größe|novia|novio|namorada|namorado|pareja|copine|freundin|padres|pais|eltern|origin|origine|origen|origem|nationality|nationalité|nacionalidad|ethnie|etnia|herkunft)(?![\\p{L}\\d])',
    'iu',
);

// Lower-cased first and last names of the cast. A query naming two of them is gossip about a pairing.
const CAST = CONFIG.characters.flatMap((c) => (c.actor ? [c.actor.toLowerCase()] : []));

/** True for searches about the actors' private lives or looks, which are never shown. */
export function isPersonalQuery(query: string) {
    const q = query.toLowerCase();
    return PERSONAL.test(q) || CAST.filter((a) => q.includes(a)).length >= 2;
}

const toCurve = (timeline: unknown): TrendPoint[] =>
    (Array.isArray(timeline) ? timeline : [])
        .filter((p) => !p.isPartial)
        .map((p) => ({ date: new Date(num(p.time) * 1000).toISOString().slice(0, 10), value: num(p.value?.[0]) }));

export async function collectTrends(client: ExtendedApifyClient, budget: Budget, range: string): Promise<TrendsResult> {
    const { trends } = CONFIG;
    const q = (s: string) => encodeURIComponent(s);
    const shoppingUrls = trends.shopping.map(
        (s) =>
            `https://trends.google.com/trends/explore?date=${q(range)}&q=${q(s.label)}${s.gprop ? `&gprop=${s.gprop}` : ''}`,
    );
    // Search terms and Explore URLs go in separate runs: given both, the Actor only reads the URLs.
    // Google Trends now and then answers a run with no items; each run gets one more try.
    const withRetry = async (f: () => Promise<Record<string, unknown>[]>) => {
        const first = await f();
        return first.length ? first : f();
    };
    const [termItems, shopItems] = await Promise.all([
        withRetry(async () =>
            runActor<Record<string, unknown>>(
                client,
                budget,
                'trends',
                'apify/google-trends-scraper',
                {
                    searchTerms: trends.terms,
                    customTimeRange: range.startsWith('20') ? range : undefined,
                    timeRange: range.startsWith('20') ? undefined : range,
                    maxItems: trends.terms.length,
                },
                'trends-terms',
            ),
        ),
        withRetry(async () =>
            runActor<Record<string, unknown>>(
                client,
                budget,
                'trends',
                'apify/google-trends-scraper',
                { startUrls: shoppingUrls.map((url) => ({ url })), maxItems: shoppingUrls.length },
                'trends-shopping',
            ),
        ),
    ]);
    const items = [...termItems, ...shopItems];

    const terms: Record<string, TrendPoint[]> = {};
    const rising: RisingQuery[] = [];
    let topCountries: TrendsResult['topCountries'] = [];
    const shopping: TrendsResult['shopping'] = [];
    for (const it of items) {
        const input = str(it.inputUrlOrTerm);
        const curve = toCurve(it.interestOverTime_timelineData);
        const shopIdx = shoppingUrls.indexOf(input);
        if (shopIdx >= 0) {
            const s = trends.shopping[shopIdx];
            shopping.push({ label: s.label, property: s.gprop === 'froogle' ? 'shopping' : 'web', curve });
            continue;
        }
        const term = str(it.searchTerm) || input;
        terms[term] = curve;
        for (const r of (it.relatedQueries_rising as Record<string, unknown>[]) ?? []) {
            const query = str(r.query);
            if (isPersonalQuery(query)) continue;
            const label = str(r.formattedValue);
            rising.push({ term, query, growthPct: num(r.value), breakout: label === 'Breakout', label });
        }
        if (term === trends.pulseTerm) {
            topCountries = ((it.interestBy as Record<string, unknown>[]) ?? [])
                .filter((g) => Array.isArray(g.hasData) && g.hasData[0])
                .map((g) => ({ country: str(g.geoName), value: num((g.value as number[])[0]) }))
                .sort((a, b) => b.value - a.value)
                .slice(0, 10);
        }
    }
    // Same query can rise for several terms; keep its strongest showing.
    const best = new Map<string, RisingQuery>();
    for (const r of rising) if ((best.get(r.query)?.growthPct ?? -1) < r.growthPct) best.set(r.query, r);
    return {
        pulse: terms[trends.pulseTerm] ?? [],
        terms,
        rising: [...best.values()].sort((a, b) => b.growthPct - a.growthPct).slice(0, 15),
        topCountries,
        shopping,
    };
}
