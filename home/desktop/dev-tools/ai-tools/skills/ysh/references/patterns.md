# YSH Patterns

Task-oriented recipes for Oils 0.38.0. See [cheatsheet.md](cheatsheet.md) for
signatures.

## Script skeleton

```ysh
#!/usr/bin/env ysh
#
# Apply the staging secrets to the target host.
#
# Usage:
#   ysh scripts/secrets/apply-staging.ysh [--dry-run]

source $_this_dir/lib/common.ysh

proc usage() {
  echo 'usage: ysh scripts/secrets/apply-staging.ysh [--dry-run]' >&2
}

proc main(; args) {
  if (len(args) > 0) {
    usage
    exit 2
  }
  echo 'ok'
}

if is-main { main (ARGV) }
```

`is-main` returns 0 in the entry file and 1 when the file is sourced, so the
same file works as a script and as a library.
If `main` is an open proc (`proc main { ... }`), pass `main @ARGV` (an open
proc's `ARGV` holds only the arguments passed to it, not the script's top-level
`ARGV`).

## Parse arguments

```ysh
source $LIB_YSH/args.ysh

var spec = {}
parser (&spec) {
  flag -n --dry-run (Bool, help='print actions only')
  flag -j --jobs (Int, default=1, help='parallel jobs')
  arg source (help='source directory')
  rest paths
}

var args = parseArgs(spec, ARGV)
echo $[args['dry-run']]    # hyphenated flags keep hyphens as Dict keys
echo $[args.jobs]
for p in (args.paths) { echo $p }
```

`parseArgs` raises on unknown flags or missing required args. Use `--` to pass
everything after it into `rest`. Hyphenated flag names are NOT converted to
underscores: access `--dry-run` as `args['dry-run']`, not `args.dry_run`.

## Read a JSON config

```ysh
var config_path = '/etc/my-tool/config.json'
var cfg = null
try { json read (&cfg) < $config_path }
if failed {
  echo "cannot parse ${config_path}" >&2
  exit 1
}
if (type(cfg) !== 'Dict') {
  echo 'config must be a JSON object' >&2
  exit 1
}
var name = get(cfg, 'name', 'default')
var hosts = get(cfg, 'hosts', [])
```

`json read` writes to `_reply` when no place is given. It is valid at the end of
a pipeline because YSH enables `lastpipe`:

```ysh
var url = 'https://api.example.com/status'
curl -fsSL $url | json read
var status = get(_reply, 'status', 'unknown')
```

## Capture output and status

```ysh
var out = ''
try { setvar out = $(nix eval --raw --impure --expr '1 + 1') }
if failed {
  echo "nix eval failed with $[_error.code]" >&2
  exit 1
}
```

`$(cmd)` strips trailing newlines and every NUL byte, including interior ones.
To keep raw bytes, use `read --all` or `io.captureAll`:

```ysh
var url = 'https://api.example.com/status'
var cmd = ^(curl -fsSL $url)
var result = io.captureAll(cmd)
echo $[result.status]
echo $[result.stdout]
```

`io.captureAll` does not raise on a non-zero status; `io.captureStdout` raises
and strips the trailing newline.

## Check files and commands

```ysh
func fileExists(path) {
  try { test -f $path }
  return (_error.code === 0)
}

func commandExists(name) {
  try { command -v $name >/dev/null 2>&1 }
  return (_error.code === 0)
}

if (not commandExists('nix')) {
  echo 'nix is required' >&2
  exit 1
}
```

`test` accepts long flags: `test --file`, `test --dir`, `test --symlink`,
`test --exists`.

To combine an expression condition with a command condition, bridge the `Bool`
value with `test --true` / `test --false`:

```ysh
var enabled = true
if test --true $[enabled] && test --file $config_path {
  echo 'ready'
}
```

## Multi-line strings and commands

Triple-quoted strings (`"""..."""` with interpolation, `'''...'''` raw) replace
heredocs and automatically strip leading indentation matching the closing
delimiter:

```ysh
var msg = """
  hello $name
  from YSH
  """
write --end '' -- $msg > /tmp/msg.txt
cat <<< """
  inline stdin
  """
```

Multi-line commands use `...` instead of trailing `\` (terminate with `;`, and
do not leave blank lines inside):

```ysh
... curl
    --fail
    --silent
    --show-error
    $url
  ;
