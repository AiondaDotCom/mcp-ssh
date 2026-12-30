import { describe, expect, it } from 'vitest';

import { splitArguments, topLevelIncludePaths } from './include-lines.js';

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

describe('topLevelIncludePaths', () => {
  it('should accept every keyword spelling and separator', () => {
    const content = 'Include /a\ninclude\t/b\n  INCLUDE=/c\r\nInclude = /d \t\r\nInclude /e\u00a0';
    expect(topLevelIncludePaths(content)).toEqual(['/a', '/b', '/c', '/d', '/e\u00a0']);
  });

  it('should ignore comments, other directives and an Include without a path', () => {
    expect(topLevelIncludePaths('# Include /a\nUser include\nIncluded /b\nInclude\n\nInclude /c')).toEqual(['/c']);
  });

  it('should skip an invalid line as a whole and keep the others', () => {
    expect(topLevelIncludePaths('Include /a "/b\nInclude /c')).toEqual(['/c']);
  });

  it.each(['Host x', 'host=x', 'Match all'])('should stop at the first block: %s', block => {
    expect(topLevelIncludePaths(`Include /a\n${block}\nInclude /b`)).toEqual(['/a']);
  });
});
