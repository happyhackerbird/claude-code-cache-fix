// Unit bites for proxy/snapshot-retention.mjs — the limits the sweep itself
// promises, independent of which writer calls it. The writers' wiring and
// their scope boundaries are bitten in snapshot-retention-wiring.test.mjs.
//
// Definition (the helper's header): delete only a name the caller's pattern
// matches, only a regular file (lstat — a symlink is never followed), only past
// the caller's age; a file that cannot be lstat'ed is KEPT; never throw.

import { test } from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, readdir, readlink, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpDir } from "../tools/tmpdir.mjs";
import { sweepOwnFiles, startRetentionSweep, retentionSweepOf } from "../proxy/snapshot-retention.mjs";

const DAY = 24 * 60 * 60 * 1000;
const RE = /^s-[a-z]+-own\.jsonl$/;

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
  const res = await sweepOwnFiles(dir, RE, { maxAgeMs: 14 * DAY, now });
  assert.deepEqual(res, { matched: 3, deleted: 1 });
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
  const { lutimes } = await import("node:fs/promises");
  await lutimes(join(dir, "s-link-own.jsonl"), t, t);
  const res = await sweepOwnFiles(dir, RE, { maxAgeMs: 14 * DAY, now });
  assert.equal(res.deleted, 0);
  assert.equal(await readlink(join(dir, "s-link-own.jsonl")), join(outside, "target.jsonl"));
  assert.ok((await lstat(join(outside, "target.jsonl"))).isFile(), "the target outside the dir is untouched");
  await rm(dir, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

test("a directory carrying an in-scope name is not a file and stays", async () => {
  const dir = await tmpDir("retention-unit-dir-");
  const now = Date.now();
  await mkdir(join(dir, "s-sub-own.jsonl"));
  const t = new Date(now - 30 * DAY);
  await utimes(join(dir, "s-sub-own.jsonl"), t, t);
  const res = await sweepOwnFiles(dir, RE, { maxAgeMs: 14 * DAY, now });
  assert.equal(res.deleted, 0);
  assert.deepEqual(await readdir(dir), ["s-sub-own.jsonl"]);
  await rm(dir, { recursive: true, force: true });
});

test("a file that cannot be lstat'ed is KEPT, and the sweep does not throw", async () => {
  const dir = await tmpDir("retention-unit-unstat-");
  const now = Date.now();
  await plant(dir, "s-old-own.jsonl", 30 * DAY, now);
  const unlinked = [];
  const fs = {
    readdir,
    lstat: async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
    unlink: async (p) => {
      unlinked.push(p);
      return unlink(p);
    },
  };
  const res = await sweepOwnFiles(dir, RE, { maxAgeMs: 14 * DAY, now, fs });
  assert.deepEqual(res, { matched: 1, deleted: 0 });
  assert.deepEqual(unlinked, [], "could-not-verify never maps to delete");
  await rm(dir, { recursive: true, force: true });
});

test("a missing directory is the fresh-install case, not an error", async () => {
  const res = await sweepOwnFiles(join(await tmpDir("retention-unit-enoent-"), "nope"), RE, { maxAgeMs: DAY });
  assert.deepEqual(res, { matched: 0, deleted: 0 });
});

test("startRetentionSweep runs once per owner per process, and a failing run resolves", async () => {
  let runs = 0;
  const first = startRetentionSweep("unit-owner", async () => {
    runs++;
    throw new Error("boom");
  });
  const second = startRetentionSweep("unit-owner", async () => {
    runs++;
    return { matched: 9, deleted: 9 };
  });
  assert.equal(first, second, "the second call returns the first run, it does not start another");
  assert.deepEqual(await first, { matched: 0, deleted: 0 }, "a failure is caught, never an unhandled rejection");
  assert.equal(runs, 1);
  assert.equal(retentionSweepOf("unit-owner"), first);
  assert.equal(retentionSweepOf("never-started"), null);
});
