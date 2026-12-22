import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PLUGIN_ROOT = fileURLToPath(new URL('../plugins/cursor/', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

describe('plugin directory layout', () => {
  // Claude Code runs `npm install` on its own when an installed plugin
  // directory holds a package.json and a lockfile. The plugin has no runtime
  // dependencies, so neither file may live there.
  it('ships no npm manifest or lockfile inside the plugin directory', () => {
    for (const name of ['package.json', 'package-lock.json', 'node_modules', 'tests']) {
      expect(existsSync(`${PLUGIN_ROOT}${name}`), name).toBe(false);
    }
  });

  it('keeps the manifest at .claude-plugin/plugin.json with the package version', () => {
    const manifest = JSON.parse(readFileSync(`${PLUGIN_ROOT}.claude-plugin/plugin.json`, 'utf8'));
    const pkg = JSON.parse(readFileSync(`${REPO_ROOT}package.json`, 'utf8'));
    expect(manifest.name).toBe('cursor');
    expect(manifest.version).toBe(pkg.version);
    expect(existsSync(`${PLUGIN_ROOT}plugin.json`)).toBe(false);
  });
});
