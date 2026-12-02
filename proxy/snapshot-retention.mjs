// Retention for the fork's own per-session files in the shared snapshot
// directory (BACKLOG.md, "the fork's own snapshot artifacts have NO retention
// at all").
//
// prefix-diff's boot sweep bounds only prefix-diff's three artifact names, and
// its scope regex is anchored so it can never reach anyone else's
// (prefix-diff.mjs, SNAPSHOT_FILE_RE). Widening it is the one thing that site
// comments against, so the other writers in the directory each sweep their OWN
// families through this helper instead — one helper because there are more
// than three call sites (CLAUDE.md, Maintainability), never one sweep for the
// whole directory.
//
// THE SCOPE IS THE CALLER'S. Every sweep takes the writer's own name pattern,
// with the session key anchored to the shape that writer's key generator
// produces. Nothing here enumerates the directory's families, so nothing here
// can claim a co-tenant's file — the 2026-08-16 defect class (BACKLOG-DONE.md,
// "the prefix-diff boot sweep's scope regex was unanchored").
//
// WHAT THE SWEEP MAY DELETE, and why each limit exists:
//  - only a name the caller's pattern matches, read from readdir — so nothing
//    from a request body ever reaches a path here;
//  - only a regular file: lstat, never stat, so a symlink is never followed
//    and never counted;
//  - only past the caller's age, measured on that same lstat;
//  - a file it cannot lstat is KEPT. prefix-diff treats an unstattable file as
//    ancient and deletes it; for families that include live state the safe
//    answer to "could not verify" is to leave the file alone.
//
// Fail-open throughout: every error is logged under CACHE_FIX_DEBUG and
// skipped, and the sweep runs detached from the request that starts it (see
// startRetentionSweep), so neither its cost nor its failure reaches a request.

import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

const DEFAULT_FS = { readdir, lstat, unlink };

// Half A's age, for the per-session event logs: prefix-diff's
// SNAPSHOT_MAX_AGE_MS, so every diagnostic log in the directory ages out on
// one clock. Event logs are append-only diagnostics that no request ever reads
// back (BACKLOG-DONE.md, 2026-08-16: "both foreign writers only ever APPEND to
// their event log"), so age alone decides them.
export const EVENTS_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function debug(msg) {
  if (process.env.CACHE_FIX_DEBUG === "1") process.stderr.write(`[snapshot-retention] ${msg}\n`);
}

/**
 * Delete every file in `dir` whose name matches `nameRe` and whose lstat
 * mtime is older than `maxAgeMs`.
 *
 * @param {string} dir
 * @param {RegExp} nameRe  The caller's own family pattern, key-anchored.
 * @param {object} opts
 * @param {number} opts.maxAgeMs
 * @param {number} [opts.now]  Reference time in epoch ms (test seam).
 * @param {object} [opts.fs]   { readdir, lstat, unlink } (test seam).
 * @returns {Promise<{ matched: number, deleted: number }>}
 */
export async function sweepOwnFiles(dir, nameRe, { maxAgeMs, now = Date.now(), fs = DEFAULT_FS }) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (err?.code !== "ENOENT") debug(`readdir failed for ${dir}: ${err?.message ?? err}`);
    return { matched: 0, deleted: 0 };
  }
  let matched = 0;
  let deleted = 0;
  for (const name of names) {
    if (!nameRe.test(name)) continue;
    matched++;
    const path = join(dir, name);
    try {
      const st = await fs.lstat(path);
      if (!st.isFile() || now - st.mtimeMs <= maxAgeMs) continue;
      await fs.unlink(path);
      deleted++;
    } catch (err) {
      debug(`skipped ${name}: ${err?.message ?? err}`);
    }
  }
  return { matched, deleted };
}

// Once per process per owner, like prefix-diff's ensureBootSweep — but
// DETACHED: the request that triggers it does not wait. prefix-diff awaits its
// sweep, which is affordable over its own few hundred files; these families
// ran to 173k files apiece in the legacy directory. Measured 2026-12-03 on a
// synthetic 350,000-file directory (175k in scope, half aged; darwin/APFS):
// the sweep took 5.6-10.3 s, which an awaited sweep would add to the first
// request, while detached the worst event-loop delay was 89-92 ms (the
// readdir result landing) with p99 ~10 ms. The promise carries its own catch,
// so detaching cannot leak an unhandled rejection.
const started = new Map();

export function startRetentionSweep(owner, run) {
  if (!started.has(owner)) {
    started.set(owner, run().catch((err) => {
      debug(`${owner} sweep failed: ${err?.message ?? err}`);
      return { matched: 0, deleted: 0 };
    }));
  }
  return started.get(owner);
}

// Test seam: the sweep an owner started in this process, or null.
export function retentionSweepOf(owner) {
  return started.get(owner) ?? null;
}
