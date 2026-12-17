// The page data, served from the site's own domain: ad blockers and privacy tools that stop calls to
// api.apify.com leave it alone, and the CDN keeps a copy so it answers fast.
const { dashboardText } = require('./_shared.js');

module.exports = async (req, res) => {
    const text = await dashboardText();
    if (!text) {
        res.statusCode = 502;
        res.setHeader('Cache-Control', 'no-store');
        res.end('{"error":"data source unavailable"}');
        return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=3600');
    res.end(text);
};
