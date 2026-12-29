import { describe, expect, it } from "vitest";
import { isRefusal, OpenMemoryError, openMemory, SECRET_PATTERNS } from "../src/index.js";
import { compileSecrets, findSecrets, removeSecrets } from "../src/secrets.js";
import { ana, dm, smallMemory } from "./fixtures.js";

const patterns = compileSecrets(SECRET_PATTERNS);
/** Random-looking text of a length. Samples are put together here so no scanner takes this file for a leak. */
const rnd = (n: number, from = "a1B2c3D4e5F6g7H8") => from.repeat(Math.ceil(n / from.length)).slice(0, n);
const hex = (n: number) => rnd(n, "9f8e7d6c5b4a3928");

const SAMPLES: Record<string, string[]> = {
  "private key": [
    `-----BEGIN RSA ${"PRIVATE"} KEY-----\n${rnd(64)}\nabc=\n-----END RSA ${"PRIVATE"} KEY-----`,
  ],
  "AWS access key": [`AKIA${"IOSFODNN7EXAMPLE"}`],
  "AWS secret key": [`aws_secret_access_key = ${rnd(20)}/${rnd(9)}+${rnd(9)}`],
  "GitHub token": [
    `ghp_${rnd(36)}`,
    `github_pat_${rnd(60)}`,
    `ghs_123456_eyJ${rnd(20)}.eyJ${rnd(40)}.${rnd(43)}`,
    `{"log":"start\\nghp_${rnd(36)}"}`,
    `?token%3Dghp_${rnd(36)}`,
  ],
  "GitLab token": [`glpat-${rnd(20)}`],
  "Slack token": [`xoxb-${"123456789012"}-${rnd(24)}`],
  "Slack webhook": [`https://hooks.slack.com/services/T${rnd(9)}/B${rnd(9)}/${rnd(24)}`],
  "Anthropic key": [`sk-ant-api03-${rnd(40)}`],
  "OpenAI key": [`sk-proj-${rnd(48)}`],
  "API key": [`sk-or-v1-${hex(64)}`, `sk-${hex(32)}`],
  "Google key": [`AIza${rnd(35)}`],
  "Stripe key": [`sk_${"live"}_${rnd(24)}`],
  "Shopify token": [`shpat_${hex(32)}`],
  "Twilio key": [`SK${hex(32)}`],
  "SendGrid key": [`SG.${rnd(22)}.${rnd(43)}`],
  "npm token": [`npm_${rnd(36)}`],
  "sign-in token": [`eyJ${rnd(20)}.eyJ${rnd(40)}.${rnd(43)}`],
  "password in a URL": [
    "postgres://app:s3cr3t-pw@db.acme.test:5432/app",
    "https://ana:pa$$w0rd@acme.test",
    "postgres://app:p@ssw0rd@db.acme.test",
    "postgres://app:pa/s-s@db.acme.test",
    "https://ana:%41bcd%21@acme.test",
  ],
  "Telegram bot token": [`https://api.telegram.org/bot123456789:AA${rnd(33)}/getMe`],
  "signed link": [`https://b.s3.amazonaws.com/x?X-Amz-Expires=60&X-Amz-Signature=${hex(64)}`],
  "authorization header": [`Authorization: Basic ${rnd(24)}==`, `curl -H "x: Bearer ${hex(40)}"`],
  "key or password": [
    `the API key is ${hex(32)}`,
    `password: "${rnd(20)}"`,
    `STAGING_TOKEN=${rnd(24)}`,
    `client_secret: ${rnd(30)}`,
    `**Token:** ${hex(32)}`,
    `**Password:** \`${hex(32)}\``,
    `- **API key:** ${hex(32)}`,
    `{"accessToken": "${hex(32)}", "dbPassword" : "x"}`,
    `stripeApiKey=${hex(32)}`,
    `PGPASSWORD=${rnd(20)}`,
    `| API key | ${hex(32)} |`,
    `API keys: ${hex(32)}`,
    `token (prod): ${hex(32)}`,
    `API_KEY_PROD=${hex(32)}`,
    `deploy --token ${hex(32)} --now`,
    `Password:\n\n\`\`\`\n${hex(32)}\n\`\`\``,
    `password: abcdEF1234567g890!xyZ$secret`,
  ],
};

