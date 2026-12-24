import { describe, expect, it } from "vitest";
import { access, departments } from "../../../testing/fixtures/src/access.js";
import {
  fromRoom,
  isRefusal,
  memoryStorage,
  type Note,
  type OpenMemoryOptions,
  openMemory,
  type WriteResult,
} from "../src/index.js";
import type { Principal } from "../src/types.js";
import { channel, dm, fakeClock, ids, member, user } from "./fixtures.js";

const written = (r: WriteResult): Note => {
  if (!r.written) throw new Error("expected a write");
  return r.note;
};

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (isRefusal(e)) return e.code;
    if (e instanceof Error && "code" in e) return String((e as { code: string }).code);
    throw e;
  }
  throw new Error("expected a refusal");
}

// Sam leads sales, Riley sells, Casey is in support, Ola runs ops (company approver), Dana is an admin.
const sam = user("sam", "example.com");
const riley = user("riley", "example.com");
const casey = user("casey", "example.com");
const ola = user("ola", "example.com");
const dana = user("dana", "example.com");

/** A team memory whose groups are read from a map that tests can change between requests. */
function teamMemory(extra: Partial<OpenMemoryOptions> = {}) {
  const groups = new Map<string, string[]>(
    Object.values(access.people).map((p) => [p.email, [...p.groups]] as [string, string[]]),
  );
  const known = new Map<string, string[]>([
    ["doc:public/pricing", ["public"]],
    ["doc:sales/playbook", ["group:memory:dept-sales"]],
    ["doc:private/riley-casey", ["user:riley@example.com", "user:casey@example.com"]],
  ]);
  const time = fakeClock();
  const memory = openMemory({
    storage: memoryStorage(),
    tier: "team",
    departments,
    groups: (p: Principal) => {
      const g = groups.get(p.email);
      return g ? ["everyone", ...g] : [];
    },
    grants: access.grants,
    audience: fromRoom({ known: (uri) => known.get(uri) }),
    clock: time.clock,
    ids,
    ...extra,
  });
  return { memory, groups, known, time };
}

async function personalNote(
  memory: ReturnType<typeof teamMemory>["memory"],
  who: Principal,
  title: string,
  sources = [{ uri: "doc:public/pricing" }],
) {
  return written(
    await memory.write({
      principal: who,
      room: dm(who),
      title,
      body: `${title}: details.`,
      scope: "personal",
      sources,
    }),
  );
}

const titles = async (memory: ReturnType<typeof teamMemory>["memory"], who: Principal) =>
  (await memory.recall({ principal: who, room: dm(who), query: "discount pricing" })).notes.map(
    (n) => n.note.title,
  );

