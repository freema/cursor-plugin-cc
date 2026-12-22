import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildArgs, resolveModel, runHeadless } from '../plugins/cursor/scripts/lib/cursor.mjs';
import { extractChatId, summariseEvents } from '../plugins/cursor/scripts/lib/parse.mjs';
import { HAPPY_FIXTURE, STUB_BIN, makeTempHome } from './helpers.mjs';

describe('buildArgs', () => {
  it('includes the expected flags by default', () => {
    const args = buildArgs({ prompt: 'hi', model: 'composer-2.5' });
    expect(args).toContain('-p');
    expect(args).toContain('--output-format');
    expect(args).toContain('stream-json');
    expect(args).toContain('--trust');
    expect(args).toContain('--model');
    expect(args).toContain('composer-2.5');
  });

  it('never puts the prompt on the command line (Windows 32k argv limit, #26)', () => {
    const args = buildArgs({ prompt: 'hi', model: 'composer-2.5' });
    expect(args).not.toContain('hi');
  });

  it('omits --force when force=false', () => {
    const args = buildArgs({ prompt: 'hi', model: 'auto', force: false });
    expect(args).not.toContain('--force');
  });

  it('adds --cloud and --resume when requested', () => {
    const args = buildArgs({
      prompt: 'hi',
      model: 'auto',
      cloud: true,
      resumeChatId: 'chat_xyz',
    });
    expect(args).toContain('--cloud');
    expect(args).toContain('--resume=chat_xyz');
  });

  it('adds --mode when a read-only mode is requested', () => {
    const args = buildArgs({ model: 'auto', force: false, mode: 'ask' });
    expect(args.slice(-2)).toEqual(['--mode', 'ask']);
    expect(buildArgs({ model: 'auto' })).not.toContain('--mode');
  });

  it('adds --approve-mcps when requested', () => {
    const args = buildArgs({ prompt: 'hi', model: 'auto', approveMcps: true });
    expect(args).toContain('--approve-mcps');
  });

  it('omits --approve-mcps by default', () => {
    const args = buildArgs({ prompt: 'hi', model: 'auto' });
    expect(args).not.toContain('--approve-mcps');
  });
});

describe('resolveModel', () => {
  const prevDefault = process.env.CURSOR_PLUGIN_CC_DEFAULT_MODEL;
  afterEach(() => {
    if (prevDefault === undefined) delete process.env.CURSOR_PLUGIN_CC_DEFAULT_MODEL;
    else process.env.CURSOR_PLUGIN_CC_DEFAULT_MODEL = prevDefault;
  });

  it('maps aliases to real Cursor ids', () => {
    expect(resolveModel('composer')).toBe('composer-2.5-fast');
    expect(resolveModel('composer-fast')).toBe('composer-2.5-fast');
    expect(resolveModel('fast')).toBe('composer-2.5-fast');
    expect(resolveModel('composer-full')).toBe('composer-2.5');
    expect(resolveModel('composer-2.5')).toBe('composer-2.5');
    expect(resolveModel('composer-2.5-fast')).toBe('composer-2.5-fast');
    expect(resolveModel('sonnet')).toBe('claude-4.6-sonnet-medium');
    expect(resolveModel('opus')).toBe('claude-opus-4-7-high');
    expect(resolveModel('gpt')).toBe('gpt-5.3-codex');
    expect(resolveModel('grok')).toBe('grok-4.3');
    expect(resolveModel('grok-build')).toBe('grok-build-0.1');
    expect(resolveModel('gemini')).toBe('gemini-3.1-pro');
  });

  it('keeps retired Composer ids as passthrough for older cursor-agent builds', () => {
    expect(resolveModel('composer-2')).toBe('composer-2');
    expect(resolveModel('composer-2-fast')).toBe('composer-2-fast');
    expect(resolveModel('grok-4-20')).toBe('grok-4-20');
  });

  it('defaults to auto when empty (no env override)', () => {
    delete process.env.CURSOR_PLUGIN_CC_DEFAULT_MODEL;
    expect(resolveModel(undefined)).toBe('auto');
    expect(resolveModel('')).toBe('auto');
  });

  it('honours CURSOR_PLUGIN_CC_DEFAULT_MODEL when no input is given', () => {
    process.env.CURSOR_PLUGIN_CC_DEFAULT_MODEL = 'composer';
    expect(resolveModel(undefined)).toBe('composer-2.5-fast');
    process.env.CURSOR_PLUGIN_CC_DEFAULT_MODEL = 'some-custom-id';
    expect(resolveModel('')).toBe('some-custom-id');
  });

  it('explicit input wins over the env default', () => {
    process.env.CURSOR_PLUGIN_CC_DEFAULT_MODEL = 'composer';
    expect(resolveModel('opus')).toBe('claude-opus-4-7-high');
  });

  it('passes unknown ids through unchanged', () => {
    expect(resolveModel('some-new-model')).toBe('some-new-model');
  });
});