// Things a team really writes down, which the check must leave alone.
const ORDINARY = [
  "The API key is in 1Password, under Stripe production.",
  "The token rotates every 90 days; ask Ana for a new one.",
  "The password policy is 14 characters with 2 numbers.",
  "Secret: projects/acme/secrets/stripe-live, version 12",
  "Connect with postgres://USER:<password>@db.acme.test/app or postgres://app:$DB_PASSWORD@db/app.",
  "Compose uses postgresql://${DB_USER:-app}:${DB_PASSWORD:-app}@db/app.",
  "Send Authorization: Bearer YOUR_ACME_API_KEY with each call.",
  "For local work use postgres://postgres:postgres@localhost:5432/postgres.",
  "Deploy commit 3f9d2c1b8a7e6f5d4c3b2a190817263544332211 fixed it.",
  "Open http://localhost:3000?user=ana@acme.test or http://localhost:3000,ana@acme.test.",
  "Queue: amqp://guest:guest@localhost, db: postgres://dev:dev@localhost, mysql://root:changeme@db.",
  "Set postgres://app:YOUR_PASSWORD@db, postgres://app:your-password@db or postgres://app:#{pw}@db.",
  "Our release signing key is 4AEE18F83AFDEB23.",
  "Token: 0xdAC17F958D2ee523a2206206994597C13D831ec7 on mainnet.",
  "The API key is stripe2025productionkey in 1Password; API_KEY=your16characterkeyhere.",
  "secret_name: 9f8e7d6c5b4a39281706f5e4d3c2b1a0 in the vault.",
  `If a file starts with -----BEGIN ${"PRIVATE"} KEY-----, don't commit it. Tell Ana, who changes the key.`,
  "Order 4111 1111 1111 1111 and call +1 415 555 0132.",
  "Session 7f3c1f0a-9b1e-4a5e-8a51-0c9f6d2b1e77 failed.",
  "See https://acme.test/sk-release-notes-for-december-2026-12-24 and #task-1234567890123456.",
  "conversation:channel:slack:T0123ABCD:C0456EFGH/1735500000.123456",
  "Tokens: use 25,000 at most. Basic understanding of billing helps. The key is honesty.",
  "Keyboard shortcut key: Ctrl+Shift+P. Access key ID goes in the vault.",
];

describe("the built-in secret patterns", () => {
  it.each(Object.entries(SAMPLES))("finds a %s, and takes all of it out", (name, samples) => {
    for (const s of samples) {
      const text = `Before ${s} after`;
      expect(findSecrets(text, patterns), s).toContain(name);
      const clean = removeSecrets(text, patterns);
      expect(clean).toMatch(/^Before .*\[secret removed: [^\]]+\].* after$/s);
      expect(clean, s).not.toMatch(/ssw0rd|\$secret|a1B2c3D4|9f8e7d/);
      expect(findSecrets(clean, patterns), clean).toEqual([]);
    }
  });

  it.each(ORDINARY)("leaves ordinary text alone: %s", (text) => {
    expect(findSecrets(text, patterns)).toEqual([]);
  });

  it("keeps what's around a password in a URL", () => {
    expect(removeSecrets("postgres://app:s3cr3t-pw@db.acme.test/app", patterns)).toBe(
      "postgres://app:[secret removed: password in a URL]@db.acme.test/app",
    );
  });

  it("stays fast on long text made to be slow", () => {
    for (const piece of [
      "a.",
      "eyJaaaaaaaaaa.",
      "a://b:",
      "token: ",
      "-----BEGIN PRIVATE KEY",
      "Aa1",
      "sk-",
      " ",
    ]) {
      const text = piece.repeat(Math.ceil(200_000 / piece.length));
      const start = performance.now();
      findSecrets(text, patterns);
      expect(performance.now() - start, piece).toBeLessThan(2000);
    }
  });
});

const secret = `ghp_${rnd(36)}`;
async function refused(p: Promise<unknown>) {
  const e = await p.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!isRefusal(e)) throw new Error(`expected a refusal, got ${String(e)}`);
  return e;
}

