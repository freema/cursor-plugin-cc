import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authStatus } from '../plugins/cursor/scripts/lib/cursor.mjs';
import { main as setupMain } from '../plugins/cursor/scripts/setup.mjs';
import { STUB_BIN, makeTempHome } from './helpers.mjs';

describe('setup', () => {
  let tmp;
  const ENV = ['CURSOR_PLUGIN_CC_HOME', 'CURSOR_AGENT_BIN', 'CURSOR_AGENT_STUB_AUTH'];
  const saved = {};

  beforeEach(() => {
    tmp = makeTempHome();
    for (const k of ENV) saved[k] = process.env[k];
    process.env.CURSOR_PLUGIN_CC_HOME = tmp.dir;
    process.env.CURSOR_AGENT_BIN = STUB_BIN;
    delete process.env.CURSOR_AGENT_STUB_AUTH;
  });

  afterEach(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    tmp.cleanup();
  });

  async function runSetup() {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await setupMain([]);
      return { code, printed: out.mock.calls.map((c) => String(c[0])).join('') };
    } finally {
      out.mockRestore();
    }
  }

  it('says Ready when the CLI is installed and logged in', async () => {
    const { code, printed } = await runSetup();
    expect(code).toBe(0);
    expect(printed).toContain('✓ Cursor CLI is logged in.');
    expect(printed).toContain('Ready.');
  });

  it('does not say Ready when the CLI is logged out', async () => {
    process.env.CURSOR_AGENT_STUB_AUTH = 'out';
    const { code, printed } = await runSetup();
    expect(code).toBe(1);
    expect(printed).toContain('✗ Cursor CLI is not logged in');
    expect(printed).not.toContain('Ready.');
    expect(printed).toContain('cursor-agent login');
  });

  it('authStatus does not read "Not logged in" as logged in', async () => {
    process.env.CURSOR_AGENT_STUB_AUTH = 'out-exit0';
    expect((await authStatus()).loggedIn).toBe(false);
    delete process.env.CURSOR_AGENT_STUB_AUTH;
    expect((await authStatus()).loggedIn).toBe(true);
  });
});
