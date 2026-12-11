// The config.import hook check (docs/CLAUDE_CONFIG.md, "Hooks"). After the user's
// Claude config is unpacked, every user-level command hook in the copied
// settings files is checked once inside the dev container, as the session user,
// with the CLI's PATH. A hook that cannot start is removed from the session's
// copy and reported; nothing is ever run at hook time.
//
// The CLI on Linux runs a hook's command with `/bin/sh -c` (observed with the
// pinned CLI, whatever $SHELL is and whether bash exists), an exec-form hook
// (`args`) directly, and a `"shell": "powershell"` hook with pwsh or powershell.
import type { HookCheckReport, HookCheckResult } from '../../protocol/claudeConfig.ts';
import { ensureOk, type CommandResult, type CommandRunner } from '../command.ts';
import { CLI_PATH_PRELUDE, inHost, type ExecTarget } from '../exec.ts';

/** The copied settings files whose hooks are checked: the user's own, never the project's. */
export const HOOK_SETTINGS_FILES: readonly string[] = ['settings.json', 'settings.local.json'];

/** How the in-container check treats a hook. */
export interface HookPlan {
  /**
   * shell: a simple `sh -c` command, fully checked. compound: one with
   * operators, substitutions or redirections, only parsed and its first word
   * looked up. exec: an `args` hook, spawned without a shell. powershell: only
   * the PowerShell executable is looked up.
   */
  kind: 'shell' | 'compound' | 'exec' | 'powershell';
  /** The command as the CLI gets it, for `sh -n -c`. */
  command: string;
  /** The program and its arguments, quotes removed; a compound command has at most its first word. */
  words: string[];
  /** Set when the hook fails without a look inside the container. */
  reason?: string;
}

const OPERATORS = new Set([';', '&', '|', '<', '>', '(', ')', '`', '\n']);
/** First words that are shell syntax, not programs. `[[` is not here: /bin/sh may lack it. */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'case', 'esac', 'while', 'until', 'for', 'in', '{', '}', '!', 'function', 'select', 'time']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/**
 * A drive (C:\, or C:/ with a capital letter) or UNC (\\server\share) path at
 * the start of a word; a lower-case x:/ is more often sed or a URL-ish value.
 */
const WINDOWS_PATH = /(?:^|[\s"'=])((?:[A-Za-z]:\\|[A-Z]:\/|\\\\[\w.-]+\\)[^\s"';|&<>]*)/;

/**
 * Splits a shell command into words the way sh would, without expanding
 * anything but a leading unquoted `~` (written as $HOME). Stops at the first
 * operator, substitution or redirection and calls the command compound.
 */
export function shellWords(command: string): { words: string[]; compound: boolean } {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let compound = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  for (let i = 0; i < command.length && !compound; i++) {
    const c = command[i];
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) { compound = true; break; }
      word += command.slice(i + 1, close);
      inWord = true;
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        const d = command[j];
        if (d === '\\' && j + 1 < command.length && '"\\$`\n'.includes(command[j + 1])) {
          word += command[++j];
          continue;
        }
        if (d === '`' || (d === '$' && command[j + 1] === '(')) compound = true;
        word += d;
      }
      if (j >= command.length) compound = true;
      inWord = true;
      i = j;
    } else if (c === '\\') {
      if (i + 1 < command.length) word += command[++i];
      inWord = true;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (OPERATORS.has(c) || (c === '$' && command[i + 1] === '(')) {
      compound = true;
    } else if (c === '#' && !inWord) {
      break;
    } else if (c === '~' && !inWord && (i + 1 === command.length || command[i + 1] === '/' || command[i + 1] === ' ')) {
      word += '$HOME';
      inWord = true;
    } else {
      word += c;
      inWord = true;
    }
  }
  endWord();
  return { words, compound };
}

/** A command hook as it appears in settings (`type: "command"`). */
export interface CommandHook {
  type: 'command';
  command: string;
  args?: unknown;
  shell?: unknown;
}

export function isCommandHook(value: unknown): value is CommandHook {
  const h = value as CommandHook | null;
  return !!h && typeof h === 'object' && h.type === 'command' && typeof h.command === 'string';
}

