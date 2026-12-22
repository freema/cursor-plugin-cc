import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { jobsDir } from './paths.mjs';
import { run } from './run.mjs';

/**
 * @param {string} [cwd]
 * @returns {Promise<boolean>}
 */
export async function isGitRepo(cwd = process.cwd()) {
  const res = await run('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd,
    timeoutMs: 3_000,
  });
  return res.exitCode === 0 && res.stdout.trim() === 'true';
}

/**
 * @param {string} [cwd]
 * @returns {Promise<string>}
 */
export async function repoRoot(cwd = process.cwd()) {
  const res = await run('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    timeoutMs: 3_000,
  });
  if (res.exitCode === 0) return res.stdout.trim() || cwd;
  return cwd;
}

// --- review-context collection ---------------------------------------------
// Helpers below gather the git state a code review needs (status, diff stat,
// diff body, untracked file contents) so the review prompt is self-contained
// and the reviewer never has to mutate the tree to see what changed.

const MAX_DIFF_BYTES = 256 * 1024;
const MAX_UNTRACKED_BYTES = 32 * 1024;
// The well-known SHA of git's empty tree — diffing against it makes a repo
// with no commits (no resolvable HEAD) show its staged files as additions.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function git(cwd, args) {
  return run('git', args, { cwd, timeoutMs: 15_000 });
}

async function diffBase(cwd) {
  const res = await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return res.exitCode === 0 && res.stdout.trim() ? 'HEAD' : EMPTY_TREE;
}

/**
 * @param {string} [cwd]
 * @returns {Promise<string>}
 */
export async function currentBranch(cwd = process.cwd()) {
  const res = await git(cwd, ['branch', '--show-current']);
  return res.stdout.trim() || 'HEAD';
}

/**
 * Best-effort detection of the repo's default branch. Returns null when none
 * of the usual suspects exist, so callers can ask the user for `--base`.
 *
 * @param {string} [cwd]
 * @returns {Promise<string|null>}
 */
export async function detectDefaultBranch(cwd = process.cwd()) {
  const sym = await git(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (sym.exitCode === 0) {
    const head = sym.stdout.trim();
    if (head.startsWith('refs/remotes/origin/')) {
      return head.replace('refs/remotes/origin/', 'origin/');
    }
  }
  for (const cand of ['main', 'master', 'trunk']) {
    const local = await git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${cand}`]);
    if (local.exitCode === 0) return cand;
    const remote = await git(cwd, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/remotes/origin/${cand}`,
    ]);
    if (remote.exitCode === 0) return `origin/${cand}`;
  }
  return null;
}

/**
 * @param {string} [cwd]
 * @returns {Promise<{staged: string[], unstaged: string[], untracked: string[], isDirty: boolean}>}
 */
export async function workingTreeStatus(cwd = process.cwd()) {
  const split = (s) => s.trim().split('\n').filter(Boolean);
  const staged = split((await git(cwd, ['diff', '--cached', '--name-only'])).stdout);
  const unstaged = split((await git(cwd, ['diff', '--name-only'])).stdout);
  const untracked = split((await git(cwd, ['ls-files', '--others', '--exclude-standard'])).stdout);
  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length + unstaged.length + untracked.length > 0,
  };
}

function looksBinary(buf) {
  const len = Math.min(buf.length, 8_000);
  for (let i = 0; i < len; i += 1) if (buf[i] === 0) return true;
  return false;
}

function section(title, body) {
  const trimmed = (body ?? '').trim();
  return `## ${title}\n\n${trimmed ? trimmed : '(none)'}\n`;
}

function capDiff(diff, maxBytes) {
  if (Buffer.byteLength(diff, 'utf8') <= maxBytes) return { text: diff, truncated: false };
  const slice = Buffer.from(diff, 'utf8').subarray(0, maxBytes).toString('utf8');
  const lastNl = slice.lastIndexOf('\n');
  return { text: slice.slice(0, lastNl > 0 ? lastNl : slice.length), truncated: true };
}

