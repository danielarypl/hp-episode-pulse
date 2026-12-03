import { log } from 'apify';

import type { Budget } from './budget.js';
import { track } from './usage.js';

// apify/openrouter is a Standby Actor: call its HTTP endpoint, never `.call()` it.
const ENDPOINT = 'https://openrouter.apify.actor/api/v1/chat/completions';

// Rough price of the default model per 1M tokens, used only to keep the LLM step inside its budget share.
const PRICE_IN = 0.1;
const PRICE_OUT = 0.5;

export interface ChatMessage {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

export async function chatJson<T>(
    budget: Budget,
    messages: ChatMessage[],
    { model = 'anthropic/claude-haiku-5.5', retries = 2 }: { model?: string; retries?: number } = {},
): Promise<T | null> {
    if (!budget.llmHasRoom()) {
        log.warning('LLM step reached its budget share; skipping call');
        return null;
    }
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const res = await fetch(ENDPOINT, {
                method: 'POST',
                headers: { 'content-type': 'application/json', Authorization: `Bearer ${process.env.APIFY_TOKEN}` },
                body: JSON.stringify({ model, messages, response_format: { type: 'json_object' }, temperature: 0 }),
            });
            if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 300)}`);
            const json = (await res.json()) as {
                choices: { message: { content: string } }[];
                usage?: { prompt_tokens: number; completion_tokens: number; cost?: number };
            };
            const u = json.usage;
            const cost = u ? (u.cost ?? (u.prompt_tokens * PRICE_IN + u.completion_tokens * PRICE_OUT) / 1e6) : 0;
            budget.addLlmCost(cost);
            track('apify/openrouter', 1, cost);
            const content = json.choices[0]?.message?.content ?? '';
            const parsed = parseJson<T>(content);
            if (!parsed) log.warning(`LLM answer was not valid JSON: ${content.slice(0, 200)}`);
            return parsed;
        } catch (err) {
            log.warning(`LLM call failed (attempt ${attempt + 1}): ${(err as Error).message}`);
            await new Promise<void>((resolve) => {
                setTimeout(resolve, 1500 * (attempt + 1));
            });
        }
    }
    return null;
}

/** Models sometimes wrap JSON in a code fence; take the outermost object. */
export function parseJson<T>(text: string): T | null {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        return JSON.parse(text.slice(start, end + 1)) as T;
    } catch {
        return null;
    }
}
