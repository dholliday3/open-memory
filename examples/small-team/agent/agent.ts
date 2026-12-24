import { defineAgent } from "eve";
import { type MockModelRequest, mockModel } from "eve/evals";

/**
 * A scripted model, so the example and its evals run without a model provider. It reads commands:
 *
 *   save: <title> | <body> [| company] [| in channels] [| source <uri>]
 *   edit: <note id> | <version> | <new body>
 *   propose: <note id> | company
 *   search: <words>
 *
 * Anything else, it answers with the notes open-memory recalled for this turn. Swap in a real model
 * (for example "anthropic/claude-haiku-5.5") to use the agent for real.
 */
function script(request: MockModelRequest) {
  const last = request.toolResults.at(-1);
  if (last && request.messages.at(-1)?.role === "tool") return `Result: ${JSON.stringify(last.output)}`;
  const text = request.lastUserMessage?.trim() ?? "";
  const [command, rest = ""] = text.split(/:\s*/, 2) as [string, string?];
  const parts = rest.split("|").map((p) => p.trim());
  switch (command.toLowerCase()) {
    case "save": {
      const [title, body, ...flags] = parts;
      const source = flags.find((f) => f.startsWith("source "))?.slice(7);
      return {
        toolCalls: [
          {
            name: "notes__write",
            input: {
              title,
              body,
              ...(flags.includes("company") ? { scope: "company" } : {}),
              ...(flags.includes("in channels") ? { inChannels: true } : {}),
              ...(source ? { sources: [{ uri: source }] } : {}),
            },
          },
        ],
      };
    }
    case "edit":
      return {
        toolCalls: [
          { name: "notes__edit", input: { noteId: parts[0], version: Number(parts[1]), body: parts[2] } },
        ],
      };
    case "propose":
      return { toolCalls: [{ name: "notes__propose", input: { noteId: parts[0], scope: parts[1] } }] };
    case "search":
      return { toolCalls: [{ name: "notes__search", input: { query: rest } }] };
    default: {
      // open-memory sends one recall record each turn; it holds <note> blocks when it found notes.
      const recalled = request.messages.filter((m) => m.text.includes("<note id=")).map((m) => m.text);
      return recalled.length > 0 ? `Recalled:\n${recalled.join("\n")}` : "Nothing recalled.";
    }
  }
}

export default defineAgent({
  model: mockModel({ modelId: "notes-script", provider: "open-memory-example", respond: script }),
});