/** The command as the report shows it: an exec-form hook's args appended. */
export function hookDisplay(hook: CommandHook): string {
  return Array.isArray(hook.args) ? [hook.command, ...hook.args.map(String)].join(' ') : hook.command;
}

export function planHook(hook: CommandHook): HookPlan {
  if (Array.isArray(hook.args)) {
    const words = [hook.command, ...hook.args.map(String)];
    const windows = words.find((w) => WINDOWS_PATH.test(w));
    return { kind: 'exec', command: hook.command, words, ...(windows ? { reason: `${windows} is a Windows path` } : {}) };
  }
  if (hook.shell === 'powershell') return { kind: 'powershell', command: hook.command, words: [] };
  const windows = WINDOWS_PATH.exec(hook.command);
  if (windows) return { kind: 'shell', command: hook.command, words: [], reason: `${windows[1]} is a Windows path` };
  const split = shellWords(hook.command);
  let words = split.words;
  let nodeOptions = false;
  while (words.length > 0 && ASSIGNMENT.test(words[0])) {
    nodeOptions ||= words[0].startsWith('NODE_OPTIONS=');
    words = words.slice(1);
  }
  if (words.length > 0 && KEYWORDS.has(words[0])) return { kind: 'compound', command: hook.command, words: [] };
  // NODE_OPTIONS can change how a script loads, so only the program is judged.
  if (split.compound || nodeOptions) return { kind: 'compound', command: hook.command, words: words.slice(0, 1) };
  return { kind: 'shell', command: hook.command, words };
}

/**
 * The verdict script, run by /bin/sh in the dev container as the session user
 * in the workspace. Hook i comes in NIMHOOK_<i>_KIND, _CMD, _N and _<j> (its
 * words), NIMHOOK_COUNT hooks in all; values never travel on argv. It prints
 * `<i> ok` or `<i> fail <reason>` per hook. It never runs a hook: commands are
 * only parsed (`sh -n`), programs looked up, an interpreter's script tested and
 * syntax-checked (`node --check`, a Python ast parse, `sh -n`). When unsure, ok.
 */
