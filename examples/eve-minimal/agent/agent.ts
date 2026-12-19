import { defineAgent } from "eve";
import { type MockModelRequest, mockModel } from "eve/evals";

/**
 * A scripted model, so check.mjs needs no model provider:
 *   save: <title> | <body> | <source uri>   writes a note
 *   propose: <note id>                      asks to share it with the company
 * Anything else, it answers with the notes open-memory recalled for the turn.
 */
function script(request: MockModelRequest) {
  const last = request.toolResults.at(-1);
  if (last && request.messages.at(-1)?.role === "tool") return `Result: ${JSON.stringify(last.output)}`;
  const text = request.lastUserMessage?.trim() ?? "";
  const colon = text.indexOf(":");
  const command = colon > 0 ? text.slice(0, colon) : text;
  const rest = colon > 0 ? text.slice(colon + 1) : "";
  const [a, b, c] = rest.split("|").map((p) => p.trim());
  if (command === "save")
    return { toolCalls: [{ name: "notes__write", input: { title: a, body: b, sources: [{ uri: c }] } }] };
  if (command === "propose")
    return { toolCalls: [{ name: "notes__propose", input: { noteId: a, scope: "company" } }] };
  // Recall arrives as user messages before the person's own.
  const recalled = request.messages.slice(0, -1).filter((m) => m.role === "user");
  return `Recalled: ${recalled.map((m) => m.text).join("\n") || "nothing"}`;
}

export default defineAgent({
  model: mockModel({ modelId: "notes-script", provider: "open-memory-example", respond: script }),
});
