// Unit bites for proxy/snapshot-retention.mjs — the limits the sweep itself
// promises, independent of which writer calls it. The writers' wiring and
// their scope boundaries are bitten in snapshot-retention-wiring.test.mjs
// (event logs) and snapshot-retention-live-state.test.mjs (canonicals).
//
// Definition (the helper's header): delete only a name one of the caller's
// rules matches, only a regular file (lstat — a symlink is never followed),
// only past the rule's age; for a liveness rule, only when no `s-<sid>-` entry
// in the directory is younger than the rule's age; only if the mtime is
// unchanged on a second lstat right before the unlink; a file — or, for
// liveness, a sibling — that cannot be lstat'ed means KEEP; never throw.

import { test } from "node:test";
import assert from "node:assert/strict";
import { lstat, lutimes, mkdir, readdir, readlink, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpDir } from "../tools/tmpdir.mjs";
import { sweepOwnFiles, startRetentionSweep, retentionSweepOf } from "../proxy/snapshot-retention.mjs";

const DAY = 24 * 60 * 60 * 1000;
const AGE = { re: /^s-[a-z]+-own\.jsonl$/, maxAgeMs: 14 * DAY };
// A liveness rule over a toy family: `s-<sid>-<n>-state.json`, sid in group 1,
// or headerless `c-<n>-state.json` with no group.
const LIVE = { re: /^(?:s-([a-z-]+)-[0-9]|c-[0-9])-state\.json$/, maxAgeMs: 14 * DAY, liveness: true };

async function plant(dir, name, ageMs, now) {
  await writeFile(join(dir, name), "x");
  const t = new Date(now - ageMs);
  await utimes(join(dir, name), t, t);
}

test("only matching regular files past the age go; the boundary itself stays", async () => {
  const dir = await tmpDir("retention-unit-age-");
  const now = Date.now();
  await plant(dir, "s-old-own.jsonl", 15 * DAY, now);
  await plant(dir, "s-edge-own.jsonl", 14 * DAY, now);
  await plant(dir, "s-new-own.jsonl", 1 * DAY, now);
  await plant(dir, "s-old-other.jsonl", 15 * DAY, now);
  const res = await sweepOwnFiles(dir, [AGE], { now });
  assert.deepEqual(res, { matched: 3, deleted: 1, keptLive: 0 });
  assert.deepEqual((await readdir(dir)).sort(), ["s-edge-own.jsonl", "s-new-own.jsonl", "s-old-other.jsonl"]);
  await rm(dir, { recursive: true, force: true });
});

