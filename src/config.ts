import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { SeriesConfig } from './types.js';

// config/series.json sits next to src/ (and dist/ in the image), so resolve it from this file.
const path = fileURLToPath(new URL('../config/series.json', import.meta.url));

export const CONFIG: SeriesConfig = JSON.parse(readFileSync(path, 'utf8'));

/** Episodes already on air at `at`. Goes by the hour, not the date: the premiere airs at 08:00 UTC. */
export function releasedEpisodes(at: Date) {
    return CONFIG.episodes.filter((e) => Date.parse(e.airsAt) <= at.getTime());
}

/** When an episode's letter opens: a couple of hours after it airs, when the first viewers have finished it. */
export function letterOpensAt(e: { airsAt: string }) {
    return Date.parse(e.airsAt) + CONFIG.letters.opensAfterHours * 3600_000;
}

/** Until when an episode's ratings refresh every few hours instead of once a day. */
export function freshUntil(e: { airsAt: string }) {
    return Date.parse(e.airsAt) + CONFIG.letters.freshHours * 3600_000;
}

/** Episodes whose letter is open and whose ratings still refresh every few hours at `at`. */
export function freshEpisodes(at: Date) {
    const t = at.getTime();
    return CONFIG.episodes.filter((e) => letterOpensAt(e) <= t && t < freshUntil(e));
}

export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * An episode's letter collects posts from the moment it airs until the next episode airs
 * (two weeks after the finale). After that its posts, storylines and House Cup are frozen.
 * Episodes that air together (the Christmas double bill) share one window.
 */
export function episodeWindow(n: number) {
    const e = CONFIG.episodes.find((x) => x.number === n)!;
    const start = Date.parse(e.airsAt);
    const next = CONFIG.episodes.find((x) => Date.parse(x.airsAt) > start);
    return { start, end: next ? Date.parse(next.airsAt) : start + 14 * 864e5 };
}

/**
 * The letter a post belongs to, or null. A post the LLM tied to an episode counts for it if it was posted inside
 * that episode's window. An untagged post about the series counts for the episode whose window it falls in;
 * on a double bill, for the first episode of the night, so no post is counted twice.
 */
export function episodeFor(p: { episode?: number | null; createdAt: string; relevant?: boolean | null }) {
    const t = Date.parse(p.createdAt);
    if (!Number.isFinite(t)) return null;
    const inside = (n: number) => {
        const w = episodeWindow(n);
        return t >= w.start && t < w.end;
    };
    if (p.episode) return inside(p.episode) ? p.episode : null;
    if (!p.relevant) return null;
    return CONFIG.episodes.find((e) => inside(e.number))?.number ?? null;
}

/** IMDb's title for an episode, or undefined while it is still a placeholder such as "Episode #1.3" or "Episode 3". */
export function officialTitle(title: string) {
    const t = title.trim();
    return t && !/^episode\s*#?\d+(\.\d+)?$/i.test(t) ? t : undefined;
}

/**
 * Whether a review of the whole season, dated by day, belongs in an episode's letter: written from the day it aired
 * until the day the next one aired. Rotten Tomatoes takes audience reviews for seasons only, never for one episode.
 */
export function seasonReviewFits(date: string | null, n: number) {
    if (!date) return false;
    const w = episodeWindow(n);
    const day = date.slice(0, 10);
    return day >= isoDay(new Date(w.start)) && day < isoDay(new Date(w.end));
}

const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];

/** Episode numbers a headline names: "Episode 3", "Episodes 1 & 2", "Ep 1-2", "Episode One". Empty when it names none. */
export function episodesInTitle(title: string) {
    const word = `(?:\\d+|${NUMBER_WORDS.join('|')})\\b`;
    const found = new Set<number>();
    const toNumber = (w: string) => NUMBER_WORDS.indexOf(w.toLowerCase()) + 1 || Number(w);
    for (const m of title.matchAll(
        new RegExp(`\\bep(?:isode)?s?\\.?\\s*(${word})(?:\\s*(?:&|and|-|–|,|to)\\s*(${word}))?`, 'gi'),
    ))
        for (const w of [m[1], m[2]]) if (w) found.add(toNumber(w));
    return [...found];
}

/**
 * Whether a press article belongs in an episode's letter. Most reviews never say "episode 1", so an article that names
 * no episode counts for whichever episodes aired last when it came out (both, on a double bill). Reviews go live at the
 * hour of airing or just before it, hence the hour's grace.
 */
export function newsFitsEpisode(a: { title: string; publishedAt: string }, n: number) {
    const t = Date.parse(a.publishedAt);
    const w = episodeWindow(n);
    if (!Number.isFinite(t) || t < w.start - 3600_000) return false;
    const named = episodesInTitle(a.title);
    return named.length ? named.includes(n) : t < w.end - 3600_000;
}

export function addDays(day: string, n: number) {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return isoDay(d);
}
