// Fast drop-in for makefun-diff 1.0.0: run(input) returns exactly makefun-diff's
// patch of { old, new }, as one JSON string, but much faster.
//
// The reference (vendor/makefun-diff/index.js in the kit) runs Myers's greedy
// search while keeping every path's full history as a persistent linked list:
// one or two fresh objects per (depth, diagonal) visited, ~D^2/2 of them, plus
// a component object per snake. With D ~ 3800 that is ~7M allocations per
// case, and the garbage collector dominates the run.
//
// This implementation computes the same search with the same rule (the same
// iteration order, the same deletion-on-tie break, the same edge rules), but
// keeps only the furthest-reaching x per diagonal in flat Int32Array rows —
// no allocation in the inner loop — and reconstructs the one path the search
// found by walking those rows back down. Lines are interned to integer ids
// once per case, so the snakes compare ints instead of re-comparing strings.
//
// The path it finds is the reference's path, step for step: the forward
// pass makes the reference's exact choices (deletion when it reaches at
// least as far into the old text as the insertion, else the insertion; a
// move past either text's end is no candidate), and the backtrack replays
// those same choices from the stored rows. The patch writer below is the
// reference's, unchanged.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

/** The op of a kept, a deleted and an inserted line, as the patch writes them. */
const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
export function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/** The lines' integer ids, one shared table per case so equal lines share an id. */
function intern(lines, table) {
  const ids = new Int32Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let id = table.get(line);
    if (id === undefined) {
      id = table.size;
      table.set(line, id);
    }
    ids[i] = id;
  }
  return ids;
}

/**
 * The runs of the edit script of a into b: [{ kind, count }], in order.
 * a and b are Int32Array views of interned line ids. The search is Myers's
 * greedy search exactly as the reference runs it (see the header): for
 * d = 0, 1, 2, ... and each diagonal k = x - y from -d to d in steps of 2,
 * the furthest point a path of d edits reaches on k, the deletion's when
 * both reach one point, no move past either text's end, and the first path
 * to reach both ends is the script.
 *
 * rows[d] holds, per diagonal k (index j = k + d), the furthest x (old
 * lines consumed) a path of d edits reaches on k after its snake, or -1
 * where no path of d edits stands on k. The backtrack replays the search's
 * own choices from those rows.
 */
function myersRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  // Rows hold x values up to n, so 16 bits suffice while both texts stay
  // under 32767 lines; the -1 sentinel marks a diagonal no path stands on.
  const Row = n < 32767 && m < 32767 ? Int16Array : Int32Array;
  const rows = [];
  // d = 0: the snake from (0, 0) on diagonal 0.
  const row0 = new Row(1);
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) {
    x++;
    y++;
  }
  row0[0] = x;
  rows.push(row0);
  if (x === n && y === m) return [{ kind: KEEP, count: n }];
  for (let d = 1; d <= n + m; d++) {
    const prev = rows[d - 1];
    const cur = new Row(2 * d + 1);
    // Every even slot is written below (odd slots are never read); a slot
    // no path stands on is written -1, so no fill pass is needed.
    // Edge diagonal k = -d: the insertion only, from prev[0].
    {
      const k = -d;
      const v = prev[0];
      if (v >= 0 && v - (k + 1) < m) {
        let xx = v;
        let yy = xx - k;
        while (xx < n && yy < m && a[xx] === b[yy]) {
          xx++;
          yy++;
        }
        cur[0] = xx;
        if (xx === n && yy === m) {
          rows.push(cur);
          return backtrack(rows, a, b, d);
        }
      } else cur[0] = -1;
    }
    // Interior diagonals: the deletion's path stands on k - 1 at depth
    // d - 1 (row index j - 2), the insertion's on k + 1 (row index j);
    // a move past the end of its text is no candidate.
    for (let j = 2; j <= 2 * d - 2; j += 2) {
      const k = j - d;
      const del = prev[j - 2];
      const ins = prev[j];
      const delValid = del >= 0 && del < n;
      const insValid = ins >= 0 && ins - (k + 1) < m;
      if (!delValid && !insValid) {
        cur[j] = -1;
        continue;
      }
      // The candidate further into the old text, the deletion when both
      // reach one point: the deletion's x is del + 1, the insertion's ins.
      let xx;
      if (delValid && (!insValid || del + 1 >= ins)) xx = del + 1;
      else xx = ins;
      let yy = xx - k;
      while (xx < n && yy < m && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
      cur[j] = xx;
      if (xx === n && yy === m) {
        rows.push(cur);
        return backtrack(rows, a, b, d);
      }
    }
    // Edge diagonal k = d: the deletion only, from prev[2d - 2].
    {
      const k = d;
      const v = prev[2 * d - 2];
      if (v >= 0 && v < n) {
        let xx = v + 1;
        let yy = xx - k;
        while (xx < n && yy < m && a[xx] === b[yy]) {
          xx++;
          yy++;
        }
        cur[2 * d] = xx;
        if (xx === n && yy === m) {
          rows.push(cur);
          return backtrack(rows, a, b, d);
        }
      } else cur[2 * d] = -1;
    }
    rows.push(cur);
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/** The runs of the path the forward search found, from the rows it left. */
function backtrack(rows, a, b, D) {
  const n = a.length;
  const m = b.length;
  const rev = [];
  let x = n;
  let y = m;
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    let prevK;
    let isDel;
    if (k === -d) {
      prevK = k + 1;
      isDel = false;
    } else if (k === d) {
      prevK = k - 1;
      isDel = true;
    } else {
      // The same choice the forward pass made at (d, k), from the same row.
      const prev = rows[d - 1];
      const del = prev[k + d - 2];
      const ins = prev[k + d];
      const delValid = del >= 0 && del < n;
      const insValid = ins >= 0 && ins - (k + 1) < m;
      if (delValid && (!insValid || del + 1 >= ins)) {
        prevK = k - 1;
        isDel = true;
      } else {
        prevK = k + 1;
        isDel = false;
      }
    }
    const xPrev = rows[d - 1][prevK + (d - 1)];
    const yPrev = xPrev - prevK;
    const xEdit = isDel ? xPrev + 1 : xPrev;
    const snake = x - xEdit;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: isDel ? DELETE : INSERT, count: 1 });
    x = xPrev;
    y = yPrev;
  }
  // The depth-0 snake from (0, 0) to where the first edit left it.
  if (x > 0) rev.push({ kind: KEEP, count: x });
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new (the header). */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const table = new Map();
  const ai = intern(a, table);
  const bi = intern(b, table);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...myersRuns(ai.subarray(prefix, n - suffix), bi.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