describe('runHeadless against stub binary', () => {
  let tmp;
  const prevBin = process.env.CURSOR_AGENT_BIN;
  const prevFixture = process.env.CURSOR_AGENT_STUB_FIXTURE;

  beforeEach(() => {
    tmp = makeTempHome();
    process.env.CURSOR_AGENT_BIN = STUB_BIN;
    process.env.CURSOR_AGENT_STUB_FIXTURE = HAPPY_FIXTURE;
  });

  afterEach(() => {
    if (prevBin === undefined) delete process.env.CURSOR_AGENT_BIN;
    else process.env.CURSOR_AGENT_BIN = prevBin;
    if (prevFixture === undefined) delete process.env.CURSOR_AGENT_STUB_FIXTURE;
    else process.env.CURSOR_AGENT_STUB_FIXTURE = prevFixture;
    tmp.cleanup();
  });

  it('streams events and writes raw log', async () => {
    const logPath = `${tmp.dir}/run.ndjson`;
    const result = await runHeadless({
      prompt: 'hi',
      model: 'composer-2.5',
      force: false,
      logPath,
      timeoutSec: 10,
    });
    expect(result.exitCode).toBe(0);
    expect(result.events.length).toBeGreaterThan(0);
    const raw = readFileSync(logPath, 'utf8');
    expect(raw.split('\n').filter(Boolean).length).toBeGreaterThan(0);
    expect(extractChatId(result.events)).toBe('chat_abc123');
    const summary = summariseEvents(result.events);
    expect(summary.filesTouched.length).toBeGreaterThan(0);
  });

  it('delivers a prompt far beyond the Windows argv limit via stdin (#26)', async () => {
    const promptOut = `${tmp.dir}/prompt.txt`;
    process.env.CURSOR_AGENT_STUB_PROMPT_OUT = promptOut;
    try {
      // 8× the 32,767-char Windows command-line cap — matches MAX_DIFF_BYTES.
      const prompt = 'diff line with some content\n'.repeat(9_600);
      expect(prompt.length).toBeGreaterThan(8 * 32_767);
      const result = await runHeadless({
        prompt,
        model: 'composer-2.5',
        force: false,
        logPath: `${tmp.dir}/run.ndjson`,
        timeoutSec: 10,
      });
      expect(result.exitCode).toBe(0);
      expect(readFileSync(promptOut, 'utf8')).toBe(prompt);
    } finally {
      delete process.env.CURSOR_AGENT_STUB_PROMPT_OUT;
    }
  });
});

describe.skipIf(process.platform === 'win32')('runHeadless process lifecycle', () => {
  let tmp;
  const STUB_ENV = [
    'CURSOR_AGENT_BIN',
    'CURSOR_AGENT_STUB_FIXTURE',
    'CURSOR_AGENT_STUB_HANG',
    'CURSOR_AGENT_STUB_IGNORE_TERM',
    'CURSOR_AGENT_STUB_STDERR',
  ];
  const saved = {};

  beforeEach(() => {
    tmp = makeTempHome();
    for (const k of STUB_ENV) saved[k] = process.env[k];
    process.env.CURSOR_AGENT_BIN = STUB_BIN;
    process.env.CURSOR_AGENT_STUB_FIXTURE = HAPPY_FIXTURE;
  });

  afterEach(() => {
    for (const k of STUB_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    tmp.cleanup();
  });

  const run = (extra = {}) =>
    runHeadless({
      prompt: 'hi',
      model: 'auto',
      logPath: `${tmp.dir}/run.ndjson`,
      graceMs: 150,
      ...extra,
    });

  it('a run that reported its result but will not exit is reaped, not failed', async () => {
    process.env.CURSOR_AGENT_STUB_HANG = '1';
    const result = await run({ timeoutSec: 30 });
    expect(result.exitCode).toBe(0);
    expect(result.reaped).toBe(true);
    expect(result.killed).toBe(false);
    expect(summariseEvents(result.events).success).toBe(true);
  });

  it('escalates to SIGKILL when the process ignores SIGTERM', async () => {
    process.env.CURSOR_AGENT_STUB_HANG = '1';
    process.env.CURSOR_AGENT_STUB_IGNORE_TERM = '1';
    const started = Date.now();
    // Without the SIGKILL this never resolves: the stub outlives SIGTERM.
    const result = await run({ timeoutSec: 30 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.reaped).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('a timeout before any result marks the run as killed', async () => {
    const noResult = `${tmp.dir}/no-result.ndjson`;
    writeFileSync(noResult, '{"type":"system","subtype":"init","session_id":"chat_x"}\n');
    process.env.CURSOR_AGENT_STUB_FIXTURE = noResult;
    process.env.CURSOR_AGENT_STUB_HANG = '1';
    process.env.CURSOR_AGENT_STUB_IGNORE_TERM = '1';
    const result = await run({ timeoutSec: 0.3 });
    expect(result.killed).toBe(true);
    expect(result.reaped).toBe(false);
    expect(result.exitCode).not.toBe(0);
  });

  it('returns what cursor-agent wrote to stderr', async () => {
    process.env.CURSOR_AGENT_STUB_STDERR =
      'Error: Authentication required. Run `cursor-agent login`.';
    const result = await run({ timeoutSec: 10 });
    expect(result.exitCode).toBe(1);
    expect(result.events).toEqual([]);
    expect(result.stderr).toContain('Authentication required');
  });
});
