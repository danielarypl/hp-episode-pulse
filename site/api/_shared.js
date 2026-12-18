// Shared by the two functions below: one cached copy of the page data per warm instance.
const SOURCE = 'https://api.apify.com/v2/key-value-stores/7eBIpeLW9oIPgVEoF/records/dashboard?signature=BjLUFlYzrgLcxrtyq3uf';

// Logged once per cold start, so the function log shows which Node.js patch release Vercel runs.
console.log('Node.js', process.version);

let cache = { at: 0, text: null };

/** The latest dashboard JSON as text, or null if Apify does not answer in time. */
async function dashboardText(maxAgeMs = 60_000) {
    if (cache.text && Date.now() - cache.at < maxAgeMs) return cache.text;
    try {
        const res = await fetch(SOURCE, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        JSON.parse(text); // only keep data that parses
        cache = { at: Date.now(), text };
    } catch (e) {
        console.warn('Dashboard fetch failed:', e.message);
    }
    return cache.text;
}

module.exports = { dashboardText };
