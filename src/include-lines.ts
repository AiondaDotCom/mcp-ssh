/**
 * Reads `Include` lines from raw ssh_config text, following OpenSSH's rules.
 *
 * ssh-config returns the rest of an Include line as one string with quotes and
 * escapes already removed, so the path boundaries cannot be recovered from it.
 * Guessing them is unsafe: a wrong fragment can name an unrelated file, whose
 * hosts and passwords would then enter the allowlist.
 */
import { debugLog } from './platform.js';

/** Paths of every top-level Include, in file order. */
export function topLevelIncludePaths(content: string): string[] {
  const paths: string[] = [];
  for (const line of content.split('\n')) {
    // As in ssh, a keyword is quoted, or followed by a space, tab, CR or `=`.
    // After a quoted keyword, `=` is part of the first argument.
    const match = /^[ \t\r]*(?:"([a-z]+)"|([a-z]+)(?:[ \t\r]*=|[ \t\r]))[ \t\r]*([^]*)$/i.exec(line);
    if (!match) continue;
    // One keyword group and the rest take part in every match, so the assertions cannot fail.
    const keyword = (match[1] ?? match[2])!.toLowerCase();

    // From the first block on, an Include belongs to that block and may be conditional.
    if (keyword === 'host' || keyword === 'match') break;
    if (keyword !== 'include') continue;

    const args = splitArguments(match[3]!.replace(/[ \t\r\f]+$/, ''));
    if (args) paths.push(...args);
    else debugLog(`Skipping invalid Include line: ${line}\n`);
  }
  return paths;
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
