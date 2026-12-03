import { log } from 'apify';
import type { ExtendedApifyClient } from 'apify-orchestrator';

/**
 * Cost cap bookkeeping, following the apify-orchestrator-actor-development skill:
 * the caller sets maxTotalChargeUsd on the Run, we split it evenly across STEPS at compile time,
 * pass each step's share to its child Runs and keep a running tally as a backstop.
 */
export const STEPS = ['trends', 'social', 'episodes', 'news', 'places', 'llm'] as const;
export type Step = (typeof STEPS)[number];

const sleep = async (ms: number) =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });

interface LedgerEntry {
    step: Step;
    runId: string;
    counted: number;
}

export class Budget {
    readonly total: number;
    readonly perStep: number;
    private spentTotal = 0;
    private readonly ledger: LedgerEntry[] = [];
    private readonly llmSpent = { usd: 0 };
    /** Spend on server (Standby) Actors, which bill per request and leave no child Run to read the cost from. */
    private readonly directSpent: Partial<Record<Step, number>> = {};

    constructor(
        private readonly client: ExtendedApifyClient,
        total: number,
        readonly steps: readonly Step[] = STEPS,
    ) {
        this.total = total;
        this.perStep = total / steps.length; // Infinity / n = Infinity when uncapped
    }

    static async create(client: ExtendedApifyClient, runId?: string, steps: readonly Step[] = STEPS) {
        let total = Number.POSITIVE_INFINITY;
        if (runId) {
            try {
                const self = await client.run(runId).get();
                const cap = self?.options?.maxTotalChargeUsd;
                if (typeof cap === 'number' && cap > 0) total = cap;
            } catch (err) {
                // Local `apify run` has a synthetic Run ID that the platform does not know.
                log.debug(`Could not read own Run options: ${(err as Error).message}`);
            }
        }
        const b = new Budget(client, total, steps);
        log.info(
            Number.isFinite(total)
                ? `Cost cap $${total.toFixed(2)}, $${b.perStep.toFixed(2)} per step across ${steps.length} steps (${steps.join(', ')})`
                : 'No cost cap set on this Run (maxTotalChargeUsd); child Runs are uncapped',
        );
        return b;
    }

    get spent() {
        const direct = Object.values(this.directSpent).reduce((a, v) => a + (v ?? 0), 0);
        return this.spentTotal + this.llmSpent.usd + direct;
    }

    private stepSpent(step: Step) {
        const runs = this.ledger.filter((e) => e.step === step).reduce((a, e) => a + e.counted, 0);
        return runs + (this.directSpent[step] ?? 0) + (step === 'llm' ? this.llmSpent.usd : 0);
    }

    /** Record a server Actor request's price against its step. */
    addDirectCost(step: Step, usd: number) {
        this.directSpent[step] = (this.directSpent[step] ?? 0) + usd;
    }

    /** Cap for the next child Run of `step`, or undefined when uncapped. Throws once the whole budget is gone. */
    async capFor(step: Step): Promise<number | undefined> {
        await this.reconcile();
        const remaining = this.total - this.spent;
        if (remaining <= 0) throw new Error(`Cost cap of $${this.total} reached before step "${step}"`);
        if (!Number.isFinite(this.perStep)) return undefined;
        const stepLeft = this.perStep - this.stepSpent(step);
        // Apify rejects child caps below $0.50 for some Actors; never go under that, the tally still guards the total.
        return Math.max(0.5, Math.min(stepLeft, remaining));
    }

    /** False once a step has used up its share; collectors use it to skip optional work. */
    async hasRoom(step: Step) {
        await this.reconcile();
        return !Number.isFinite(this.perStep) || this.stepSpent(step) < this.perStep;
    }

    addLlmCost(usd: number) {
        this.llmSpent.usd += usd;
    }

    llmHasRoom() {
        return !Number.isFinite(this.perStep) || this.stepSpent('llm') < this.perStep;
    }

    /** `usageTotalUsd` reads 0 right after a Run ends and then accrues; wait for it to settle. */
    /** Returns the Run's cost as far as it has settled. */
    async record(step: Step, run: { id: string }) {
        const entry: LedgerEntry = { step, runId: run.id, counted: 0 };
        this.ledger.push(entry);
        for (const waitMs of [0, 1000, 2000, 2000, 3000]) {
            if (waitMs) await sleep(waitMs);
            const before = entry.counted;
            await this.reconcile();
            if (entry.counted > 0 && entry.counted === before) break;
        }
        return entry.counted;
    }

    async reconcile() {
        for (const entry of this.ledger) {
            const run = await this.client.run(entry.runId).get();
            const cost = run?.usageTotalUsd ?? 0;
            if (cost > entry.counted) {
                this.spentTotal += cost - entry.counted;
                entry.counted = cost;
            }
        }
    }

    summary() {
        const perStep: Record<string, number> = {};
        for (const s of this.steps) perStep[s] = Number(this.stepSpent(s).toFixed(4));
        return {
            totalUsd: Number(this.spent.toFixed(4)),
            capUsd: Number.isFinite(this.total) ? this.total : null,
            perStep,
        };
    }
}
