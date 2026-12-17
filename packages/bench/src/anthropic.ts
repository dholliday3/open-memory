import Anthropic from "@anthropic-ai/sdk";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages/messages";
import { type Model, type Prices, pricesFor } from "./model.js";

export interface AnthropicOptions {
  /** An API model id, such as `claude-haiku-5-5`. */
  id: string;
  /** Default: the list prices for `id`. */
  prices?: Prices;
  /** Default: a client that finds credentials the SDK's usual way (`ANTHROPIC_API_KEY`, or `ant auth login`). */
  client?: Pick<Anthropic, "messages">;
  /** Output tokens allowed for thinking on models that can't turn it off. Default 4000. */
  thinkingTokens?: number;
}

type Shape = Pick<MessageCreateParamsNonStreaming, "thinking" | "output_config">;

/**
 * How each model is asked to answer straight away, as the benchmarks' own setups did (they used models
 * without thinking). Haiku 5.5 turns thinking off; Sonnet 5.5 can only turn it down to between tool
 * calls, which with no tools is none; other current models always think, so they run at low effort with
 * room for it.
 */
function shape(id: string): { request: Shape; thinks: boolean } {
  if (id.startsWith("claude-haiku-5-5"))
    return { request: { thinking: { type: "disabled" } }, thinks: false };
  if (id.startsWith("claude-sonnet-5-5"))
    return { request: { thinking: { type: "between_tools" } }, thinks: false };
  return { request: { output_config: { effort: "low" } }, thinks: true };
}

/** A Claude model through the official SDK, without sampling parameters (current models refuse them). */
export function anthropicModel(options: AnthropicOptions): Model {
  const prices = options.prices ?? pricesFor(options.id);
  const client = options.client ?? new Anthropic();
  const { request: extra, thinks } = shape(options.id);
  const thinking = thinks ? (options.thinkingTokens ?? 4000) : 0;
  return {
    id: options.id,
    ...(prices ? { prices } : {}),
    ...(thinking ? { extraOutputTokens: thinking } : {}),
    complete: async (request) => {
      const response = await client.messages.create({
        model: options.id,
        max_tokens: request.maxTokens + thinking,
        ...(request.system ? { system: request.system } : {}),
        messages: [{ role: "user", content: request.prompt }],
        ...extra,
      });
      let text = "";
      for (const block of response.content) if (block.type === "text") text += block.text;
      const usage = response.usage;
      return {
        text,
        inputTokens:
          usage.input_tokens +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
        ...(response.stop_reason ? { stopReason: response.stop_reason } : {}),
      };
    },
  };
}
