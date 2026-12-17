/**
 * Model calls for benchmark runs. A run names one answering model and one judge; both go through a
 * `Budget` that stops the run cleanly before it would pass its dollar cap.
 */

export interface Completion {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** Why the reply ended, when the provider says: `refusal` and `max_tokens` are worth counting. */
  stopReason?: string;
}

export interface CompleteRequest {
  system?: string;
  prompt: string;
  /** Most tokens the reply may use. */
  maxTokens: number;
  /**
   * Not sent to the model. Only the reply cache reads it, as part of a call's key, so passes that make the
   * same call (one per seed) each get their own reply instead of the first pass's.
   */
  cacheTag?: string;
}

export interface Model {
  /** The id the report names, such as `anthropic/claude-haiku-5.5`. */
  id: string;
  /** Dollars per million tokens, used for the cap and the report. Undefined: the run can't be capped. */
  prices?: Prices;
  /**
   * Output tokens a call may use beyond its `maxTokens`, such as thinking the model can't turn off. The
   * budget counts them in each call's worst case.
   */
  extraOutputTokens?: number;
  complete(request: CompleteRequest): Promise<Completion>;
}

export interface Prices {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Dearer rates for prompts over a size, such as Haiku 5.5 above 100K input tokens. */
  above?: { inputTokens: number; inputPerMTok: number; outputPerMTok: number };
}

/**
 * List prices in dollars per million tokens, from Anthropic's price list as of 2026-11-03. A run records
 * the prices it used; `--price-in` and `--price-out` override them.
 */
export const PRICES: Record<string, Prices> = {
  "claude-haiku-5-5": {
    inputPerMTok: 0.1,
    outputPerMTok: 0.5,
    above: { inputTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5 },
  },
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20 },
};

