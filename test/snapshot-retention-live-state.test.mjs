// Half B: retention of LIVE STATE — the canonicals insertion-normalization and
// deferred-tool-rewrite read back on every request — driven through each
// writer's real onRequest.
//
// Definition under test (BACKLOG.md entry "the fork's own snapshot artifacts
// have NO retention at all", done-criterion; decisions D1-D3 of 2026-12-03):
//   - a canonical is removed only when it is older than 14 days AND its
//     session is dead;
//   - a session is LIVE while any file in the snapshot directory named
//     `s-<sid>-…` — any writer's family — was modified within 14 days;
//   - a canonical under a headerless `c-` key has no session to join on and is
//     decided by its own age;
//   - nothing another writer owns is touched.
// The bite the done-criterion names is the LIVE case: a stale canonical of a
// live session must survive. Base code passes it trivially (it deletes no
// canonical at all), so it is proven by mutation — see the BACKLOG entry.
//
// Like snapshot-retention-wiring.test.mjs, this file imports the helper only
// after the assertion that decides red or green on code without half B.

import { test } from "node:test";
import assert from "node:assert/strict";
import { access, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpDir } from "../tools/tmpdir.mjs";

import insertion, { resolveInsertionSessionKey } from "../proxy/extensions/insertion-normalization.mjs";
import toolRewrite, { resolveToolRewriteSessionKey } from "../proxy/extensions/deferred-tool-rewrite.mjs";
import { resolveCaptureKey } from "../proxy/extensions/request-capture.mjs";

const DAY = 24 * 60 * 60 * 1000;
const AGED = Date.now() - 30 * DAY;
const RECENT = Date.now() - 1 * DAY;
const SYS = [{ type: "text", text: "planted system" }];
const hdr = (sid) => ({ "x-claude-code-session-id": sid });
const msgs = (text) => [{ role: "user", content: [{ type: "text", text }] }];
const body = (text) => ({
  model: "claude-test",
  system: SYS,
  messages: msgs(text),
  tools: [{ name: "Bash", description: "run", input_schema: { type: "object" } }],
});

// Keys from the real generators, for a session (or none) and a conversation.
const insertionKey = (sid, conv) => resolveInsertionSessionKey(sid ? hdr(sid) : null, msgs(conv), SYS);
const toolKey = (sid, conv) => resolveToolRewriteSessionKey(sid ? hdr(sid) : null, body(conv));

async function tailsByOwner() {
  const extDir = new URL("../proxy/extensions/", import.meta.url);
  const files = (await readdir(extDir)).filter((f) => f.endsWith(".mjs"));
  const TEMPLATE_RE = /\$\{[A-Za-z_$][\w$]*\}(-[A-Za-z0-9._-]+)/g;
  const SUFFIX_RE = /const\s+[A-Z_]*SUFFIX\s*=\s*"(-[A-Za-z0-9._-]+)"/g;
  const byOwner = new Map();
  for (const f of files) {
    const src = await readFile(new URL(f, extDir), "utf-8");
    for (const m of [...src.matchAll(TEMPLATE_RE), ...src.matchAll(SUFFIX_RE)]) {
      if (!/\.jsonl?$/.test(m[1])) continue;
      if (!byOwner.has(f)) byOwner.set(f, new Set());
      byOwner.get(f).add(m[1]);
    }
  }
  return byOwner;
}

async function plant(dir, name, mtimeMs) {
  await writeFile(join(dir, name), "{}\n");
  await utimes(join(dir, name), new Date(mtimeMs), new Date(mtimeMs));
}

