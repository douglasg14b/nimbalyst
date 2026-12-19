import { isReadOnlyGitCommandLine } from '../gitCommandClassifier';

/**
 * Whether a Bash command line clearly only reads, so the pre-command checkout
 * snapshot can be skipped (#2198). Deliberately conservative: an unlisted
 * program, substitution, heredoc, multi-line script, subshell, background job
 * or output redirection counts as a writer. A writer misjudged as read-only
 * loses only the snapshot's tie-breaking for that one command.
 *
 * Lives on the Electron side because the Git rule comes from
 * `gitCommandClassifier`, which runtime cannot import.
 */
const READ_ONLY_PROGRAMS = new Set([
  'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'wc', 'sort', 'uniq', 'cut', 'tr', 'find',
  'echo', 'pwd', 'cd', 'which', 'file', 'stat', 'du', 'df', 'date', 'diff', 'nl', 'basename', 'dirname',
  'realpath', 'test', 'true', 'jq', 'sed', 'awk', 'git',
]);
const FIND_WRITES = /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
/** Redirections that write nothing: to /dev/null, or between stdout and stderr. */
const HARMLESS_REDIRECT = /(?:^|\s)(?:(?:[12]?>|&>)\s*\/dev\/null|[12]?>&[12])(?=\s|$)/g;

/** Quoted text and escaped characters become `_`, keeping every offset, so segments can be cut from the original. */
function blankQuoted(command: string): string | undefined {
  let out = '';
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      if (char === quote) {
        quote = undefined;
        out += char;
      } else if (quote === '"' && char === '\\' && i + 1 < command.length) {
        out += '__';
        i++;
      } else out += '_';
      continue;
    }
    if (char === '\\' && i + 1 < command.length) {
      out += '__';
      i++;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    out += char;
  }
  return quote ? undefined : out;
}

/** Offsets of the segments between `&&`, `||`, `;` and `|`. */
function segmentRanges(blanked: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i < blanked.length; i++) {
    const pair = blanked.slice(i, i + 2);
    if (pair === '&&' || pair === '||') {
      ranges.push([start, i]);
      start = i + 2;
      i++;
    } else if (blanked[i] === ';' || blanked[i] === '|') {
      ranges.push([start, i]);
      start = i + 1;
    }
  }
  ranges.push([start, blanked.length]);
  return ranges;
}

function segmentReadsOnly(blanked: string, original: string): boolean {
  // Anything left after the harmless forms is a write (`>`, `>>`) or a background job (`&`).
  if (/[>&]/.test(blanked.replace(HARMLESS_REDIRECT, ' '))) return false;
  const tokens = blanked.trim().split(/\s+/).filter(Boolean);
  while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
  if (tokens.length === 0) return true;
  const program = tokens[0].slice(tokens[0].lastIndexOf('/') + 1).toLowerCase().replace(/\.exe$/, '');
  if (!READ_ONLY_PROGRAMS.has(program)) return false;
  const args = tokens.slice(1);
  switch (program) {
    case 'git':
      return isReadOnlyGitCommandLine(original);
    case 'find':
      return !args.some(arg => FIND_WRITES.test(arg));
    case 'sed':
      return args.some(arg => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg) || arg === '--quiet' || arg === '--silent')
        && !args.some(arg => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith('--in-place'));
    case 'awk':
      // The awk program is quoted, so read the original text: no redirection, pipe or system().
      return !/[>|]|system/.test(original);
    case 'sort':
      return !args.some(arg => /^-[a-zA-Z]*o/.test(arg) || arg.startsWith('--output'));
    case 'uniq':
      // A second operand is an output file.
      return args.filter(arg => !arg.startsWith('-')).length < 2;
    default:
      return true;
  }
}

export function isClearlyReadOnlyShellCommand(command: string): boolean {
  if (!command.trim() || /[\r\n]/.test(command) || /\$\(|`/.test(command)) return false;
  const blanked = blankQuoted(command);
  // Heredocs, here-strings, process substitution and subshells.
  if (blanked === undefined || blanked.includes('<<') || /[()]/.test(blanked)) return false;
  return segmentRanges(blanked).every(([start, end]) => segmentReadsOnly(blanked.slice(start, end), command.slice(start, end)));
}
