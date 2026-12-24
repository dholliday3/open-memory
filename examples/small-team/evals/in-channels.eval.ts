import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

export default defineEval({
  description: "Ana is asked before a personal note of hers may be used in channels, and only then.",
  async test(t) {
    const headers = { "x-demo-user": "ana" };
    const ana = await t.session({ headers });
    const plain = await ana.send("save: Lunch | Ana eats at noon.", { headers });
    t.check(plain.reply, includes('"written":true'));

    await ana.send("save: Explain simply | Explain things simply to me. | in channels", { headers });
    const asked = ana.requireInteraction({ prompt: /^"Explain simply: Explain things simply to me/ });
    const saved = await ana.respond([{ interactionId: asked.interactionId, optionId: "approve" }], {
      headers,
    });
    t.check(saved.reply, includes('"inChannels":true'));
  },
});
