import { defineEval } from "eve/evals";
import { includes, satisfies } from "eve/evals/expect";

const excludes = (text: string) =>
  satisfies<string>((reply) => !reply.includes(text), `doesn't mention "${text}"`);

const as = (user: "ana" | "bob") => ({ headers: { "x-demo-user": user } });

export default defineEval({
  description:
    "Notes written in a web chat stay with the person who wrote them: a company note asked for there is saved as personal, and nobody else recalls it.",
  async test(t) {
    const ana = await t.session(as("ana"));
    const saved = await ana.send("save: Ana's parking spot | Ana parks in spot 12.", as("ana"));
    t.calledTool("notes__write");
    t.check(saved.reply, includes('"written":true'));

    const shared = await ana.send(
      "save: Support hours | Support runs 8 to 6 Pacific. | company | source https://docs.acme.test/support",
      as("ana"),
    );
    // What was said in a one-to-one chat always counts as a source, so the note can't reach the company.
    t.check(shared.reply, includes('"scope":"personal"'));
    t.check(shared.reply, includes("not company"));

    const bob = await t.session(as("bob"));
    const bobSaved = await bob.send("save: Bob's desk | Bob sits at desk 4.", as("bob"));
    t.check(bobSaved.reply, includes('"written":true'));

    const bobAgain = await t.session(as("bob"));
    const mine = await bobAgain.send("Which desk is mine?", as("bob"));
    t.check(mine.reply, includes("desk 4"));

    const recalled = await bobAgain.send("When is support open? Where does Ana park?", as("bob"));
    t.check(recalled.reply, excludes("Support runs 8 to 6 Pacific."));
    t.check(recalled.reply, excludes("spot 12"));

    const anaAgain = await t.session(as("ana"));
    const own = await anaAgain.send("Where is my parking spot?", as("ana"));
    t.check(own.reply, includes("spot 12"));
    t.check(own.reply, excludes("desk 4"));
  },
});