function untrackedSection(cwd, files) {
  if (files.length === 0) return '(none)';
  const parts = [];
  for (const rel of files) {
    const abs = join(cwd, rel);
    let st;
    try {
      st = statSync(abs);
    } catch {
      parts.push(`### ${rel}\n(unreadable)`);
      continue;
    }
    if (st.isDirectory()) {
      parts.push(`### ${rel}/\n(directory — contents omitted)`);
      continue;
    }
    if (st.size > MAX_UNTRACKED_BYTES) {
      parts.push(
        `### ${rel}\n(skipped: ${st.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`,
      );
      continue;
    }
    let buf;
    try {
      buf = readFileSync(abs);
    } catch {
      parts.push(`### ${rel}\n(unreadable)`);
      continue;
    }
    if (looksBinary(buf)) {
      parts.push(`### ${rel}\n(binary file)`);
      continue;
    }
    parts.push([`### ${rel}`, '```', buf.toString('utf8').trimEnd(), '```'].join('\n'));
  }
  return parts.join('\n\n');
}

/**
 * @typedef {Object} ReviewContext
 * @property {'working-tree'|'branch'} [mode]
 * @property {string} [label]      Human-readable target description.
 * @property {string} [baseRef]
 * @property {string} [body]       Markdown diff context for the prompt.
 * @property {string[]} [changedFiles]
 * @property {boolean} [truncated]
 * @property {boolean} [isEmpty]   True when there is nothing to review.
 * @property {string} [error]      Set when the target could not be resolved.
 */

/**
 * Resolve and collect the git context for a review.
 *
 * @param {string} cwd
 * @param {{scope?: 'auto'|'working-tree'|'branch', base?: string|null, maxDiffBytes?: number}} [opts]
 * @returns {Promise<ReviewContext>}
 */
export async function collectReviewContext(cwd, opts = {}) {
  const scope = opts.scope ?? 'auto';
  const base = opts.base ?? null;
  const maxDiffBytes = opts.maxDiffBytes ?? MAX_DIFF_BYTES;
  const branch = await currentBranch(cwd);

  /** @type {'working-tree'|'branch'} */
  let mode;
  let baseRef = base;
  // Reused below for working-tree mode so we don't run `git diff`/`ls-files`
  // a second time on the common auto+dirty path.
  let st;
  if (base) {
    mode = 'branch';
  } else if (scope === 'working-tree') {
    mode = 'working-tree';
  } else if (scope === 'branch') {
    mode = 'branch';
    baseRef = await detectDefaultBranch(cwd);
  } else {
    st = await workingTreeStatus(cwd);
    if (st.isDirty) {
      mode = 'working-tree';
    } else {
      mode = 'branch';
      baseRef = await detectDefaultBranch(cwd);
    }
  }

  if (mode === 'branch' && !baseRef) {
    return {
      error: 'Could not detect a default branch. Pass --base <ref> or use --scope working-tree.',
    };
  }

  if (mode === 'working-tree') {
    if (!st) st = await workingTreeStatus(cwd);
    const changedFiles = [...new Set([...st.staged, ...st.unstaged, ...st.untracked])].sort();
    if (!st.isDirty) {
      return { mode, label: `working tree on ${branch}`, changedFiles: [], isEmpty: true };
    }
    const ref = await diffBase(cwd);
    const status = (await git(cwd, ['status', '--short', '--untracked-files=all'])).stdout.trim();
    const stat = (await git(cwd, ['diff', '--stat', ref])).stdout.trim();
    const { text: diff, truncated } = capDiff(
      (await git(cwd, ['diff', '--no-ext-diff', ref])).stdout,
      maxDiffBytes,
    );
    const body = [
      section('Status', status),
      section('Diff stat', stat),
      section(
        ref === 'HEAD' ? 'Diff (tracked files vs HEAD)' : 'Diff (tracked files, no commits yet)',
        diff + (truncated ? '\n\n…[diff truncated — inspect the remaining files read-only]…' : ''),
      ),
      section('Untracked files', untrackedSection(cwd, st.untracked)),
    ].join('\n');
    return {
      mode,
      label: `working tree on ${branch} (${changedFiles.length} file(s))`,
      body,
      changedFiles,
      truncated,
      isEmpty: false,
    };
  }

  const mb = await git(cwd, ['merge-base', 'HEAD', baseRef]);
  if (mb.exitCode !== 0) {
    return { error: `Could not compute a merge-base with "${baseRef}". Is it a valid ref?` };
  }
  const range = `${baseRef}...HEAD`;
  const changedFiles = (await git(cwd, ['diff', '--name-only', range])).stdout
    .trim()
    .split('\n')
    .filter(Boolean);
  if (changedFiles.length === 0) {
    return { mode, label: `${branch} vs ${baseRef}`, baseRef, changedFiles: [], isEmpty: true };
  }
  const log = (
    await git(cwd, ['log', '--oneline', '--no-decorate', `${baseRef}..HEAD`])
  ).stdout.trim();
  const stat = (await git(cwd, ['diff', '--stat', range])).stdout.trim();
  const { text: diff, truncated } = capDiff(
    (await git(cwd, ['diff', '--no-ext-diff', range])).stdout,
    maxDiffBytes,
  );
  const body = [
    section('Commits', log),
    section('Diff stat', stat),
    section(
      `Diff (${range})`,
      diff + (truncated ? '\n\n…[diff truncated — inspect the remaining files read-only]…' : ''),
    ),
  ].join('\n');
  return {
    mode,
    label: `${branch} vs ${baseRef} (${changedFiles.length} file(s))`,
    baseRef,
    body,
    changedFiles,
    truncated,
    isEmpty: false,
  };
}

