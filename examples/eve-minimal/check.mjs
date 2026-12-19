// Checks the built agent the way a deploy runs it: node .output/server/index.mjs. Slack and Quarry are fakes here.
// 0. The schedules and the skill are in the built server.
// 1. No env vars: the server starts, and with sign-in on but no database, memory is off for the turn, not failed.
// 2. With them: the tables are created on first use, Ana's note is written to Postgres and pushed to Quarry before
//    the tool answers, she recalls it, Ben doesn't, and her proposal reaches Ben as a Slack card.
// Needs OPEN_MEMORY_TEST_DATABASE_URL (a transaction-mode pooler URL works).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import pg from "pg";

const url = process.env.OPEN_MEMORY_TEST_DATABASE_URL;
if (!url) throw new Error("Set OPEN_MEMORY_TEST_DATABASE_URL.");
const schema = `om_minimal_${randomBytes(4).toString("hex")}`;
const TOKEN = randomBytes(16).toString("hex");
const ENV = [
  "DATABASE_URL",
  "MEMORY_SCHEMA",
  "SLACK_BOT_TOKEN",
  "SLACK_TEAM_ID",
  "SLACK_API_URL",
  "QUARRY_URL",
  "QUARRY_SERVICE_TOKEN",
  "QUARRY_MEMORY_TOKEN",
  "QUARRY_MEMORY_SOURCE_ID",
  "OPEN_MEMORY_EXAMPLE_CHECK_TOKEN",
  "VERCEL_URL",
  "VERCEL_ENV",
];

function expect(what, actual, wanted) {
  const ok = wanted instanceof RegExp ? wanted.test(String(actual)) : actual === wanted;
  if (!ok) throw new Error(`${what}: expected ${wanted}, got ${actual}`);
  console.log(`ok: ${what}`);
}

/** A fake Slack and a fake Quarry on one port, recording every call. */
async function fakes() {
  const calls = [];
  const pushed = new Map();
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = new URL(req.url, "http://x").pathname;
    const json = (value) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (path.startsWith("/slack/")) {
      const method = path.slice(7);
      const params = Object.fromEntries(new URLSearchParams(body));
      calls.push({ service: "slack", method, params });
      if (method === "chat.postMessage") return json({ ok: true, channel: params.channel, ts: "1.0001" });
      if (method === "auth.test") return json({ ok: true, user_id: "U0BOT" });
      return json({ ok: true });
    }
    calls.push({ service: "quarry", method: `${req.method} ${path}` });
    const input = body ? JSON.parse(body) : {};
    if (path === "/v1/lookup")
      return json({
        documents: input.uris.map((uri) =>
          uri.startsWith("https://docs.acme.example/")
            ? { uri, found: true, acl: ["domain:acme.example"], version: "1" }
            : { uri, found: false },
        ),
      });
    if (path === "/v1/me/acl") return json({ tokens: ["domain:acme.example"] });
    if (path === "/v1/changes") return json({ changes: [], cursor: "c1", more: false });
    if (path === "/v1/search")
      return json({
        results: [...pushed.values()].map((d) => ({
          id: d.external_id,
          title: d.title,
          url: d.url,
          source_id: "memory",
          score: 1,
        })),
      });
    if (path.endsWith("/documents")) {
      for (const e of input.events) if (e.type === "upsert") pushed.set(e.document.external_id, e.document);
      return json({ ok: true });
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, calls, pushed, close: () => server.close() };
}

async function serve(port, env) {
  const clean = { ...process.env };
  for (const key of ENV) delete clean[key];
  const child = spawn(process.execPath, [".output/server/index.mjs"], {
    env: { ...clean, PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (c) => (log += c));
  child.stderr.on("data", (c) => (log += c));
  for (let i = 0; i < 100 && !log.includes("Listening"); i++) await new Promise((r) => setTimeout(r, 100));
  return { child, log: () => log };
}

/** One turn in a new session as `user`; resolves with the agent's reply text. */
async function turn(port, user, message) {
  const base = `http://127.0.0.1:${port}/eve/v1`;
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    "x-check-user": user,
    "content-type": "application/json",
  };
  const started = await fetch(`${base}/session`, {
    method: "POST",
    headers,
    body: JSON.stringify({ message }),
  });
  if (started.status !== 202) throw new Error(`session answered ${started.status}: ${await started.text()}`);
  const { sessionId } = await started.json();
  const stream = await fetch(`${base}/session/${sessionId}/stream`, { headers });
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const texts = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      for (const fact of JSON.parse(line).facts ?? []) {
        if (fact.type === "content.completed" && fact.data.kind === "text") texts.push(fact.data.value);
        if (fact.type === "turn.settled") {
          await reader.cancel();
          if (fact.data.outcome !== "completed") throw new Error(`turn ${fact.data.outcome}`);
          return texts.join("\n");
        }
      }
    }
  }
  throw new Error("the stream ended before the turn settled");
}