describe("team tier: departments", () => {
  it("lets a department note be read by that department's members and nobody else", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Annual pricing discount");
    const proposal = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    const decided = await memory.decide({ principal: sam, proposalId: proposal.id, decision: "approve" });
    expect(decided.note.scope).toBe("department:sales");

    expect(await titles(memory, riley)).toContain("Annual pricing discount");
    expect(await titles(memory, sam)).toContain("Annual pricing discount");
    expect(await titles(memory, casey)).not.toContain("Annual pricing discount");
    expect(await titles(memory, dana)).not.toContain("Annual pricing discount");
    const hits = await memory.search({ principal: casey, room: dm(casey), query: "pricing discount" });
    expect(hits).toHaveLength(0);
  });

  it("finishes an approval that stopped after the note was shared, when it's tried again", async () => {
    const storage = memoryStorage();
    const { memory } = teamMemory({ storage });
    const note = await personalNote(memory, riley, "Annual pricing discount");
    const proposal = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    const approval = {
      principal: sam,
      proposalId: proposal.id,
      decision: "approve" as const,
      noteVersion: proposal.noteVersion,
    };
    const save = storage.updateProposal;
    storage.updateProposal = () => Promise.reject(new Error("connection lost"));
    await expect(memory.decide(approval)).rejects.toThrow("connection lost");
    storage.updateProposal = save;
    expect((await memory.decide(approval)).note.scope).toBe("department:sales");
    expect((await storage.getProposal(proposal.id))?.decision).toBe("approve");
    expect((await memory.log()).filter((e) => e.action === "decide")).toHaveLength(1);
  });

  it("takes access away on the next request after someone leaves the group", async () => {
    const { memory, groups } = teamMemory();
    const note = await personalNote(memory, sam, "Pricing discount rules");
    const p = await memory.propose({ principal: sam, noteId: note.id, scope: "department:sales" });
    await memory.decide({ principal: sam, proposalId: p.id, decision: "approve" });
    expect(await titles(memory, riley)).toContain("Pricing discount rules");

    groups.set("riley@example.com", []);
    expect(await titles(memory, riley)).not.toContain("Pricing discount rules");
    expect(
      await memory.search({ principal: riley, room: dm(riley), query: "pricing discount" }),
    ).toHaveLength(0);
    groups.set("riley@example.com", ["dept-sales"]);
    expect(await titles(memory, riley)).toContain("Pricing discount rules");
  });

  it("sends every shared scope left out of write.directScopes through a proposal, whatever the grants", async () => {
    const shared = {
      room: channel("C-general", "public"),
      body: "Ten percent.",
      sources: [{ uri: "doc:public/pricing" }],
    };
    const sales = { ...shared, principal: sam, title: "Sales discount", scope: "department:sales" as const };
    const company = { ...shared, principal: ola, title: "Company discount", scope: "company" as const };

    const open = teamMemory().memory;
    expect(written(await open.write(sales)).scope).toBe("department:sales");
    expect(written(await open.write(company)).scope).toBe("company");

    const some = teamMemory({ write: { directScopes: ["department"] } }).memory;
    expect(written(await some.write(sales)).scope).toBe("department:sales");
    expect(await refusal(some.write(company))).toBe("not_granted");
    const own = await personalNote(some, ola, "Company discount");
    expect((await some.propose({ principal: ola, noteId: own.id, scope: "company" })).targetScope).toBe(
      "company",
    );

    // The small tier's preset lets everyone write and edit company notes; the gate still comes first.
    const none = openMemory({
      storage: memoryStorage(),
      groups: () => ["everyone"],
      audience: fromRoom({ known: () => ["public"] }),
      write: { directScopes: ["personal"] },
    });
    expect(await refusal(none.write(company))).toBe("not_granted");
  });

  it("lets an agent withdraw a proposal only for the person it was made for", async () => {
    const { memory } = teamMemory();
    const agentFor = (p: Principal): Principal => ({ id: "triage-bot", email: p.email, kind: "agent" });
    const note = await personalNote(memory, riley, "Annual pricing discount");
    const proposal = await memory.propose({
      principal: agentFor(riley),
      noteId: note.id,
      scope: "department:sales",
    });
    const withdraw = { proposalId: proposal.id, decision: "reject" as const };
    expect(await refusal(memory.decide({ ...withdraw, principal: agentFor(casey) }))).toBe("not_granted");
    expect((await memory.proposals({ principal: agentFor(casey) })).mine).toEqual([]);
    expect((await memory.decide({ ...withdraw, principal: agentFor(riley) })).proposal.decision).toBe(
      "reject",
    );
  });

  it("refuses a direct department write and suggests proposing it", async () => {
    const { memory } = teamMemory();
    let message = "";
    try {
      await memory.write({
        principal: riley,
        room: channel("C-general", "public"),
        title: "Quota",
        body: "Quota is 10.",
        scope: "department:sales",
        sources: [{ uri: "doc:public/pricing" }],
      });
    } catch (e) {
      message = (e as Error).message;
      expect(isRefusal(e) && e.code).toBe("not_granted");
    }
    expect(message).toContain("propose");
    // From a DM the note can't be read by the department anyway, so it's kept personal and says so.
    const r = await memory.write({
      principal: riley,
      room: dm(riley),
      title: "Quota in DM",
      body: "Quota is 10.",
      scope: "department:sales",
      sources: [{ uri: "doc:public/pricing" }],
    });
    expect(r.written && r.narrowedFrom).toBe("department:sales");
  });
});

