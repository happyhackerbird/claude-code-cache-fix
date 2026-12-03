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
//  - only a name one of the caller's rules matches, read from readdir — so
//    nothing from a request body ever reaches a path here;
//  - only a regular file: lstat, never stat, so a symlink is never followed;
//  - only past the rule's age, measured on that same lstat;
//  - for a LIVE-STATE rule, only when no live session can still address it
//    (sessionLive below) — the done-criterion of the BACKLOG entry;
//  - only if its mtime is unchanged on a second lstat taken immediately before
//    the unlink: the sweep runs detached, so a resumed session may rewrite its
//    canonical while the sweep is between the two;
//  - a file it cannot lstat is KEPT. prefix-diff treats an unstattable file as
//    ancient and deletes it; for families that include live state the safe
//    answer to "could not verify" is to leave the file alone.
//
// Two windows stay open, both accepted (fresh-context review, 2026-12-03):
//  - a session's liveness is decided once per sweep, at its first stale file.
//    A session that resumes while a long sweep is still walking can lose a
//    stale canonical of ANOTHER of its conversations; the second lstat guards
//    only the file being deleted. The window is the sweep's own length.
//  - an atomic rename landing between the second lstat and the unlink is
//    lost. There is no compare-and-unlink to close it with; the window is the
//    gap between two syscalls, on a file that was stale and dead just before.
//
// Fail-open throughout: every error is logged under CACHE_FIX_DEBUG and
// skipped, and the sweep runs detached from the request that starts it (see
// startRetentionSweep), so neither its cost nor its failure reaches a request.

import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

const DEFAULT_FS = { readdir, lstat, unlink };
const DAY_MS = 24 * 60 * 60 * 1000;

// Half A's age, for the per-session event logs: prefix-diff's
// SNAPSHOT_MAX_AGE_MS, so every diagnostic log in the directory ages out on
// one clock. Event logs are append-only diagnostics that no request ever reads
// back (BACKLOG-DONE.md, 2026-08-16: "both foreign writers only ever APPEND to
// their event log"), so age alone decides them.
export const EVENTS_MAX_AGE_MS = 14 * DAY_MS;

// Half B's age, for live state (canonicals), decided 2026-12-03 (BACKLOG
// entry, D2). Measured on the legacy directory that day: a 14-day session
// window keeps 23,382 canonicals / 1.45 GB of 173,467 / 9.4 GB. The cache-TTL
// argument for 1 h (ttl-management caps the TTL at 1 h, and a missing canonical
// is a reset on a request that is a cache write anyway) holds for tokens but
// not for content: a missing deferred-tool baseline also drops the persisted
// tool_addition announcements from the forwarded history
// (deferred-tool-rewrite.mjs, `additions = result.action === "reset" ? [] ...`),
// so a short window would rewrite every conversation resumed after a break.
// Canonicals are also what a restart-transparent replay seeds from.
export const STATE_MAX_AGE_MS = 14 * DAY_MS;

function debug(msg) {
  if (process.env.CACHE_FIX_DEBUG === "1") process.stderr.write(`[snapshot-retention] ${msg}\n`);
}

function lowerBound(sorted, key) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * One pass over `dir`: for each name, the first matching rule decides it.
 *
 * A rule is `{ re, maxAgeMs, liveness }`. Without `liveness` a matching file
 * goes once its mtime is older than `maxAgeMs`. With it, a stale file ALSO
 * needs its session to be dead: `re` captures the session id in group 1, and
 * the session is live while any entry in the directory whose name starts
 * `s-<sid>-` — every writer's family, not only the caller's — has an mtime
 * within `maxAgeMs` (D1). insertion-normalization and deferred-tool-rewrite
 * rewrite their canonical and append their event log on every request, so a
 * session's newest file is its last request through this proxy, and that
 * record survives a restart. A name with no captured session id (a headerless
 * `c-` key) has nothing to join on and is decided by its own age (D3).
 *
 * Errs toward keeping: a sibling that cannot be lstat'ed counts as live, and
 * a prefix shared by two session ids (`abc` vs `abc-def`) keeps both.
 *
 * @param {string} dir
 * @param {Array<{ re: RegExp, maxAgeMs: number, liveness?: boolean }>} rules
 *   The caller's OWN families, key-anchored.
 * @param {object} [opts]
 * @param {number} [opts.now]  Reference time in epoch ms (test seam).
 * @param {object} [opts.fs]   { readdir, lstat, unlink } (test seam).
 * @returns {Promise<{ matched: number, deleted: number, keptLive: number }>}
 */
