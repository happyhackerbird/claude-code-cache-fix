// Retention of the fork's own per-session files, driven through each writer's
// REAL onRequest — the entry point production calls — rather than through the
// sweep function, so these bites prove the sweep is wired, not merely written.
//
// Definition under test (BACKLOG.md, "the fork's own snapshot artifacts have NO
// retention at all"; the brief's S2): each writer removes its OWN stale files,
// and nothing else. Half A: a writer's per-session event log is removed once its
// mtime is older than 14 days (prefix-diff's SNAPSHOT_MAX_AGE_MS), by that
// writer, with no liveness check. Every file another writer owns survives every
// sweep however old it is — the 2026-08-16 defect class (BACKLOG-DONE.md).
//
// The co-tenant population is DERIVED from the writers' sources (docs/dev-loop.md,
// "a NEGATIVE bite proves its boundary only for the members it SEEDS"), never
// listed by hand, and the scan carries an instrument-positive so a scan that
// matched nothing cannot pass the boundary assertion vacuously.
//
// This file deliberately does NOT import proxy/snapshot-retention.mjs at top
// level: on code without the sweep, each bite must fail on its own assertion
// ("the aged file is still there"), not on a missing module.

import { test } from "node:test";
import assert from "node:assert/strict";
import { access, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpDir } from "../tools/tmpdir.mjs";

import insertion, { resolveInsertionSessionKey } from "../proxy/extensions/insertion-normalization.mjs";
import toolRewrite, { resolveToolRewriteSessionKey } from "../proxy/extensions/deferred-tool-rewrite.mjs";
import guard from "../proxy/extensions/output-guard.mjs";
import { resolveCaptureKey } from "../proxy/extensions/request-capture.mjs";

const DAY = 24 * 60 * 60 * 1000;
const AGED = Date.now() - 30 * DAY; // well past the 14-day age
const SID = "sess-retention-a";
const HDR = { "x-claude-code-session-id": SID };

// The conversation the bites DRIVE through onRequest. The planted files below
// are keyed on a DIFFERENT conversation, so the driven request's own writes can
// never refresh an aged file's mtime and pass a bite for the wrong reason.
const drivenBody = () => ({
  model: "claude-test",
  system: [{ type: "text", text: "driven system" }],
  messages: [{ role: "user", content: [{ type: "text", text: "driven request" }] }],
  tools: [{ name: "Bash", description: "run", input_schema: { type: "object" } }],
});
const plantedBody = {
  model: "claude-test",
  system: [{ type: "text", text: "planted system" }],
  messages: [{ role: "user", content: [{ type: "text", text: "an old conversation" }] }],
  tools: [{ name: "Bash", description: "run", input_schema: { type: "object" } }],
};

// Every session-key shape a producer in this directory generates, from the
// generators themselves where they are exported. output-guard builds its key
// inline (output-guard.mjs, `s-<sid>` or `nokey`); prefix-diff's is
// `s-` + sha256(sid).slice(0,12) or the bare 12-hex fallback.
const HDR2 = { "x-claude-code-session-id": "sess-retention-second" };
// A headerless deferred-tool key carries the raw request `model`, which may be
// empty or hold a line break (deferred-tool-rewrite.mjs, resolveToolRewriteSessionKey).
const oddModelKeys = ["", "claude\nodd"].map((model) => resolveToolRewriteSessionKey(null, { ...plantedBody, model }));

const KEY_SHAPES = [
  resolveInsertionSessionKey(HDR, plantedBody.messages, plantedBody.system),
  resolveInsertionSessionKey(null, plantedBody.messages, plantedBody.system),
  resolveToolRewriteSessionKey(HDR, plantedBody),
  resolveToolRewriteSessionKey(null, plantedBody),
  `s-${SID}`,
  "nokey",
  "s-3ce1c5cda120",
  "3ce1c5cda120",
  resolveCaptureKey(HDR, plantedBody),
  resolveCaptureKey(null, plantedBody),
];

// Per-session artifact tails, by the source file that writes them. Two
// spellings occur: a template `${key}-<tail>` and a suffix constant
// (fresh-session-sort's STATE_SUFFIX).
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

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilGone(paths, ms = 3000) {
  const t0 = Date.now();
  for (;;) {
    const left = [];
    for (const p of paths) if (await exists(p)) left.push(p);
    if (left.length === 0 || Date.now() - t0 > ms) return left;
    await new Promise((r) => setTimeout(r, 10));
  }
}

// The writers' atomic saves write `<final>.<pid>.<ms>.<rand>.tmp` and rename it
// (insertion-normalization.mjs and deferred-tool-rewrite.mjs, saveCanonical /
// saveState). An in-flight tmp is no pattern's to take, even under its own
// writer's name; only the `$` anchor keeps it out.
const tmpOf = (name) => `${name}.4242.1700000000000.abc123.tmp`;