describe("team tier: proposals", () => {
  it("needs a holder of the approve grant; anyone else gets not_granted", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Discount for nonprofits");
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    expect(await refusal(memory.decide({ principal: casey, proposalId: p.id, decision: "approve" }))).toBe(
      "not_granted",
    );
    expect(await refusal(memory.decide({ principal: riley, proposalId: p.id, decision: "approve" }))).toBe(
      "not_granted",
    );
    expect(await refusal(memory.decide({ principal: dana, proposalId: p.id, decision: "approve" }))).toBe(
      "not_granted",
    );
    expect(await refusal(memory.decide({ principal: casey, proposalId: p.id, decision: "reject" }))).toBe(
      "not_granted",
    );
    const ok = await memory.decide({ principal: sam, proposalId: p.id, decision: "approve" });
    expect(ok.proposal.decidedBy).toBe("user:sam@example.com");
  });

  it("lets people propose only into their own departments with notes.propose:dept", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, casey, "Pricing discount escalations");
    expect(
      await refusal(memory.propose({ principal: casey, noteId: note.id, scope: "department:sales" })),
    ).toBe("not_granted");
    await memory.propose({ principal: casey, noteId: note.id, scope: "department:cx" });
  });

  it("lets only the owner propose a personal note, and refuses unknown or wrong scopes", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing for schools");
    expect(
      await refusal(memory.propose({ principal: sam, noteId: note.id, scope: "department:sales" })),
    ).toBe("not_found");
    expect(
      await refusal(memory.propose({ principal: riley, noteId: note.id, scope: "department:eng" })),
    ).toBe("bad_request");
    expect(await refusal(memory.propose({ principal: riley, noteId: note.id, scope: "personal" }))).toBe(
      "bad_request",
    );
  });

  it("keeps a rejected proposal personal to its proposer", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount for referrals");
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    const r = await memory.decide({
      principal: sam,
      proposalId: p.id,
      decision: "reject",
      reason: "Not policy",
    });
    expect(r.note.scope).toBe("personal");
    expect(r.proposal.reason).toBe("Not policy");
    expect(await titles(memory, riley)).toContain("Pricing discount for referrals");
    expect(await titles(memory, sam)).not.toContain("Pricing discount for referrals");
    expect(await titles(memory, casey)).not.toContain("Pricing discount for referrals");
  });

  it("keeps a proposed note readable by its owner while it waits", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount draft");
    await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    expect(await titles(memory, riley)).toContain("Pricing discount draft");
    expect(await titles(memory, sam)).not.toContain("Pricing discount draft");
  });

  it("lets the proposer withdraw by rejecting", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount withdrawn");
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    const r = await memory.decide({ principal: riley, proposalId: p.id, decision: "reject" });
    expect(r.note.scope).toBe("personal");
    expect((await memory.proposals({ principal: sam })).toDecide).toHaveLength(0);
  });

  it("shows proposals to the people who may decide them, and to the proposer", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount list");
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    expect((await memory.proposals({ principal: sam })).toDecide.map((x) => x.proposal.id)).toEqual([p.id]);
    expect((await memory.proposals({ principal: casey })).toDecide).toHaveLength(0);
    expect((await memory.proposals({ principal: dana })).toDecide).toHaveLength(0);
    expect((await memory.proposals({ principal: riley })).mine.map((x) => x.proposal.id)).toEqual([p.id]);
  });

  it("returns the same proposal or decision when it's repeated, and refuses a different one", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount repeat");
    const a = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    const b = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    expect(b.id).toBe(a.id);
    expect(await refusal(memory.propose({ principal: riley, noteId: note.id, scope: "company" }))).toBe(
      "bad_request",
    );
    const d1 = await memory.decide({ principal: sam, proposalId: a.id, decision: "approve" });
    const d2 = await memory.decide({ principal: sam, proposalId: a.id, decision: "approve" });
    expect(d2.note).toEqual(d1.note);
    expect(await refusal(memory.decide({ principal: sam, proposalId: a.id, decision: "reject" }))).toBe(
      "bad_request",
    );
    expect(
      await refusal(memory.decide({ principal: sam, proposalId: "prop-nope", decision: "approve" })),
    ).toBe("not_found");
  });

  it("refuses to decide on a note that changed after it was proposed", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount changing");
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    await memory.edit({ principal: riley, room: dm(riley), noteId: note.id, body: "Now 20% off." });
    expect(await refusal(memory.decide({ principal: sam, proposalId: p.id, decision: "approve" }))).toBe(
      "stale_version",
    );
    const again = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    expect(again.id).toBe(p.id);
    const ok = await memory.decide({ principal: sam, proposalId: again.id, decision: "approve" });
    expect(ok.note.scope).toBe("department:sales");
  });

  it("needs notes.edit:company to approve a company proposal", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount company");
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "company" });
    expect(await refusal(memory.decide({ principal: sam, proposalId: p.id, decision: "approve" }))).toBe(
      "not_granted",
    );
    const ok = await memory.decide({ principal: ola, proposalId: p.id, decision: "approve" });
    expect(ok.note.scope).toBe("company");
    expect(await titles(memory, casey)).toContain("Pricing discount company");
  });

  it("logs each proposal and decision", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount logged");
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    await memory.decide({ principal: sam, proposalId: p.id, decision: "approve" });
    const actions = (await memory.log()).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["propose", "decide"]));
  });
});

