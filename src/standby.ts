import { log } from 'apify';

/**
 * Server (Standby) Actors are always on and answer HTTP requests in seconds, with no run to start.
 * They live at https://<user>--<name>.apify.actor and take the Apify token as a bearer token.
 */
export function standbyBase(actor: string) {
    return `https://${actor.replace('/', '--')}.apify.actor`;
}

interface StandbyOptions {
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    timeoutMs?: number;
    retries?: number;
}

export async function standby<T>(actor: string, path: string, opts: StandbyOptions = {}): Promise<T> {
    const url = new URL(path, standbyBase(actor));
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const retries = opts.retries ?? 2;
    for (let attempt = 0; ; attempt++) {
        try {
            const res = await fetch(url, {
                method: opts.body === undefined ? 'GET' : 'POST',
                headers: {
                    Authorization: `Bearer ${process.env.APIFY_TOKEN}`,
                    ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
                },
                body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
                signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
            });
            const text = await res.text();
            if (res.ok) return JSON.parse(text) as T;
            // 4xx other than rate limits will not get better on retry.
            if (res.status < 500 && res.status !== 429)
                throw Object.assign(new Error(`${res.status}: ${text.slice(0, 300)}`), { final: true });
            throw new Error(`${res.status}: ${text.slice(0, 300)}`);
        } catch (err) {
            if ((err as { final?: boolean }).final || attempt >= retries) throw err;
            const wait = 1500 * 2 ** attempt;
            log.warning(`Server Actor ${actor}${path} failed (${(err as Error).message}); retrying in ${wait} ms`);
            await new Promise<void>((resolve) => {
                setTimeout(resolve, wait);
            });
        }
    }
}
