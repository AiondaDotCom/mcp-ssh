/**
 * Turns Include paths into files, following OpenSSH's rules: environment
 * variables, `~`, a fixed base directory and glob(7) wildcards in byte order.
 */
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, resolve, win32 } from 'node:path';
import { globSync, hasMagic, unescape } from 'glob';
import { minimatch } from 'minimatch';

import { debugLog, isCaseSensitiveFs, isWindows } from './platform.js';

/** ssh uses glob(3): no braces, no `**`, no extended patterns, case-sensitive. */
const GLOB_OPTIONS = {
  nobrace: true,
  noglobstar: true,
  noext: true,
  nocase: false,
  nocomment: true,
  nonegate: true,
  windowsPathsNoEscape: isWindows,
};

/**
 * Absolute pattern for an Include path, or null if it uses an unset variable,
 * which ssh rejects.
 *
 * ssh also expands `%` tokens, most of which depend on the host being contacted.
 * With `tokensAsWildcards` they become `*`, so the pattern covers every file they
 * could name. Otherwise they stay as they are and match nothing.
 */
export function resolveIncludePattern(
  includePath: string,
  rootConfigPath: string,
  tokensAsWildcards = false,
): string | null {
  let path = '';
  for (const [text, name] of includePath.matchAll(/\$\{([^}]*)\}?|[^$]+|\$/g)) {
    const value = name === undefined ? text : text.endsWith('}') ? process.env[name] : undefined;
    if (value === undefined) {
      debugLog(`Skipping Include path with an unset or unterminated variable: ${includePath}\n`);
      return null;
    }
    path += value;
  }
  if (tokensAsWildcards) {
    path = path.replace(/%(.)/g, (_match, token: string) =>
      token === '%' ? '%' : token === 'd' ? homedir() : '*');
  }

  const user = /^~([^\\/]*)(?=[\\/])/.exec(path);
  if (user) {
    // ssh also accepts `~name`. Another user's home directory is not known here.
    if (user[1] && user[1] !== userInfo().username) return null;
    path = homedir() + path.slice(user[0].length);
  }
  // Both checks are needed: a Windows drive-letter or UNC path is absolute even
  // when this runs on POSIX. Relative paths start in ~/.ssh, not next to the
  // including file.
  return isAbsolute(path) || win32.isAbsolute(path) ? path : resolve(dirname(rootConfigPath), path);
}

/** Paths a pattern names: glob matches in byte order, or the path itself, existing or not. */
export function listMatches(pattern: string): string[] {
  if (!hasMagic(pattern, GLOB_OPTIONS)) return [unescape(pattern, GLOB_OPTIONS)];
  return globSync(pattern, GLOB_OPTIONS)
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/** Directories in which files named by the pattern may be, and the pattern for their names. */
export function splitPattern(pattern: string): { directories: string[]; name: string } {
  return { directories: listMatches(dirname(pattern)), name: basename(pattern) };
}

/** Whether a file of this name would match, however the filesystem spells it. */
export function matchesName(name: string, pattern: string): boolean {
  const options = { ...GLOB_OPTIONS, dot: true };
  // Unfolded as well: folding `Evil` for `[!a-z]*` would hide a match ssh sees.
  return minimatch(name, pattern, options) || minimatch(foldPath(name), foldCase(pattern), options);
}

/**
 * Spelling-independent form of a path, for comparisons that must not be
 * bypassable. macOS and Windows ignore case, including pairs such as `ſ` and
 * `s` that toLowerCase() alone keeps apart. Windows also ignores trailing dots
 * and spaces, and `name:stream` addresses the file `name`.
 */
export function foldPath(path: string): string {
  const folded = foldCase(path);
  if (!isWindows) return folded;
  return folded.replace(/(?<!^[a-z]):[^\\/]*/g, '').replace(/[. ]+(?=[\\/]|$)/g, '');
}

function foldCase(text: string): string {
  if (isCaseSensitiveFs) return text;
  const folded = text.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
  // One pass is not enough for a few characters: `ẞ` becomes `ß`, and only then `ss`.
  return folded === text ? folded : foldCase(folded);
}