describe("team tier: approval can't widen past the sources", () => {
  it("refuses to propose a note whose sources the department can't all read", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount private", [
      { uri: "doc:private/riley-casey" },
    ]);
    expect(
      await refusal(memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" })),
    ).toBe("audience_too_wide");
  });

  it("refuses at approval when a source has narrowed since it was proposed", async () => {
    const { memory, known } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount narrowed", [
      { uri: "doc:sales/playbook" },
    ]);
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    known.set("doc:sales/playbook", ["user:riley@example.com", "user:sam@example.com"]);
    expect(await refusal(memory.decide({ principal: sam, proposalId: p.id, decision: "approve" }))).toBe(
      "audience_too_wide",
    );
    expect(await titles(memory, sam)).not.toContain("Pricing discount narrowed");
  });

  it("refuses a source that can no longer be looked up", async () => {
    const { memory, known } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount gone", [{ uri: "doc:sales/playbook" }]);
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    known.delete("doc:sales/playbook");
    expect(await refusal(memory.decide({ principal: sam, proposalId: p.id, decision: "approve" }))).toBe(
      "audience_too_wide",
    );
  });

  it("refuses a department note going company-wide when its source is department-only", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount sales only", [
      { uri: "doc:sales/playbook" },
    ]);
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    await memory.decide({ principal: sam, proposalId: p.id, decision: "approve" });
    // Sam may change sales notes, so Sam may propose it further; the source still limits it.
    expect(await refusal(memory.propose({ principal: sam, noteId: note.id, scope: "company" }))).toBe(
      "audience_too_wide",
    );
    expect(await refusal(memory.propose({ principal: riley, noteId: note.id, scope: "company" }))).toBe(
      "not_granted",
    );
  });

  it("refuses an approver who can't read the sources", async () => {
    const { memory, known } = teamMemory();
    known.set("doc:sales/q4", ["group:memory:dept-sales"]);
    const note = await personalNote(memory, riley, "Pricing discount q4", [{ uri: "doc:sales/q4" }]);
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    // Ola may approve company notes, but this is a department proposal Ola can't read the source of.
    expect(await refusal(memory.decide({ principal: ola, proposalId: p.id, decision: "approve" }))).toBe(
      "not_granted",
    );
    const cp = await personalNote(memory, riley, "Pricing discount q4 company", [{ uri: "doc:sales/q4" }]);
    expect(await refusal(memory.propose({ principal: riley, noteId: cp.id, scope: "company" }))).toBe(
      "audience_too_wide",
    );
  });

  it("refuses a note written in a private channel the department isn't all in", async () => {
    const { memory } = teamMemory();
    const room = channel("C-deal", "private", [member(riley), member(casey)]);
    const note = written(
      await memory.write({
        principal: riley,
        room,
        title: "Pricing discount in deal room",
        body: "Deal room details.",
        scope: "personal",
        sources: [{ uri: "doc:public/pricing" }],
      }),
    );
    expect(note.origin).toEqual(["channel:C-deal", "user:riley@example.com"]);
    expect(
      await refusal(memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" })),
    ).toBe("audience_too_wide");
  });

  it("lets the owner share their own words from their DM", async () => {
    const { memory } = teamMemory();
    const note = written(
      await memory.write({
        principal: riley,
        room: dm(riley),
        title: "Pricing discount own words",
        body: "I give 10% to repeat customers.",
        scope: "personal",
        sources: [{ uri: "conversation:dm:riley@example.com/m1" }],
      }),
    );
    expect(note.origin).toEqual(["user:riley@example.com"]);
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    const ok = await memory.decide({ principal: sam, proposalId: p.id, decision: "approve" });
    expect(ok.note.scope).toBe("department:sales");
  });

  it("doesn't let an edit in the owner's DM make a channel note look like their own words", async () => {
    const { memory } = teamMemory();
    const room = channel("C-deal", "private", [member(riley), member(casey)]);
    const note = written(
      await memory.write({
        principal: riley,
        room,
        title: "Pricing discount Casey mentioned",
        body: "Casey said in confidence the floor is $30.",
        scope: "personal",
        sources: [{ uri: "doc:public/pricing" }],
      }),
    );
    const fixed = await memory.edit({
      principal: riley,
      room: dm(riley),
      noteId: note.id,
      title: "Pricing floor",
    });
    expect(fixed.note.origin).toEqual(["channel:C-deal", "user:riley@example.com"]);
    expect(await refusal(memory.propose({ principal: riley, noteId: note.id, scope: "company" }))).toBe(
      "audience_too_wide",
    );
    const fact = await memory.edit({
      principal: riley,
      room: dm(riley),
      noteId: note.id,
      body: "Now $35.",
      change: "fact",
      sources: [{ uri: "doc:public/pricing" }],
    });
    // The title is kept, so the new fact still rests on what the old one cited too.
    expect(fact.note.origin).toEqual(['all:["channel:C-deal","public"]', "user:riley@example.com"]);
    expect(
      await refusal(memory.propose({ principal: riley, noteId: fact.note.id, scope: "department:sales" })),
    ).toBe("audience_too_wide");
  });

  it("keeps a note's origin when its owner edits it in their DM", async () => {
    const { memory } = teamMemory();
    const pub = channel("C-general", "public");
    const note = written(
      await memory.write({
        principal: riley,
        room: pub,
        title: "Pricing discount general",
        body: "Public details.",
        scope: "personal",
        sources: [{ uri: "doc:public/pricing" }],
      }),
    );
    expect(note.origin).toEqual(["public", "channel:C-general"]);
    const edited = await memory.edit({ principal: riley, room: dm(riley), noteId: note.id, body: "More." });
    expect(edited.note.origin).toEqual(["public", "channel:C-general"]);
  });

  it("lets a note approved for a department later go company-wide when its sources allow", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount widening");
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    await memory.decide({ principal: sam, proposalId: p.id, decision: "approve" });
    const c = await memory.propose({ principal: sam, noteId: note.id, scope: "company" });
    const ok = await memory.decide({ principal: ola, proposalId: c.id, decision: "approve" });
    expect(ok.note.scope).toBe("company");
  });

  it("keeps own words shared with a department from going further without new evidence", async () => {
    const { memory } = teamMemory();
    const note = written(
      await memory.write({
        principal: riley,
        room: dm(riley),
        title: "Pricing discount told to sales",
        body: "I give 10% to repeat customers.",
        scope: "personal",
        sources: [{ uri: "conversation:dm:riley@example.com/m1" }],
      }),
    );
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    await memory.decide({ principal: sam, proposalId: p.id, decision: "approve" });
    expect(await refusal(memory.propose({ principal: sam, noteId: note.id, scope: "company" }))).toBe(
      "audience_too_wide",
    );
  });

  it("refuses to promote a note with no recorded origin", async () => {
    const storage = memoryStorage();
    const { memory } = teamMemory({ storage });
    const note = await personalNote(memory, riley, "Pricing discount legacy");
    const { origin: _origin, ...old } = (await storage.get(note.id)) as Note;
    await storage.update({ ...old, version: old.version + 1 }, old.version);
    expect(
      await refusal(memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" })),
    ).toBe("audience_too_wide");
  });
});