```

## Iterate lines and NUL-delimited paths

```ysh
for line in (io.stdin) {          # buffered, fastest
  echo $line
}
```

```ysh
var line = ''
while read --raw-line (&line) {   # unbuffered; does NOT drop unterminated final lines
  echo $line
}
```

Prefer `read --raw-line (&line)` over `read -r line` to avoid `$IFS` whitespace trimming and pass an explicit place (unlike Bash `read`, `read --raw-line` succeeds on a final line lacking a trailing newline).

For NUL-delimited streams (`find -print0`), read all bytes and split on `b'\y00'`:

```ysh
var raw = ''
find . -maxdepth 1 -print0 | read --all (&raw)
var paths = raw.lines(eol=b'\y00')
for p in (paths) { echo $p }
```

## Write files exactly

```ysh
var src = '/etc/my-tool/input'
var dest = '/tmp/copy'
var text = ''
read --all (&text) < $src
write --end '' -- $text > $dest      # preserve bytes, no extra newline
```

```ysh
var lines = ['one', 'two']
write -- @lines > /tmp/lines.txt     # one line per element
```

`echo` has no `-n` or `-e` in YSH; use `write -n --` instead.

## Cleanup on exit

```ysh
var tmp = $(mktemp -d)
trap --add EXIT { rm -rf $tmp }
```

The trap block is not a closure, so keep the variable it needs in scope at the
top level. For scoped cleanup, prefer a block:

```ysh
cd $tmp {
  true   # cwd is restored even on failure
}

redir > $tmp/build.log {
  echo 'step 1'
  echo 'step 2'
}
```

## Block-taking procs

Pass `in_captured_frame=true` to `io->eval` so the caller's block can read and
mutate variables in its own frame:

```ysh
proc with-banner(title; ; ; block) {
  echo "=== $title ==="
  call io->eval(block, in_captured_frame=true)
}

var count = 0
with-banner 'work' { setvar count += 1 }
```

## Error handling

Wrap expected failures in `try { ... }` and check `if failed`:

```ysh
try { cp $src $dest }
if failed {
  echo "copy failed ($[_error.code]): $src -> $dest" >&2
  exit $[_error.code]
}
```

Use `case (_error.code)` when exit codes carry distinct meanings (e.g. `grep`
returns `0` for match, `1` for no match, `2` for I/O or syntax error):

```ysh
try { grep -q 'pattern' $file }
case (_error.code) {
  (0)    { echo 'found' }
  (1)    { echo 'not found' }
  (else) { echo 'fatal' >&2; exit $[_error.code] }
}
```

Raise structured errors from procs with the `error` builtin. Named arguments are
stored on `_error`; read `_error.message` via `get()` because non-`error`
failures may omit `message`:

```ysh
proc validate(path) {
  if ! test -f $path {
    error 'file not found' (code=10, path=path)
  }
}

try { validate $cfg_path }
if failed {
  var msg = get(_error, 'message', '')
  echo "error $[_error.code]: $msg ($[get(_error, 'path', '')])" >&2
  exit $[_error.code]
}
```

For simple external/builtin checks, `if ! test --dir $p { ... }` works directly.
For YSH procs, funcs, pipelines, or process substitutions, wrap with `try { ... }`
and inspect `_error.code` or `_pipeline_status`:

```ysh
if ! test --dir $out_dir {
  mkdir -p $out_dir
}

shopt --unset verbose_errexit {
  try { produce-data | filter-data > $out_file }
}
if failed {
  echo "pipeline statuses: $[toJson(_pipeline_status)]" >&2
  exit $[_error.code]
}
```

Follow consistent return status discipline in procs: either OK-Fail (`0` vs
`1+`) or True-False-Fail (`0` / `1` / `2+`). For YSH-native predicates, prefer
a typed `func` returning `Bool` over a proc status code. For external/builtin
boolean tools (`grep`, `diff`, `test`), `if boolstatus` treats `0` as true, `1`
as false, and aborts on `>= 2` (note: `boolstatus` rejects YSH procs/funcs with
`OILS-ERR-301`):

```ysh
if boolstatus grep -q 'pattern' $file {
  echo 'found'
} else {
  echo 'not found'
}
```

Simple commands inside `try { ... }` do not emit `verbose_errexit` messages.
Only subshell failures inside `try` (command substitutions `$(...)` or
pipelines `a | b`) print them. Scope `shopt --unset verbose_errexit { ... }`
tightly around those blocks, and never unset `verbose_errexit` globally at top
level:

```ysh
var out = ''
shopt --unset verbose_errexit {
  try { setvar out = $(cmd-that-may-fail) }
}
if failed { echo 'command failed' >&2 }

var focused = null
shopt --unset verbose_errexit {
  try { niri msg -j focused-output | json read (&focused) }
}
```

## Environment and defaults

```ysh
var home = ENV.HOME
var region = get(ENV, 'REGION', 'us-east-1')
var debug = get(ENV, 'DEBUG', '') !== ''
```

`get()` returns the default only when the key is unset. An exported empty string
returns `''`, so test for emptiness when the value must be non-empty:

```ysh
var port = get(ENV, 'PORT', '')
if (port === '') { setvar port = '8080' }
var port_num = int(port)
```

To set an environment variable for later child processes:

```ysh
setglobal ENV.PYTHONPATH = '.'
```

## Modules

For shared code in this repo, `source` is the usual choice. It evaluates the
file in the current namespace:

```ysh
# lib/fleet.ysh
var FLEET = {}