export async function sweepOwnFiles(dir, rules, { now = Date.now(), fs = DEFAULT_FS } = {}) {
  const result = { matched: 0, deleted: 0, keptLive: 0 };
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (err?.code !== "ENOENT") debug(`readdir failed for ${dir}: ${err?.message ?? err}`);
    return result;
  }

  // name -> lstat result, or null when it could not be lstat'ed.
  const stats = new Map();
  async function statOf(name) {
    if (!stats.has(name)) {
      let st = null;
      try {
        st = await fs.lstat(join(dir, name));
      } catch (err) {
        debug(`lstat failed for ${name}: ${err?.message ?? err}`);
      }
      stats.set(name, st);
    }
    return stats.get(name);
  }

  let sorted = null;
  const liveness = new Map();
  async function sessionLive(sid, windowMs) {
    const memo = `${windowMs}\0${sid}`;
    if (liveness.has(memo)) return liveness.get(memo);
    sorted ??= [...names].sort();
    const prefix = `s-${sid}-`;
    let live = false;
    for (let i = lowerBound(sorted, prefix); i < sorted.length && sorted[i].startsWith(prefix); i++) {
      const st = await statOf(sorted[i]);
      if (st === null || now - st.mtimeMs <= windowMs) {
        live = true;
        break;
      }
    }
    liveness.set(memo, live);
    return live;
  }

  for (const name of names) {
    let rule = null;
    let m = null;
    for (const r of rules) {
      m = r.re.exec(name);
      if (m) {
        rule = r;
        break;
      }
    }
    if (!rule) continue;
    result.matched++;
    const st = await statOf(name);
    if (st === null || !st.isFile() || now - st.mtimeMs <= rule.maxAgeMs) continue;
    if (rule.liveness && m[1] && (await sessionLive(m[1], rule.maxAgeMs))) {
      result.keptLive++;
      continue;
    }
    const path = join(dir, name);
    try {
      const again = await fs.lstat(path);
      if (!again.isFile() || again.mtimeMs !== st.mtimeMs) continue;
      await fs.unlink(path);
      result.deleted++;
    } catch (err) {
      debug(`skipped ${name}: ${err?.message ?? err}`);
    }
  }
  return result;
}

// Once per process per owner, like prefix-diff's ensureBootSweep — but
// DETACHED: the request that triggers it does not wait. prefix-diff awaits its
// sweep, which is affordable over its own few hundred files; these families
// ran to 173k files apiece in the legacy directory. Every lstat is sequential,
// deliberately, so a sweep holds one libuv thread rather than the pool.
// Measured 2026-12-03 (darwin/APFS, synthetic directories, all three writers'
// sweeps started together as a restarted proxy's first requests start them):
//  - ~47k files, the 14-day steady state the legacy directory's traffic leaves:
//    1.0-1.2 s, worst event-loop stall 14 ms, heap +76-84 MB while it runs.
//  - ~350k files: 19.7-26.4 s, worst stall 136-144 ms, heap +360 MB. Each
//    writer holds its own listing and stat map. The stall is synchronous work
//    between awaits: names no rule matches cost no await, and the first
//    liveness check sorts the whole listing once.
// Awaited, the sweep's wall time would land on the first request. The
// promise carries its own catch, so detaching cannot leak an unhandled
// rejection.
const started = new Map();

export function startRetentionSweep(owner, run) {
  if (!started.has(owner)) {
    // `run` is called INSIDE the chain, never before it: the callers build its
    // arguments in their closure (getSnapshotDir() resolves the XDG root and
    // can throw), and a synchronous throw here would leave this function, and
    // the request that called it, before any catch existed.
    started.set(owner, Promise.resolve().then(run).then(
      (res) => {
        debug(`${owner} sweep: ${res.deleted} removed, ${res.keptLive} stale kept for a live session, ${res.matched} in scope`);
        return res;
      },
      (err) => {
        debug(`${owner} sweep failed: ${err?.message ?? err}`);
        return { matched: 0, deleted: 0, keptLive: 0 };
      },
    ));
  }
  return started.get(owner);
}

// Test seam: the sweep an owner started in this process, or null.
export function retentionSweepOf(owner) {
  return started.get(owner) ?? null;
}