// Plants: the writer's own aged event logs (must go), one own fresh event log
// (must stay — age is the trigger, not membership), and every OTHER writer's
// family under every key shape, plus this writer's own tmp names, aged (must
// all stay). Then drives one real request and checks all three; then a second
// request, which must not sweep again (once per process).
async function runHalfA({ owner, ownFile, ownTail, ownKeys, secondKey, drive }) {
  const dir = await tmpDir(`retention-${owner}-`);
  const saved = process.env.CACHE_FIX_SNAPSHOT_DIR;
  process.env.CACHE_FIX_SNAPSHOT_DIR = dir;
  try {
    const byOwner = await tailsByOwner();
    // Instrument-positive: the scan must see every writer this file is about.
    for (const [f, tail] of [
      ["insertion-normalization.mjs", "-insertion-events.jsonl"],
      ["deferred-tool-rewrite.mjs", "-deferred-tool-events.jsonl"],
      ["output-guard.mjs", "-guard-events.jsonl"],
      ["insertion-normalization.mjs", "-insertion-canon.json"],
      ["deferred-tool-rewrite.mjs", "-deferred-tool-canon.json"],
      ["fresh-session-sort.mjs", "-fresh-sort-relocated.json"],
      ["prefix-diff.mjs", "-last.json"],
    ]) {
      assert.ok(byOwner.get(f)?.has(tail), `the source scan must see ${f}'s ${tail}`);
    }

    const agedOwn = ownKeys.map((k) => `${k}${ownTail}`);
    for (const n of agedOwn) await plant(dir, n, AGED);
    // A second own name with a recent mtime, built from a generator key so it
    // is in scope: same shape as agedOwn[0], different conversation hash.
    const freshKey = owner === "output-guard"
      ? "s-sess-retention-fresh"
      : ownKeys[0].replace(/-[0-9a-f]{16}$/, "-0123456789abcdef");
    const freshName = `${freshKey}${ownTail}`;
    await plant(dir, freshName, Date.now() - DAY);

    const foreign = new Set(["deferred-tool-preload.json", "README", "s-3ce1c5cda120-ladder-rungs.json"]);
    for (const [f, tails] of byOwner) {
      for (const tail of tails) {
        for (const k of KEY_SHAPES) foreign.add(f === ownFile ? tmpOf(`${k}${tail}`) : `${k}${tail}`);
      }
    }
    for (const n of foreign) await plant(dir, n, AGED);

    await drive();

    const left = await waitUntilGone(agedOwn.map((n) => join(dir, n)));
    assert.deepEqual(left, [], `${owner}'s own event logs past 14 days must be removed by its first request`);

    // Settle the sweep before reading the survivors, so a sweep that trespasses
    // AFTER its own files cannot slip past by timing.
    const { retentionSweepOf } = await import("../proxy/snapshot-retention.mjs");
    await retentionSweepOf(owner);

    const names = new Set(await readdir(dir));
    assert.ok(names.has(freshName), `a ${owner} event log younger than 14 days must stay`);
    const trespass = [...foreign].filter((n) => !names.has(n));
    assert.deepEqual(trespass, [], `${owner}'s sweep removed files other writers own, or its own in-flight tmp`);

    // Once per process: a second request does not sweep. A sweep it did start,
    // awaited or detached, would take this file within the wait.
    const second = `${secondKey}${ownTail}`;
    await plant(dir, second, AGED);
    await drive();
    const gone = await waitUntilGone([join(dir, second)], 300);
    assert.deepEqual(gone, [join(dir, second)], `${owner} swept again on a second request in the same process`);
  } finally {
    if (saved === undefined) delete process.env.CACHE_FIX_SNAPSHOT_DIR;
    else process.env.CACHE_FIX_SNAPSHOT_DIR = saved;
    await rm(dir, { recursive: true, force: true });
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

test("half A: insertion-normalization removes its own event logs past 14 days, and nothing of anyone else's", async () => {
  await runHalfA({
    owner: "insertion-normalization",
    ownFile: "insertion-normalization.mjs",
    ownTail: "-insertion-events.jsonl",
    ownKeys: [KEY_SHAPES[0], KEY_SHAPES[1]],
    secondKey: resolveInsertionSessionKey(HDR2, plantedBody.messages, plantedBody.system),
    drive: () => withEnv({ CACHE_FIX_INSERTION_NORMALIZE: "1" }, () =>
      insertion.onRequest({ body: drivenBody(), headers: { ...HDR }, meta: {} })),
  });
});

test("half A: deferred-tool-rewrite removes its own event logs past 14 days, and nothing of anyone else's", async () => {
  await runHalfA({
    owner: "deferred-tool-rewrite",
    ownFile: "deferred-tool-rewrite.mjs",
    ownTail: "-deferred-tool-events.jsonl",
    ownKeys: [KEY_SHAPES[2], KEY_SHAPES[3], ...oddModelKeys],
    secondKey: resolveToolRewriteSessionKey(HDR2, plantedBody),
    drive: () => withEnv({ CACHE_FIX_TOOL_REWRITE: "1" }, () =>
      toolRewrite.onRequest({ body: drivenBody(), headers: { ...HDR }, meta: {} })),
  });
});

test("half A: output-guard removes its own event logs past 14 days, and nothing of anyone else's", async () => {
  await runHalfA({
    owner: "output-guard",
    ownFile: "output-guard.mjs",
    ownTail: "-guard-events.jsonl",
    ownKeys: [`s-${SID}`, "nokey"],
    secondKey: "s-sess-retention-second",
    // A valid body: the guard does not fire, so the sweep is the only thing
    // that can touch the directory on this request.
    drive: () => withEnv({ CACHE_FIX_OUTPUT_GUARD: "1" }, () =>
      guard.onRequest({ body: drivenBody(), headers: { ...HDR }, meta: {} })),
  });
});