proc load-fleet(path) {
  var raw = ''
  try { read --all (&raw) < $path }
  if failed {
    error 'cannot read fleet file' (code=1, path=path)
  }
  var parsed = null
  try { setvar parsed = fromJson(raw) }
  if failed {
    error 'invalid fleet JSON' (code=1, path=path)
  }
  setglobal FLEET = parsed
}
```

```ysh
# main.ysh
source $_this_dir/lib/fleet.ysh
load-fleet $path
echo $[len(FLEET)]
```

`use` gives a namespace instead. It caches the module, must run at the top
level, and requires `__provide__`:

```ysh
# lib/guarded.ysh
source-guard my-guarded-lib || return

var __provide__ = ['my-proc', 'MY_VALUE']
```

```ysh
use $_this_dir/lib/guarded.ysh
guarded my-proc
echo $[guarded.MY_VALUE]

use $LIB_YSH/math.ysh --pick abs max   # import selected names directly
echo $[max(abs(-3), 2)]
```

Bindings are copied into the namespace, so `setglobal` inside the module does
not update `module.FLEET`. Mutate a shared object in place, or use `source`
when the module has mutable state. When loading multiple `$LIB_YSH/*` stdlib
modules in one scope, use `use` rather than `source` (stdlib modules define
`const __provide__`, which collides on a second `source`).

## Run a subprocess with a scoped environment

Use a prefix binding. The child sees the variable and the parent environment is
unchanged:

```ysh
var tmp = '/tmp/build'
TMPDIR=$tmp sh -c 'echo $TMPDIR'
```

`shvar` is for shell variables such as `IFS`; it does not update `ENV` or reach
child processes. `TMPDIR=$tmp { ... }` is a parse error.

## Logging

```ysh
proc log(msg) {
  echo "[build] $msg" >&2
}
```

Use `>&2` for diagnostics and stdout for data that a caller may capture with
`$(...)`.

## Extract with Eggex

Use `s.search(...)` for `Match` objects (`m.group(...)`), or `~` for global
`_group(...)`:

```ysh
var line = 'host=api-1.local port=8443'
var pat = / 'host=' <capture [a-z A-Z 0-9 '._-']+ as host> ' port=' <capture d+ as port : int> /
var m = line.search(pat)
if (m !== null) {
  echo "$[m.group('host')] $[m.group('port')]"   # port is already Int
}

if (line ~ / ':' <capture d+> /) {
  echo $[_group(1)]
}

var Num = / d+ /                                  # subpattern splicing
assert ['v42' ~ / 'v' Num /]
assert ['ERROR' ~ / 'error' ; reg_icase /]        # flags: reg_icase, reg_newline
```

Eggex rules that differ from PCRE:
- Keep `/ ... /` on a single line (newlines inside `/ ... /` are parse errors).
- Literal text uses single quotes (`'host='`), never double quotes.
- Character class ranges must be space-separated, and punctuation other than
  `_` must be single-quoted: `[a-z A-Z 0-9 '._-']`, not `[a-zA-Z0-9._-]`.
- Negation is `![...]` or `!digit`; anchors are `%start` and `%end`.
- Do not mix `Match` and `_group()`: `_group()` fails after `s.search()`.
- Eggex compiles to POSIX ERE: no lookaround (`(?=...)`/`(?<!...)`), no lazy quantifiers (`*?`), and no Unicode properties (`\p{...}`). Use Perl when you need full PCRE/Unicode regexes.

## Sort a list

`List` has no `sort()` method and strings do not support `<` (`strcmp` only).
For newline-free strings, delegate to external `sort`:

```ysh
var raw = ['beta', 'alpha', 'gamma']
var sorted = @(write -- @raw | LC_ALL=C sort)
```

## Declare before branching (flat scope)

Inside `proc` and `func`, `if`/`for`/`cd` blocks share one flat scope.
Declare variables once before the branch and mutate with `setvar`:

```ysh
func classify(n) {
  var label = null
  if (n > 0) {
    setvar label = 'positive'
  } else {
    setvar label = 'non-positive'
  }
  return (label)
}
```

## Tests

```ysh
#!/usr/bin/env ysh
#
# Smoke test for lib/fleet.ysh.

source $_this_dir/../lib/fleet.ysh

try { load-fleet /dev/null 2>/dev/null }
assert [_error.code === 1]
assert [len(FLEET) === 0]

var tmp = $(mktemp)
write -- '{"nodes": []}' > $tmp
try { load-fleet $tmp }
assert [_error.code === 0]
assert [len(FLEET.nodes) === 0]
rm -f $tmp
```

Procs are called as commands, not in expression mode, so a hyphenated name like
`load-fleet` cannot appear inside `assert [...]`. Check the status through
`_error.code`. `assert [expected === actual]` prints both values on failure.
Check syntax with `ysh -n tests/fleet_test.ysh >/dev/null` before running.
