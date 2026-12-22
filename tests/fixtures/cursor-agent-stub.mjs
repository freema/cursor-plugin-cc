#!/usr/bin/env node
// Test stub for `cursor-agent`. Emits a fixture NDJSON stream chosen by
// the CURSOR_AGENT_STUB_FIXTURE env var, then exits.
import { readFileSync, writeFileSync } from 'node:fs';

// `cursor-agent status` — auth check used by authStatus(). Controlled by
// CURSOR_AGENT_STUB_AUTH: 'out' simulates a logged-out CLI, 'out-exit0' one
// that reports it with exit code 0.
if (process.argv[2] === 'status') {
  if (process.env.CURSOR_AGENT_STUB_AUTH === 'out-exit0') {
    process.stdout.write('\n ✗ Not logged in\n');
    process.exit(0);
  }
  if (process.env.CURSOR_AGENT_STUB_AUTH === 'out') {
    process.stdout.write('Not logged in\n');
    process.exit(1);
  }
  process.stdout.write('Logged in as test-stub\n');
  process.exit(0);
}

// `cursor-agent --help` — the plugin reads it to learn which flags this build
// has. CURSOR_AGENT_STUB_HELP replaces the text (e.g. an older build's help).
if (process.argv[2] === '--help') {
  process.stdout.write(
    process.env.CURSOR_AGENT_STUB_HELP ??
      'Options:\n  --mode <mode>  (choices: "plan", "ask")\n  --sandbox <mode>\n  -f, --force\n',
  );
  process.exit(0);
}

// CURSOR_AGENT_STUB_ARGS_OUT lets tests assert the flags a run was started with.
if (process.env.CURSOR_AGENT_STUB_ARGS_OUT) {
  writeFileSync(process.env.CURSOR_AGENT_STUB_ARGS_OUT, JSON.stringify(process.argv.slice(2)));
}

// A process that will not go away on SIGTERM, to exercise the SIGKILL path.
if (process.env.CURSOR_AGENT_STUB_IGNORE_TERM === '1') {
  process.on('SIGTERM', () => {});
}

// Like the real cursor-agent in print mode, the prompt arrives on stdin.
// CURSOR_AGENT_STUB_PROMPT_OUT lets tests assert what was received.
let prompt = '';
try {
  prompt = readFileSync(0, 'utf8');
} catch {
  /* stdin ignored or closed */
}
if (process.env.CURSOR_AGENT_STUB_PROMPT_OUT) {
  writeFileSync(process.env.CURSOR_AGENT_STUB_PROMPT_OUT, prompt);
}

// A run that dies before producing any event, the way a logged-out CLI does.
if (process.env.CURSOR_AGENT_STUB_STDERR) {
  process.stderr.write(process.env.CURSOR_AGENT_STUB_STDERR + '\n');
  process.exit(Number(process.env.CURSOR_AGENT_STUB_EXIT ?? 1));
}

// A "reviewer" that writes into the working tree although it was told not to.
if (process.env.CURSOR_AGENT_STUB_TOUCH) {
  writeFileSync(process.env.CURSOR_AGENT_STUB_TOUCH, 'written by the stub\n');
}

const fixture = process.env.CURSOR_AGENT_STUB_FIXTURE;
if (!fixture) {
  process.stderr.write('stub: CURSOR_AGENT_STUB_FIXTURE not set\n');
  process.exit(2);
}

let content;
try {
  content = readFileSync(fixture, 'utf8');
} catch (err) {
  process.stderr.write(`stub: failed to read fixture ${fixture}: ${err.message}\n`);
  process.exit(2);
}

const lines = content.split('\n').filter((l) => l.length > 0);
let failure = false;
for (const line of lines) {
  process.stdout.write(line + '\n');
  try {
    const parsed = JSON.parse(line);
    if (parsed && parsed.type === 'result' && parsed.is_error === true) {
      failure = true;
    }
  } catch {
    /* noop */
  }
}

if (process.env.CURSOR_AGENT_STUB_HANG === '1') {
  // Simulate cursor-agent not self-exiting after `result`.
  setInterval(() => {}, 1_000);
} else {
  process.exit(failure ? 1 : 0);
}
