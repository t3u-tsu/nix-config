---
name: ysh
description: Use this skill when writing, reviewing, or debugging YSH (Oils for Unix) scripts (.ysh), including converting Bash or jq snippets to YSH, parsing or emitting JSON in a shell script, handling typed data (List/Dict/Range), defining proc/func with block arguments, and using try/failed error handling. Also use for json read/write, parseArgs, and YSH block forms such as cd DIR { ... }, forkwait, shvar, and trap --add.
license: 0BSD
compatibility: Requires oils-for-unix (ysh >= 0.38.0).
metadata:
  version: "2.2.0"
  upstream-docs: "https://oils.pub/release/latest/doc/ref/chap-index.html"
---

# YSH (Oils for Unix)

YSH is a shell with Python-like expressions and typed data. It is not Bash with
extras: the parser has two modes, quoting rules differ, and many Bash/Python
idioms fail.

Target version: **Oils 0.38.0** (matching `oils.pub` and this repo's overlay).
Run `ysh --version` if running outside this repo's devshell.

## 1. Two modes and sigils

| Context | Example | Variable syntax |
| :--- | :--- | :--- |
| Command mode | `echo $name`, `write -- @files` | `$name`, `@list` |
| Expression mode | `var x = name ++ '!'`, `if (n > 0)` | bare `name` |

| Sigil | Meaning |
| :--- | :--- |
| `$name` / `@name` | one word / splice `List` into separate words |
| `$[expr]` / `@[expr]` | eval expression to one word / splice `List` expr |
| `$(cmd)` / `@(cmd)` | command sub (strips trailing `\n`, drops NULs) / split lines to `List` |
| `^()`, `^[]`, `^""` | unevaluated `Command`, `Expr`, template |
| `:\| a b \|` | `List` literal from words |

Four rules prevent most failures:
- Never write `$` in expression mode (`var x = $name` fails; use `var x = name`).
- `$(...)` is command sub, not expression (`$(get(ENV, 'X'))` fails; use `$[get(ENV, 'X')]`).
- No word splitting, empty elision, or dynamic globbing: `$x` is always 1 arg. Opt in with `@[s.split()]`, `@[io.glob(p)]`, `@[maybe(s)]`.
- `==` and `!=` are parse errors. Use `===` (strict) or `~==` (string-to-type).

## 2. Gotchas (verified on 0.38.0)

| Trap (fails or wrong) | YSH idiom | Why |
| :--- | :--- | :--- |
| `if (b) { var x = 1 } else { var x = 2 }` | `var x = null; if (b) { setvar x = 1 } else { setvar x = 2 }` | Flat scope inside `proc`/`func` |
| `'a' < 'b'` or `call list->sort()` | `strcmp(a, b) < 0` / `@(write -- @list \| LC_ALL=C sort)` | `<` is numeric-only; `List` has no `sort()` |
| `'x' in s` / `'x' in list` / `s ++= 'a'` | `s.contains('x')` / `list.indexOf('x') >= 0` / `List->append` + `join()` | `in` is `Dict`-only; no `++=` on `Str` |
| `var p = ~/src` / `@[io.glob(*.py)]` | `"$[ENV.HOME]/src"` / `@[io.glob('*.py')]` | Expression mode does not expand `~` or bare globs |
| `$FOO` / `export FOO=1` / `shvar` for child | `ENV.FOO` / `get(ENV, 'FOO', 'd')` / `setglobal ENV.FOO = '1'` (`= null` to unset) / `FOO=1 cmd` | `ENV` is separate; `shvar` is shell-only |
| `$d.key` / `"${obj.attr}"` | `$[d.key]` / `"$[obj.attr]"` | No nested attr access in `$x` or `"${...}"` |
| `$"hello $v"` | `"hello $v"` / `"$[expr]"` | `$"..."` is legacy Bash `gettext` syntax and unnecessary in YSH; plain `"..."` interpolates `$v`, `${v}`, `$(cmd)`, `$[expr]` |
| `dig @1.1.1.1` / `cd {` / `echo [ch]` | `dig '@1.1.1.1'` / `cd '{'` / `io.glob('[ch]')` | Words starting with `@`, `{`, `[`, `=` need quoting |
| `'xxax'.trim('x')` expecting `'a'` | `'xxax'.trim(/ 'x'+ /)` | `Str.trim('x')` strips literal substring once (not a char set); use Eggex for repeated stripping |
| `glob(p)` / `split(s)` | `io.glob(p)` / `s.split()` | Documented 0.38.0 APIs (prefer over legacy top-level `glob()` / `split()`) |
| `'\n'` / `str([1])` / `3.0 === 3.0` | `u'\n'` or `r'\n'` / `toJson8(x)` / `floatsEqual(float(a), float(b))` | Ambiguous `\`; `str()` rejects containers; `===` rejects `Float` |
| `return ((a + b) * c)` / `(80 \| 8080)` | `return ( (a + b) * c )` / `(80) \| (8080)` | `((` starts bash arith; `\|` inside `(...)` is bitwise OR |
| `/pat/` / `/"a"/` / `/[a-zA-Z0-9._]/` / multiline `/ /` | `/ 'pat' /` / `/ [a-z A-Z 0-9 '._-'] /` (single-line) | Eggex requires single quotes, spaced ranges, `![...]` |
| `_group(1)` after `s.search(...)` | `m.group(1)` for `search()`/`leftMatch()`; `_group(1)` for `~` | `Match` and global `_group` do not mix |
| `if isValid x` / `load-fleet(x)` / `proc p(&b)` | `if (isValid(x))` / `load-fleet $x` / `proc p(; ; ; block)` + `call io->eval(block)` | `func` in cmd pos fails (status 127); hyphenated names are cmd-only |
| `myproc (&out) \| grep foo` | Avoid `&out` on left of pipe | Left pipe stages run in subshells |
| `args.min_port` for `--min-port` | `args['min-port']` | `parseArgs` keeps hyphens in Dict keys |
| `local`/`declare`, `echo -n`, `try cmd`, `read -0 (&x)`, `{ }` | `var`, `write -n --`, `try { cmd }`, `read -0 x`, `{ true }` | Disabled OSH / parser rules; `_status` removed |
| `proc p(a, ...rest)` + `p (true) x` | `proc p(a, ...rest; flag)` + `p x (true)` | Typed args `(...)` must follow all word args |
| `myproc false x` expecting `Bool` | `myproc x (false)` | Bare `true`/`false` in word position are truthy `Str`, not `Bool` |
| `$PWD` before `cd` / `ENV.PWD` in `cd` block | Use `$PWD` inside `cd /dir { ... }` | `$PWD` needs first `cd`; `ENV.PWD` stays stale |

## 3. Core syntax & idioms

### Variables, scope & data
```ysh
const BASE = '/srv/app'                 # top level only
var count = 0                           # dynamic; type annotations are ignored
setvar count += 1
setglobal READY = true                  # mutate global from inside proc/func

var tags = ['web']
call tags->append('db')                 # -> mutates (requires call)
var lower = tags[0].lower()             # . transforms (returns new value)
var merged = tags ++ ['api']            # ++ joins Str, List, or Dict
var port = get(cfg, 'port', 8080)       # default only when key is missing
```

### `proc` and `func`
```ysh
proc deploy(env; ; dry_run=false; block) {   # words; typed_pos; named; block
  echo "deploy $env dry_run=$dry_run"
  call io->eval(block, in_captured_frame=true)
}
deploy prod (dry_run=true) { echo 'hook' }

func add(a, b; factor=1) {
  return ( (a + b) * factor )                # parens required; space after (
}
```
When writing block-taking procs, use `io->eval(block, in_captured_frame=true)` so the block evaluates in the caller's variable frame. Open proc (`proc p { ... }`) sees only the arguments passed to `p` in `ARGV` (not top-level `ARGV`; pass `main @ARGV` or use `proc main(; argv)` + `main (ARGV)`). Closed proc (`proc p(x) { ... }`) has empty `ARGV`. Out-params use `Place`: `proc p(; out) { call out->setValue(42) }`, called as `p (&x)`. Upstream Style Guide recommends `proc kebab-case`, `func camelCase`, and `var snake_case` / `MY_CONST` (follow local file convention when editing existing scripts).

### Control flow, blocks & errors
`errexit`, `pipefail`, and `inherit_errexit` are on by default. Use `if ! test --dir $p { ... }` for simple external/builtin checks; wrap YSH procs, funcs, pipelines, or process substitutions in `try { ... }` (note: `exec` replaces the process and cannot be caught by `try`) and check `if failed` (`_error.code !== 0`) or `_pipeline_status`. Simple commands inside `try { ... }` do not print `verbose_errexit` diagnostics; only subshell failures inside `try` (such as `$(...)` or pipelines `a | b`) do. Scope `shopt --unset verbose_errexit { ... }` tightly around those blocks and never unset `verbose_errexit` globally at top level.
```ysh
try { grep -q 'pat' $file }
case (_error.code) {
  (0)    { echo 'found' }
  (1)    { echo 'not found' }
  (else) { echo "grep error: $[_error.code]" >&2; exit $[_error.code] }
}

shopt --unset verbose_errexit {         # only needed for subshells/pipelines inside try
  try { var out = $(cmd-that-may-fail) }
}
if failed { echo "failed ($[_error.code]): $[get(_error, 'message', '')]" >&2 }

try { error 'bad input' (code=10, path=file) }
if failed { echo "$[_error.code]: $[get(_error, 'message', '')] ($[_error.path])" >&2 }

if boolstatus grep -q 'pat' $file {     # external/builtin only; aborts on status >= 2
  echo 'found'                          # raises OILS-ERR-301 on YSH procs/funcs
}

cd /tmp { echo $PWD }                   # cwd restored on exit (replaces subshells)
redir > $out { echo 'logged' }          # prefix redirection block
fork { long-job }                       # background job (wait --all / wait -n)
forkwait { cd /tmp; rm -f x }           # explicit subshell
trap --add EXIT { rm -f $lock }         # block syntax only (not a closure)
```
For proc exit statuses, stick to OK-Fail (`0` / `1+`) or True-False-Fail (`0` / `1` / `2+`), and prefer a typed `func` returning `Bool` for predicates.
Multi-line commands use `...` (replaces `\`; terminate with `;`, no blank lines inside); multi-line strings use `"""..."""` / `'''...'''` with auto-dedent (replaces heredocs). Loops and `case`:
```ysh
for i, item in (items) { echo "$i $item" }
for k, v in (dict) { echo "$k=$v" }
for line in (io.stdin) { echo $line }   # buffered lines

case (port) {
  (80) | (8080) { echo 'http' }
  (else)        { echo 'other' }
}
```

### JSON, I/O & modules
```ysh
var cfg = null
try { json read (&cfg) < $path }        # or: cmd | json read  # writes to _reply
json write (cfg, space=2) > $out_path

var text = ''
read --all (&text) < $file              # preserves trailing \n & NULs
write --end '' -- $text > $copy         # exact bytes

source $_this_dir/lib/common.ysh        # eval in current namespace
use $LIB_YSH/math.ysh --pick abs max    # import specific names into current scope
source-guard my-lib || return           # prevent duplicate sourcing
if is-main { main (ARGV) }
```
For `use` modules (namespaced `Obj` or `--pick` imports), the module must define `var __provide__ = [...]`. Prefer `use` when loading multiple `$LIB_YSH/*` stdlib modules (`source` collides on `const __provide__`).

## 4. Verification & Nix integration

1. Syntax check: `ysh -n file.ysh >/dev/null` (prints AST on success; does not catch runtime errors like missing block args or type errors).
2. Run: `ysh file.ysh args` or `ysh -c '...'`. Debug values with `= expr` or `pp (expr)`.
3. Pre-commit hook `ysh-check` runs `ysh -n` on all `.ysh` files.
4. After an Oils upgrade, run `ysh scripts/verify.ysh` in this skill directory to check doc/binary drift.
5. In Nix, embed scripts with `pkgs.writeYshApplication` (from `flake/overlays.nix`), which adds the shebang, prepends `runtimeInputs` (essential for systemd units with minimal `PATH`), and runs `ysh -n` in `checkPhase`. When interpolating Nix strings into YSH, use `pkgs.toYshString` (emits a J8 `u'...'` literal) in expression position (`const FILE = ${pkgs.toYshString path}`) instead of `lib.escapeShellArg` (`'a'\''b'` causes `OILS-ERR-17`) or `builtins.toJSON` (YSH `"..."` still evaluates `$` / `$(...)` interpolation).

## References

Read these on demand rather than end-to-end:
- [references/cheatsheet.md](references/cheatsheet.md): exact signatures for types, `Str`/`List`/`Dict`/`Match` methods, builtins, operators, special vars, runtime quirks, and Bash-to-YSH table.
- [references/patterns.md](references/patterns.md): full recipes for script skeleton, `parseArgs`, JSON config, subprocess capture, regex extraction, sorting, modules, and tests.
- [scripts/verify.ysh](scripts/verify.ysh): runnable Oils 0.38.0 verification suite.
