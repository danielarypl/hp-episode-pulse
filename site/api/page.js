// Serves the page with the latest data already inside it. Visitors see numbers on the first paint even if
// scripts load slowly, and link previews and crawlers read real figures instead of an empty shell.
const fs = require('fs');
const path = require('path');
const { dashboardText } = require('./_shared.js');

// Vercel copies index.html next to the function (see includeFiles in vercel.json); look in both likely places.
const TEMPLATE = [path.join(__dirname, '..', 'index.html'), path.join(process.cwd(), 'index.html')]
    .filter((f) => fs.existsSync(f))
    .map((f) => fs.readFileSync(f, 'utf8'))[0];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmt = (n) => new Intl.NumberFormat('en', { notation: n >= 10000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(n);

/** The hero sentence, as the page script writes it, so the HTML already says something true. */
function heroLine(d) {
    const curve = d.pulse?.curve ?? [];
    if (!curve.length) return null;
    const ratio = curve[curve.length - 1].value / (curve.reduce((a, p) => a + p.value, 0) / curve.length);
    const posts = d.social?.week?.posts ?? 0;
    const out = (d.episodes ?? []).filter((e) => e.released).length;
    return out
        ? `${out} of 8 episodes are out. Search interest is <b>${ratio.toFixed(1)}×</b> its three-month average, and <b>${fmt(posts)}</b> posts about the series went up this week.`
        : `Search interest is <b>${ratio.toFixed(1)}×</b> its three-month average.${posts ? ` <b>${fmt(posts)}</b> posts about the series went up this week.` : ''}`;
}

module.exports = async (req, res) => {
    let html = TEMPLATE;
    const text = await dashboardText();
    if (text) {
        // "<" is escaped so no post text can close the script tag.
        html = html.replace('<script id="pulse-data" type="application/json"></script>', () =>
            `<script id="pulse-data" type="application/json">${text.replace(/</g, '\\u003c')}</script>`);
        try {
            const line = heroLine(JSON.parse(text));
            if (line) {
                html = html.replace('<p class="verdict-sub" id="verdict-sub">Reading the signals…</p>', () => `<p class="verdict-sub" id="verdict-sub">${line}</p>`);
                const plain = esc(line.replace(/<[^>]+>/g, ''));
                html = html.replace(/(<meta (?:property="og:description"|name="twitter:description") content=")[^"]*/g, (_, a) => a + plain);
            }
        } catch (e) {
            console.warn('Hero line failed:', e.message);
        }
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // The CDN serves a copy for 5 minutes and refreshes it in the background; the page polls for newer data itself.
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=300, stale-while-revalidate=86400');
    res.end(html);
};
