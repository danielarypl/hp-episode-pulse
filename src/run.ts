import { log } from 'apify';
import type { ExtendedApifyClient } from 'apify-orchestrator';

import type { Budget, Step } from './budget.js';
import { track } from './usage.js';

export interface SubRun {
    actor: string;
    runId: string;
    datasetId: string;
    status: string;
}

/** Every child Run of this orchestrator Run, so the Output tab can link to the raw data. */
export const SUB_RUNS: SubRun[] = [];

/**
 * Call one sub-Actor with its share of the budget and return its items.
 * A failed child Run returns [] and is logged, so one broken source never sinks the whole daily run.
 */
export async function runActor<T = Record<string, unknown>>(
    client: ExtendedApifyClient,
    budget: Budget,
    step: Step,
    actor: string,
    input: Record<string, unknown>,
    runName: string,
): Promise<T[]> {
    let cap: number | undefined;
    try {
        cap = await budget.capFor(step);
    } catch (err) {
        log.warning((err as Error).message);
        return [];
    }
    log.info(`[${step}] ${actor} (${runName})${cap != null ? ` cap $${cap.toFixed(2)}` : ''}`);
    try {
        const run = await client.actor(actor).call(input, {
            runName,
            ...(cap != null ? { maxTotalChargeUsd: cap } : {}),
            waitSecs: 1800,
        });
        track(actor, 1, await budget.record(step, run));
        SUB_RUNS.push({ actor, runId: run.id, datasetId: run.defaultDatasetId, status: run.status });
        if (run.status !== 'SUCCEEDED') {
            log.warning(`[${step}] ${actor} ended as ${run.status} (run ${run.id}); using no data from it`);
            return [];
        }
        const items: T[] = [];
        for await (const item of client.dataset(run.defaultDatasetId).greedyListItems({ chunkSize: 500 }))
            items.push(item as T);
        log.info(`[${step}] ${actor}: ${items.length} items`);
        return items;
    } catch (err) {
        log.warning(`[${step}] ${actor} failed: ${(err as Error).message}`);
        return [];
    }
}

// Small, forgiving accessors for third-party output whose fields we only partly trust.
export const str = (v: unknown) => {
    if (typeof v === 'string') return v;
    return v == null ? '' : String(v);
};
export const num = (v: unknown) => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : 0;
};
export const get = (o: unknown, path: string): unknown =>
    path
        .split('.')
        .reduce<unknown>((a, k) => (a && typeof a === 'object' ? (a as Record<string, unknown>)[k] : undefined), o);