export const HOOK_CHECK_SCRIPT = `${CLI_PATH_PRELUDE}
CLAUDE_PROJECT_DIR=$PWD
CR=$(printf '\\r')
PY_CHECK='import ast,sys; ast.parse(open(sys.argv[1],"rb").read(), sys.argv[1])'
TS_CHECK='const fs=require("node:fs"),m=require("node:module"),cp=require("node:child_process");
const f=process.argv[1];
if(!process.features.typescript){console.log("node "+process.version+" cannot run TypeScript");process.exit(1)}
if(typeof m.stripTypeScriptTypes!=="function")process.exit(0);
let js;
try{js=m.stripTypeScriptTypes(fs.readFileSync(f,"utf8"))}catch(e){if(!/TYPESCRIPT_SYNTAX/.test(String(e.code)))process.exit(0);console.log(String(e.message).split("\\n")[0]);process.exit(1)}
const r=["module","commonjs"].map(t=>cp.spawnSync(process.execPath,["--check","--input-type="+t],{input:js,encoding:"utf8"}));
if(r.some(x=>x.status===0||x.error))process.exit(0);
console.log(r[0].stderr);process.exit(1)'

# The last line of $1 that names an error, else its first line.
errline() {
  f=; l=
  while IFS= read -r ln; do
    [ -n "$ln" ] || continue
    [ -n "$f" ] || f=$ln
    case $ln in *rror*) l=$ln ;; esac
  done <<EOF
$1
EOF
  printf '%s' "\${l:-$f}"
}

# x = $1 with a leading $HOME, \${HOME}, $CLAUDE_PROJECT_DIR or \${CLAUDE_PROJECT_DIR} expanded.
expand() {
  x=$1
  for v in HOME CLAUDE_PROJECT_DIR; do
    eval "val=\\$$v"
    for p in "\\$$v" "\\\${$v}"; do
      case $x in
        "$p") x=$val; return ;;
        "$p"/*) x=$val/\${x#"$p"/}; return ;;
      esac
    done
  done
}

# A #! line in $1: its interpreter must exist. Sets si to it.
shebang() {
  sf=$1; line=
  [ "$(head -c 2 "$sf" 2>/dev/null)" = '#!' ] || return 0
  IFS= read -r line < "$sf"
  case $line in *"$CR"*) echo "$sf has Windows line endings (its #! line ends in CR)"; return 1 ;; esac
  set -f; set -- \${line#??}; set +f
  [ $# -gt 0 ] || return 0
  [ -x "$1" ] || { echo "$1, the interpreter in the #! line of $sf, does not exist"; return 1; }
  si=$1
  case \${1##*/} in
    env)
      shift
      while [ $# -gt 0 ]; do case $1 in -*|*=*) shift ;; *) break ;; esac; done
      [ $# -gt 0 ] || return 0
      si=$(command -v "$1" 2>/dev/null) || { echo "$1, the interpreter in the #! line of $sf, is not on PATH"; return 1; } ;;
  esac
}

# The program $1 can start. Sets pp to its path (when it has one) and si to its #! interpreter.
program() {
  pp=
  case $1 in
    */*)
      [ -e "$1" ] || { echo "$1 does not exist"; return 1; }
      [ ! -d "$1" ] || { echo "$1 is a directory"; return 1; }
      [ -x "$1" ] || { echo "$1 is not executable"; return 1; }
      pp=$1 ;;
    *)
      pp=$(command -v "$1" 2>/dev/null) || { echo "$1: command not found"; return 1; }
      case $pp in /*) ;; *) pp=; return 0 ;; esac ;;
  esac
  shebang "$pp"
}

# The interpreter $1 can load the script $2 (syntax only).
loads() {
  case \${1##*/} in
    node|nodejs)
      case $2 in
        *.ts|*.mts|*.cts) out=$("$1" --no-warnings -e "$TS_CHECK" "$2" 2>&1) ;;
        *) out=$("$1" --check "$2" 2>&1) ;;
      esac ;;
    python|python3|python3.*) out=$("$1" -I -c "$PY_CHECK" "$2" 2>&1) ;;
    sh|bash|dash|ash|ksh|mksh|zsh) out=$("$1" -n "$2" 2>&1) ;;
    *) return 0 ;;
  esac || { echo "\${1##*/} cannot load $2: $(errline "$out")"; return 1; }
}

check() {
  eval "kind=\\$NIMHOOK_$1_KIND cmd=\\$NIMHOOK_$1_CMD n=\\$NIMHOOK_$1_N"
  case $kind in
    powershell)
      command -v pwsh >/dev/null 2>&1 || command -v powershell >/dev/null 2>&1 \\
        || { echo 'it sets "shell": "powershell", and neither pwsh nor powershell is on PATH'; return 1; }
      return 0 ;;
    shell|compound)
      out=$(/bin/sh -n -c "$cmd" 2>&1) || { echo "/bin/sh cannot parse it: $(errline "$out")"; return 1; } ;;
  esac
  [ "\${n:-0}" -gt 0 ] || return 0
  eval "w=\\$NIMHOOK_$1_0"; expand "$w"; prog=$x
  case $prog in *'$'*|*'\`'*) return 0 ;; esac
  si=
  program "$prog" || return 1
  [ "$kind" != compound ] || return 0
  case \${prog##*/} in
    node|nodejs|python|python3|python3.*|sh|bash|dash|ash|ksh|mksh|zsh)
      # Only a script given as the first argument is judged: options before it
      # can change how it loads, and other arguments may name files yet to exist.
      [ "$n" -gt 1 ] || return 0
      eval "w=\\$NIMHOOK_$1_1"; expand "$w"
      case $x in -*|*'$'*|*'\`'*) return 0 ;; esac
      case $x in /*) [ -e "$x" ] || { echo "$x does not exist"; return 1; } ;; esac
      [ -f "$x" ] || return 0
      loads "$prog" "$x" ;;
    *) if [ -n "$si" ]; then loads "$si" "$pp"; fi ;;
  esac
}

i=0
while [ "$i" -lt "\${NIMHOOK_COUNT:-0}" ]; do
  if r=$(check "$i"); then echo "$i ok"; else printf '%s fail %s\\n' "$i" "$(printf '%s' "$r" | tr '\\r\\n' '  ')"; fi
  i=$((i + 1))
done
`;

