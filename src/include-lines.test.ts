import { describe, expect, it } from 'vitest';

import { includeLines, matchesHostPatterns, splitArguments } from './include-lines.js';

// Expected values match what `ssh -vv -G` reports for the same line (OpenSSH 10.6p1).
describe('splitArguments', () => {
  it.each<[string, string, string[]]>([
    ['one path', '/a', ['/a']],
    ['spaces and tabs', ' /a  /b\t/c ', ['/a', '/b', '/c']],
    ['a quoted first path', '"/a b" /c', ['/a b', '/c']],
    ['several quoted paths', '"/a b" "/c d"', ['/a b', '/c d']],
    ['single quotes', "'/a b' /c", ['/a b', '/c']],
    ['the other quote inside quotes', `"/it's" '/a"b'`, ["/it's", '/a"b']],
    ['an escaped space', '/a\\ b /c', ['/a b', '/c']],
    ['a backslash before a space inside quotes', '"/a\\ b"', ['/a\\ b']],
    ['a backslash before a tab', '/a\\\t/b', ['/a\\', '/b']],
    ['escaped quotes', '\\"/a b\\"', ['"/a', 'b"']],
    ['an escaped quote inside quotes', '"/a\\" b"', ['/a" b']],
    ['an escaped single quote', "/it\\'s", ["/it's"]],
    ['an escaped backslash', '/a\\\\b', ['/a\\b']],
    ['other backslashes', 'C:\\ssh\\a.conf', ['C:\\ssh\\a.conf']],
    ['a trailing backslash', '/a\\', ['/a\\']],
    ['quotes inside a word', '/a" b"c /d', ['/a bc', '/d']],
    ['a comment', '/a # "note', ['/a']],
    ['a hash inside a word or quotes', '/a#b "/c #d"', ['/a#b', '/c #d']],
    ['a no-break space', '/a\u00a0b', ['/a\u00a0b']],
    ['nothing', '', []],
  ])('should split %s', (_name, text, expected) => {
    expect(splitArguments(text)).toEqual(expected);
  });

  it.each([
    ['an unterminated double quote', '/a "/b'],
    ['an unterminated single quote', "/a '/b"],
    ['an empty argument', '/a ""'],
  ])('should reject %s', (_name, text) => {
    expect(splitArguments(text)).toBeNull();
  });
});

describe('includeLines', () => {
  const paths = (content: string): string[] => includeLines(content).flatMap(line => line.paths);

  it('should accept every keyword spelling and separator', () => {
    const content = 'Include /a\ninclude\t/b\n  INCLUDE=/c\r\nInclude = /d \t\r\nInclude /e\u00a0';
    expect(paths(content)).toEqual(['/a', '/b', '/c', '/d', '/e\u00a0']);
  });

  it('should treat a carriage return as whitespace, not as a line end', () => {
    expect(paths('\rInclude\r/a\nInclude /b\rInclude /c')).toEqual(['/a', '/b\rInclude', '/c']);
  });

  it('should drop a form feed at the end of a line', () => {
    expect(paths('Include /a\f\nInclude /b')).toEqual(['/a', '/b']);
  });

  it('should accept a quoted keyword but not an unterminated quote', () => {
    expect(paths('"Include" /a\n"include"=/b\n"Include /c')).toEqual(['/a', '=/b']);
  });

  it('should ignore comments, other directives and an Include without a path', () => {
    expect(paths('# Include /a\nUser include\nIncluded /b\nInclude\n\nInclude /c')).toEqual(['/c']);
  });

  it('should skip an invalid line as a whole and keep the others', () => {
    expect(paths('Include /a "/b\nInclude /c')).toEqual(['/c']);
  });

  it.each<[string, string, string[]]>([
    ['a Host block', 'Host a "b c" !d', ['a', 'b c', '!d']],
    ['a Host block with other spelling', 'HOST=a # b', ['a']],
    ['a quoted keyword', '"Host" a', ['a']],
    ['an invalid Host line', 'Host "a', []],
    ['Match all', 'match ALL', ['*']],
    ['another Match', 'Match host a', []],
    ['an invalid Match line', 'Match "all', []],
  ])('should report the hosts an Include applies to: %s', (_name, block, hosts) => {
    const lines = includeLines(`Include /a\n${block}\n  Include /b`);
    expect(lines.map(line => line.hosts)).toEqual([['*'], hosts]);
  });

  it('should place an Include before its block until the HostName is set', () => {
    const content = 'Include /a\nHost x\nInclude /b\nHOSTNAME h\nInclude /c\nMatch all\nInclude /d\n"Host" y\nInclude /e';
    expect(includeLines(content).map(line => line.block)).toEqual([0, 0, 1, 1, 2]);
  });
});

// Verified with `ssh -G` (OpenSSH 10.6p1).
describe('matchesHostPatterns', () => {
  it.each<[string, string[], boolean]>([
    ['web1', ['web1'], true],
    ['web1', ['db', 'web?'], true],
    ['web1', ['w*1'], true],
    ['web1', ['*', '!web1'], false],
    ['web1', ['!web1', '*'], false],
    ['web2', ['*', '!web1'], true],
    ['web1', ['!db'], false],
    ['web1', ['WEB1'], false],
    ['web1', ['web'], false],
    ['web1', ['db,web1'], false],
    ['aXb', ['a.b'], false],
    ['web1', [], false],
  ])('should match %s against %j: %s', (name, patterns, expected) => {
    expect(matchesHostPatterns(name, patterns)).toBe(expected);
  });
});
