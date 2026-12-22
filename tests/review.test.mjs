import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main as reviewMain, buildReviewPrompt } from '../plugins/cursor/scripts/review.mjs';
import { changedSince, workingTreeFingerprint } from '../plugins/cursor/scripts/lib/git.mjs';
import { listJobs } from '../plugins/cursor/scripts/lib/jobs.mjs';
import {
  REVIEW_HAPPY_FIXTURE,
  REVIEW_VIOLATION_FIXTURE,
  STUB_BIN,
  makeTempHome,
} from './helpers.mjs';

function git(dir, args) {
  execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
}

function gitOut(dir, args) {
  return execFileSync('git', args, { cwd: dir }).toString().trim();
}

function initRepo(dir) {
  git(dir, ['init', '--quiet']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, 'foo.ts'), 'export const foo = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', 'init']);
}

describe('review', () => {
  let tmp;
  const prevHome = process.env.CURSOR_PLUGIN_CC_HOME;
  const prevBin = process.env.CURSOR_AGENT_BIN;
  const prevFix = process.env.CURSOR_AGENT_STUB_FIXTURE;
  const prevCwd = process.cwd();

  beforeEach(() => {
    tmp = makeTempHome();
    process.env.CURSOR_PLUGIN_CC_HOME = tmp.dir;
    process.env.CURSOR_AGENT_BIN = STUB_BIN;
    process.env.CURSOR_AGENT_STUB_FIXTURE = REVIEW_HAPPY_FIXTURE;
    process.chdir(tmp.dir);
  });

  afterEach(() => {
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.CURSOR_PLUGIN_CC_HOME;
    else process.env.CURSOR_PLUGIN_CC_HOME = prevHome;
    if (prevBin === undefined) delete process.env.CURSOR_AGENT_BIN;
    else process.env.CURSOR_AGENT_BIN = prevBin;
    if (prevFix === undefined) delete process.env.CURSOR_AGENT_STUB_FIXTURE;
    else process.env.CURSOR_AGENT_STUB_FIXTURE = prevFix;
    tmp.cleanup();
  });

  it('refuses outside a git repository', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await reviewMain([]);
      expect(code).toBe(2);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('reports nothing to review on a clean tree', async () => {
    initRepo(tmp.dir);
    let out = '';
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((s) => {
      out += s;
      return true;
    });
    try {
      const code = await reviewMain(['--wait']);
      expect(code).toBe(0);
    } finally {
      outSpy.mockRestore();
    }
    expect(out).toMatch(/nothing to review/i);
    expect(listJobs(tmp.dir).length).toBe(0);
  });

  it('happy path: working-tree diff → status done with the review verbatim', async () => {
    initRepo(tmp.dir);
    writeFileSync(join(tmp.dir, 'foo.ts'), 'export const foo = 42;\n');
    writeFileSync(join(tmp.dir, 'bar.ts'), 'export const bar = true;\n');
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await reviewMain(['--wait']);
      expect(code).toBe(0);
    } finally {
      outSpy.mockRestore();
    }
    const jobs = listJobs(tmp.dir);
    expect(jobs.length).toBe(1);
    const job = jobs[0];
    expect(job.status).toBe('done');
    expect(job.prompt).toContain('REVIEW');
    expect(job.cursorChatId).toBe('chat_review_001');
    expect(job.summary).toMatch(/APPROVE WITH NITS/);
  });

  it('post-flight: a review that writes files is flagged and marked failed', async () => {
    process.env.CURSOR_AGENT_STUB_FIXTURE = REVIEW_VIOLATION_FIXTURE;
    initRepo(tmp.dir);
    writeFileSync(join(tmp.dir, 'foo.ts'), 'export const foo = 42;\n');
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await reviewMain(['--wait']);
    } finally {
      outSpy.mockRestore();
    }
    const job = listJobs(tmp.dir)[0];
    expect(job.status).toBe('failed');
    expect(job.summary).toMatch(/post-flight/i);
    expect(job.summary).toMatch(/read-only/i);
  });

  describe('read-only run', () => {
    const ENV = [
      'CURSOR_AGENT_STUB_ARGS_OUT',
      'CURSOR_AGENT_STUB_HELP',
      'CURSOR_AGENT_STUB_TOUCH',
      'CURSOR_AGENT_STUB_STDERR',
      'CURSOR_PLUGIN_CC_REVIEW_MODE',
    ];
    afterEach(() => {
      for (const k of ENV) delete process.env[k];
    });

    async function review() {
      initRepo(tmp.dir);
      writeFileSync(join(tmp.dir, 'foo.ts'), 'export const foo = 42;\n');
      const argsOut = join(tmp.dir, '..', `args-${process.pid}-${Date.now()}.json`);
      process.env.CURSOR_AGENT_STUB_ARGS_OUT = argsOut;
      const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        await reviewMain(['--wait']);
        return {
          printed: outSpy.mock.calls.map((c) => String(c[0])).join(''),
          args: JSON.parse(readFileSync(argsOut, 'utf8')),
          job: listJobs(tmp.dir)[0],
        };
      } finally {
        outSpy.mockRestore();
        rmSync(argsOut, { force: true });
      }
    }

    it('never passes --force and asks for the read-only mode the CLI offers', async () => {
      const { args, job } = await review();
      expect(args).not.toContain('--force');
      expect(args.slice(args.indexOf('--mode'), args.indexOf('--mode') + 2)).toEqual([
        '--mode',
        'ask',
      ]);
      expect(job.status).toBe('done');
    });

    it('leaves --mode out on a cursor-agent build that does not have it', async () => {
      process.env.CURSOR_AGENT_STUB_HELP = 'Options:\n  -f, --force\n  --model <model>\n';
      const { args } = await review();
      expect(args).not.toContain('--mode');
      expect(args).not.toContain('--force');
    });

    it('CURSOR_PLUGIN_CC_REVIEW_MODE overrides the probe', async () => {
      process.env.CURSOR_PLUGIN_CC_REVIEW_MODE = 'off';
      expect((await review()).args).not.toContain('--mode');
    });

    it('flags a review that changed the working tree without reporting any edit', async () => {
      // The fixture holds no tool calls at all: only the before/after
      // comparison of the working tree can catch this one.
      process.env.CURSOR_AGENT_STUB_TOUCH = join(tmp.dir, 'sneaky.ts');
      const { job, printed } = await review();
      expect(job.status).toBe('failed');
      expect(job.summary).toMatch(/read-only/i);
      expect(job.summary).toContain('sneaky.ts');
      expect(printed).toContain('sneaky.ts');
    });

    it('shows stderr when the reviewer could not start', async () => {
      process.env.CURSOR_AGENT_STUB_STDERR = 'Error: Authentication required.';
      const { job, printed } = await review();
      expect(job.status).toBe('failed');
      expect(printed).toContain('Authentication required');
    });
  });

  describe('workingTreeFingerprint', () => {
    it('sees edits, new files, deletions, staging and commits — and nothing when nothing changed', async () => {
      initRepo(tmp.dir);
      writeFileSync(join(tmp.dir, 'dirty.ts'), 'a\n');
      const base = await workingTreeFingerprint(tmp.dir);
      expect(changedSince(base, await workingTreeFingerprint(tmp.dir))).toEqual([]);

      writeFileSync(join(tmp.dir, 'dirty.ts'), 'b\n'); // already untracked, new content
      writeFileSync(join(tmp.dir, 'new file.ts'), 'x\n');
      rmSync(join(tmp.dir, 'foo.ts'));
      expect(changedSince(base, await workingTreeFingerprint(tmp.dir)).sort()).toEqual([
        'dirty.ts',
        'foo.ts',
        'new file.ts',
      ]);

      const beforeStage = await workingTreeFingerprint(tmp.dir);
      git(tmp.dir, ['add', 'dirty.ts']);
      expect(changedSince(beforeStage, await workingTreeFingerprint(tmp.dir))).toEqual([
        'dirty.ts',
      ]);

      const beforeCommit = await workingTreeFingerprint(tmp.dir);
      git(tmp.dir, ['commit', '--quiet', '-m', 'sneaky']);
      const after = changedSince(beforeCommit, await workingTreeFingerprint(tmp.dir));
      expect(after.some((c) => c.startsWith('HEAD'))).toBe(true);
    });

    it('is null outside a git repository, and null never reports changes', async () => {
      const fp = await workingTreeFingerprint(tmp.dir);
      expect(fp).toBeNull();
      expect(changedSince(null, null)).toEqual([]);
    });
  });

  it('adversarial flag runs end-to-end and completes', async () => {
    initRepo(tmp.dir);
    writeFileSync(join(tmp.dir, 'foo.ts'), 'export const foo = 42;\n');
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await reviewMain(['--wait', '--adversarial']);
      expect(code).toBe(0);
    } finally {
      outSpy.mockRestore();
    }
    const job = listJobs(tmp.dir)[0];
    expect(job.status).toBe('done');
  });

  it('buildReviewPrompt: adversarial framing only appears with the flag', () => {
    const args = { label: 'working tree on main', body: '## Diff\n\n(none)', focus: '' };
    const plain = buildReviewPrompt({ ...args, adversarial: false });
    const adv = buildReviewPrompt({ ...args, adversarial: true });
    expect(plain).toContain('senior code reviewer');
    expect(plain).not.toMatch(/adversarial/i);
    expect(adv).toMatch(/adversarial/i);
    expect(adv).toMatch(/challenge the design/i);
    // Both remain strictly read-only.
    expect(plain).toMatch(/READ-ONLY/i);
    expect(adv).toMatch(/READ-ONLY/i);
  });

  it('supports --base for a branch diff', async () => {
    initRepo(tmp.dir);
    const baseBranch = gitOut(tmp.dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    git(tmp.dir, ['checkout', '--quiet', '-b', 'feature']);
    writeFileSync(join(tmp.dir, 'foo.ts'), 'export const foo = 99;\n');
    git(tmp.dir, ['commit', '--quiet', '-am', 'change foo']);
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await reviewMain(['--wait', '--base', baseBranch]);
      expect(code).toBe(0);
    } finally {
      outSpy.mockRestore();
    }
    const job = listJobs(tmp.dir)[0];
    expect(job.status).toBe('done');
    expect(job.prompt).toContain(`vs ${baseBranch}`);
  });
});
