import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  extractChatId,
  parseLine,
  summariseEvents,
  walkToolUses,
} from '../plugins/cursor/scripts/lib/parse.mjs';
import { FAILURE_FIXTURE, HAPPY_FIXTURE } from './helpers.mjs';

function loadFixture(path) {
  const raw = readFileSync(path, 'utf8');
  const out = [];
  for (const line of raw.split('\n')) {
    const ev = parseLine(line);
    if (ev) out.push(ev);
  }
  return out;
}

describe('parse', () => {
  it('drops empty and malformed lines', () => {
    expect(parseLine('')).toBeNull();
    expect(parseLine('   ')).toBeNull();
    expect(parseLine('not json')).toBeNull();
    expect(parseLine('null')).toBeNull();
    expect(parseLine('{"type":"x"}')?.type).toBe('x');
  });

  it('extracts chat id from the happy-path stream', () => {
    const events = loadFixture(HAPPY_FIXTURE);
    expect(extractChatId(events)).toBe('chat_abc123');
  });

  it('extracts chat id from the failure stream', () => {
    const events = loadFixture(FAILURE_FIXTURE);
    expect(extractChatId(events)).toBe('chat_fail_999');
  });

  it('returns undefined when no chat id present', () => {
    expect(extractChatId([{ type: 'assistant' }])).toBeUndefined();
  });

  it('summarises happy-path: files touched + success text', () => {
    const events = loadFixture(HAPPY_FIXTURE);
    const s = summariseEvents(events);
    expect(s.success).toBe(true);
    // Edited and deleted files, relative to the session cwd; the file that was
    // only read and the edit that failed are not "touched".
    expect(s.filesTouched.sort()).toEqual(['README.md', 'src/foo.ts', 'src/old.ts']);
    expect(s.summary).toContain('Added src/foo.ts');
  });

  it('reads tool names and inputs from real `tool_call` events, once per call', () => {
    const events = loadFixture(HAPPY_FIXTURE);
    const calls = events.flatMap((ev) => [...walkToolUses(ev)]);
    expect(calls.map((c) => c.name)).toEqual(['read', 'edit', 'edit', 'edit', 'delete']);
    expect(calls[1].input).toMatchObject({ path: '/tmp/repo/src/foo.ts' });
  });

  it('names MCP calls mcp_<server>_<tool> and exposes their arguments', () => {
    const calls = [
      ...walkToolUses({
        type: 'tool_call',
        subtype: 'started',
        call_id: 'c1',
        tool_call: {
          mcpToolCall: {
            args: {
              name: 'chrome-devtools-new_page',
              toolName: 'new_page',
              providerIdentifier: 'chrome-devtools',
              args: { url: 'http://localhost:3000' },
            },
          },
        },
      }),
    ];
    expect(calls).toEqual([
      { name: 'mcp_chrome-devtools_new_page', input: { url: 'http://localhost:3000' } },
    ]);
  });

  it('does not mistake tool output for tool calls', () => {
    // A file the agent read may itself contain event-shaped JSON.
    const calls = [
      ...walkToolUses({
        type: 'tool_call',
        subtype: 'completed',
        call_id: 'c1',
        tool_call: {
          readToolCall: {
            args: { path: 'a.json' },
            result: { success: { content: { type: 'tool_use', name: 'write', input: {} } } },
          },
        },
      }),
    ];
    expect(calls).toEqual([]);
  });

  it('counts an edit whose completion never arrived (run killed mid-call)', () => {
    const s = summariseEvents([
      {
        type: 'tool_call',
        subtype: 'started',
        call_id: 'c1',
        tool_call: { editToolCall: { args: { path: 'src/a.ts' } } },
      },
    ]);
    expect(s.filesTouched).toEqual(['src/a.ts']);
  });

  it('still tolerates Anthropic-style nested tool_use blocks', () => {
    const calls = [
      ...walkToolUses({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'write', input: { path: 'x.ts' } }] },
      }),
    ];
    expect(calls).toEqual([{ name: 'write', input: { path: 'x.ts' } }]);
  });

  it('summarises failure stream: success=false and error reason', () => {
    const events = loadFixture(FAILURE_FIXTURE);
    const s = summariseEvents(events);
    expect(s.success).toBe(false);
    expect(s.exitReason).toBe('error');
    expect(s.summary).toContain('Aborted');
  });
});