/** The variables HOOK_CHECK_SCRIPT reads for these plans. */
export function hookCheckEnv(plans: HookPlan[]): Record<string, string> {
  const env: Record<string, string> = { NIMHOOK_COUNT: String(plans.length) };
  plans.forEach((plan, i) => {
    env[`NIMHOOK_${i}_KIND`] = plan.kind;
    env[`NIMHOOK_${i}_CMD`] = plan.command;
    env[`NIMHOOK_${i}_N`] = String(plan.words.length);
    plan.words.forEach((w, j) => { env[`NIMHOOK_${i}_${j}`] = w; });
  });
  return env;
}

/** Verdicts from HOOK_CHECK_SCRIPT's output, by hook index. Anything else is no verdict. */
export function parseVerdicts(stdout: string): Map<number, { ok: boolean; reason?: string }> {
  const out = new Map<number, { ok: boolean; reason?: string }>();
  for (const line of stdout.split('\n')) {
    const m = /^(\d+) (ok|fail)(?: (.*))?$/.exec(line.trimEnd());
    if (!m) continue;
    const reason = (m[3] ?? '').trim().slice(0, 300) || 'it cannot start';
    out.set(Number(m[1]), m[2] === 'ok' ? { ok: true } : { ok: false, reason });
  }
  return out;
}

interface FoundHook {
  event: string;
  hook: CommandHook;
}

/** Every command hook in a settings object, in file order. */
export function commandHooks(settings: unknown): FoundHook[] {
  const hooks = (settings as { hooks?: unknown } | null)?.hooks;
  if (!hooks || typeof hooks !== 'object') return [];
  const found: FoundHook[] = [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const list = (group as { hooks?: unknown } | null)?.hooks;
      if (!Array.isArray(list)) continue;
      for (const hook of list) if (isCommandHook(hook)) found.push({ event, hook });
    }
  }
  return found;
}

/**
 * Removes the given hook objects from settings; a matcher group or event left
 * empty by the removal goes too. Everything else is left as it was.
 */
export function removeHooks(settings: { hooks?: Record<string, unknown> }, remove: ReadonlySet<object>): void {
  const hooks = settings.hooks;
  if (!hooks) return;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((group) => {
      const g = group as { hooks?: unknown[] } | null;
      if (!g || !Array.isArray(g.hooks)) return true;
      const before = g.hooks.length;
      g.hooks = g.hooks.filter((h) => !remove.has(h as object));
      return g.hooks.length > 0 || g.hooks.length === before;
    });
    if (kept.length === 0 && groups.length > 0) delete hooks[event];
    else hooks[event] = kept;
  }
}

