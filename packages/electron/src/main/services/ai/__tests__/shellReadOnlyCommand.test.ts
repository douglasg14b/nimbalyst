// @vitest-environment node
import { expect, it } from 'vitest';
import { isClearlyReadOnlyShellCommand } from '../shellReadOnlyCommand';

it.each([
  'cat src/a.ts',
  'cat src/a.ts | head -20',
  'grep -rn "export" src/file1.ts',
  'rg -n "a && b; c > d" packages',
  'ls src && cat src/file0.ts',
  'cd packages/electron && ls -la',
  'find . -name "*.ts" -type f | wc -l',
  'find . \\( -name a -o -name b \\)',
  "sed -n '1,40p' src/a.ts",
  'sed -n -e 5p file',
  "awk '{print $1}' file | sort | uniq -c",
  'wc -l a b 2>/dev/null',
  'ls missing > /dev/null 2>&1',
  'echo done >&2',
  'git status --porcelain',
  'git -C repo log --oneline -5 && git diff HEAD~1',
  'git log --grep "fix > feat" | head',
  'jq ".name" package.json',
  'FOO=1 cat a',
  '/usr/bin/cat a',
])('read-only: %s', command => {
  expect(isClearlyReadOnlyShellCommand(command)).toBe(true);
});

it.each([
  ['unknown program', 'pnpm test'],
  ['unknown program later in a chain', 'ls && rm -rf dist'],
  ['pipe into a writer', 'cat a | tee b'],
  ['xargs', 'find . -name x | xargs rm'],
  ['output redirection', 'cat a > b'],
  ['append redirection', 'echo x >> log.txt'],
  ['redirection without spaces', 'git diff>out.patch'],
  ['background job', 'ls & rm x'],
  ['heredoc', "cat <<'EOF'"],
  ['multi-line', 'ls\nrm x'],
  ['command substitution', 'echo $(rm x)'],
  ['substitution inside double quotes', 'echo "$(rm x)"'],
  ['backticks', 'echo `rm x`'],
  ['process substitution', 'diff <(ls a) <(ls b)'],
  ['subshell', '(cd a && make)'],
  ['unterminated quote', 'cat "a'],
  ['sed in place', "sed -i 's/a/b/' f"],
  ['sed in place with -n', "sed -n -i 's/a/b/p' f"],
  ['sed in place with suffix', "sed -i.bak -n p f"],
  ['sed --in-place', "sed -n --in-place p f"],
  ['sed without -n', "sed 's/a/b/' f"],
  ['find -exec', 'find . -name x -exec rm {} \\;'],
  ['find -delete', 'find . -name "*.tmp" -delete'],
  ['find -fprint', 'find . -fprint out.txt'],
  ['awk redirection', "awk '{print > \"out\"}' f"],
  ['awk system', "awk '{system(\"rm x\")}' f"],
  ['awk pipe', "awk '{print | \"sh\"}' f"],
  ['sort -o', 'sort -o out.txt in.txt'],
  ['uniq output operand', 'uniq in.txt out.txt'],
  ['writing git', 'git commit -am x'],
  ['writing git after a read', 'git status && git checkout main'],
  ['quoted program name', '"rm" -rf x'],
  ['empty', '   '],
])('not read-only: %s', (_label, command) => {
  expect(isClearlyReadOnlyShellCommand(command)).toBe(false);
});