/**
 * @typedef {Object} TreeFingerprint
 * @property {string} head                 Commit HEAD points at ('' when unborn).
 * @property {Map<string, string>} files   path → status + content hash, for
 *                                         every file git reports as changed
 *                                         or untracked.
 */

/** Files above this size are compared by size and mtime, not content. */
const FINGERPRINT_MAX_BYTES = 8 * 1024 * 1024;

function real(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function fileSignature(path) {
  try {
    const st = statSync(path);
    if (!st.isFile()) return 'not-a-file';
    if (st.size > FINGERPRINT_MAX_BYTES) return `big:${st.size}:${st.mtimeMs}`;
    return createHash('sha1').update(readFileSync(path)).digest('hex');
  } catch {
    return 'missing';
  }
}

/**
 * Snapshot of everything in the working tree that differs from HEAD, to tell
 * afterwards whether a run that was supposed to be read-only changed
 * anything. Covers tracked edits, staging, deletions, untracked files and
 * new commits; files ignored by git are not seen. The plugin's own job
 * records and logs are left out, in case its home lies inside the repository.
 *
 * @param {string} cwd
 * @returns {Promise<TreeFingerprint|null>}  null when `cwd` is not a git repo.
 */
export async function workingTreeFingerprint(cwd) {
  const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status.exitCode !== 0) return null;
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  const root = top.exitCode === 0 && top.stdout.trim() ? top.stdout.trim() : cwd;
  const head = await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const own = real(dirname(jobsDir(root)));
  const realRoot = real(root);
  /** @type {Map<string, string>} */
  const files = new Map();
  const records = status.stdout.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record || record.length < 4) continue;
    const xy = record.slice(0, 2);
    const path = record.slice(3);
    // A rename or copy is followed by one more record: the original path.
    if (xy[0] === 'R' || xy[0] === 'C') i += 1;
    const abs = join(realRoot, path);
    if (abs === own || abs.startsWith(own + sep)) continue;
    files.set(path, `${xy}:${fileSignature(abs)}`);
  }
  return { head: head.exitCode === 0 ? head.stdout.trim() : '', files };
}

/**
 * What changed between two fingerprints: file paths, plus a `HEAD (…)` entry
 * when a commit was made or checked out. Empty when either side is missing.
 *
 * @param {TreeFingerprint|null} before
 * @param {TreeFingerprint|null} after
 * @returns {string[]}
 */
export function changedSince(before, after) {
  if (!before || !after) return [];
  const changed = [];
  for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
    if (before.files.get(path) !== after.files.get(path)) changed.push(path);
  }
  if (before.head !== after.head) {
    changed.push(
      `HEAD (moved from ${before.head.slice(0, 8) || 'nothing'} to ${after.head.slice(0, 8) || 'nothing'})`,
    );
  }
  return changed;
}
