import { describe, expect, it } from "vitest";
import { access, departments } from "../../../testing/fixtures/src/access.js";
import { fromRoom, memoryStorage, type Note, openMemory, type WriteResult } from "../src/index.js";
import type { Principal } from "../src/types.js";
import { dm, fakeClock, ids, user } from "./fixtures.js";

const written = (r: WriteResult): Note => {
  if (!r.written) throw new Error("expected a write");
  return r.note;
};
const app: Principal = { id: "notifier", email: "n@open-memory.invalid", kind: "app" };
const sam = user("sam", "servicepro.test"); // sales lead
const riley = user("riley", "servicepro.test"); // sales rep
const ola = user("ola", "servicepro.test"); // company approver

function setup(groupsFn = false) {
  const options = {
    storage: memoryStorage(),
    tier: "team" as const,
    departments,
    grants: access.grants,
    audience: fromRoom({ known: (uri: string) => (uri === "doc:public/pricing" ? ["public"] : undefined) }),
    clock: fakeClock().clock,
    ids,
  };
  if (!groupsFn) return openMemory({ ...options, people: access.people });
  const byEmail = new Map(Object.values(access.people).map((p) => [p.email, p.groups]));
  return openMemory({ ...options, groups: (p) => ["everyone", ...(byEmail.get(p.email) ?? [])] });
}

let n = 0;
async function proposal(
  memory: ReturnType<typeof setup>,
  by: Principal,
  scope: "department:sales" | "company",
) {
  n++;
  const note = written(
    await memory.write({
      principal: by,
      room: dm(by),
      title: n === 1 ? "Pricing" : `Pricing rule ${n}`,
      body: `Rule ${n}: ${n * 5}% off annual.`,
      sources: [{ uri: "doc:public/pricing" }],
    }),
  );
  return memory.propose({ principal: by, noteId: note.id, scope });
}

describe("deciders", () => {
  it("lists who may decide a proposal, leaving out the proposer", async () => {
    const memory = setup();
    const p = await proposal(memory, riley, "department:sales");
    const d = await memory.deciders({ principal: app, proposalId: p.id });
    expect(d?.deciders.map((x) => x.id)).toEqual(["U0000000002"]);
    expect(d?.deciders[0]).toEqual({ id: "U0000000002", email: sam.email, kind: "user" });
    expect(d?.note.title).toMatch(/^Pricing/);

    // A lead's own proposal: nobody else holds the grant.
    const own = await proposal(memory, sam, "department:sales");
    expect((await memory.deciders({ principal: app, proposalId: own.id }))?.deciders).toEqual([]);

    const company = await proposal(memory, riley, "company");
    expect(
      (await memory.deciders({ principal: app, proposalId: company.id }))?.deciders.map((x) => x.email),
    ).toEqual([ola.email]);
  });

  it("returns nothing once decided, and is for an app principal only", async () => {
    const memory = setup();
    const p = await proposal(memory, riley, "department:sales");
    await expect(memory.deciders({ principal: riley, proposalId: p.id })).rejects.toMatchObject({
      code: "not_granted",
    });
    await memory.decide({ principal: sam, proposalId: p.id, decision: "approve" });
    expect(await memory.deciders({ principal: app, proposalId: p.id })).toBeUndefined();
    expect(await memory.deciders({ principal: app, proposalId: "prop-nope" })).toBeUndefined();
  });

  it("lists nobody with a groups function, since it can't enumerate people", async () => {
    const memory = setup(true);
    const p = await proposal(memory, riley, "department:sales");
    expect((await memory.deciders({ principal: app, proposalId: p.id }))?.deciders).toEqual([]);
  });
});