test("a symlink is never followed and never removed, whatever its target's age", async () => {
  const dir = await tmpDir("retention-unit-link-");
  const outside = await tmpDir("retention-unit-outside-");
  const now = Date.now();
  await plant(outside, "target.jsonl", 30 * DAY, now);
  await symlink(join(outside, "target.jsonl"), join(dir, "s-link-own.jsonl"));
  // The link itself is aged too, so neither mtime can be what keeps it.
  const t = new Date(now - 30 * DAY);
  await lutimes(join(dir, "s-link-own.jsonl"), t, t);
  const res = await sweepOwnFiles(dir, [AGE], { now });
  assert.equal(res.deleted, 0);
  assert.equal(await readlink(join(dir, "s-link-own.jsonl")), join(outside, "target.jsonl"));
  assert.ok((await lstat(join(outside, "target.jsonl"))).isFile(), "the target outside the dir is untouched");
  await rm(dir, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

// Records every unlink the sweep ATTEMPTS. A survivor alone proves little: the
// kernel refuses to unlink a directory, and the sweep swallows that error, so
// "it is still there" passes even when the sweep never checked what it was.
function recordingFs(overrides = {}) {
  const unlinked = [];
  return {
    unlinked,
    fs: {
      readdir,
      lstat,
      unlink: async (p) => {
        unlinked.push(p);
        return unlink(p);
      },
      ...overrides,
    },
  };
}

test("a directory carrying an in-scope name is not a file: never even attempted", async () => {
  const dir = await tmpDir("retention-unit-dir-");
  const now = Date.now();
  await mkdir(join(dir, "s-sub-own.jsonl"));
  const t = new Date(now - 30 * DAY);
  await utimes(join(dir, "s-sub-own.jsonl"), t, t);
  const { fs, unlinked } = recordingFs();
  const res = await sweepOwnFiles(dir, [AGE], { now, fs });
  assert.equal(res.deleted, 0);
  assert.deepEqual(unlinked, [], "the sweep must decide by lstat, not by the kernel's refusal");
  assert.deepEqual(await readdir(dir), ["s-sub-own.jsonl"]);
  await rm(dir, { recursive: true, force: true });
});

test("a file whose first lstat fails is KEPT, even when a second would succeed", async () => {
  const dir = await tmpDir("retention-unit-unstat-");
  const now = Date.now();
  await plant(dir, "s-old-own.jsonl", 30 * DAY, now);
  // Only the FIRST lstat of each path fails, so the pre-unlink re-check would
  // succeed: what keeps the file must be the first failure, not the second.
  const seen = new Set();
  const { fs, unlinked } = recordingFs({
    lstat: async (p) => {
      if (!seen.has(p)) {
        seen.add(p);
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return lstat(p);
    },
  });
  const res = await sweepOwnFiles(dir, [AGE], { now, fs });
  assert.deepEqual(res, { matched: 1, deleted: 0, keptLive: 0 });
  assert.deepEqual(unlinked, [], "could-not-verify never maps to delete");
  await rm(dir, { recursive: true, force: true });
});

test("a missing directory is the fresh-install case, not an error", async () => {
  const res = await sweepOwnFiles(join(await tmpDir("retention-unit-enoent-"), "nope"), [AGE]);
  assert.deepEqual(res, { matched: 0, deleted: 0, keptLive: 0 });
});

test("liveness: a stale file goes only when every `s-<sid>-` entry is stale; any family counts as evidence", async () => {
  const dir = await tmpDir("retention-unit-live-");
  const now = Date.now();
  await plant(dir, "s-dead-1-state.json", 30 * DAY, now);
  await plant(dir, "s-dead-2-state.json", 20 * DAY, now);
  await plant(dir, "s-dead-unrelated.log", 20 * DAY, now);
  await plant(dir, "s-live-1-state.json", 30 * DAY, now);
  // The live session's only recent file belongs to no rule at all.
  await plant(dir, "s-live-whatever.log", 1 * DAY, now);
  const res = await sweepOwnFiles(dir, [LIVE], { now });
  assert.deepEqual(res, { matched: 3, deleted: 2, keptLive: 1 });
  assert.deepEqual((await readdir(dir)).sort(), ["s-dead-unrelated.log", "s-live-1-state.json", "s-live-whatever.log"]);
  await rm(dir, { recursive: true, force: true });
});

test("liveness: a headerless name has no session to join on and is decided by its own age", async () => {
  const dir = await tmpDir("retention-unit-headerless-");
  const now = Date.now();
  await plant(dir, "c-1-state.json", 30 * DAY, now);
  await plant(dir, "c-2-state.json", 1 * DAY, now);
  const res = await sweepOwnFiles(dir, [LIVE], { now });
  assert.deepEqual(res, { matched: 2, deleted: 1, keptLive: 0 });
  assert.deepEqual(await readdir(dir), ["c-2-state.json"]);
  await rm(dir, { recursive: true, force: true });
});

test("liveness errs toward keeping: an unstattable sibling, or a session id that prefixes another", async () => {
  const dir = await tmpDir("retention-unit-keep-");
  const now = Date.now();
  await plant(dir, "s-blind-1-state.json", 30 * DAY, now);
  await plant(dir, "s-blind-sibling.log", 30 * DAY, now);
  // `s-abc-` is a prefix of session `abc-def`'s names; a recent file there
  // keeps `abc` too. Over-keeping is the accepted imprecision.
  await plant(dir, "s-abc-1-state.json", 30 * DAY, now);
  await plant(dir, "s-abc-def-1-state.json", 1 * DAY, now);
  const realLstat = lstat;
  const fs = {
    readdir,
    unlink,
    lstat: async (p) => {
      if (p.endsWith("s-blind-sibling.log")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return realLstat(p);
    },
  };
  const res = await sweepOwnFiles(dir, [LIVE], { now, fs });
  assert.equal(res.deleted, 0);
  assert.equal(res.keptLive, 2);
  await rm(dir, { recursive: true, force: true });
});

test("liveness: the window's edge — a sibling exactly 14 days old is live, one a second older is not", async () => {
  const dir = await tmpDir("retention-unit-live-edge-");
  const now = Date.now();
  await plant(dir, "s-edge-1-state.json", 30 * DAY, now);
  await plant(dir, "s-edge-sibling.log", 14 * DAY, now);
  await plant(dir, "s-over-1-state.json", 30 * DAY, now);
  await plant(dir, "s-over-sibling.log", 14 * DAY + 1000, now);
  const res = await sweepOwnFiles(dir, [LIVE], { now });
  assert.deepEqual(res, { matched: 2, deleted: 1, keptLive: 1 });
  assert.deepEqual((await readdir(dir)).sort(), ["s-edge-1-state.json", "s-edge-sibling.log", "s-over-sibling.log"]);
  await rm(dir, { recursive: true, force: true });
});

test("a file rewritten between the sweep's first and second lstat is kept", async () => {
  const dir = await tmpDir("retention-unit-race-");
  const now = Date.now();
  await plant(dir, "s-dead-1-state.json", 30 * DAY, now);
  // The second lstat of the candidate — the one taken just before unlink —
  // sees a fresh mtime: a resumed session rewrote its canonical in between.
  let seen = 0;
  const fs = {
    readdir,
    unlink,
    lstat: async (p) => {
      const st = await lstat(p);
      if (p.endsWith("s-dead-1-state.json") && ++seen === 2) return { isFile: () => true, mtimeMs: now };
      return st;
    },
  };
  const res = await sweepOwnFiles(dir, [LIVE], { now, fs });
  assert.equal(res.deleted, 0);
  assert.deepEqual(await readdir(dir), ["s-dead-1-state.json"]);
  await rm(dir, { recursive: true, force: true });
});

test("the first matching rule decides, and one pass serves both families", async () => {
  const dir = await tmpDir("retention-unit-rules-");
  const now = Date.now();
  await plant(dir, "s-old-own.jsonl", 30 * DAY, now);
  await plant(dir, "s-dead-1-state.json", 30 * DAY, now);
  let readdirs = 0;
  const fs = {
    lstat,
    unlink,
    readdir: async (d) => {
      readdirs++;
      return readdir(d);
    },
  };
  const res = await sweepOwnFiles(dir, [AGE, LIVE], { now, fs });
  assert.deepEqual(res, { matched: 2, deleted: 2, keptLive: 0 });
  assert.equal(readdirs, 1);
  await rm(dir, { recursive: true, force: true });
});

test("when two rules match one name, the FIRST decides", async () => {
  const dir = await tmpDir("retention-unit-overlap-");
  const now = Date.now();
  await plant(dir, "s-live-1-state.json", 30 * DAY, now);
  await plant(dir, "s-live-recent.log", 1 * DAY, now);
  // Both rules match the stale state file; only the liveness rule keeps it.
  const AGE_ANY_STATE = { re: /-state\.json$/, maxAgeMs: 14 * DAY };
  const keptFirst = await sweepOwnFiles(dir, [LIVE, AGE_ANY_STATE], { now });
  assert.deepEqual(keptFirst, { matched: 1, deleted: 0, keptLive: 1 });
  const goneFirst = await sweepOwnFiles(dir, [AGE_ANY_STATE, LIVE], { now });
  assert.deepEqual(goneFirst, { matched: 1, deleted: 1, keptLive: 0 });
  await rm(dir, { recursive: true, force: true });
});

test("startRetentionSweep: a run that throws SYNCHRONOUSLY never reaches the caller", async () => {
  let returned;
  assert.doesNotThrow(() => {
    returned = startRetentionSweep("unit-owner-sync", () => {
      throw new Error("getSnapshotDir blew up");
    });
  });
  assert.deepEqual(await returned, { matched: 0, deleted: 0, keptLive: 0 });
});

test("startRetentionSweep runs once per owner per process, and a failing run resolves", async () => {
  let runs = 0;
  const first = startRetentionSweep("unit-owner", async () => {
    runs++;
    throw new Error("boom");
  });
  const second = startRetentionSweep("unit-owner", async () => {
    runs++;
    return { matched: 9, deleted: 9, keptLive: 0 };
  });
  assert.equal(first, second, "the second call returns the first run, it does not start another");
  assert.deepEqual(await first, { matched: 0, deleted: 0, keptLive: 0 },
    "a failure is caught, never an unhandled rejection");
  assert.equal(runs, 1);
  assert.equal(retentionSweepOf("unit-owner"), first);
  assert.equal(retentionSweepOf("never-started"), null);
});