/** Where the check reads and writes the copied settings, and how it reaches the dev container. */
export interface HookCheckIO {
  /** A copied settings file's text; null when the copy has none. */
  read(file: string): Promise<string | null>;
  /** Replaces a copied settings file, keeping its owner. */
  write(file: string, text: string): Promise<void>;
  /** Runs HOOK_CHECK_SCRIPT in the dev container with these variables in its environment. */
  check(env: Record<string, string>): Promise<CommandResult>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Checks the hooks of the copied settings files and removes those that cannot
 * start. Never throws: a hook without a verdict stays, and the report's error
 * says why.
 */
export async function checkHooks(io: HookCheckIO): Promise<HookCheckReport> {
  const errors: string[] = [];
  const files: Array<{ file: string; settings: { hooks?: Record<string, unknown> }; found: FoundHook[] }> = [];
  for (const file of HOOK_SETTINGS_FILES) {
    try {
      const text = await io.read(file);
      if (text === null) continue;
      const settings = JSON.parse(text);
      files.push({ file, settings, found: commandHooks(settings) });
    } catch (error) {
      errors.push(`${file}: ${message(error)}`);
    }
  }

  // One verdict per distinct plan, so a hook repeated across events is checked once.
  const verdicts = new Map<string, { plan: HookPlan; verdict?: { ok: boolean; reason?: string } }>();
  const keyOf = new Map<CommandHook, string>();
  for (const { found } of files) {
    for (const { hook } of found) {
      const plan = planHook(hook);
      const key = JSON.stringify(plan);
      keyOf.set(hook, key);
      if (!verdicts.has(key)) verdicts.set(key, { plan, ...(plan.reason ? { verdict: { ok: false, reason: plan.reason } } : {}) });
    }
  }
  const pending = [...verdicts.values()].filter((v) => !v.verdict);
  if (pending.length > 0) {
    try {
      const result = await io.check(hookCheckEnv(pending.map((v) => v.plan)));
      const parsed = parseVerdicts(result.stdout);
      pending.forEach((v, i) => { v.verdict = parsed.get(i); });
      const missing = pending.filter((v) => !v.verdict).length;
      if (missing > 0) {
        const detail = result.code === 0 ? '' : ` (exit ${result.code}: ${result.stderr.trim().split('\n').slice(-3).join(' ')})`;
        errors.push(`${missing} hook(s) were not checked${detail}`);
      }
    } catch (error) {
      errors.push(`the check did not run: ${message(error)}`);
    }
  }

  const results: HookCheckResult[] = [];
  for (const { file, settings, found } of files) {
    const failed = new Set<object>();
    for (const { event, hook } of found) {
      const verdict = verdicts.get(keyOf.get(hook)!)?.verdict;
      if (!verdict) continue;
      results.push({ file, event, command: hookDisplay(hook), ok: verdict.ok, ...(verdict.ok ? {} : { reason: verdict.reason }) });
      if (!verdict.ok) failed.add(hook);
    }
    if (failed.size === 0) continue;
    removeHooks(settings, failed);
    try {
      await io.write(file, `${JSON.stringify(settings, null, 2)}\n`);
    } catch (error) {
      errors.push(`${file} was not rewritten, so its failing hooks still run: ${message(error)}`);
    }
  }
  return { hooks: results, ...(errors.length > 0 ? { error: errors.join('; ') } : {}) };
}

/** config.import's stdout line for a report. */
export function hookCheckLine(report: HookCheckReport): string {
  return `${JSON.stringify({ hookCheck: report })}\n`;
}

/**
 * The check on a running session: settings are read and written in the session
 * host (as root, in its Claude home volume), and the verdict script runs in the
 * dev container exactly as the CLI is started (exec.ts): same user, workspace
 * and PATH. Hook values reach it only through the environment.
 */
export function dockerHookCheckIO(opts: { docker: string; run: CommandRunner; home: string; target: ExecTarget }): HookCheckIO {
  const { docker, run, home, target } = opts;
  return {
    async read(file) {
      const r = await run(docker, ['exec', target.hostId, 'sh', '-c', 'if [ -e "$1" ]; then exec cat "$1"; fi; exit 3', 'sh', `${home}/${file}`], { timeoutMs: 30_000 });
      if (r.code === 3) return null;
      return ensureOk(r, `reading ${file}`).stdout;
    },
    async write(file, text) {
      // Truncating the existing file keeps its owner and mode.
      ensureOk(await run(docker, ['exec', '-i', target.hostId, 'sh', '-c', 'cat > "$1"', 'sh', `${home}/${file}`], { input: text, timeoutMs: 30_000 }), `rewriting ${file}`);
    },
    check(env) {
      const flags = Object.keys(env).flatMap((name) => ['-e', name]);
      const args = inHost(target.hostId, [
        'exec', '-u', target.user, '-w', target.workspaceDir, ...flags, target.containerId,
        '/bin/sh', '-c', HOOK_CHECK_SCRIPT,
      ], flags);
      return run(docker, args, { env: { ...process.env, ...env }, timeoutMs: 120_000 });
    },
  };
}