describe("write.secrets", () => {
  const base = { principal: ana, room: dm(ana), title: "Deploys", body: "Ask Ana." };

  it("refuses a secret in any text a note keeps, saves nothing, and never repeats it", async () => {
    const { memory } = smallMemory();
    const places: Array<[string, object]> = [
      ["title", { title: `Token ${secret}` }],
      ["body", { body: `Use ${secret}.` }],
      ["entity", { entity: secret }],
      ["tags", { tags: ["ci", secret] }],
      ["source uri", { sources: [{ uri: `https://ci.test/?t=${secret}` }] }],
      ["source excerpt", { sources: [{ uri: "doc:public/ci", excerpt: secret }] }],
      ["source version", { sources: [{ uri: "doc:public/ci", version: secret }] }],
    ];
    for (const [field, over] of places) {
      const e = await refused(memory.write({ ...base, ...over }));
      expect(e.code).toBe("holds_secret");
      expect(e.message).toContain(`The ${field} holds`);
      expect(e.message).toContain("GitHub token");
    }
    expect(await memory.config.storage.list()).toEqual([]);
    const log = await memory.log();
    expect(log).toHaveLength(places.length);
    expect(log[0]?.detail).toEqual({
      op: "write",
      code: "holds_secret",
      secret: "GitHub token",
      field: "title",
    });
    expect(JSON.stringify(log)).not.toContain(secret);
  });

  it("reads the title with the body, and as it will be saved", async () => {
    const { memory } = smallMemory();
    const e = await refused(memory.write({ ...base, title: "Stripe API token", body: hex(32) }));
    expect(e.detail.field).toBe("body");
    const spaced = `API token: ${" ".repeat(20)}${hex(32)}`;
    expect((await refused(memory.write({ ...base, title: spaced }))).detail.field).toBe("title");
    const redacting = smallMemory({ write: { secrets: "redact" } }).memory;
    const r = await redacting.write({ ...base, title: "Stripe API token", body: `${hex(32)} from Ana` });
    expect(r.written && r.note.body).toBe("[secret removed: key or password] from Ana");
  });

  it("checks every part of an edit, and the reason for a decision", async () => {
    const { memory } = smallMemory({ tier: "team", grants: { "notes.edit:company": ["admins"] } });
    const w = await memory.write({ ...base, sources: [{ uri: "doc:public/ci" }] });
    if (!w.written) throw new Error("not written");
    const { id } = w.note;
    for (const change of ["fix", "fact"] as const)
      for (const over of [
        { title: secret },
        { body: secret },
        { entity: secret },
        { tags: [secret] },
        { sources: [{ uri: "doc:public/ci", excerpt: secret }] },
      ])
        expect(
          (await refused(memory.edit({ principal: ana, room: dm(ana), noteId: id, change, ...over }))).code,
        ).toBe("holds_secret");
    const p = await memory.propose({ principal: ana, noteId: id, scope: "company" });
    const decide = (reason: string) =>
      memory.decide({ principal: ana, proposalId: p.id, decision: "reject", reason });
    expect((await refused(decide(`Has ${secret}`))).detail.field).toBe("reason");
    expect((await decide("Not yet")).proposal.reason).toBe("Not yet");
  });

  it("checks an edit, but not text that was saved before and isn't touched", async () => {
    const { memory } = smallMemory();
    const off = openMemory({
      storage: memory.config.storage,
      people: { "U-ana": { email: ana.email, groups: [] } },
      write: { secrets: "off" },
    });
    const w = await off.write({ ...base, body: `Use ${secret}.` });
    if (!w.written) throw new Error("not written");
    const edit = (over: object) => memory.edit({ principal: ana, room: dm(ana), noteId: w.note.id, ...over });
    expect((await edit({ tags: ["ci"] })).note.tags).toEqual(["ci"]);
    expect((await refused(edit({ body: `Now use ${secret}.` }))).code).toBe("holds_secret");
    expect((await edit({ body: "It's in the vault." })).note.body).toBe("It's in the vault.");
  });

  it("with redact, saves the rest, says what kind it took out, and says so again on a retry", async () => {
    const { memory } = smallMemory({ write: { secrets: "redact" } });
    const input = {
      ...base,
      title: `Token ${secret}`,
      body: `CI uses ${secret} for npm.`,
      operationId: "op-1",
    };
    const r = await memory.write(input);
    expect(r).toMatchObject({ written: true, redacted: ["GitHub token"] });
    const stored = JSON.stringify([
      await memory.config.storage.list(),
      await memory.log(),
      await memory.config.storage.getOperation(`user:${ana.email}|user:${ana.email}|write|op-1`),
    ]);
    expect(stored).toContain("CI uses [secret removed: GitHub token] for npm.");
    expect(stored.toLowerCase()).not.toContain(secret.toLowerCase());
    expect(await memory.write(input)).toMatchObject({ replayed: true, redacted: ["GitHub token"] });
  });

  it("checks what a beforeWrite hook puts in", async () => {
    const { memory } = smallMemory({
      write: { beforeWrite: (n) => ({ ...n, body: `${n.body} ${secret}` }) },
    });
    expect((await refused(memory.write(base))).code).toBe("holds_secret");
    const titled = smallMemory({ write: { beforeWrite: (n) => ({ ...n, title: secret }) } }).memory;
    expect((await refused(titled.write(base))).detail.field).toBe("title");
  });

  it("lets a hook that rewords text through on an edit of something else", async () => {
    const { memory } = smallMemory({
      write: { beforeWrite: (n) => ({ ...n, body: `${n.body.replace(/ \(ours\)$/, "")} (ours)` }) },
    });
    const w = await memory.write(base);
    if (!w.written) throw new Error("not written");
    await memory.config.storage.update({ ...w.note, body: secret, version: 2 }, 1);
    const r = await memory.edit({ principal: ana, room: dm(ana), noteId: w.note.id, tags: ["ci"] });
    expect(r.note).toMatchObject({ tags: ["ci"], body: `${secret} (ours)` });
  });

  it("with redact, keeps the size limit, doesn't take two secrets for one subject, and marks an edit", async () => {
    const { memory } = smallMemory({ write: { secrets: "redact", maxNoteChars: 60 } });
    const write = (title: string, over: object) => memory.write({ ...base, title, ...over });
    expect(await write("One", { entity: secret })).toMatchObject({ written: true });
    const two = await write("Two", { entity: `ghp_${rnd(36, "Zz9Yy8Xx7Ww6")}` });
    if (!two.written) throw new Error("not written");
    const tiny = smallMemory({
      write: {
        secrets: "redact",
        maxNoteChars: 20,
        secretPatterns: [{ name: "pin code", pattern: /\d{4}/ }],
      },
    }).memory;
    await expect(tiny.write({ ...base, body: "1234 5678 9012" })).rejects.toThrow("the limit is 20");
    const edit = {
      principal: ana,
      room: dm(ana),
      noteId: two.note.id,
      body: secret,
      operationId: "op-2",
    };
    expect(await memory.edit(edit)).toMatchObject({ redacted: ["GitHub token"] });
    expect(await memory.edit(edit)).toMatchObject({ redacted: ["GitHub token"], replayed: true });
  });

  it("takes your own patterns, whatever their flags, in place of the built-in ones", async () => {
    const { memory } = smallMemory({
      write: { secretPatterns: [{ name: "Acme badge", pattern: /BADGE-\d{4}/gy }] },
    });
    for (let i = 0; i < 2; i++)
      expect((await refused(memory.write({ ...base, body: "It's BADGE-1234." }))).message).toContain(
        "Acme badge",
      );
    expect(await memory.write({ ...base, body: secret })).toMatchObject({ written: true });
  });

  it("refuses options that can't work", () => {
    for (const write of [
      { secrets: "warn" },
      { secretPatterns: [{ name: "x", pattern: "ghp_" }] },
      { secretPatterns: [{ name: "x", pattern: /a*/ }] },
    ] as never[])
      expect(() => smallMemory({ write })).toThrow(OpenMemoryError);
  });
});