describe("team tier: proposals that go stale or lose their note", () => {
  it("lets a stale proposal be rejected or withdrawn", async () => {
    const { memory } = teamMemory();
    const note = await personalNote(memory, riley, "Pricing discount stale");
    const p = await memory.propose({ principal: riley, noteId: note.id, scope: "department:sales" });
    await memory.edit({ principal: riley, room: dm(riley), noteId: note.id, body: "Changed." });
    const r = await memory.decide({ principal: sam, proposalId: p.id, decision: "reject" });
    expect(r.note.scope).toBe("personal");
    expect((await memory.proposals({ principal: sam })).toDecide).toHaveLength(0);
  });

  it("closes a proposal when its note is replaced, archived or forgotten", async () => {
    const { memory } = teamMemory();
    const a = await personalNote(memory, riley, "Pricing discount replaced");
    const pa = await memory.propose({ principal: riley, noteId: a.id, scope: "department:sales" });
    const fact = await memory.edit({
      principal: riley,
      room: dm(riley),
      noteId: a.id,
      body: "New fact.",
      change: "fact",
      sources: [{ uri: "doc:public/pricing" }],
    });
    expect(fact.note.status).toBe("approved");
    const b = await personalNote(memory, riley, "Pricing discount archived");
    const pb = await memory.propose({ principal: riley, noteId: b.id, scope: "department:sales" });
    await memory.archive({ principal: riley, room: dm(riley), noteId: b.id });
    const c = await personalNote(memory, riley, "Pricing discount forgotten");
    const pc = await memory.propose({ principal: riley, noteId: c.id, scope: "department:sales" });
    await memory.forget({ principal: riley, noteId: c.id });

    expect((await memory.proposals({ principal: sam })).toDecide).toHaveLength(0);
    expect((await memory.proposals({ principal: riley })).mine).toHaveLength(0);
    for (const p of [pa, pb, pc])
      expect(await refusal(memory.decide({ principal: sam, proposalId: p.id, decision: "approve" }))).toBe(
        "bad_request",
      );
    // The replacing note can be proposed on its own.
    await memory.propose({ principal: riley, noteId: fact.note.id, scope: "department:sales" });
  });

  it("refuses to move a department note to another department", async () => {
    const { memory } = teamMemory();
    const note = written(
      await memory.write({
        principal: sam,
        room: channel("C-general", "public"),
        title: "Pricing discount sales note",
        body: "Sales only.",
        scope: "department:sales",
        sources: [{ uri: "doc:public/pricing" }],
      }),
    );
    expect(note.scope).toBe("department:sales");
    expect(await refusal(memory.propose({ principal: sam, noteId: note.id, scope: "department:cx" }))).toBe(
      "bad_request",
    );
  });

  it("accepts notes.propose:dept:<name> as a grant", async () => {
    const { memory } = teamMemory({
      grants: { ...access.grants, "notes.propose:dept": [], "notes.propose:dept:sales": ["dept-cx"] },
    });
    const note = await personalNote(memory, casey, "Pricing discount from support");
    await memory.propose({ principal: casey, noteId: note.id, scope: "department:sales" });
    const other = await personalNote(memory, casey, "Pricing discount support only");
    expect(
      await refusal(memory.propose({ principal: casey, noteId: other.id, scope: "department:cx" })),
    ).toBe("not_granted");
  });
});

describe("shared access fixture", () => {
  it("passes open-memory's parser in the shared access shape", async () => {
    const team = openMemory({
      storage: memoryStorage(),
      tier: "team",
      departments,
      people: access.people,
      grants: access.grants,
    });
    expect(await team.config.groupsOf(sam)).toEqual(["everyone", "dept-sales", "sales-leads"]);
    expect(team.config.grants["notes.approve:dept:sales"]).toEqual(["sales-leads"]);
    expect(team.config.grants.shell).toEqual(["admins"]);
    // The same people on the small tier, which has no departments to grant.
    const small = openMemory({ storage: memoryStorage(), people: access.people });
    expect(await small.config.groupsOf(dana)).toEqual(["everyone", "admins"]);
  });
});
