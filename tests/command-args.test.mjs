import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  collapsePromptArgv,
  parseCommandArgv,
  withStdinArgs,
} from '../plugins/cursor/scripts/lib/args.mjs';
import { REVIEW_HAPPY_FIXTURE, STUB_BIN, makeTempHome } from './helpers.mjs';

const PLUGIN_ROOT = fileURLToPath(new URL('../plugins/cursor', import.meta.url));
const COMMANDS_DIR = join(PLUGIN_ROOT, 'commands');
const HEREDOC = 'CURSOR_PLUGIN_CC_ARGS_EOF';

// Text a user can plausibly type or paste after a slash command. Inside
// `"$ARGUMENTS"` a shell runs the substitutions, expands the variables and
// drops the quotes.
const HOSTILE = [
  'fix `touch PWNED_TICK` so "quoted text", $HOME and $1 survive; $(touch PWNED_SUBST)',
  "second line with 'single quotes' and a \\ backslash",
].join('\n');

/** Fenced shell blocks of a command file, as `{lang, body}`. */
function shellBlocks(markdown) {
  const blocks = [];
  const re = /^```(!|bash)\n([\s\S]*?)\n```$/gm;
  let m;
  while ((m = re.exec(markdown))) blocks.push({ lang: m[1], body: m[2] });
  return blocks;
}

describe('withStdinArgs', () => {
  it('leaves argv alone without the flag', () => {
    const argv = ['--wait', '--', 'text'];
    expect(withStdinArgs(argv, () => 'ignored')).toBe(argv);
  });

  it('moves stdin behind `--`, dropping only the heredoc newline', () => {
    expect(withStdinArgs(['--wait', '--args-stdin'], () => '  a `b` $(c)\n\n')).toEqual([
      '--wait',
      '--',
      '  a `b` $(c)\n',
    ]);
  });

  it('treats the flag as user text once it sits after `--`', () => {
    const argv = ['--', 'explain', '--args-stdin'];
    expect(withStdinArgs(argv, () => 'nope')).toBe(argv);
  });

  it('gives an empty packed string for empty input', () => {
    const argv = withStdinArgs(['--args-stdin'], () => '\n');
    expect(parseCommandArgv(argv)).toEqual({ positional: [], flags: {} });
    expect(collapsePromptArgv(argv)).toEqual([]);
  });

  it('keeps leading flags as flags and the task body verbatim', () => {
    const argv = withStdinArgs(['--args-stdin'], () => `--model auto ${HOSTILE}\n`);
    expect(collapsePromptArgv(argv, ['background'])).toEqual(['--model=auto', '--', HOSTILE]);
  });
});

describe('slash command files', () => {
  const files = readdirSync(COMMANDS_DIR).filter((f) => f.endsWith('.md'));

  it('never hand $ARGUMENTS to the shell as a word', () => {
    expect(files.length).toBeGreaterThanOrEqual(11);
    for (const file of files) {
      const text = readFileSync(join(COMMANDS_DIR, file), 'utf8');
      // The old auto-executing one-liner.
      expect(text, file).not.toMatch(/!`[^`\n]*\$ARGUMENTS/);
      for (const { body } of shellBlocks(text)) {
        if (!body.includes('$ARGUMENTS')) continue;
        const lines = body.split('\n');
        const at = lines.indexOf('$ARGUMENTS');
        // Alone on its line, directly inside a quoted heredoc.
        expect(at, `${file}: $ARGUMENTS must be alone on a line`).toBeGreaterThan(0);
        expect(body.match(/\$ARGUMENTS/g)?.length, file).toBe(1);
        expect(lines[at - 1], file).toMatch(
          new RegExp(
            `^node "\\$\\{CLAUDE_PLUGIN_ROOT\\}/scripts/[a-z-]+\\.mjs" .*--args-stdin <<'${HEREDOC}'$`,
          ),
        );
        expect(lines[at + 1], file).toBe(HEREDOC);
      }
    }
  });

  it('every script a command runs accepts --args-stdin', () => {
    for (const file of files) {
      const text = readFileSync(join(COMMANDS_DIR, file), 'utf8');
      for (const { body } of shellBlocks(text)) {
        const script = body.match(/scripts\/([a-z-]+\.mjs)/)?.[1];
        if (!script || !body.includes('--args-stdin')) continue;
        const source = readFileSync(join(PLUGIN_ROOT, 'scripts', script), 'utf8');
        expect(source, script).toContain('main(withStdinArgs(process.argv.slice(2)))');
      }
    }
  });
});

describe.skipIf(process.platform === 'win32')('delegate.md run by a real shell', () => {
  let tmp;
  beforeEach(() => {
    tmp = makeTempHome();
  });
  afterEach(() => tmp.cleanup());

  it('delivers hostile text to cursor-agent verbatim and executes none of it', () => {
    const repo = join(tmp.dir, 'repo');
    mkdirSync(repo);
    const promptOut = join(tmp.dir, 'prompt.txt');
    const [{ lang, body }] = shellBlocks(readFileSync(join(COMMANDS_DIR, 'delegate.md'), 'utf8'));
    expect(lang).toBe('!');
    // Claude Code substitutes the placeholders textually, then runs the block.
    const script = body
      .replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN_ROOT)
      .replace('$ARGUMENTS', () => `--no-git-check ${HOSTILE}`);
    const res = spawnSync('bash', ['-c', script], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        CURSOR_PLUGIN_CC_HOME: join(tmp.dir, 'home'),
        CURSOR_AGENT_BIN: STUB_BIN,
        CURSOR_AGENT_STUB_FIXTURE: REVIEW_HAPPY_FIXTURE,
        CURSOR_AGENT_STUB_PROMPT_OUT: promptOut,
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(promptOut, 'utf8')).toBe(HOSTILE);
    expect(existsSync(join(repo, 'PWNED_TICK'))).toBe(false);
    expect(existsSync(join(repo, 'PWNED_SUBST'))).toBe(false);
  });
});