/** The list prices for a model id, in the API's form (`claude-haiku-5-5`) or the gateway's (`anthropic/claude-haiku-5.5`). */
export function pricesFor(id: string): Prices | undefined {
  const bare = id.replace(/^anthropic\//, "").replace(/(\d+)\.(\d+)$/, "$1-$2");
  return PRICES[bare];
}

export class BudgetExceeded extends Error {
  constructor(
    readonly spentUsd: number,
    readonly capUsd: number,
  ) {
    super(`Stopped at the $${capUsd} cap ($${spentUsd.toFixed(4)} spent).`);
  }
}

/** Rough tokens for a text, for estimates only: about 4 characters a token. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

/**
 * Tokens a text could take at most, for the cap: 2 characters a token, about twice what English prose
 * takes, so dense text (code, numbers, other scripts) stays inside it too.
 */
export const worstCaseTokens = (text: string) => Math.ceil(text.length / 2);

/**
 * Tracks spend across every model in a run. Before each call it checks that the call's worst case
 * (its input at 2 characters a token, priced at the dearer rates if that count passes their threshold,
 * plus `maxTokens` of output and any thinking allowance), added to what's spent and what calls still
 * running might spend, fits under the cap, so a run never passes it. A real call usually costs well under
 * its worst case, so a run stops a little before the cap, not at it.
 */
export class Budget {
  spentUsd = 0;
  calls = 0;
  inputTokens = 0;
  outputTokens = 0;
  /** A call was refused because it could have passed the cap. */
  stopped = false;
  private reservedUsd = 0;
  constructor(readonly capUsd: number) {
    if (!(capUsd >= 0)) throw new Error("The dollar cap must be 0 or more.");
  }

  wrap(model: Model): Model {
    const prices = model.prices;
    if (!prices) throw new Error(`No prices for ${model.id}, so a capped run can't use it.`);
    return {
      id: model.id,
      prices,
      ...(model.extraOutputTokens ? { extraOutputTokens: model.extraOutputTokens } : {}),
      complete: async (request) => {
        const worst = costOf(
          prices,
          worstCaseTokens((request.system ?? "") + request.prompt),
          request.maxTokens + (model.extraOutputTokens ?? 0),
        );
        // Calls run side by side, so each holds its worst case until it returns.
        if (this.spentUsd + this.reservedUsd + worst > this.capUsd) {
          this.stopped = true;
          throw new BudgetExceeded(this.spentUsd, this.capUsd);
        }
        this.reservedUsd += worst;
        let out: Completion;
        try {
          out = await model.complete(request);
        } finally {
          this.reservedUsd -= worst;
        }
        this.calls++;
        this.inputTokens += out.inputTokens;
        this.outputTokens += out.outputTokens;
        this.spentUsd += costOf(prices, out.inputTokens, out.outputTokens);
        return out;
      },
    };
  }
}

export function costOf(prices: Prices, input: number, output: number): number {
  const rates = prices.above && input > prices.above.inputTokens ? prices.above : prices;
  return (input * rates.inputPerMTok + output * rates.outputPerMTok) / 1_000_000;
}

/**
 * Counts what a run would send without calling anything: every call returns `reply(request)` (an empty
 * string by default) and is charged at its estimated input and full `maxTokens` output, plus any
 * thinking allowance. Used by
 * `--dry-run` to price a run before spending.
 */
export function dryRunModel(
  id: string,
  prices: Prices,
  options: { reply?: (r: CompleteRequest) => string; extraOutputTokens?: number } = {},
): Model {
  const extra = options.extraOutputTokens ?? 0;
  return {
    id,
    prices,
    ...(extra ? { extraOutputTokens: extra } : {}),
    complete: async (request) => ({
      text: options.reply?.(request) ?? "",
      inputTokens: estimateTokens((request.system ?? "") + request.prompt),
      outputTokens: request.maxTokens + extra,
    }),
  };
}

/** A model whose replies a test writes. Tokens are estimated from the text. */
export function scriptedModel(
  id: string,
  reply: (request: CompleteRequest) => string,
  prices: Prices = { inputPerMTok: 0, outputPerMTok: 0 },
): Model {
  return {
    id,
    prices,
    complete: async (request) => {
      const text = reply(request);
      return {
        text,
        inputTokens: estimateTokens((request.system ?? "") + request.prompt),
        outputTokens: estimateTokens(text),
      };
    },
  };
}

export interface GatewayOptions {
  id: string;
  prices: Prices;
  apiKey: string;
  /** An OpenAI-compatible base URL. Default the Vercel AI Gateway. */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Retries on 429 and 5xx, with backoff. Default 4. */
  retries?: number;
}

/**
 * A model behind an OpenAI-compatible chat completions endpoint. It sends no temperature: current Claude
 * models refuse any but the default, so runs vary a little and the report gives several seeds.
 */
export function gatewayModel(options: GatewayOptions): Model {
  const base = (options.baseUrl ?? "https://ai-gateway.vercel.sh/v1").replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const retries = options.retries ?? 4;
  return {
    id: options.id,
    prices: options.prices,
    complete: async (request) => {
      const messages = [
        ...(request.system ? [{ role: "system", content: request.system }] : []),
        { role: "user", content: request.prompt },
      ];
      for (let attempt = 0; ; attempt++) {
        const res = await doFetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
          body: JSON.stringify({ model: options.id, messages, max_tokens: request.maxTokens }),
        });
        if ((res.status === 429 || res.status >= 500) && attempt < retries) {
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
          continue;
        }
        if (!res.ok) throw new Error(`${options.id}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
        const body = (await res.json()) as {
          choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const choice = body.choices?.[0];
        const text = choice?.message?.content ?? "";
        const usage = body.usage;
        // Without usage, charge the worst case so the cap still holds.
        return {
          text,
          inputTokens: usage?.prompt_tokens ?? estimateTokens(JSON.stringify(messages)),
          outputTokens: usage?.completion_tokens ?? request.maxTokens,
          ...(choice?.finish_reason ? { stopReason: choice.finish_reason } : {}),
        };
      }
    },
  };
}

/**
 * Keeps every reply in a JSON Lines file keyed by model and request, so a rerun (to rescore, add a
 * system, or carry on after the cap) only pays for calls it hasn't made. Put it outside the budget, so a
 * cached reply costs nothing.
 */
export async function cachedModel(model: Model, file: string): Promise<Model & { hits: () => number }> {
  const { appendFile, mkdir, readFile } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const seen = new Map<string, Completion>();
  try {
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      try {
        const { key, completion } = JSON.parse(line) as { key: string; completion: Completion };
        seen.set(key, completion);
      } catch {
        // A line cut short by a stopped run: skip it.
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(dirname(file), { recursive: true });
  let hits = 0;
  return {
    id: model.id,
    ...(model.prices ? { prices: model.prices } : {}),
    ...(model.extraOutputTokens ? { extraOutputTokens: model.extraOutputTokens } : {}),
    hits: () => hits,
    complete: async (request) => {
      const key = createHash("sha256")
        .update(JSON.stringify([model.id, request]))
        .digest("hex");
      const hit = seen.get(key);
      if (hit) {
        hits++;
        return hit;
      }
      const completion = await model.complete(request);
      seen.set(key, completion);
      await appendFile(file, `${JSON.stringify({ key, completion })}\n`);
      return completion;
    },
  };
}
