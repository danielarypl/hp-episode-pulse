/**
 * Requests and spend per Actor, so the page can show what the tracker costs to run.
 * A batch Actor counts one request per Run; a server Actor one per HTTP request; OpenRouter one per LLM call.
 * Each Run adds its own tally to a running total in the store (see main.ts).
 */
export interface ActorUsage {
    requests: number;
    usd: number;
}

export interface UsageRecord {
    since: string;
    updatedAt: string;
    actors: Record<string, ActorUsage>;
}

const RUN_USAGE: Record<string, ActorUsage> = {};

export function track(actor: string, requests: number, usd: number) {
    RUN_USAGE[actor] ??= { requests: 0, usd: 0 };
    const u = RUN_USAGE[actor];
    u.requests += requests;
    u.usd += usd;
}

/** Add this Run's tally to the stored total. */
export function mergeUsage(prev: UsageRecord | null, now: Date): UsageRecord {
    const actors: Record<string, ActorUsage> = { ...(prev?.actors ?? {}) };
    for (const [actor, u] of Object.entries(RUN_USAGE)) {
        const a = actors[actor] ?? { requests: 0, usd: 0 };
        actors[actor] = { requests: a.requests + u.requests, usd: Number((a.usd + u.usd).toFixed(4)) };
    }
    return { since: prev?.since ?? now.toISOString(), updatedAt: now.toISOString(), actors };
}
