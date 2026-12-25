# Wizardwatch

Wizardwatch tracks how each episode of HBO's *Harry Potter and the Philosopher's Stone* series (premiere 25 December 2026) lands with the public. One orchestrator Actor on Apify collects Google search interest, posts from seven social networks, IMDb and Rotten Tomatoes ratings and reviews, and review articles from Google News. An LLM reads up to 150 posts per network per update, and the review articles. The results go to a key-value store that the website in [`site/`](site/) reads.

This is an unofficial, independent data project. It is not affiliated with or endorsed by Warner Bros., HBO, J.K. Rowling or the rights holders.

## What it does

| Step | Actor | What it collects |
|---|---|---|
| Search interest | [apify/google-trends-scraper](https://apify.com/apify/google-trends-scraper) | Daily interest, rising queries with their growth, top countries, Google Shopping searches for the books |
| Facebook | [apify/facebook-search-scraper](https://apify.com/apify/facebook-search-scraper) | Posts from Facebook's own search for the series' keywords, every two hours (every update in an episode window) |
| Facebook pages | [apify/facebook-posts-scraper](https://apify.com/apify/facebook-posts-scraper) | HBO's and HBO Max's own posts about the series, every few hours |
| Facebook comments | [apify/facebook-comments-scraper](https://apify.com/apify/facebook-comments-scraper) | Fans' comments under those posts |
| Instagram | [apify/instagram-hashtag-scraper](https://apify.com/apify/instagram-hashtag-scraper) | Posts under the series' hashtags |
| TikTok | [clockworks/tiktok-scraper](https://apify.com/clockworks/tiktok-scraper) | Videos under the series' hashtags, and each hashtag's total views (read from the same run, no extra cost) |
| X | [apidojo/x-api](https://apify.com/apidojo/x-api) (server Actor, HTTP) | Newest tweets matching the keywords, page by page back to the last update |
| YouTube | [streamers/youtube-scraper](https://apify.com/streamers/youtube-scraper) | Videos uploaded today. New fan videos (studio channels left out) are counted per day and per episode; titles mark reactions and reviews |
| Threads | [lergassy/threads-scraper](https://apify.com/lergassy/threads-scraper) (server Actor, HTTP) | The "recent" search page for each keyword |
| Reddit | [apify/reddit-scraper](https://apify.com/apify/reddit-scraper) | New posts in r/HarryPotteronHBO, and posts about HBO in r/harrypotter |
| IMDb | [logiover/imdb-scraper](https://apify.com/logiover/imdb-scraper) | Rating and votes for every episode, user reviews for released episodes |
| Rotten Tomatoes | [omkar-cloud/rotten-tomatoes-movie-scraper](https://apify.com/omkar-cloud/rotten-tomatoes-movie-scraper) | Tomatometer, critic quotes per episode, audience reviews for the season |
| News | [lhotanova/google-news-scraper](https://apify.com/lhotanova/google-news-scraper) | Review articles: headline, publisher, date and the publisher's URL |
| Article text | [apify/website-content-crawler](https://apify.com/apify/website-content-crawler) | The text of articles not summarised yet: plain HTTP first, a browser for pages that come back empty |
| Filming locations | [compass/crawler-google-places](https://apify.com/compass/crawler-google-places) | Rating, review count and newest reviews of every tracked place, Mondays only |
| LLM | [apify/openrouter](https://apify.com/apify/openrouter) (Standby, HTTP) | Post scoring, article summaries, storylines |

All sources run in parallel. A source that fails is logged and skipped; the rest of the run carries on. Server Actors are always on and answer an HTTP request in seconds, with no run to start, so X and Threads add almost no time to an update. TikTok's server Actor only looks up a known video, so TikTok hashtags stay a normal run.

Before a post is stored it must pass a keyword check: it names Harry Potter or Hogwarts together with a sign it is about the series (HBO, episode, trailer, cast, in several languages), or it names one of the series' actors. Search feeds return loose matches otherwise, such as dating posts that mention liking Harry Potter. The LLM's `relevant` flag filters again.

## Filming locations

The series does not use the films' locations. [`config/series.json`](config/series.json) lists the film locations and fan spots, plus the series locations reported by ScreenRant and Condé Nast Traveller before the premiere, each with what was filmed there and its source.

Every Monday the run searches Google News for articles about the series' filming locations (and, once an episode is out, about that episode's locations), reads them and asks the LLM for real places named as series locations. New places are stored in `series-locations` and tracked from then on. Places in `config/series.json` carry a Google Maps `placeId` and are read by it, because a search by name can land on a place of the same name in another country; places found in the news are searched by name until they get an ID. Review growth is counted only within one Google Maps place: if a place's match changes, its count starts again. A found place that repeats a tracked one goes in `mergedLocations`. For every place, Google Maps gives the rating, review count and newest reviews; the LLM summarises what visitors say and counts how many reviews mention Harry Potter.

## How posts are scored

Each new post goes to the LLM (default `anthropic/claude-haiku-5.5`, called from inside the Actor run: `apify/openrouter` refuses calls from outside a run on free-plan accounts) in batches of 25. For every post it returns:

- `relevant`: whether the post is about the HBO series and not only the films, books or parks.
- `sentiment`: the writer's feeling about the series, from -1 to 1.
- `topic`: one of `casting`, `faithfulness`, `visuals`, `story`, `characters`, `release`, `rowling`, `films`, `merch`, `other`.
- `characters`: each character the writer has an opinion about, with `like`, `dislike` or `neutral`. Actor names map to their characters.
- `episode`: the episode the post reacts to, when it clearly reacts to one.

Up to `maxScoredPerPlatform` posts per network are scored per run: the most-engaged third, then an even spread of the rest. Unscored posts still count for volume.

**House Cup.** A house earns one point for every scored post that likes one of its characters. Dislikes are counted and shown but not subtracted.

**The wall.** Each network's most-engaged posts of the week, with the author's avatar and the post's photo or video cover where the network gives one. Photo links from Instagram, Facebook and TikTok expire after some days; the page drops a broken image and keeps the text.

**Storylines.** Once a day the LLM reads the 50 most-engaged relevant posts of the week and names up to four storylines, each linked to the posts it rests on.

**Press.** Each review article is summarised in two sentences with a verdict (`positive`, `mixed`, `negative`). The summaries of an episode's articles are then condensed into one digest.

## Modes and schedules

- **social**: new posts from the seven networks since the last update, scored and added to the page. Schedule it **every 15 minutes** (`*/15 * * * *`). Outside episode windows a run exits at once unless the last update was an hour ago, so the page updates hourly. From each episode's `airsAt` in [`config/series.json`](config/series.json), for 12 hours (36 for the Christmas premiere), every run collects. A run with **Run social update now** set ignores the cadence. Outside episode windows the slower feeds update less often, because they return the same posts for hours: YouTube every 6 hours, Instagram and TikTok every 2, Facebook comments every 3. 
- **daily**: search interest, ratings, reviews, news and (on Mondays, and two days after each episode) new filming locations and places for the UTC day that just ended, then rebuilds the page data. Schedule it at 06:05 UTC. It collects social posts too only when no social update ran in the last three hours, as a fallback.
- **rebuild**: no scraping and no LLM calls. Rebuilds the page data from what is stored.

Runs share one store, so each takes a lock. A social update that finds the store busy exits and the next one picks up from where the last finished; the daily run waits up to 15 minutes.

### Episode letters

Each letter opens two hours after its episode airs (`letters.opensAfterHours` in [`config/series.json`](config/series.json)). For the first two days after an episode (`letters.freshHours`), social updates also refresh its IMDb and Rotten Tomatoes ratings and reviews and its Google News articles every 3 hours (`letters.ratingsEveryHours`; ratings every hour until IMDb publishes a score); after that the daily run keeps them current. It collects posts from the episode's `airsAt` until the next episode's `airsAt` (two weeks after the finale): posts the LLM ties to the episode, plus untagged posts about the series made in that window. On the Christmas double bill, untagged posts go to episode 1 and only posts tied to episode 2 go to episode 2, so nothing is counted twice. When the window closes the letter's posts, storylines and House Cup are frozen. Ratings, reviews and news keep updating for four weeks after release. If HBO moves an air date, update `releaseDate` and `airsAt` in `config/series.json`.

Storylines cost an LLM call each, so they refresh in the daily run and every six hours from social updates, every hour during an episode window. The page checks for new data every five minutes, every two during an episode window.

## Episode schedule

Episodes 1 and 2 air on 25 December 2026 at 8am GMT / 3am ET ([HBO Max](https://help.hbomax.com/cw/Answer/Detail/000002823)). Episodes 3 to 8 follow weekly on Sundays at 8pm ET (Mondays 01:00 GMT), from 3 January to 7 February 2027. Episode letters on the page open the day after release. The daily run keeps collecting an episode's ratings, reviews and articles for four weeks after it airs.

## Output

The named key-value store (default `hp-episode-pulse`) holds:

- `dashboard`: everything the website shows, rebuilt on every run.
- `history`: per UTC day and network, post volume, scored and relevant counts, engagement, sentiment sums, topic counts, character attitudes, and the same split by episode.
- `episode-<n>`: an episode's daily rating snapshots (IMDb and Rotten Tomatoes), reviews, articles with summaries, and the press digest.
- `fan`: a daily reading of each TikTok hashtag's total views, and new fan videos on YouTube per day and per episode.
- `places`: weekly snapshots of every place (rating, review count, newest reviews, summary).
- `series-locations`: series filming locations found in the news.
- `recent-posts`, `seen-posts`, `trends`, `series-news`: working data for the next run.

Every scored post also goes to the named dataset `hp-episode-pulse-posts` and to the run's own dataset.

## Cost control

Set **Max total charge (USD)** on each schedule. A daily run splits it evenly across six steps (trends, social, episodes, news, places, LLM); a social update splits it across two (social, LLM), plus episodes and news when it also refreshes ratings or press articles for a fresh episode. Each child run gets its share as `maxTotalChargeUsd`, server Actor requests are counted at their list price, and the LLM step stops once its estimated spend reaches its share.

## The website

[`site/index.html`](site/index.html) is a single static page with no build step. It reads the page data from the URL in its `data-url` meta tag, or from `?data=<url>` when it runs on localhost. The production store is private. The live page reads its `dashboard` record through a signed link, which opens that one record and nothing else in the store (in Apify Console: the link icon next to the record). For local test data, open it with `?data=data/dashboard.json`. Point it at the `dashboard` record of the key-value store, for example `https://api.apify.com/v2/key-value-stores/<store-id>/records/dashboard`.

The map of Britain uses Natural Earth outlines from [world-atlas](https://github.com/topojson/world-atlas), prepared once with [`tools/build_map.py`](tools/build_map.py).

## Run it yourself

```bash
npm install
apify run --purge          # uses storage/key_value_stores/default/INPUT.json
apify push                 # deploy to your Apify account
```

The account must be able to use `apify/openrouter`. If scoring fails, posts are still counted for volume but carry no sentiment.

## Deploying

The Actor on Apify builds from this repository (source type Git repository, branch `main`). [`.github/workflows/deploy.yaml`](.github/workflows/deploy.yaml) starts a new build after every push to `main` once two repository secrets exist: `APIFY_TOKEN` and `APIFY_ACTOR_ID`. Without them it skips.

The site in [`site/`](site/) deploys to Vercel with `site` as the root directory and no build command. Two small functions in [`site/api/`](site/api/) sit in front of the static files:

- `/` goes through `api/page.js`, which puts the latest dashboard data into the HTML. The page shows numbers on the first paint, and link previews and crawlers read real figures. The CDN keeps each copy for 5 minutes.
- `/api/dashboard` serves the same JSON from the site's own domain, so ad blockers that stop calls to `api.apify.com` don't empty the page. The page polls it for updates and falls back to the Apify API if it fails.

The Actor also writes a short `summary` record to the same store, small enough for an AI agent to read through the Apify MCP server (it returns records up to 256 KB inline; the full dashboard is larger).

To run it locally the way Vercel does, serve `site/` and send `/` and `/api/dashboard` to those two handlers (each exports `(req, res)`).

## After the campaign

Delete the collected posts and data when the campaign ends. In this order:

1. Disable the schedules of the orchestrator Actor in Apify Console.
2. Delete the named key-value store `hp-episode-pulse` (posts, history, dashboard, summary) and the named dataset `hp-episode-pulse-posts`.
3. Delete the runs' own datasets (each run pushes its scored posts there), or let them expire with the account's data retention.
4. Take the website down in Vercel, or point it at a final page without posts.

## License

[MIT](LICENSE)
