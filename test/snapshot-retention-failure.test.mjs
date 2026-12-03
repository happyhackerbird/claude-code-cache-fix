// "A sweep failure must never reach a request" (BACKLOG.md entry, the
// retention rule), at the writer: output-guard starts its sweep on every
// enabled request, ahead of its own validation, so a sweep that throws there
// would cost the request its guard.
//
// The failure is real, not mocked: getSnapshotDir() resolves the XDG state
// root, and xdg-dirs.mjs's isolation tripwire throws there when a test runs
// without its isolated root. Unsetting the tripwire's two markers (and the
// snapshot-dir override) makes the path lookup throw before it resolves
// anything, while HOME still points at the suite's temp root.
//
// Its own file, because the sweep runs once per process per writer: in a
// process that had already driven output-guard, this request would never
// start a sweep at all, and would pass for that reason alone.

import { test } from "node:test";
import assert from "node:assert/strict";

import guard from "../proxy/extensions/output-guard.mjs";
import { statePath } from "../proxy/xdg-dirs.mjs";

const UNSET = ["CACHE_FIX_SNAPSHOT_DIR", "CACHE_FIX_TEST_HOME", "CACHE_FIX_TEST_XDG"];

test("output-guard: a sweep whose directory lookup throws costs the request nothing", async () => {
  const saved = Object.fromEntries([...UNSET, "CACHE_FIX_OUTPUT_GUARD"].map((k) => [k, process.env[k]]));
  process.env.CACHE_FIX_OUTPUT_GUARD = "1";
  for (const k of UNSET) delete process.env[k];
  try {
    // Instrument-positive: in this environment the lookup really throws.
    assert.throws(() => statePath("snapshots"), /without an isolated XDG root/);

    const ctx = {
      body: {
        model: "claude-test",
        system: [{ type: "text", text: "s" }],
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      },
      headers: { "x-claude-code-session-id": "sess-failure" },
      meta: {},
    };
    await guard.onRequest(ctx);
    assert.deepEqual(ctx.meta.outputGuardStats, { verified: true, fired: false },
      "the guard still validated this request");

    const { retentionSweepOf } = await import("../proxy/snapshot-retention.mjs");
    assert.deepEqual(await retentionSweepOf("output-guard"), { matched: 0, deleted: 0, keptLive: 0 });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