async function waitUntilGone(dir, names, ms = 3000) {
  const t0 = Date.now();
  for (;;) {
    const left = [];
    for (const n of names) {
      try {
        await access(join(dir, n));
        left.push(n);
      } catch {
        // gone
      }
    }
    if (left.length === 0 || Date.now() - t0 > ms) return left;
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    process.env[k] = vars[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function runHalfB({ owner, ownFile, keyOf, canonTail, eventsTail, crossEvidence, extraGone = [], drive }) {
  const dir = await tmpDir(`retention-live-${owner}-`);
  const saved = process.env.CACHE_FIX_SNAPSHOT_DIR;
  process.env.CACHE_FIX_SNAPSHOT_DIR = dir;
  try {
    const byOwner = await tailsByOwner();
    assert.ok(byOwner.get(ownFile)?.has(canonTail), `the source scan must see ${ownFile}'s ${canonTail}`);
    assert.ok(byOwner.get("fresh-session-sort.mjs")?.has("-fresh-sort-relocated.json"),
      "the source scan must see fresh-session-sort's suffix constant");

    // A dead session: its canonical and every other file it has are aged.
    const deadCanon = `${keyOf("sess-dead", "conv-a")}${canonTail}`;
    await plant(dir, deadCanon, AGED);
    await plant(dir, `${keyOf("sess-dead", "conv-b")}${eventsTail}`, AGED);
    // A headerless canonical past the age: nothing to join on, so it goes.
    const agedHeaderless = `${keyOf(null, "conv-c")}${canonTail}`;
    await plant(dir, agedHeaderless, AGED);
    for (const n of extraGone) await plant(dir, n, AGED);
    // The window's edges, one day inside each side: a session whose newest
    // file is 13 days old is live, one whose newest is 15 days old is dead.
    const edgeLive = `${keyOf("sess-edge-live", "conv-a")}${canonTail}`;
    await plant(dir, edgeLive, AGED);
    await plant(dir, `${keyOf("sess-edge-live", "conv-b")}${eventsTail}`, Date.now() - 13 * DAY);
    const edgeDead = `${keyOf("sess-edge-dead", "conv-a")}${canonTail}`;
    await plant(dir, edgeDead, AGED);
    await plant(dir, `${keyOf("sess-edge-dead", "conv-b")}${eventsTail}`, Date.now() - 15 * DAY);

    // LIVE sessions with a STALE canonical — the done-criterion's bite. One is
    // evidenced by this writer's own family (another conversation's event
    // log, e.g. a main thread still talking while a subagent's canonical
    // idles); the other only by a DIFFERENT writer's file, because liveness
    // is the session's, not the family's.
    const liveOwn = `${keyOf("sess-live-own", "conv-a")}${canonTail}`;
    await plant(dir, liveOwn, AGED);
    await plant(dir, `${keyOf("sess-live-own", "conv-b")}${eventsTail}`, RECENT);
    const liveCross = `${keyOf("sess-live-cross", "conv-a")}${canonTail}`;
    await plant(dir, liveCross, AGED);
    const crossName = crossEvidence("sess-live-cross");
    await plant(dir, crossName, RECENT);
    // Evidence under a third key SHAPE: output-guard keys on the bare session
    // id (`s-<sid>`), with no system or conversation segment after it.
    const liveGuard = `${keyOf("sess-live-guard", "conv-a")}${canonTail}`;
    await plant(dir, liveGuard, AGED);
    const guardName = "s-sess-live-guard-guard-events.jsonl";
    await plant(dir, guardName, RECENT);

    // Young canonicals stay on age alone, with or without a session.
    const fresh = `${keyOf("sess-fresh", "conv-a")}${canonTail}`;
    await plant(dir, fresh, RECENT);
    const freshHeaderless = `${keyOf(null, "conv-d")}${canonTail}`;
    await plant(dir, freshHeaderless, RECENT);

    // Every other writer's family, under every key shape, keyed on the DEAD
    // session and aged — so only the scope boundary, never liveness or age,
    // can be what keeps them.
    const shapes = [
      insertionKey("sess-dead", "conv-e"), insertionKey(null, "conv-e"),
      toolKey("sess-dead", "conv-e"), toolKey(null, "conv-e"),
      "s-sess-dead", "nokey", "s-3ce1c5cda120", "3ce1c5cda120",
      resolveCaptureKey(hdr("sess-dead"), body("conv-e")), resolveCaptureKey(null, body("conv-e")),
    ];
    // This writer's own in-flight tmp names (`<final>.<pid>.<ms>.<rand>.tmp`,
    // its atomic save) are no pattern's either, however old.
    const foreign = new Set(["deferred-tool-preload.json", "README", "s-3ce1c5cda120-ladder-rungs.json"]);
    for (const [f, tails] of byOwner) {
      for (const tail of tails) {
        for (const k of shapes) foreign.add(f === ownFile ? `${k}${tail}.4242.1700000000000.abc123.tmp` : `${k}${tail}`);
      }
    }
    for (const n of foreign) await plant(dir, n, AGED);

    await drive();

    const left = await waitUntilGone(dir, [deadCanon, agedHeaderless, edgeDead, ...extraGone]);
    assert.deepEqual(left, [],
      `${owner}: a canonical past 14 days whose session is dead (or headerless) must be removed`);

    const { retentionSweepOf } = await import("../proxy/snapshot-retention.mjs");
    await retentionSweepOf(owner);

    const names = new Set(await readdir(dir));
    assert.ok(names.has(liveOwn), `${owner}: a stale canonical of a LIVE session must be kept (own-family evidence)`);
    assert.ok(names.has(liveCross), `${owner}: a stale canonical of a LIVE session must be kept (another writer's evidence)`);
    assert.ok(names.has(liveGuard), `${owner}: a stale canonical of a LIVE session must be kept (output-guard's bare-sid evidence)`);
    assert.ok(names.has(edgeLive), `${owner}: a session whose newest file is 13 days old is live`);
    assert.ok(names.has(crossName) && names.has(guardName), `${owner}: the other writers' evidence files are not ${owner}'s`);
    assert.ok(names.has(fresh) && names.has(freshHeaderless), `${owner}: canonicals younger than 14 days stay`);
    const trespass = [...foreign].filter((n) => !names.has(n));
    assert.deepEqual(trespass, [], `${owner}'s sweep removed files other writers own`);
  } finally {
    if (saved === undefined) delete process.env.CACHE_FIX_SNAPSHOT_DIR;
    else process.env.CACHE_FIX_SNAPSHOT_DIR = saved;
    await rm(dir, { recursive: true, force: true });
  }
}

test("half B: insertion-normalization removes a dead session's stale canonical and keeps a live session's", async () => {
  await runHalfB({
    owner: "insertion-normalization",
    ownFile: "insertion-normalization.mjs",
    keyOf: insertionKey,
    canonTail: "-insertion-canon.json",
    eventsTail: "-insertion-events.jsonl",
    crossEvidence: (sid) => `${toolKey(sid, "conv-b")}-deferred-tool-canon.json`,
    drive: () => withEnv({ CACHE_FIX_INSERTION_NORMALIZE: "1" }, () =>
      insertion.onRequest({ body: body("driven"), headers: hdr("sess-driver"), meta: {} })),
  });
});

test("half B: deferred-tool-rewrite removes a dead session's stale baseline and keeps a live session's", async () => {
  await runHalfB({
    owner: "deferred-tool-rewrite",
    ownFile: "deferred-tool-rewrite.mjs",
    keyOf: toolKey,
    canonTail: "-deferred-tool-canon.json",
    eventsTail: "-deferred-tool-events.jsonl",
    crossEvidence: (sid) => `${insertionKey(sid, "conv-b")}-insertion-events.jsonl`,
    // Headerless keys carry the raw request `model`, which may be empty or
    // hold a line break.
    extraGone: ["", "claude\nodd"].map((model) =>
      `${resolveToolRewriteSessionKey(null, { ...body("conv-f"), model })}-deferred-tool-canon.json`),
    drive: () => withEnv({ CACHE_FIX_TOOL_REWRITE: "1" }, () =>
      toolRewrite.onRequest({ body: body("driven"), headers: hdr("sess-driver"), meta: {} })),
  });
});
