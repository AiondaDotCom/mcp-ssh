import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, join, resolve } from 'node:path';

// The order in which a directory lists its files differs between filesystems, so
// return matches in reverse: only sorting can put them right.
vi.mock('glob', async () => {
  const actual = await vi.importActual<typeof import('glob')>('glob');
  return {
    ...actual,
    globSync: (pattern: string, options: object) => actual.globSync(pattern, options).sort().reverse(),
  };
});

import { foldPath, listMatches, matchesName, resolveIncludePattern, splitPattern } from './include-paths.js';

const root = resolve('/home/me/.ssh/config');

/** Loads the module as if it ran on another platform. */
async function loadAs(platform: string): Promise<typeof import('./include-paths.js')> {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  vi.resetModules();
  try {
    return await import('./include-paths.js');
  } finally {
    Object.defineProperty(process, 'platform', real);
  }
}

describe('resolveIncludePattern', () => {
  beforeEach(() => {
    vi.stubEnv('MCP_SSH_TEST_DIR', '/env dir');
    vi.stubEnv('MCP_SSH_TEST_UNSET', undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['an absolute path', '/a/b', '/a/b'],
    ['a drive letter', 'C:\\ssh\\a', 'C:\\ssh\\a'],
    ['a variable', '${MCP_SSH_TEST_DIR}/x/${MCP_SSH_TEST_DIR}', '/env dir/x//env dir'],
    ['a dollar sign without braces', '/a/$HOME/$', '/a/$HOME/$'],
    ['a percent token', '/a/%h', '/a/%h'],
    ['a relative path', 'conf.d/*', join(resolve('/home/me/.ssh'), 'conf.d', '*')],
    ['a home path', '~/x', `${homedir()}/x`],
    ['a home path with the user name', `~${userInfo().username}/x`, `${homedir()}/x`],
  ])('should resolve %s', (_name, path, expected) => {
    expect(resolveIncludePattern(path, root)).toBe(expected);
  });

  it.each(['${MCP_SSH_TEST_UNSET}/a', '/a/${MCP_SSH_TEST_DIR', '~no-such-user/a'])('should not resolve %s', path => {
    expect(resolveIncludePattern(path, root)).toBeNull();
  });

  it('should turn tokens into wildcards on request', () => {
    expect(resolveIncludePattern('/a/%h-%%-%r', root, true)).toBe('/a/*-%-*');
    expect(resolveIncludePattern('%d/a', root, true)).toBe(`${homedir()}/a`);
  });
});

describe('listMatches', () => {
  let dir: string;
  const names = (pattern: string): string[] => listMatches(`${dir}/${pattern}`).map(path => basename(path));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-ssh-glob-')).replace(/\\/g, '/');
    // Created out of order: directory order must not leak into the result.
    for (const name of ['b', 'a2', '_z', 'a10', 'Z1', '.hidden', '{a,b}', 'é']) writeFileSync(join(dir, name), '');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b'), '');
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it.each<[string, string[]]>([
    ['*', ['Z1', '_z', 'a10', 'a2', 'b', 'sub', '{a,b}', 'é']],
    ['a*', ['a10', 'a2']],
    ['A*', []],
    ['[ab]*', ['a10', 'a2', 'b']],
    ['[!ab]?', ['Z1', '_z']],
    ['{a,b}*', ['{a,b}']],
    ['**/b', ['b']],
    ['missing', ['missing']],
    ['[b]', ['b']],
  ])('should list %s in byte order, as ssh does', (pattern, expected) => {
    expect(names(pattern)).toEqual(expected);
  });

  it('should split a pattern into its directories and the name', () => {
    const { directories, name } = splitPattern(`${dir}/s*/*.conf`);
    expect(directories.map(path => basename(path))).toEqual(['sub']);
    expect(name).toBe('*.conf');
  });
});

describe('spelling-independent comparison', () => {
  it('should keep case on Linux', async () => {
    const paths = await loadAs('linux');
    expect(paths.foldPath('/A/.SSH')).toBe('/A/.SSH');
    expect(paths.matchesName('A.conf', '*.CONF')).toBe(false);
  });

  it('should ignore case and equivalent characters on macOS', async () => {
    const paths = await loadAs('darwin');
    expect(paths.foldPath('/a/.\u017fSH')).toBe('/a/.ssh');
    expect(paths.foldPath('/e\u0301')).toBe(paths.foldPath('/\u00c9'));
    expect(paths.foldPath('/a:b./c ')).toBe('/a:b./c ');
    expect(paths.matchesName('A.conf', '[a-c].CONF')).toBe(true);
    expect(paths.matchesName('Evil.conf', '[!a-z]*.conf')).toBe(true);
    expect(paths.foldPath('STRA\u1e9eE')).toBe(paths.foldPath('stra\u00dfe'));
  });

  it('should ignore trailing dots, spaces and streams on Windows', async () => {
    const paths = await loadAs('win32');
    expect(paths.foldPath('C:\\Me\\.ssh. \\config::$DATA')).toBe('c:\\me\\.ssh\\config');
    expect(paths.matchesName('hosts.conf. ', '*.conf')).toBe(true);
  });

  it('should match hidden names and treat # and ! literally', () => {
    expect(matchesName('.a', '*')).toBe(true);
    expect(matchesName('#a', '#a')).toBe(true);
    expect(matchesName('b', '!a')).toBe(false);
    expect(foldPath('/a')).toBe('/a');
  });
});
