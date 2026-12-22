import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main as delegateMain } from '../plugins/cursor/scripts/delegate.mjs';
import { createJob, listJobs, readJob } from '../plugins/cursor/scripts/lib/jobs.mjs';
import { main as resumeMain } from '../plugins/cursor/scripts/resume.mjs';
import { HAPPY_FIXTURE, STUB_BIN, makeTempHome } from './helpers.mjs';

describe('delegate foreground', () => {
  let tmp;
  const prevHome = process.env.CURSOR_PLUGIN_CC_HOME;
  const prevBin = process.env.CURSOR_AGENT_BIN;
  const prevFix = process.env.CURSOR_AGENT_STUB_FIXTURE;
  const prevCwd = process.cwd();

  beforeEach(() => {
    tmp = makeTempHome();
    process.env.CURSOR_PLUGIN_CC_HOME = tmp.dir;
    process.env.CURSOR_AGENT_BIN = STUB_BIN;
    process.env.CURSOR_AGENT_STUB_FIXTURE = HAPPY_FIXTURE;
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

  it('runs to completion and records a finished job', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await delegateMain([
        '--no-git-check',
        '--model',
        'composer',
        '--',
        'hello world task',
      ]);
      expect(code).toBe(0);
      const printed = writeSpy.mock.calls.map((c) => String(c[0])).join('');
      // Progress lines name the tool, and the report lists what was edited.
      expect(printed).toContain('• edit\n');
      expect(printed).toContain('**Files touched:**\n- src/foo.ts\n');
    } finally {
      writeSpy.mockRestore();
    }
    const jobs = listJobs(tmp.dir);
    expect(jobs.length).toBe(1);
    const job = jobs[0];
    expect(job.status).toBe('done');
    expect(job.model).toBe('composer-2.5-fast');
    expect(job.cursorChatId).toBe('chat_abc123');
    expect(job.filesTouched).toEqual(['src/foo.ts', 'README.md', 'src/old.ts']);
  });

  it('shows what cursor-agent said on stderr when the run fails (logged out)', async () => {
    process.env.CURSOR_AGENT_STUB_STDERR =
      "Error: Authentication required. Please run 'agent login' first, or set CURSOR_API_KEY.";
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await delegateMain(['--no-git-check', '--', 'hello']);
      expect(code).not.toBe(0);
      const printed = writeSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(printed).toContain('Authentication required');
      expect(printed).toContain('cursor-agent login');
    } finally {
      writeSpy.mockRestore();
      delete process.env.CURSOR_AGENT_STUB_STDERR;
    }
    const job = listJobs(tmp.dir)[0];
    expect(job.status).toBe('failed');
    expect(job.summary).toContain('Authentication required');
  });

  it.skipIf(process.platform === 'win32')(
    'a background worker that crashes leaves a failed job with the reason',
    () => {
      // A PATH that holds `which` and nothing else: the worker finds no
      // cursor-agent at all and throws before it can start a run.
      const bin = join(tmp.dir, 'bin');
      mkdirSync(bin);
      const which = spawnSync('which', ['which'], { encoding: 'utf8' }).stdout.trim();
      symlinkSync(which, join(bin, 'which'));
      createJob({ id: 'crash1', repoPath: tmp.dir, prompt: 'x', model: 'auto', background: true });
      const env = { ...process.env, PATH: bin, CURSOR_PLUGIN_CC_REPO_ROOT: tmp.dir };
      delete env.CURSOR_AGENT_BIN;
      const script = fileURLToPath(
        new URL('../plugins/cursor/scripts/delegate.mjs', import.meta.url),
      );
      const res = spawnSync(process.execPath, [script, '--worker', 'crash1'], {
        env: { ...env, CURSOR_PLUGIN_CC_PROMPT: 'do it' },
        encoding: 'utf8',
      });
      expect(res.status).not.toBe(0);
      const job = readJob(tmp.dir, 'crash1');
      expect(job.status).toBe('failed');
      expect(job.summary).toContain('cursor-agent not found');
    },
  );

  it('refuses outside a git repo without --no-git-check', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await delegateMain(['--', 'nope']);
      expect(code).toBe(2);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('errors with exit 2 when no prompt is given', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await delegateMain(['--no-git-check']);
      expect(code).toBe(2);
    } finally {
      errSpy.mockRestore();
    }
  });

  // Regression: a numeric `--resume=<id>` used to crash with
  // `resume.trim is not a function` because the parser auto-cast it to a number.
  it('does not crash on a numeric --resume id', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await delegateMain(['--no-git-check', '--resume=12345', '--', 'follow up']);
      expect(code).toBe(0);
    } finally {
      writeSpy.mockRestore();
    }
    expect(listJobs(tmp.dir).length).toBe(1);
  });

  // Regression: `/cursor:resume <multi-word prompt>` used to send the first
  // prompt word as the chat-id because `--resume` greedily consumed it.
  it('resume.mjs preserves a multi-word non-ASCII prompt', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await resumeMain(['--no-git-check', '--', 'řekni mi něco o teto službě']);
      expect(code).toBe(0);
    } finally {
      writeSpy.mockRestore();
    }
    const jobs = listJobs(tmp.dir);
    expect(jobs.length).toBe(1);
    expect(jobs[0].prompt).toBe('řekni mi něco o teto službě');
  });
});
