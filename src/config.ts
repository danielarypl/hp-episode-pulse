import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { SeriesConfig } from './types.js';

// config/series.json sits next to src/ (and dist/ in the image), so resolve it from this file.
const path = fileURLToPath(new URL('../config/series.json', import.meta.url));

export const CONFIG: SeriesConfig = JSON.parse(readFileSync(path, 'utf8'));

/** Episodes whose release date is on or before `day` (YYYY-MM-DD). */
export function releasedEpisodes(day: string) {
    return CONFIG.episodes.filter((e) => e.releaseDate <= day);
}

export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export function addDays(day: string, n: number) {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return isoDay(d);
}