// The built server registers the extension's schedules with their crons, and its skill.
const chunks = readdirSync(".output/server/_chunks").map((f) =>
  readFileSync(`.output/server/_chunks/${f}`, "utf8"),
);
const server = chunks.join("\n");
for (const [name, cron] of [
  ["cards", "*/15 * * * *"],
  ["changes", "*/15 * * * *"],
  ["lint", "0 6 * * *"],
  ["push", "0 * * * *"],
]) {
  const scheduled = new RegExp(
    `"cron": "${cron.replaceAll("*", "\\*")}",\\s*"tasks": \\[[^\\]]*"eve\\.memory__${name}"`,
  );
  expect(`schedule memory__${name} runs at ${cron}`, scheduled.test(server), true);
}
expect("skill memory__notes is built in", server.includes("memory__notes"), true);

const bare = await serve(4501, { OPEN_MEMORY_EXAMPLE_CHECK_TOKEN: TOKEN });
try {
  expect("no env vars, the agent serves", (await fetch("http://127.0.0.1:4501/eve/v1/health")).status, 200);
  expect("no database, memory is off for the turn", await turn(4501, "U0ANA", "hello"), /unavailable/);
} catch (error) {
  console.error(bare.log());
  throw error;
} finally {
  bare.child.kill();
}

const fake = await fakes();
const live = await serve(4502, {
  OPEN_MEMORY_EXAMPLE_CHECK_TOKEN: TOKEN,
  DATABASE_URL: url,
  MEMORY_SCHEMA: schema,
  SLACK_BOT_TOKEN: "xoxb-check",
  SLACK_TEAM_ID: "T0ACME",
  SLACK_API_URL: `${fake.base}/slack`,
  QUARRY_URL: fake.base,
  QUARRY_SERVICE_TOKEN: "quarry-service",
  QUARRY_MEMORY_TOKEN: "quarry-connector",
  QUARRY_MEMORY_SOURCE_ID: "src-memory",
});
const db = new pg.Pool({ connectionString: url, max: 1 });
try {
  const saved = await turn(
    4502,
    "U0ANA",
    "save: Refund window | Refunds are accepted within 30 days. | https://docs.acme.example/refunds",
  );
  expect("the write tool answers", saved, /"written":true/);
  const noteId = /"id":"([^"]+)"/.exec(saved)?.[1];
  const { rows } = await db.query(`select id, owner from "${schema}".notes`);
  expect("tables created on first use, and the note is in Postgres", rows[0]?.id, noteId);
  expect("pushed to Quarry before the tool answered", fake.pushed.has(noteId), true);

  expect("Ana recalls her note", await turn(4502, "U0ANA", "what about refunds?"), /Refund window/);
  expect(
    "Ben doesn't see Ana's personal note",
    await turn(4502, "U0BEN", "what about refunds?"),
    /^(?!.*Refund window)/s,
  );

  const proposed = await turn(4502, "U0ANA", `propose: ${noteId}`);
  expect("the propose tool answers", proposed, /"scope":"company"/);
  const cards = fake.calls.filter((c) => c.service === "slack" && c.method === "chat.postMessage");
  expect(
    "the card reached Ben before the tool answered",
    cards.map((c) => c.params.channel).join(","),
    "U0BEN",
  );
} catch (error) {
  console.error(live.log());
  throw error;
} finally {
  live.child.kill();
  fake.close();
  await db.query(`drop schema if exists "${schema}" cascade`).catch(() => {});
  await db.end();
}
