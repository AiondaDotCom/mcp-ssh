/**
 * Reads `Include` lines from raw ssh_config text, following OpenSSH's rules.
 *
 * ssh-config returns the rest of an Include line as one string with quotes and
 * escapes already removed, so the path boundaries cannot be recovered from it.
 * Guessing them is unsafe: a wrong fragment can name an unrelated file, whose
 * hosts and passwords would then enter the allowlist.
 */
import { debugLog } from './platform.js';

/** One Include line and the block it stands in. */
export interface IncludeLine {
  paths: string[];
  /**
   * After how many Host/Match blocks its hosts belong, to keep them in the order
   * ssh uses. The first HostName wins, so an Include that comes before the
   * HostName of its own block goes ahead of that block.
   */
  block: number;
  /**
   * Host patterns the line applies to: those of the enclosing Host block, or `*`
   * at the top level and under `Match all`. Empty under any other Match, whose
   * criteria cannot be evaluated here.
   */
  hosts: string[];
}

/** Every Include line of a file, in file order. */
export function includeLines(content: string): IncludeLine[] {
  const includes: IncludeLine[] = [];
  let block = 0;
  let hosts = ['*'];
  let beforeHostName = false;
  for (const line of content.split('\n')) {
    // As in ssh, a keyword is quoted, or followed by a space, tab, CR or `=`.
    // After a quoted keyword, `=` is part of the first argument.
    const match = /^[ \t\r]*(?:"([a-z]+)"|([a-z]+)(?:[ \t\r]*=|[ \t\r]))[ \t\r]*([^]*)$/i.exec(line);
    if (!match) continue;
    // One keyword group and the rest take part in every match, so the assertions cannot fail.
    const keyword = (match[1] ?? match[2])!.toLowerCase();
    if (keyword === 'hostname') beforeHostName = false;
    if (keyword !== 'include' && keyword !== 'host' && keyword !== 'match') continue;

    const args = splitArguments(match[3]!.replace(/[ \t\r\f]+$/, ''));
    if (keyword === 'include') {
      if (args) includes.push({ paths: args, block: beforeHostName ? block - 1 : block, hosts });
      else debugLog(`Skipping invalid Include line: ${line}\n`);
      continue;
    }

    // ssh-config does not recognise a quoted keyword as a block, so do not count it.
    beforeHostName = match[2] !== undefined;
    if (beforeHostName) block++;
    if (keyword === 'host') hosts = args ?? [];
    else hosts = args?.length === 1 && args[0]!.toLowerCase() === 'all' ? ['*'] : [];
  }
  return includes;
}

/** ssh's Host matching: `*` and `?` are wildcards, and a matching `!pattern` vetoes the rest. */
export function matchesHostPatterns(name: string, patterns: string[]): boolean {
  let matched = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    const source = (negated ? pattern.slice(1) : pattern)
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*+/g, '.*')
      .replace(/\?/g, '.');
    if (!new RegExp(`^${source}$`, 's').test(name)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

/**
 * Port of OpenSSH's argv_split(): only space and tab separate arguments, `#` at
 * the start of an argument begins a comment, and either quote may appear
 * anywhere. Returns null where ssh rejects the line: an unterminated quote or
 * an empty argument.
 */
export function splitArguments(text: string): string[] | null {
  const args: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (isSeparator(text.charAt(i))) {
      i++;
      continue;
    }
    if (text.charAt(i) === '#') break;

    let arg = '';
    let quote = '';
    for (; i < text.length; i++) {
      const char = text.charAt(i);
      const next = text.charAt(i + 1);
      if (char === '\\' && (/["'\\]/.test(next) || (!quote && next === ' '))) {
        arg += next;
        i++;
      } else if (quote) {
        if (char === quote) quote = '';
        else arg += char;
      } else if (isSeparator(char)) {
        break;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else {
        arg += char;
      }
    }
    if (quote || !arg) return null;
    args.push(arg);
  }
  return args;
}

function isSeparator(char: string): boolean {
  return char === ' ' || char === '\t';
}
