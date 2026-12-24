import { defineEval } from "eve/evals";
import { includes, satisfies } from "eve/evals/expect";

export default defineEval({
  description:
    "A schedule has no person behind it: it reads and writes the company's notes, as the mount allows, and never a person's own.",
  async test(t) {
    const headers = { "x-demo-user": "ana" };
    const ana = await t.session({ headers });
    await ana.send("save: Ana's parking | Ana parks in spot 12.", { headers });

    const run = async (id: string) => {
      const { sessionIds } = await t.target.dispatchSchedule(id);
      return t.target.attach(sessionIds[0] as string).nextTurn();
    };
    const tidy = await run("tidy");
    t.check(tidy.reply, includes('"scope":"company"'));

    const digest = await run("digest");
    t.check(digest.reply, includes("Reviewed the team's notes this week."));
    t.check(
      digest.reply,
      satisfies<string>((reply) => !reply.includes("spot 12"), "doesn't mention Ana's note"),
    );
  },
});
