import { atom, read, update } from 'claude-code'
import type { ElementConstructor, EngineInterface as Engine, Register, SvgProps } from 'claude-code'

import type { BuildJob, Runs, Source } from '../types'

// Change the tag when BuildJob's fields change: a reload then starts clean.
const jobs = atom({ plugin: 'build-progress', key: 'jobs' } as const, [], {
  shape: 'jobs-7',
})
// Moved on once a second while a job is shown, so the band redraws.
const now = atom({ plugin: 'build-progress', key: 'now' } as const, 0)
// The energy bar's animation clock, moved on several times a second while a
// bar is running and drawn.
const frame = atom({ plugin: 'build-progress', key: 'frame' } as const, 0)

// A bar appears once a command has run this long, so quick commands never flash one.
const SHOW_AFTER_MS = 3000
// A first run with nothing else to go on asks a model for a guess after this long.
const GUESS_AFTER_MS = 8000
const GUESS_TIMEOUT_MS = 15000
const KEEP_DONE_MS = 8000
const TAIL_BYTES = 4096
const CHUNK_BYTES = 1024 * 1024
// A printed count is dropped when output goes on without a newer one: soon
// after a finished count, later after one part done. Silence keeps it.
const PHASE_OVER_MS = 30_000
const STALE_COUNT_MS = 120_000
// The time left goes by the count's own pace once it has gained this much over
// this long; until then, by the whole time so far.
const PACE_SHARE = 0.05
const PACE_MS = 3000
const RISES_AFTER_FALL = 3
// A foreground command's output file appears as it starts: one is only
// claimed this soon after its command began.
const CLAIM_WINDOW_MS = 6000
// A job whose output was read and then went quiet this long, with no end seen,
// has most likely ended unseen.
const SILENT_MS = 20 * 60 * 1000
// A claimed output file gone this long, with no end seen, ended unseen.
const GONE_MS = 60 * 1000
// Runs shorter than this (nothing to rebuild, a cache hit) say nothing useful.
const MIN_RUN_MS = 5000
const TOAST_MS = 20000
const MAX_KEYS = 120

/* ------------------------------------------------------------------------ */
/* Reading a command                                                         */
/* ------------------------------------------------------------------------ */

// Pieces of the ENDLESS pattern. Spaces never cross a line: each line of a
// script is its own command.
const SP = String.raw`[ \t]+`
const ARG = String.raw`[^\s;&|]+`
const ARGS = String.raw`(?:${SP}${ARG})*?`
// The end of a word: a space, the end, or a command separator. Not `-`, `:` or
// `=`, so `make run-tests`, `npm run dev:build` and `--watch=false` differ.
const END = String.raw`(?=[ \t]|$|[;&|)\n])`
const ASSIGN = String.raw`(?:[A-Za-z_]\w*=\S*${SP})*`
const START =
  String.raw`(?:^|[;&|(\n])[ \t]*${ASSIGN}` +
  String.raw`(?:(?:npx|bunx|pnpm${SP}exec|uv${SP}run|poetry${SP}run|nohup|time|exec|caffeinate(?:${SP}-\w+)*|` +
  String.raw`sudo(?:${SP}-\w+(?:${SP}(?!-)[^\s;&|]+)?)*?|timeout(?:${SP}-[ks]${SP}\S+|${SP}--(?:signal|kill-after)${SP}\S+|${SP}-\w+|${SP}--\S+)*${SP}\S+|` +
  String.raw`nice(?:${SP}-n(?:${SP})?\S+|${SP}-\d+|${SP}--adjustment=\S+)?|env(?:${SP}-u${SP}\S+|${SP}-i|${SP}--)*|command)${SP}${ASSIGN})*`

/**
 * Commands that run until stopped: a server, a watcher or a log follower has
 * no end to estimate. `cargo run` with no program arguments launches an app;
 * one with `-- args` (a render, a one-off tool) is finite and keeps its bar.
 */
// Package-runner flags that take a value, and switches that take none.
const SCRIPT_VALUE_FLAGS = `(?:${['--prefix', '-w', '--workspace', '--filter', '-F', '-C', '--cwd', '--dir', '--loglevel'].join('|')})`
const SCRIPT_SWITCHES = `(?:${['-r', '--recursive', '--parallel', '-s', '--silent'].join('|')})`
const ENDLESS = new RegExp(
  START +
    '(?:' +
    [
      String.raw`tail${ARGS}${SP}(?:-\w*[fF]\w*|--follow(?:=\S*)?)${END}`,
      String.raw`watch${SP}`,
      String.raw`journalctl${ARGS}${SP}(?:-\w*f\w*|--follow)${END}`,
      String.raw`tsc${ARGS}${SP}(?:-w|--watch)(?:=true)?${END}`,
      String.raw`nodemon${END}`,
      String.raw`rails${SP}s(?:erver)?${END}`,
      String.raw`php${SP}artisan${SP}serve${END}`,
      String.raw`hugo${SP}server${END}`,
      String.raw`redis-server${END}`,
      String.raw`sleep${SP}infinity${END}`,
      String.raw`(?:\S*\/)?node_modules\/\.bin\/(?:vite(?!${SP}(?:build|optimize)${END})|next${SP}(?:dev|start))${END}`,
      String.raw`(?:docker|kubectl|podman)${ARGS}${SP}logs${ARGS}${SP}(?:-\w*f\w*|--follow)${END}`,
      String.raw`cargo(?:${SP}[+-][^\s;&|]*)*${SP}(?:run(?:${SP}(?!--${END})${ARG})*[ \t]*(?=$|[;&|)\n])|watch${END})`,
      // Flags before the script: those known to take a value, `--flag=value`,
      // and other flags only where another flag or `run` follows, so
      // `npm --tag dev publish` is not read as `npm dev`.
      String.raw`(?:npm|pnpm|yarn|bun)(?:${SP}${SCRIPT_VALUE_FLAGS}${SP}${ARG}|${SP}workspace${SP}${ARG}|${SP}--?[\w-]+=\S+|${SP}${SCRIPT_SWITCHES}(?=${SP})|${SP}-[\w-]+(?=${SP}-|${SP}run${END}))*${SP}(?:run(?:${SP}-[\w-]+)*${SP})?(?:dev|start|serve|watch|preview)${END}`,
      String.raw`deno${SP}task${SP}(?:dev|start|serve|watch)${END}`,
      String.raw`webpack(?:-dev-server|${SP}serve)${END}`,
      String.raw`ng${SP}serve${END}`,
      String.raw`dotnet${SP}watch${END}`,
      String.raw`make(?:${SP}-C${SP}\S+|${SP}-\w+)*${SP}(?:dev|serve|watch|run)${END}`,
      String.raw`(?:turbo(?:${SP}run)?${SP}dev|nx${SP}(?:serve|dev)|wrangler${SP}dev|expo${SP}start|mix${SP}phx\.server|php${SP}-S|serve|bun${SP}--hot|(?:gradle|\.\/gradlew)${SP}bootRun)${END}`,
      String.raw`next${SP}(?:dev|start)${END}`,
      String.raw`vite(?!${SP}(?:build|optimize)${END})${END}`,
      String.raw`python3?${SP}(?:-m${SP}(?:http\.server|uvicorn|gunicorn|flask${SP}run|jupyter${SP}(?:lab|notebook))|manage\.py${SP}runserver)${END}`,
      String.raw`(?:uvicorn|gunicorn|hypercorn)${SP}`,
      String.raw`flask${SP}run${END}`,
      String.raw`jupyter(?:-|${SP})(?:lab|notebook)${END}`,
      String.raw`ollama${SP}serve${END}`,
      String.raw`docker(?:-|${SP})compose${ARGS}${SP}up(?![^\n;&|]*[ \t](?:-\w*d\w*|--detach)${END})${END}`,
      String.raw`gh${SP}run${SP}watch${END}`,
      String.raw`open${ARGS}${SP}-W${END}`,
      String.raw`(?!(?:grep|rg|ag|echo|printf|git|cat|sed|awk|man)${END})(?:${ARG}${SP})*--watch(?:All)?(?:=true)?${END}`,
    ].join('|') +
    ')',
)

// Prefixes that run the command after them, and those of their flags that
// take a value (`nice -n 10`, `env -u NAME`, `xargs -P 4`).
const PREFIX_WORDS = new Set(['env', 'time', 'nice', 'nohup', 'sudo', 'xcrun', 'npx', 'bunx', 'caffeinate', 'do', 'then', 'else', 'while', 'until', '!', 'xargs', 'exec', 'command', 'sh', 'bash', 'zsh', 'timeout'])
const PREFIX_VALUE_FLAGS: Record<string, string[]> = {
  // (`nice -n10` and `--adjustment=10` are one word each.)
  sudo: ['-u', '-g', '-C', '-D', '-h', '-p'],
  nice: ['-n'],
  env: ['-u', '-C', '-S'],
  xargs: ['-n', '-P', '-I', '-L', '-s', '-d', '-E', '-a'],
  timeout: ['-s', '-k'],
  caffeinate: ['-t', '-w'],
  time: ['-o', '-f'],
}
// Commands that only set the scene; the work is in a later one.
const SETUP_WORDS = new Set([
  'cd',
  'pushd',
  'popd',
  'set',
  'export',
  'unset',
  'source',
  '.',
  'echo',
  'printf',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'ln',
  'test',
  '[',
  '[[',
  'true',
  'false',
  'local',
  'read',
  'trap',
  'if',
  'elif',
  'fi',
  'for',
  'select',
  ':',
  'done',
  'esac',
  'case',
  'return',
  'exit',
  'shift',
])
// Programs whose first argument names what they do (`npm install`, `git clone`).
const SUBCOMMAND_TOOLS = new Set([
  'cargo',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'git',
  'go',
  'docker',
  'podman',
  'kubectl',
  'gh',
  'pip',
  'pip3',
  'uv',
  'poetry',
  'brew',
  'gradle',
  'gradlew',
  'mvn',
  'dotnet',
  'terraform',
  'helm',
  'swift',
  'rustup',
  'conda',
  'apt',
  'apt-get',
  'dnf',
  'gcloud',
  'aws',
  'az',
  'deno',
  'make',
  'cmake',
  'bazel',
  'nix',
  'flutter',
  'pod',
  'fastlane',
  'xcrun',
  'claude',
])
// Subcommands that are groups: the word after them says what is done, and
// `claude plugin validate` takes a second where `claude plugin test` takes a minute.
const SUBCOMMAND_GROUPS = new Set(['claude plugin', 'claude mcp', 'docker compose', 'docker buildx', 'docker image', 'podman compose', 'uv pip', 'uv tool', 'gh run', 'gh pr', 'gh release', 'gh repo', 'gh workflow', 'git lfs', 'git submodule', 'git worktree', 'aws s3', 'gcloud builds', 'gcloud run'])
// Their flags, before the subcommand, that take a value (`git -C dir clone`).
const TOOL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--manifest-path',
  '-f',
  '--file',
  '--project',
  '-n',
  '--namespace',
  '--context',
  '--config',
  '--prefix',
  '-w',
  '--workspace',
  '--filter',
  '-F',
  '-H',
  '--host',
  '--cwd',
  '--dir',
  '--loglevel',
  '--tag',
  '--registry',
  '--otp',
  '--region',
  '--profile',
  '--project-name',
])
// Those of a group, between it and its action (`docker compose -p name up`).
const GROUP_VALUE_FLAGS = new Set(['-p', '--env-file', '--progress', '--ansi', '--project-directory', '--parallel', '--builder', '--endpoint-url', '-R', '--repo', '--python'])
// The heavy step of a script, preferred as its name when present.
// Words that only lead into the real command (`sudo`, `env`, `sh -c`).
const BUILD_LEADS = [
  'do',
  'then',
  'else',
  'xargs',
  // `env -u NAME`, `env -i`: its flags, then the command.
  String.raw`env(?:\s+-[uCS](?:\s*[^\s-]\S*)?|\s+-[^\suCS]\w*)*`,
  'time',
  'nice',
  'nohup',
  'sudo',
  'xcrun',
  'npx',
  'bunx',
  // A wrapper held in a variable, or a script under one: `$E cargo test`,
  // `$T/env.sh cargo clippy`.
  String.raw`\$\{?\w+\}?(?:\/[\w.-]+)*`,
  String.raw`caffeinate(?:\s+-\w+)*`,
  String.raw`timeout\s+\S+`,
  String.raw`rustup\s+run\s+\S+`,
  String.raw`pnpm\s+exec`,
  String.raw`(?:ba|z)?sh(?:\s+-\w+)*`,
].join('|')
// The build steps themselves.
const BUILD_STEPS = [
  String.raw`cargo\s+(?:[+-]\S*\s+)*(?:build|test|clippy|check|bench|install|nextest|doc)(?![\w-])`,
  String.raw`(?:\S*\/)?(?:package|release|build)(?:_\w+)?\.sh(?![\w-])`,
  String.raw`xcodebuild(?![\w-])`,
  String.raw`swift\s+build`,
  String.raw`make(?![\w-])`,
  String.raw`cmake\s+--build`,
  String.raw`ninja(?![\w-])`,
  String.raw`docker\s+(?:buildx\s+)?build(?![\w-])`,
  String.raw`(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?![\w:.-])`,
  String.raw`tsc(?![\w-])`,
].join('|')
const BUILD = new RegExp(
  String.raw`(?:^|[;&|({\n])\s*(?:(?:${BUILD_LEADS})\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(${BUILD_STEPS})`,
)

// What an interrupted run's error text starts with; a build's own output
// ("error: aborting due to 2 previous errors") must not count.
const INTERRUPTED = /^\s*(?:\[?Request interrupted|Interrupted|Command (?:was )?(?:interrupted|cancell?ed|aborted))/i

/** libtest: `running 120 tests` (a total), `test a::b ... ok` (one done). */
const TEST_LINES = /^running (\d+) tests?\r?$|^test \S.* \.\.\. (?:ok|FAILED|ignored)\b/gm

/** maven `[INFO] Building app 1.0   [3/12]`, printed as module 3 starts, far above its other output. */
const MAVEN_MODULE = /^\[INFO\] Building .*\s\[(\d+)\/(\d+)\][ \t]*\r?$/gm

/** `Compiling name v1.2.3` (or `Checking`), with ` (path)` after it for the project's own crates. */
const COMPILING = /^\s*(?:Compiling|Checking) (\S+ v\S+)( \()?/gm
// Terminal control: colour and cursor (CSI), window titles (OSC), charset switches.
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|[=>78M])/g

/** The script inside `bash -c "…"` (or `sh`, `zsh`), else the command as given. */
function unwrap(command: string) {
  const m = /^\s*(?:\S*\/)?(?:ba|z)?sh(?:\s+-\w+)*?\s+-\w*c\s+(['"])([\s\S]*)\1\s*$/.exec(command)
  if (!m) return command
  const inner = m[2] ?? ''
  return m[1] === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner
}

/**
 * The command with heredoc bodies, comments and quoted text blanked out, read
 * left to right as a shell does: a backslash escapes the next character, `#`
 * at the start of a word runs to the end of the line, `$'…'` honours
 * backslashes, a heredoc's body is skipped from the next line to its marker
 * (the rest of the line that opens it is kept), and a quote that never closes
 * is left as it is (so a stray `'` hides nothing after it). With `keepQuotes`,
 * quoted text stays, its quotes too, but with the characters that split a
 * command (`;`, `&`, `|`, `<`, `>`, brackets, line ends) turned to spaces.
 */
function commandText(command: string, keepQuotes = false) {
  const text = command
  let out = ''
  let i = 0
  const heredocs: { marker: string; isIndented: boolean }[] = []
  while (i < text.length) {
    const c = text[i] ?? ''
    if (c === '\n') {
      out += '\n'
      i += 1
      for (const doc of heredocs) {
        while (i < text.length) {
          const end = text.indexOf('\n', i)
          const line = text.slice(i, end === -1 ? text.length : end)
          i = end === -1 ? text.length : end + 1
          if ((doc.isIndented ? line.replace(/^\t+/, '') : line).trim() === doc.marker) break
        }
      }
      heredocs.length = 0
    } else if (c === '\\') {
      out += ' '
      i += 2
    } else if (c === '#' && (i === 0 || /\s/.test(text[i - 1] ?? ''))) {
      const end = text.indexOf('\n', i)
      i = end === -1 ? text.length : end
    } else if (text.startsWith('((', i) || text.startsWith('$((', i) || text.startsWith('$[', i)) {
      // Arithmetic: `$((1<<3))`, `((x = 1<<3))`, `$[1<<3]` shift, they open no heredoc.
      const isBracket = text[i + 1] === '['
      const end = text.indexOf(isBracket ? ']' : '))', i + 2)
      const close = isBracket ? 1 : 2
      const stop = end === -1 ? text.length : end + close
      out += text.slice(i, stop)
      i = stop
    } else if (c === '<' && text[i + 1] === '<' && text[i + 2] === '<') {
      // A here-string, `<<< word`: one line, no body.
      out += '<<<'
      i += 3
    } else if (c === '<' && text[i + 1] === '<') {
      const m = /^<<(-?)[ \t]*(?:\\|(['"]))?([\w.-]+)\2?/.exec(text.slice(i))
      if (m) {
        heredocs.push({ marker: m[3] ?? '', isIndented: m[1] === '-' })
        out += '<<HEREDOC'
        i += m[0].length
      } else {
        out += c
        i += 1
      }
    } else if (c === "'" || c === '"' || (c === '$' && text[i + 1] === "'")) {
      const quote = c === '$' ? "'" : c
      const hasEscapes = c !== "'"
      let j = i + (c === '$' ? 2 : 1)
      while (j < text.length && text[j] !== quote) j += hasEscapes && text[j] === '\\' ? 2 : 1
      if (j >= text.length) {
        out += c
        i += 1
      } else {
        out += keepQuotes ? text.slice(i, j + 1).replace(/[;&|<>(){}\n]/g, ' ') : '""'
        i = j + 1
      }
    } else {
      out += c
      i += 1
    }
  }
  return out
}

const plain = (command: string) => commandText(unwrap(command))

/** The program doing the work, with its subcommand: `npm install`, `git clone`. */
const INTERPRETERS = /^(?:python[\d.]*|node|ruby|perl|php|Rscript|julia|lua|osascript)$/

/** `python -m pytest` → `python pytest`; `node scripts/build.mjs` → `node build.mjs`. */
function withScript(name: string, words: string[], from: number) {
  for (let i = from; i < words.length; i++) {
    const word = words[i] ?? ''
    // Its script comes from a heredoc or a pipe: `python3 - <<EOF`, `node <<EOF`.
    if (word === '-' || word.startsWith('<<')) return `${name} -`
    if (word === '-m') return words[i + 1] ? `${name} ${words[i + 1]}` : name
    if (word === '-c' || word === '-e') return `${name} ${word}`
    if (/^(?:-[WXQr]|--require|--import|--loader|--with|--python|--from)$/.test(word)) {
      i += 1
      continue
    }
    if (word.startsWith('-')) continue
    const script = word.replace(/^\S*\//, '')
    // `uv run python train.py`: the script after the interpreter.
    if (INTERPRETERS.test(script)) return withScript(`${name} ${script}`, words, i + 1)
    return /^[\w.:@-]+$/.test(script) ? `${name} ${script}` : name
  }
  return name
}

// Runners whose own name says nothing of the work: their variants share no time.
// So do scripts given inline (`python3 - <<EOF`, `node -e`) and an interpreter
// whose script cannot be named (`python3 "$X"`).
// A sleep before them (`sleep 5; ssh host …`) leaves them as generic.
const GENERIC_FAMILIES = /^(?:command|(?:\S+ )+-[ce]?|(?:(?:uv|poetry|pdm|hatch) run )?(?:python[\d.]*|node|ruby|perl|php|Rscript|julia|lua|osascript)|(?:docker|podman) (?:compose )?(?:run|exec)|kubectl \S+|kubectl|ssh|xargs)(?: after sleep [\d.]+s)?@/

// Quick steps around the work: stopping an old run, editing a file, a
// formatter, a report on the result. The command is named by the step after.
// An inline script is most often such an edit, so it only names a command
// that does nothing else.
const QUICK_WORDS = new Set(['kill', 'pkill', 'killall', 'pgrep', 'cargo fmt', 'claude plugin validate', 'gh pr', 'git add', 'git commit', 'git status', 'git diff', 'git log', 'git show', 'git rev-parse', 'git branch', 'seq', 'cut', 'sort', 'uniq', 'tr', 'diff', 'cmp', 'jq', 'basename', 'dirname', 'realpath', 'mktemp', 'ps', 'md5', 'xmllint'])
const isInline = (name: string) => / -[ce]?$/.test(name)
const isQuick = (name: string) =>
  isInline(name) || QUICK_WORDS.has(name) || QUICK_WORDS.has(name.split(' ').slice(0, 2).join(' ')) || REPORT_WORDS.has(name) || FILE_WRITERS.has(name)

// A helper's body that runs its arguments: `"$@"` (blanked to `""`) where a
// command starts, or after words that run one (`timeout 60 "$@"`).
const RUNS_ARGUMENTS = /(?:^|[;&|\n(]|\s(?:do|then|else|if|while|until|!)\s)\s*(?:(?:timeout\s+\S+|env(?:\s+\w+=\S*)*|nice(?:\s+-n\s*\d+)?|eval|exec|command|nohup|time)\s+)*(?:""|\$[@*])(?=[\s;&|)]|$)/

/** A script without the functions it defines (`go() { … }`, `function go { … }`), their bodies, and
 * their names, each with how many arguments it shifts off before it runs the
 * rest, or nothing when it does not run them. */
function withoutHelpers(text: string) {
  const helpers = new Map<string, number | undefined>()
  let rest = ''
  let bodies = ''
  let from = 0
  const open = /(?:^|(?<=[\s;&|({]))(?:function[ \t]+([\w-]+)[ \t]*(?:\(\))?|([\w-]+)[ \t]*\(\))\s*\{/g
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const helper = m[1] ?? m[2] ?? ''
    let depth = 1
    let end = open.lastIndex
    while (end < text.length && depth > 0) {
      depth += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0
      end += 1
    }
    rest += text.slice(from, m.index)
    const body = text.slice(open.lastIndex, depth === 0 ? end - 1 : end)
    if (RUNS_ARGUMENTS.test(body)) helpers.set(helper, body.match(/(?:^|[;&|\s])shift(?=[\s;&|]|$)/g)?.length ?? 0)
    else helpers.set(helper, undefined)
    bodies += `${body}\n`
    from = open.lastIndex = end
  }
  return { rest: rest + text.slice(from), bodies, helpers }
}

function program(command: string) {
  const text = plain(command)
    // `[[ -f a && -f b ]]` is one test, not two steps.
    .replace(/\[\[[\s\S]*?\]\]/g, '[[')
    // `${S}` is a word, and so are `{a,b}` and `{1..9}`: none is a step.
    .replace(/\$\{(\w+)\}/g, '$$$1')
    .replace(/\$\{[^{}]*\}/g, '$$_')
    .replace(/\{[^{}\s]*(?:,|\.\.)[^{}\s]*\}/g, '_')
  const { rest, bodies, helpers } = withoutHelpers(text)
  let first: string | undefined
  // What a helper does names the command only when nothing outside it does.
  for (const part of [rest, bodies]) {
    const build = BUILD.exec(part)?.[1]
    if (build) return build.replace(/\s+[+-]\S*/g, '').replace(/\s+/g, ' ').replace(/^\S*\//, '')
    for (const segment of part.split(/&&|[;|(){}\n]|(?<!>)&(?!>)/)) {
      let name = stepName(segment)
      if (name && helpers.has(name)) {
        // `retry 3 npm test`: a helper that runs what it is given is named by
        // that, past the arguments it shifts off first, else by its own name.
        const shifts = helpers.get(name)
        const words = segment.trim().split(/\s+/)
        let at = words.indexOf(name) + 1 + (shifts ?? 0)
        while (/^(?:\d+|-\S+)$/.test(words[at] ?? '')) at += 1
        const given = shifts === undefined ? undefined : stepName(words.slice(at).join(' '))
        name = shifts === undefined || (given && given !== 'command') ? given : name
      }
      if (!name) continue
      if (!isQuick(name)) return name
      first ??= name
    }
  }
  return first ?? 'command'
}

/** The program a step of a script runs, or nothing for a setup step. */
function stepName(segment: string): string | undefined {
  const words = segment.trim().split(/\s+/).filter(Boolean)
  while (words.length > 0) {
    const word = words[0] ?? ''
    const base = word.replace(/^\S*\//, '')
    if (/^[A-Za-z_]\w*=/.test(word) || /^-/.test(word)) {
      words.shift()
    } else if (PREFIX_WORDS.has(base) || (base === 'rustup' && words[1] === 'run')) {
      words.splice(0, base === 'rustup' ? 3 : 1)
      const valueFlags = PREFIX_VALUE_FLAGS[base] ?? []
      while ((words[0] ?? '').startsWith('-')) {
        const flag = words.shift() ?? ''
        if (valueFlags.includes(flag)) words.shift()
      }
      if (base === 'timeout') words.shift()
    } else {
      break
    }
  }
  const first = words[0]
  // A redirect alone is what a group's output goes to: `{ …; } > out.txt`.
  if (!first || SETUP_WORDS.has(first) || /^(?:\d*|&)>/.test(first)) return undefined
  // `bash <<EOF`: the script is the heredoc.
  if (first.startsWith('<<')) return 'command'
  // A script under a variable's folder (`$S/build.sh`) is named by its file;
  // a quoted program (`"$CC" …`) or a bare variable cannot be named.
  const isScriptInVariable = /^\$(?:\w+|\{\w+\})\/(?:[^\s$]*\/)?[\w.-]+$/.test(first)
  if (first.startsWith('""') || (first.startsWith('$') && !isScriptInVariable)) return 'command'
  const name = first.replace(/^\S*\//, '')
  if (!name) return 'command'
  // An interpreter is as many commands as it has scripts: `python train.py`
  // and `python manage.py migrate` share no history.
  if (INTERPRETERS.test(name)) return withScript(name, words, 1)
  if (!SUBCOMMAND_TOOLS.has(name)) return name
  let at = 1
  while (/^[+-]/.test(words[at] ?? '')) at += TOOL_VALUE_FLAGS.has(words[at] ?? '') ? 2 : 1
  if (words[at] === 'workspace') at += 2
  const sub = words[at]
  if (!sub || !/^[a-z][\w:.-]*$/.test(sub)) return name
  // `npm run build`: the script names the work.
  const script = words[at + 1]
  if (/^(?:uv|poetry|pdm|hatch|deno)$/.test(name) && sub === 'run') return withScript(`${name} run`, words, at + 1)
  if (SUBCOMMAND_GROUPS.has(`${name} ${sub}`)) {
    // `docker compose -f a.yml up`: its flags, then what it does.
    let next = at + 1
    while ((words[next] ?? '').startsWith('-')) next += TOOL_VALUE_FLAGS.has(words[next] ?? '') || GROUP_VALUE_FLAGS.has(words[next] ?? '') ? 2 : 1
    const action = words[next]
    return action && /^[a-z][\w-]*$/.test(action) ? `${name} ${sub} ${action}` : `${name} ${sub}`
  }
  const isPackageManager = /^(?:npm|pnpm|yarn|bun)$/.test(name)
  return isPackageManager && /^run(?:-script)?$/.test(sub) && script && /^\w[\w:.-]*$/.test(script)
    ? `${name} run ${script}`
    : `${name} ${sub}`
}

/**
 * What runs share past times with, beyond the exact command: the program,
 * and for cargo its profile, as a release build takes several times a debug
 * one. Packages and test filters are left out: in a large workspace's
 * runs, splitting by them left most runs with no history and estimated no
 * better.
 */
function familyOf(command: string, name: string) {
  // `sleep 600; gh pr view` and `sleep 60; gh pr view` are not one family.
  const sleep = sleepMs(command)
  const after = sleep ? ` after sleep ${sleep / 1000}s` : ''
  return `${name}${cargoProfile(command, name)}${after}`
}

/** ` --release` or ` --profile name` for a cargo step built that way, else nothing. */
function cargoProfile(command: string, name: string) {
  if (!name.startsWith('cargo ')) return ''
  const step = new RegExp(String.raw`(?:^|[;&|({\n\s])cargo\s+(?:[+-]\S*\s+)*${name.slice(6)}(?![\w-])([^;&|()\n]*)`).exec(plain(command))
  // Its own flags only: after a lone `--` they are the program's or the tests'.
  const args = ` ${(step?.[1] ?? '').split(/\s--(?=\s|$)/)[0]} `
  const profile = /\s--profile[=\s]+([\w-]+)/.exec(args)?.[1] ?? (/\s(?:--release|-r)\s/.test(args) ? 'release' : undefined)
  if (!profile || profile === 'dev') return ''
  return profile === 'release' ? ' --release' : ` --profile ${profile}`
}

/**
 * How long the command's own `sleep`s take, outside any loop: `sleep 540; gh
 * pr view` runs at least nine minutes. A loop's sleeps repeat an unknown
 * number of times, so a command with one says nothing.
 */
function sleepMs(command: string) {
  const text = plain(command)
  if (/(?:^|[;&|(\n\s])(?:for|while|until|select)\s/.test(text)) return undefined
  let ms = 0
  // Only sleeps that always run in the foreground: not after `||` (they run
  // only when a step fails), in a pipe, or sent off with a lone `&`.
  for (const m of text.matchAll(/(?:^|;|&&|\n|\()[ \t]*sleep[ \t]+(\d+(?:\.\d+)?)([smh]?)(?=[ \t]*(?:;|&&|\|\||\)|\n|$))/g)) {
    ms += Number(m[1]) * ({ s: 1000, m: 60_000, h: 3_600_000 }[m[2] || 's'] ?? 1000)
  }
  return ms >= SHOW_AFTER_MS ? ms : undefined
}

const normalise = (command: string) => command.replace(/\s+/g, ' ').trim().slice(0, 300)

/** The folder the command works in: the session's, or the one it `cd`s into first. */
function workDir(job: BuildJob) {
  const m =
    /(?:^|[;&\n(])[ \t]*cd[ \t]+(?:-[PLe@]+[ \t]+)*(?:"([^"$`\\]*)"|'([^']*)'|([^\s;&|'"$`\\()]+))[ \t]*(?=&&|\|\||;|\n|$)/.exec(
      unwrap(job.command),
    )
  const dir = m?.[1] ?? m?.[2] ?? m?.[3]
  if (!dir || dir === '-' || dir.startsWith('~')) return job.cwd
  return dir.startsWith('/') ? dir : `${job.cwd}/${dir}`
}

/* ------------------------------------------------------------------------ */
/* A log the command writes itself                                           */
/* ------------------------------------------------------------------------ */

// Programs that write a file rather than do the work (`cat > build.sh <<EOF`),
// or report on it once it is done (`tail -5 build.log`).
const FILE_WRITERS = new Set(['cat', 'echo', 'printf', 'tee'])
const REPORT_WORDS = new Set(['tail', 'head', 'sed', 'awk', 'rg', 'less', 'wait', 'ls', 'wc', 'grep', 'du', 'df', 'date', 'sleep', 'file', 'stat', 'pwd', 'which', 'open', 'say', 'chmod', 'touch'])
const WORD = String.raw`("[^"]*"|'[^']*'|[^\s"'<>&|;()]+)`
const STDOUT_TO = new RegExp(String.raw`(?:^|[ \t])(?:&|1)?(>>?)[ \t]*${WORD}`, 'g')

/** Variables the command sets to a plain value on their own: `S=/tmp/x; …`. */
function assignments(text: string) {
  const vars: Record<string, string> = {}
  const set = /(?:^|[;&|(\n])[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)=(?:"([^"$`\\]*)"|'([^']*)'|([^\s;&|'"`$\\()<>]*))(?=[ \t]*(?:[;&|)\n]|$))/g
  for (const m of text.matchAll(set)) vars[m[1] ?? ''] = m[2] ?? m[3] ?? m[4] ?? ''
  return vars
}

/** A redirect's target as a path, or nothing when it names no plain file. */
function targetPath(word: string, vars: Record<string, string>, dir: string) {
  let path = word
  if (word.startsWith("'")) {
    path = word.slice(1, -1)
  } else {
    if (word.startsWith('"')) path = word.slice(1, -1)
    path = path.replace(/\$(?:(\w+)|\{(\w+)\})/g, (whole, a, b) => vars[a ?? b] ?? whole)
    if (/[$`*?~\\]/.test(path)) return undefined
  }
  if (!path || path.startsWith('&') || /^\/dev\//.test(path)) return undefined
  const full = path.startsWith('/') ? path : `${dir}/${path}`
  return full.replace(/\/(?:\.\/)+/g, '/').replace(/\/{2,}/g, '/')
}

/**
 * The file the command sends its work's output to, when that is not Claude
 * Code's own output file: `./build.sh > build.log 2>&1`, `make &> log`,
 * `cargo build 2>&1 | tee log`. The work is the command's last step that is
 * not setup or a report on it, so in `gen.py > config.h && make` the output
 * of make, not config.h, is the progress. A step whose stderr still goes to
 * the output file (`cmd 2>&1 > log`, where cargo's progress goes) has no log.
 */
function logTarget(job: BuildJob): { path: string; isAppend: boolean } | undefined {
  // Expansions are words, not steps: `${S}` is `$S`, and `$(…)`, `$((…))` or
  // `${PIPESTATUS[0]}` stand for a value no path can be read from.
  const text = commandText(unwrap(job.command), true)
    .replace(/\$\{(\w+)\}/g, '$$$1')
    .replace(/\$\(\([^()]*\)\)|\$\([^()]*\)|\$\{[^{}]*\}/g, '$$_')
  const vars = assignments(text)
  const dir = workDir(job)
  let found: { path: string; isAppend: boolean } | undefined
  for (const segment of text.split(/&&|\|\||[;\n(){}]|(?<![>&])&(?!>)/)) {
    if (/<<HEREDOC|<<</.test(segment)) continue
    const stages = segment.split('|')
    const words = (stages[0] ?? '').trim().split(/\s+/).filter(w => !/^[A-Za-z_]\w*=/.test(w))
    const first = (words[0] ?? '').replace(/^\S*\//, '')
    if (!first || /^[<>]/.test(first) || SETUP_WORDS.has(first) || FILE_WRITERS.has(first) || REPORT_WORDS.has(first)) continue
    // A later step of work takes over: only the last one's log counts.
    found = undefined
    const targets = new Map<string, boolean>()
    for (const stage of stages) {
      const tee = /^[ \t]*tee((?:[ \t]+-[\w-]+)*)[ \t]+([^\s-]\S*)/.exec(stage)
      if (stage !== stages[0] && tee) {
        const path = targetPath(tee[2] ?? '', vars, dir)
        if (path) targets.set(path, /(?:^|\s)(?:-\w*a|--append)/.test(tee[1] ?? ''))
        continue
      }
      for (const m of stage.matchAll(STDOUT_TO)) {
        if (stage.slice(0, m.index).includes('2>&1')) continue
        const path = targetPath(m[2] ?? '', vars, dir)
        if (path) targets.set(path, m[1] === '>>')
      }
    }
    if (targets.size === 1) {
      for (const [path, isAppend] of targets) found = { path, isAppend }
    }
  }
  return found
}

/** Bytes this run has written: an appended log's earlier runs do not count. */
const runBytes = (job: BuildJob) => Math.max(0, job.bytes - (job.isReadingLog && job.logAppend ? (job.logStartBytes ?? 0) : 0))

/* ------------------------------------------------------------------------ */
/* Reading its output                                                        */
/* ------------------------------------------------------------------------ */

function lastLine(text: string) {
  const lines = text.replace(ANSI, '').split(/[\r\n]+/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? '').trim()
    if (line) return line.length > 90 ? `${line.slice(0, 89)}…` : line
  }
  return ''
}

const UNIT: Record<string, number> = { K: 1, M: 2, G: 3, T: 4 }
/** A size in bytes: `1.5 MB`, `1.5 MiB`. */
const bytesOf = (size: string, unit: string, binary: string) => Number(size) * (binary ? 1024 : 1000) ** (UNIT[unit.toUpperCase()] ?? 0)

const seconds = (hours: string, m: string, s: string) => Number(hours) * 3600 + Number(m) * 60 + Number(s)

/**
 * Only the shapes tools use to report their own progress, never any number
 * on a line: so `100% of tests passed`, `Coverage: 83%` or `CPU: 45% | …` are
 * not read. One group: a percentage; two: done and total. A step counter
 * (`isCount`) needs a total of at least 2, so `[1/1]` says nothing.
 */
const PROGRESS_SHAPES: { shape: RegExp; isCount?: true }[] = [
  // ninja, yarn `[1/4]` (no leading zeros, so `[05/2026]` is not one)
  { shape: /^\[\s*([1-9]\d*|0)\s*\/\s*([1-9]\d*)\s*\]/, isCount: true },
  // bazel `[1,234 / 5,678] Compiling`: with separators the spaces tell it apart
  { shape: /^\[(\d{1,3}(?:,\d{3})*) \/ (\d{1,3}(?:,\d{3})+)\]/, isCount: true },
  // docker buildkit `#5 [3/10]`, `#7 [builder 3/10]`, `#7 [linux/amd64 builder 3/10]`
  { shape: /^#\d+\s+\[(?:[\w./:-]+\s+)*\s*(\d+)\s*\/\s*(\d+)\s*\]/, isCount: true },
  // cargo nextest `PASS [0.012s] (12/340)`, ctest `3/120 Test #3:`
  { shape: /^\s*(?:PASS|FAIL|SKIP|SIGSEGV|TIMEOUT|LEAK)\s+\[[^\]]*\]\s+\(\s*(\d+)\s*\/\s*(\d+)\)/, isCount: true },
  { shape: /^\s*(\d+)\s*\/\s*(\d+)\s+Test\s+#\d+:/, isCount: true },
  // webpack `45% building`, gradle `<===--> 45% EXECUTING`, Homebrew `### 45.0%`
  { shape: /^(\d{1,3})% (?:building|sealing|emitting|optimizing|after|before|record|hashing|module|chunk)/ },
  { shape: /^<[=>-]+>\s+(\d{1,3})% (?:EXECUTING|CONFIGURING|INITIALIZING)/ },
  { shape: /^#{3,}\s+(\d{1,3}(?:\.\d+)?)%$/ },
  // download dots `1200K .......... 45% 1.2M 3s`, download bar `file 45%[=====>   ]`,
  // rclone `Transferred: …, 35%, …`
  { shape: /\.{3,}\s+(\d{1,3})%\s+[\d.]+[KMGB]/ },
  { shape: /(?:^|\s)(\d{1,3})%\[[=> ]*\]/ },
  { shape: /^Transferred:.*?,\s*(\d{1,3})%,/ },
  // Blender `Fra:1 … | Sample 12/128` (a `|` field or the whole line)
  { shape: /(?:^|\|\s*)(?:Path Tracing )?Sample (\d+)\/(\d+)(?:\s*$|\s*\|)/, isCount: true },
  // curl's default meter `93 1796M   93 1682M    0     0  34.3M      0  0:00:52  0:00:48  0:00:04 35.9M`: the second percentage is what was received
  { shape: /^\s*\d{1,3}\s+[\d.]+[kMGTP]?\s+(\d{1,3})\s+[\d.]+[kMGTP]?\s+\d{1,3}\s+[\d.]+[kMGTP]?\s+[\d.]+[kMGTP]?\s+[\d.]+[kMGTP]?\s+(?:\d+:\d\d:\d\d|--:--:--)\s+(?:\d+:\d\d:\d\d|--:--:--)\s+(?:\d+:\d\d:\d\d|--:--:--)\s+[\d.]+[kMGTP]?\s*$/ },
  // cmake `[ 45%] Building`, at the start
  { shape: /^\[\s*(\d{1,3}(?:\.\d+)?)%\]/ },
  // pytest `tests/x.py ....  [ 45%]`, at the end
  { shape: /\[\s*(\d{1,3})%\]$/ },
  // pytest-xdist `[gw0] [ 45%] PASSED`, phpunit `..... 63 / 189 ( 33%)`, apt `Progress: [ 45%]`
  { shape: /^\[gw\d+\]\s+\[\s*(\d{1,3})%\]/ },
  { shape: /^(?=\S*\.)[.FEWRSDIN]+\s+\d+ \/ \d+ \(\s*(\d{1,3})%\)$/ },
  { shape: /^Progress: \[\s*(\d{1,3})%\]/ },
  // git `Receiving objects:  45% (123/273)`
  { shape: /^(?:remote:\s+)?(?:Receiving|Resolving|Counting|Compressing|Writing|Enumerating|Unpacking|Updating) (?:objects|deltas|files):\s+(\d{1,3})%/ },
  // tqdm `45%|████▌     | 45/100`: the bar right after the `|`
  { shape: /(\d{1,3}(?:\.\d+)?)%\|(?:[█▉▊▋▌▍▎▏#]| *\|)/ },
  // cargo on a terminal `Building [=====>   ] 120/254`
  { shape: /(?:Building|Checking|Testing|Documenting) \[[=> -]*\]\s*(\d+)\/(\d+)/, isCount: true },
  // docker classic `Step 4/12 :`, generic `Step 4 of 12`
  { shape: /^Step (\d+)\s*(?:\/|of)\s*(\d{1,3})\b(?!\/)/, isCount: true },
  // pip/uv `━━━━━ 0.6/1.2 GB`, rsync and transfers `45%  1.2MB/s`, `45%  512.00B/s`
  { shape: /[━─═#=]{3,}\s+([\d.]+)\/([\d.]+)\s*[kKMG]i?B\b/ },
  { shape: /(?:^|\s)(\d{1,3}(?:\.\d+)?)%\s+[\d.]+\s*[kKMG]?i?B\/s\b/ },
  // a line that is only a percentage (many scripts print this); a bare `n/m`
  // is not read, as it is as often a date
  { shape: /^(\d{1,3}(?:\.\d+)?)%$/ },
]

/**
 * Progress the command printed itself, read from its last few lines: ffmpeg's
 * `time=` against its input's length, or one of the shapes above. Undefined
 * when the recent lines say nothing.
 */
function printedProgress(tail: string, mediaSeconds: number | undefined) {
  const lines = tail.replace(ANSI, '').split(/[\r\n]+/).map(l => l.trim()).filter(Boolean).slice(-6)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    const time = mediaSeconds ? /time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line) : null
    if (time && mediaSeconds) return Math.min(1, seconds(time[1] ?? '0', time[2] ?? '0', time[3] ?? '0') / mediaSeconds)
    // pip, uv `━━━ 512.0 kB/1.2 MB`; aws s3 `Completed 1.2 MiB/3.4 GiB (…) with`
    const sized = /(?:[━─═]{3,}|^Completed)\s+([\d.]+)\s*([kKMGT])(i?)B\/~?([\d.]+)\s*([kKMGT])(i?)B\b/.exec(line)
    if (sized) {
      const done = bytesOf(sized[1] ?? '', sized[2] ?? '', sized[3] ?? '')
      const total = bytesOf(sized[4] ?? '', sized[5] ?? '', sized[6] ?? '')
      if (total > 0 && done <= total) return done / total
    }
    for (const { shape, isCount } of PROGRESS_SHAPES) {
      const m = shape.exec(line)
      if (!m) continue
      const [done, total] = [m[1], m[2]].map(n => (n === undefined ? undefined : Number(n.replace(/,/g, ''))))
      const value = total === undefined ? (done ?? NaN) / 100 : (done ?? NaN) / total
      if (Number.isFinite(value) && value >= 0 && value <= 1 && (!isCount || (total ?? 0) >= 2)) return value
    }
  }
  return undefined
}

/* ------------------------------------------------------------------------ */
/* Estimating                                                                */
/* ------------------------------------------------------------------------ */

function duration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** The crate share of a cargo build: the crate started last counted as half done. */
function crateShare(job: BuildJob) {
  const total = job.sawDependency ? job.crates : job.localCrates
  return total && job.compiled?.length ? (job.compiled.length - 0.5) / total : undefined
}

/**
 * The time left at the pace of the count itself, from where it was first
 * read: a sleep, an install or a configure step before it is not part of its
 * pace. Undefined until the count has moved enough to have one.
 */
function leftByPace(job: BuildJob, at: number) {
  if (job.printed === undefined || job.countFrom === undefined || job.countAt === undefined) return undefined
  const gained = job.printed - job.countFrom
  const took = at - job.countAt
  return !job.countNeeds && gained >= PACE_SHARE && took >= PACE_MS ? (took * (1 - job.printed)) / gained : undefined
}

type Estimate = {
  /** How far along, unclamped: past 1 means longer than expected. */
  f?: number
  source?: Source
  /** Time left, where it is known better than from the share and the time so far. */
  leftMs?: number
}

function estimate(job: BuildJob, at: number): Estimate {
  if (job.status) return { f: 1 }
  const elapsed = at - job.startedAt
  if (job.printed !== undefined) return { f: job.printed, source: 'output', leftMs: leftByPace(job, at) }
  // The same command's past runs beat counting crates; a variant's do not.
  if (job.isExactHistory && job.expectMs) {
    const byTime = elapsed / job.expectMs
    // Output volume says how far along only roughly (a burst of warnings, a
    // silent link), so it is blended with time, and never alone says late.
    if (job.expectBytes && runBytes(job) > 0 && byTime < 1) {
      // Past last run's output it moves with time alone, never back.
      return { f: (Math.min(1, runBytes(job) / job.expectBytes) + byTime) / 2, source: 'history' }
    }
    return { f: byTime, source: 'history', leftMs: job.expectMs - elapsed }
  }
  const share = crateShare(job)
  // Never backwards: a registry crate seen late widens the count.
  if (share !== undefined) return { f: Math.max(share, job.crateFloor ?? 0), source: 'crates' }
  // A variant's past runs, never shorter than the command's own sleeps.
  const expectMs = Math.max(job.expectMs ?? 0, job.sleepMs ?? 0)
  if (expectMs) {
    const source = expectMs === job.expectMs ? 'history' : 'sleep'
    return { f: elapsed / expectMs, source, leftMs: expectMs - elapsed }
  }
  if (job.guessMs) return { f: elapsed / job.guessMs, source: 'guess', leftMs: job.guessMs - elapsed }
  return {}
}

/**
 * The share a bar draws, or nothing where it is unknown. Past a time estimate
 * it is unknown, and the bar sweeps instead; a count that reached its end
 * long ago no longer says how far along the command is.
 */
function shownShare(job: BuildJob, at: number) {
  const { f, source } = estimate(job, Math.max(at, job.startedAt))
  if (f === undefined) return undefined
  if (job.status) return Math.min(f, 1)
  const isCountDone = source === 'output' && f >= 1 && at - (job.printedAt ?? at) >= PHASE_OVER_MS
  return (f >= 1 && source !== 'output') || isCountDone ? undefined : Math.min(f, 0.99)
}

/** Whether an estimate may still come: shown as "estimating…" until then. */
function isEstimating(job: BuildJob, at: number) {
  if (job.isCrateQueryStarted && !job.isCrateQueryDone) return true
  if (!isGuessOn) return false
  return at - job.startedAt < GUESS_AFTER_MS || (job.isGuessStarted === true && !job.isGuessDone)
}

const SOURCE_WORDS: Record<Source, string> = {
  output: 'from its output',
  crates: 'by crates',
  history: 'from past runs',
  sleep: 'from its sleep',
  guess: 'rough guess',
}

/* ------------------------------------------------------------------------ */
/* Claude Code's output files                                                */
/* ------------------------------------------------------------------------ */

type BashRecord = {
  interrupted?: boolean
  backgroundTaskId?: string
  backgroundOutputPath?: string
  backgroundEndsWithFinalResponse?: true
}

function bashRecord(value: unknown): BashRecord | undefined {
  return typeof value === 'object' && value !== null && 'stdout' in value
    ? (value as BashRecord)
    : undefined
}

const dirname = (path: string) => path.replace(/\/[^/]*$/, '')
const basename = (path: string) => path.replace(/^.*\//, '')

/**
 * The folder Claude Code streams each command's output into, foreground ones
 * included: `<tmp>/<project>/<session>/tasks`, the project and session named
 * as in the transcript's path. Kept per transcript, so a `/clear` or a
 * `/resume` (a new session in the same process) finds its own folder.
 */
let tasks: { transcript: string; dir?: string } | undefined
async function findTasksDir($: Engine) {
  try {
    const info = await $.session.info()
    const transcript = info.transcriptPath ?? ''
    if (tasks?.transcript === transcript && tasks.dir) return tasks.dir
    tasks = { transcript }
    const scratch = info.scratchpadDir
    if (!transcript || !scratch) return undefined
    const root = dirname(dirname(dirname(scratch)))
    const candidate = `${root}/${basename(dirname(transcript))}/${basename(transcript).replace(/\.jsonl$/, '')}/tasks`
    const stat = await $.fs.stat(candidate)
    if (stat.kind === 'dir') tasks.dir = candidate
  } catch {
    // Not where expected: background results still name it.
  }
  return tasks?.dir
}

async function listOutputs($: Engine) {
  const dir = await findTasksDir($)
  if (!dir) return []
  try {
    return (await $.fs.list(dir)).filter(f => f.kind === 'file' && !f.isLink && f.name.endsWith('.output'))
  } catch {
    return []
  }
}

// When commands the plugin does not follow (servers, watchers) started: their
// output files appear too, so no file is claimed near one of them.
let untrackedStarts: number[] = []
const UNTRACKED_TOOLS = new Set(['Agent', 'Workflow', 'Monitor'])
// Those calls the model has written and that have not run yet, by id.
const untrackedCalls = new Set<string>()

/**
 * Finds the foreground command's own output file: one that appeared after it
 * began, that no other job holds, and that could belong to no other command
 * still looking for its file. When two commands start together and their
 * files cannot be told apart, neither claims one: the bar then estimates
 * from past runs or a guess rather than show another command's progress.
 * The claim is made inside one state update, so two claims never share a file.
 */
async function claimOutput($: Engine, job: BuildJob, at: number): Promise<string | undefined> {
  if (at - job.startedAt >= CLAIM_WINDOW_MS) return undefined
  if (untrackedStarts.some(t => t >= job.startedAt - CLAIM_WINDOW_MS && t <= job.startedAt + CLAIM_WINDOW_MS)) return undefined
  const known = new Set(job.knownOutputs ?? [])
  const fresh = (await listOutputs($)).filter(f => !known.has(f.name) && f.mtimeMs >= job.startedAt - 1000)
  const dir = tasks?.dir
  if (fresh.length === 0 || !dir) return undefined
  let claimed: string | undefined
  await update($, jobs, all => {
    // The update may run again when state moved: decide afresh each time.
    claimed = undefined
    const self = all.find(j => j.id === job.id)
    if (!self || self.status || self.outputPath || self.taskId) return all
    const held = new Set(all.map(j => j.outputPath).filter(Boolean))
    const open = fresh.map(f => `${dir}/${f.name}`).filter(p => !held.has(p))
    // Other commands still looking for their own file.
    const rivals = all.filter(
      j => j.id !== job.id && !j.status && !j.outputPath && !j.taskId && at - j.startedAt < CLAIM_WINDOW_MS,
    )
    if (open.length !== 1 || rivals.length > 0) return all
    claimed = open[0]
    return all.map(j => (j.id === job.id ? { ...j, outputPath: claimed } : j))
  })
  return claimed
}

/**
 * Moves a job to the log it writes, once this run has written to that log
 * (one left from an earlier run is not read) while Claude Code's own output
 * file is still empty: output there means the work prints its progress there.
 * An appended log is read from where it ended when the command started.
 */
async function toLog($: Engine, job: BuildJob): Promise<Partial<BuildJob> | undefined> {
  if (!job.logPath || job.isReadingLog || job.bytes > 0) return undefined
  try {
    const stat = await $.fs.stat(job.logPath)
    const isWritten = stat.size > (job.logAppend ? (job.logStartBytes ?? 0) : 0)
    if (stat.kind !== 'file' || stat.isLink || !isWritten || stat.mtimeMs < job.startedAt - 1000) return undefined
    const from = job.logAppend && stat.size >= (job.logStartBytes ?? 0) ? (job.logStartBytes ?? 0) : 0
    return { isReadingLog: true, bytes: from, partial: undefined, goneAt: undefined }
  } catch {
    // Not written yet: its setup steps are still running.
    return undefined
  }
}

/** Reads what the job's output file gained since the last poll. */
async function pollOutput($: Engine, job: BuildJob, at: number): Promise<Partial<BuildJob>> {
  let path = job.outputPath
  // Its own file is still claimed when it writes a log, so no other command takes it.
  if (!path && !job.taskId) path = await claimOutput($, job, at)
  const switched = await toLog($, job)
  if (switched) return switched
  if (job.isReadingLog && job.logPath) path = job.logPath
  if (!path) return {}

  let size: number
  try {
    size = (await $.fs.stat(path)).size
  } catch {
    // Gone: a background command whose end was never seen. A log may be
    // moved by a later step; the command's own end still ends the bar.
    return job.goneAt || job.isReadingLog ? {} : { goneAt: at }
  }
  const change: Partial<BuildJob> = { goneAt: undefined }
  // Over its last poll, or rewritten shorter: read on, or from the top.
  if (size === job.bytes) return change
  const start = size < job.bytes ? 0 : job.bytes
  const from = Math.max(start, size - CHUNK_BYTES)
  const added = await $.fs.read(path, { offset: from, length: size - from })
  // Only what is new, after the line the last read cut off: a line read
  // before never counts as new progress again.
  const chunk = (from === job.bytes ? (job.partial ?? '') : '') + added
  const cut = Math.max(chunk.lastIndexOf('\n'), chunk.lastIndexOf('\r'))
  change.partial = chunk.slice(cut + 1).slice(-TAIL_BYTES)
  const tail = chunk.slice(-TAIL_BYTES)

  // Progress a tool printed stays through silence: a silent link after its
  // last count never sends the bar backwards.
  // ffmpeg: the longest input, so a logo before the film does not set the length.
  let media = job.mediaSeconds ?? 0
  for (const [, hours, m, s] of chunk.matchAll(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/g)) {
    media = Math.max(media, seconds(hours ?? '0', m ?? '0', s ?? '0'))
  }
  if (media > 0) change.mediaSeconds = media

  const names = new Set(job.compiled ?? [])
  let sawDependency = job.sawDependency ?? false
  for (const [, name, isLocal] of chunk.matchAll(COMPILING)) {
    if (name) names.add(name)
    if (!isLocal) sawDependency = true
  }
  // New crates compiling end an earlier step's count (git's 100%).
  const isNewWork = names.size > (job.compiled?.length ?? 0)
  if (names.size > 0) {
    change.compiled = [...names]
    change.sawDependency = sawDependency
  }

  // cargo test: each test binary says how many tests it runs, then a line
  // per test as it ends. Only whole lines count, each read once. The counts
  // add up across binaries, so the next binary never restarts the bar at 0.
  let tests = start === 0 && job.bytes > 0 ? undefined : job.tests
  for (const [, total] of chunk.slice(0, cut + 1).replace(ANSI, '').matchAll(TEST_LINES)) {
    tests = total ? { total: (tests?.total ?? 0) + Number(total), done: tests?.done ?? 0 } : tests && { ...tests, done: tests.done + 1 }
  }
  if (tests !== job.tests) change.tests = tests
  const counted = tests && tests.total >= 2 && tests.done > 0 ? Math.min(1, tests.done / tests.total) : undefined
  const module = [...chunk.slice(0, cut + 1).replace(ANSI, '').matchAll(MAVEN_MODULE)].at(-1)
  const built = module && Number(module[2]) >= 2 ? Math.min(1, (Number(module[1]) - 1) / Number(module[2])) : undefined
  const printed = printedProgress(tail, change.mediaSeconds) ?? (tests !== job.tests ? counted : undefined) ?? built
  if (printed !== undefined) {
    change.printed = printed
    change.printedAt = at
    // A count that starts, or starts over for a next step, has its own pace.
    // One that fell must rise a few times first: two counts printed in turn
    // keep falling, and the jump from one to the other is no pace.
    if (job.printed === undefined || printed < job.printed) {
      change.countFrom = printed
      change.countAt = at
      change.countNeeds = job.printed === undefined ? 0 : RISES_AFTER_FALL
    } else if (printed > job.printed && job.countNeeds) {
      change.countNeeds = job.countNeeds - 1
    }
    // Docker's stages count in turn, each its own steps: together they have no pace.
    if (/^#\d+\s+\[/m.test(tail.replace(ANSI, ''))) {
      change.countFrom = undefined
      change.countAt = undefined
    }
  } else if (job.printed !== undefined) {
    // Output went on with no count: a finished step (git's 100%, a
    // download) is over and the next source takes the bar; a step part done
    // keeps its count for longer, as its tool may just be talking.
    const quiet = at - (job.printedAt ?? at)
    if ((job.printed >= 0.99 && (quiet >= PHASE_OVER_MS || isNewWork)) || quiet >= STALE_COUNT_MS) change.printed = undefined
  }
  return { ...change, bytes: size, grewAt: at, lastLine: lastLine(tail) || job.lastLine }
}

/* ------------------------------------------------------------------------ */
/* History                                                                   */
/* ------------------------------------------------------------------------ */

/** History is one map, pruned to the keys used most recently. */
async function readHistory($: Engine) {
  return ((await $.store.get('history')) ?? {}) as Record<string, Runs>
}

async function remember($: Engine, job: BuildJob, ms: number) {
  if (ms < MIN_RUN_MS) return
  // Versioned, so two sessions finishing at once both keep their runs.
  for (let attempt = 0; attempt < 3; attempt++) {
    const held = (await $.store.get('history', { isVersioned: true })) as { value?: unknown; version: number }
    const history = { ...((held.value ?? {}) as Record<string, Runs>) }
    for (const [key, run] of [
      [job.key, { bytes: runBytes(job), ms }],
      [`family:${job.family}`, { bytes: 0, ms }],
    ] as const) {
      const runs = [...(history[key] ?? []), run].slice(-3)
      delete history[key]
      history[key] = runs
    }
    const keys = Object.keys(history)
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_KEYS))) delete history[old]
    const { isSet } = (await $.store.set('history', history, { ifVersion: held.version })) as { isSet: boolean }
    if (isSet) return
  }
}

/** The longest of the last few runs: an estimate that rarely runs out early. */
function expectFrom(history: Record<string, Runs>, key: string, family: string) {
  const exact = history[key]
  if (exact?.length) {
    return {
      expectBytes: Math.max(...exact.map(r => r.bytes)) || undefined,
      expectMs: Math.max(...exact.map(r => r.ms)),
      isExactHistory: true,
    }
  }
  const variants = GENERIC_FAMILIES.test(family) ? undefined : history[`family:${family}`]
  return variants?.length ? { expectMs: Math.max(...variants.map(r => r.ms)) } : {}
}

/* ------------------------------------------------------------------------ */
/* Slow estimates: cargo tree and the model's guess                          */
/* ------------------------------------------------------------------------ */

/** `cargo tree`: how many crates a full build compiles, and how many are the project's. */
async function countCrates($: Engine, job: BuildJob) {
  const text = plain(job.command)
  // Tests and benches also compile dev-dependencies.
  const kinds = /cargo\s+(?:[+-]\S*\s+)*(?:test|nextest|bench)\b/.test(text) ? 'normal,build,dev' : 'normal,build'
  // `-p one` builds that package alone, not the whole workspace.
  const packages = [...text.matchAll(/(?:^|\s)(?:-p|--package)(?:\s+|=)([\w.:@-]+)/g)].flatMap(m => ['-p', m[1] ?? ''])
  // The same features and target as the build, or the count misses crates.
  // Read from the cargo command itself, with its quotes, not a pipe after it.
  const cargo = unwrap(job.command).split(/\|\||&&|[|;\n]/).find(part => /(?:^|\s)cargo\s/.test(` ${part}`)) ?? ''
  const scope: string[] = []
  for (const m of cargo.matchAll(/(?:^|\s)(--all-features|--no-default-features)(?=\s|$)|(?:^|\s)(-F|--features|--target)(?:\s+|=)("[^"]*"|'[^']*'|[^\s"']+)/g)) {
    if (m[1]) scope.push(m[1])
    else if (m[2] && m[3]) scope.push(m[2], m[3].replace(/^["']|["']$/g, ''))
  }
  const { exitCode, stdout } = await $.process.run(
    ['cargo', 'tree', '--offline', '-e', kinds, '--prefix', 'none', '-f', '{p}', ...scope, ...(packages.length ? packages : ['--workspace'])],
    { cwd: workDir(job), timeoutMs: 20000 },
  )
  if (exitCode !== 0) return {}
  const crates = new Set(stdout.split('\n').map(l => l.replace(/ \(\*\)$/, '').trim()).filter(Boolean))
  // The project's own crates print a folder: ` (/repo/lib)`, ` (C:\repo)`;
  // a git or registry source prints its source in parentheses after the version.
  const local = [...crates].filter(c => / \((?![a-z][\w+.-]+:)[^)]*[/\\]/i.test(c)).length
  return { crates: crates.size || undefined, localCrates: local || undefined }
}

async function describeMachine($: Engine) {
  try {
    const { sysname, machine } = await $.session.machine()
    return `a ${sysname} ${machine} computer`
  } catch {
    return 'a computer'
  }
}

/** Whether anything draws the band: no guess is paid for where nothing shows it. */
async function isShown($: Engine) {
  try {
    return (await $.session.surfaces()).length > 0
  } catch {
    return true
  }
}

// A guess still running, stopped when its command ends or its bar is hidden.
const guesses = new Map<string, AbortController>()

/** One cheap model call: roughly how long will this command take? */
async function guessDuration($: Engine, job: BuildJob, signal: AbortSignal) {
  // Redacted whole, then cut, so no credential is cut in two and missed.
  const command = (await $.session.redact(job.command.slice(0, 100_000))).slice(0, 1500)
  const answer = await $.model.complete(
    {
      model: 'haiku',
      maxTokens: 20,
      timeoutMs: GUESS_TIMEOUT_MS,
      prompt:
        // No folder path: it can name the person. The command and machine type only.
        `A shell command is running on ${await describeMachine($)}. ` +
        `Estimate how many seconds it takes in total, from start to finish. ` +
        `Answer with one number of seconds and nothing else.\n\n${command}`,
    },
    { signal },
  )
  const value = answer.isAnswered ? Number(/\d+(?:\.\d+)?/.exec(answer.text)?.[0]) : NaN
  return Number.isFinite(value) && value > 0 ? value * 1000 : undefined
}

function stopGuess(id: string) {
  guesses.get(id)?.abort()
  guesses.delete(id)
}

/* ------------------------------------------------------------------------ */
/* The poller                                                                */
/* ------------------------------------------------------------------------ */

let isPolling = false
// The poller: one at a time, so a /clear or /resume does not add a second.
let ticker: { cancel: () => void } | undefined
// The `modelGuess` option: whether a first run with nothing to go on asks a model.
let isGuessOn = true
// The `style` option: the amber energy bar, or Claude Code's plain one.
let isPlain = false
// Whether a running bar is drawn, so the animation clock has work to do.
let hasMotion = false
// When the band last drew a running bar: frames stop when nothing draws it.
let drawnAt = -Infinity
// The poller's last time, and the animation's own, moved on by each frame.
let polledAt = 0
let frameAt = 0
let frameTicker: { cancel: () => void } | undefined
const FRAME_MS = 120
// The apps' strips: when one was last drawn, the share each bar last had, and
// until when the clock runs for one gliding to a new share.
let appDrawnAt = -Infinity
let glideUntil = -Infinity
const lastShare = new Map<string, number>()

/** Applies a change to a job, if it is still running, from work that ran on its own. */
async function patch($: Engine, id: string, change: Partial<BuildJob>) {
  await update($, jobs, all => all.map(j => (j.id === id && !j.status ? { ...j, ...change } : j)))
}

async function finish($: Engine, match: (j: BuildJob) => boolean, status: BuildJob['status']) {
  const at = await $.clock.now()
  // Decided inside the update, so a job ended twice at once (a stop and its
  // notification) is recorded and toasted once.
  let done: BuildJob[] = []
  await update($, jobs, all => {
    done = all.filter(j => !j.status && match(j))
    if (done.length === 0) return all
    return all
      .map(j => (!j.status && match(j) ? { ...j, status, endedAt: at } : j))
      // A run too short to have shown a bar leaves at once.
      .filter(j => !(j.endedAt === at && match(j) && at - j.startedAt < SHOW_AFTER_MS))
  })
  for (const job of done) {
    stopGuess(job.id)
    const ms = at - job.startedAt
    // History is a nicety: a store failure must never reach the command.
    if (status === 'completed') await remember($, job, ms).catch(() => {})
    if (ms < TOAST_MS) continue
    const word = status === 'completed' ? 'finished' : status === 'stopped' ? 'was stopped' : 'failed'
    $.ui.toast(`${job.label} ${word} after ${duration(ms)}`)
  }
}

async function poll($: Engine) {
  const list = await read($, jobs)
  if (list.length === 0) {
    hasMotion = false
    frameTicker?.cancel()
    frameTicker = undefined
    return
  }
  const at = await $.clock.now()
  untrackedStarts = untrackedStarts.filter(t => at - t < 60_000)
  const polled = new Map<string, Partial<BuildJob>>()
  for (const job of list) {
    if (job.status) continue
    const change: Partial<BuildJob> = await pollOutput($, job, at).catch(() => ({}))
    const seen = { ...job, ...change }
    const share = crateShare(seen)
    if (share !== undefined && share > (seen.crateFloor ?? 0)) change.crateFloor = share
    // Slow work (cargo tree, the model's guess) runs on its own and patches
    // the job when it answers, so the bars keep ticking meanwhile. A hidden
    // bar starts none of it.
    if (!job.isHidden && seen.compiled?.length && !seen.isCrateQueryStarted && (await isShown($))) {
      change.isCrateQueryStarted = true
      void countCrates($, job)
        .then(found => patch($, job.id, { ...found, isCrateQueryDone: true }))
        .catch(() => patch($, job.id, { isCrateQueryDone: true }))
        .catch(() => {})
    }
    const isCountingCrates = (seen.isCrateQueryStarted || change.isCrateQueryStarted) && !seen.isCrateQueryDone
    const hasNoEstimate = estimate({ ...seen, ...change }, at).f === undefined
    if (
      isGuessOn &&
      !job.isHidden &&
      hasNoEstimate &&
      !isCountingCrates &&
      !seen.isGuessStarted &&
      at - job.startedAt >= GUESS_AFTER_MS &&
      (await isShown($))
    ) {
      change.isGuessStarted = true
      const stop = new AbortController()
      guesses.set(job.id, stop)
      void guessDuration($, job, stop.signal)
        .then(guessMs => patch($, job.id, { guessMs, isGuessDone: true }))
        .catch(() => patch($, job.id, { isGuessDone: true }))
        .catch(() => {})
        .finally(() => guesses.delete(job.id))
    }
    if (Object.keys(change).length > 0) polled.set(job.id, change)
  }

  // A job whose output was read and then went quiet, or whose file is gone,
  // with no end seen, has most likely ended unseen. One never read is kept.
  const isLost = (j: BuildJob) => {
    if (j.status) return false
    const c = { ...j, ...polled.get(j.id) }
    if (c.goneAt && at - c.goneAt >= GONE_MS) return true
    return j.bytes > 0 && !polled.get(j.id)?.grewAt && at - j.grewAt >= SILENT_MS
  }
  const isOld = (j: BuildJob) => (j.endedAt ? at - j.endedAt >= KEEP_DONE_MS : false)
  if (polled.size > 0 || list.some(j => isOld(j) || isLost(j))) {
    // Merge into the list as it is now: a job added, finished or hidden while
    // this poll waited keeps that change.
    let lost: BuildJob[] = []
    await update($, jobs, all => {
      lost = all.filter(isLost)
      return all
        .map(j => {
          const change = polled.get(j.id)
          return change && !j.status ? { ...j, ...change } : j
        })
        .filter(j => !isOld(j) && !isLost(j))
    })
    for (const job of lost) {
      stopGuess(job.id)
      if (!job.isHidden) $.ui.toast(`${job.label}: its end was not seen, no longer shown`)
    }
  }
  polledAt = at
  hasMotion =
    !isPlain &&
    (await read($, jobs)).some(j => !j.status && !j.isHidden && at - j.startedAt >= SHOW_AFTER_MS - FRAME_MS * 4)
  // In the apps it runs only while a beam glides to a share that jumped.
  const running = isPlain ? [] : (await read($, jobs)).filter(j => !j.status && !j.isHidden)
  for (const id of lastShare.keys()) if (!running.some(j => j.id === id)) lastShare.delete(id)
  for (const job of running) {
    const { source } = estimate(job, at)
    const share = source === 'output' || source === 'crates' ? shownShare(job, at) : undefined
    const last = lastShare.get(job.id)
    if (share === undefined) lastShare.delete(job.id)
    else lastShare.set(job.id, share)
    if (share !== undefined && last !== undefined && Math.abs(share - last) >= 0.015 && at - appDrawnAt <= 2000) glideUntil = at + GLIDE_MS + FRAME_MS
  }
  // The animation clock runs only while a running bar is being drawn.
  const isAnimating = (hasMotion && at - drawnAt <= 2000) || at < glideUntil
  if (isAnimating && !frameTicker) {
    frameAt = at
    const mine = $.clock.every(FRAME_MS, async () => {
      frameAt += FRAME_MS
      const next = frameAt
      try {
        await update($, frame, () => next)
      } catch {
        // A missed frame is drawn by the next one.
      }
      // Only a glide was moving, and it is over: rest until the next.
      if (next >= glideUntil && next - drawnAt > 2000) {
        mine.cancel()
        if (frameTicker === mine) frameTicker = undefined
      }
    })
    frameTicker = mine
  } else if (!isAnimating && frameTicker) {
    frameTicker.cancel()
    frameTicker = undefined
  }
  await update($, now, () => at)
}

/* ------------------------------------------------------------------------ */
/* The energy bar                                                            */
/* ------------------------------------------------------------------------ */


// Amber from embers to white heat, by intensity 0..1.
const AMBER: [number, [number, number, number]][] = [
  [0, [0x3d, 0x1e, 0x03]],
  [0.35, [0xa8, 0x55, 0x07]],
  [0.6, [0xf0, 0x92, 0x0b]],
  [0.8, [0xff, 0xbe, 0x38]],
  [1, [0xff, 0xf1, 0xc8]],
]
// Electric blue, the same intensities: what the energy becomes near the end.
const ELECTRIC: [number, [number, number, number]][] = [
  [0, [0x02, 0x14, 0x33]],
  [0.35, [0x08, 0x4a, 0xb8]],
  [0.6, [0x1e, 0x8c, 0xff]],
  [0.8, [0x4f, 0xd4, 0xff]],
  [1, [0xe8, 0xfb, 0xff]],
]
// Warm white heat, where the amber turns white.
const WHITE_HOT: [number, [number, number, number]][] = [
  [0, [0xf0, 0xd0, 0xa8]],
  [0.35, [0xf6, 0xdc, 0xb4]],
  [0.6, [0xfc, 0xec, 0xd4]],
  [0.8, [0xff, 0xf6, 0xe8]],
  [1, [0xff, 0xff, 0xff]],
]
// Cool white heat, where the white turns into blue.
const ICE: [number, [number, number, number]][] = [
  [0, [0xb4, 0xdc, 0xf4]],
  [0.35, [0xbc, 0xe4, 0xf8]],
  [0.6, [0xd4, 0xf0, 0xff]],
  [0.8, [0xe8, 0xf8, 0xff]],
  [1, [0xff, 0xff, 0xff]],
]
const TRACK_WARM: [number, number, number] = [0x33, 0x26, 0x0f]
const TRACK_COLD: [number, number, number] = [0x0b, 0x20, 0x33]

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))
const smoothstep = (a: number, b: number, v: number) => {
  const u = clamp01((v - a) / (b - a))
  return u * u * (3 - 2 * u)
}
const mix = (lo: readonly number[], hi: readonly number[], u: number) => lo.map((c, n) => c + ((hi[n] ?? c) - c) * u)
const hex = (rgb: number[]) => `#${rgb.map(c => Math.round(c).toString(16).padStart(2, '0')).join('')}`

function along(stops: [number, [number, number, number]][], v: number) {
  for (let k = 1; k < stops.length; k++) {
    const [b, hi] = stops[k]!
    const [a, lo] = stops[k - 1]!
    if (v <= b) return mix(lo, hi, (v - a) / (b - a))
  }
  return stops.at(-1)![1]
}

/** The energy's colour as `#hex`, for the value beside the strip. */
function energy(level: number, charge: number) {
  return hex(energyRgb(level, charge))
}

/** How far the energy has turned from amber to electric blue: from 55% to 95% done. */
function chargeAt(f: number | undefined, status?: BuildJob['status']) {
  if (status === 'completed') return 1
  return f === undefined || status ? 0 : smoothstep(0.55, 0.95, f)
}

/** The energy's colour, smooth (no steps): intensity 0..1, charge 0 amber to 1 electric blue. */
function energyRgb(level: number, charge: number) {
  // Amber heats towards white, then white cools into blue: amber and blue
  // are never mixed, as their mix is grey.
  // The two whites are both bright, so their short crossfade stays white.
  const v = clamp01(level)
  const c = clamp01(charge)
  if (c <= 0.4) return mix(along(AMBER, v), along(WHITE_HOT, v), c / 0.4)
  if (c <= 0.6) return mix(along(WHITE_HOT, v), along(ICE, v), (c - 0.4) / 0.2)
  return mix(along(ICE, v), along(ELECTRIC, v), (c - 0.6) / 0.4)
}

const FAILED: [number, number, number] = [0xc2, 0x3b, 0x22]
const STOPPED: [number, number, number] = [0x7a, 0x6a, 0x52]

/**
 * The colour of the strip at `x` (0 tail to 1 far end) at time `t` seconds:
 * a solid beam up to `f` lit by a slow wave towards a bright head, a soft
 * bloom just past it, and a dim track beyond. With no estimate a pulse
 * glides along the track.
 */
function stripRgb(x: number, f: number | undefined, t: number, status?: BuildJob['status']): number[] {
  const charge = chargeAt(f, status)
  const track = mix(TRACK_WARM, TRACK_COLD, charge)
  if (status === 'failed' || status === 'stopped') {
    const base = status === 'failed' ? FAILED : STOPPED
    return mix(base, [0, 0, 0], 0.25 * x)
  }
  if (status === 'completed') return energyRgb(0.62 + 0.14 * Math.sin(x * Math.PI), 1)
  if (f === undefined) {
    const head = ((t * 0.45) % 1.4) - 0.2
    const d = head - x
    const glow = d >= 0 ? Math.exp(-d * 9) : Math.exp(d * 40)
    return mix(track, energyRgb(0.55 + 0.4 * glow, 0), glow)
  }
  const fill = clamp01(f)
  if (x <= fill) {
    const wave = 0.5 + 0.5 * Math.sin(2 * Math.PI * (x * 1.6 - t * 0.5))
    const heat = Math.exp(-(fill - x) * 9)
    const lead = smoothstep(0.45, 0.7, fill) * 0.35
    const place = fill > 0 ? x / fill : 1
    return energyRgb(0.4 + 0.2 * wave + 0.4 * heat, charge * (0.8 + 0.2 * place) + lead * heat)
  }
  // A faint bloom right past the head, much darker than the beam.
  const bloom = 0.35 * Math.exp(-(x - fill) * 40) * (fill > 0 ? 1 : 0)
  return mix(track, energyRgb(0.7, charge), bloom)
}

const packRgb = (rgb: number[]) =>
  ((Math.round(rgb[0] ?? 0) & 255) << 16) | ((Math.round(rgb[1] ?? 0) & 255) << 8) | (Math.round(rgb[2] ?? 0) & 255)

const DEFAULT_COLOR = 0x01000000

/**
 * The strip for a terminal `Raster`: one thin line of light, `━` in a smooth
 * gradient, on the terminal's own background with a dim `─` track, so
 * nothing assumes what colour the terminal is. A cell lights only once the
 * progress covers all of it; a half-covered head cell draws `╸`.
 */
function stripCells(f: number | undefined, t: number, columns: number, status?: BuildJob['status']) {
  const words = new Uint32Array(columns * 3)
  const charge = chargeAt(f, status)
  const isLive = !status
  const fill = status ? 1 : f === undefined ? undefined : clamp01(f)
  const trackLine = packRgb(mix(mix(TRACK_WARM, TRACK_COLD, charge), [0x9a, 0x92, 0x88], 0.35))
  // A sheen crossing the lit part every few seconds.
  const sheen = ((t * 0.32) % 1.5) - 0.25
  for (let i = 0; i < columns; i++) {
    const x = (i + 0.5) / columns
    let color: number[] | undefined
    if (fill !== undefined && (i + 1) / columns <= fill + 1e-9) {
      const body = stripRgb(x, f, t, status)
      const along = fill > 0 ? x / fill : x
      const shine = isLive ? 0.45 * Math.exp(-(((along - sheen) * 7) ** 2)) : 0
      const isHead = isLive && (i + 2) / columns > fill
      color = isHead ? energyRgb(0.98, Math.min(1, charge + 0.2)) : mix(body, energyRgb(1, charge), shine)
    } else if (fill === undefined && isLive) {
      // No estimate: a pulse of light glides along the track.
      const head = ((t * 0.45) % 1.4) - 0.2
      const d = head - x
      // Short, about three cells, so no frame of it reads as a fill.
      const glow = d >= 0 ? Math.exp(-d * 28) : Math.exp(d * 60)
      if (glow > 0.12) color = energyRgb(0.45 + 0.5 * glow, 0)
    }
    // A thin line: `━` lit, `╸` for a half cell at the head, `─` the track.
    // Terminals join box-drawing lines cell to cell, so it reads as one line.
    const isHalf = !color && fill !== undefined && isLive && i / columns < fill && (i + 0.5) / columns <= fill + 1e-9
    if (isHalf) color = energyRgb(0.98, Math.min(1, charge + 0.2))
    words[i * 3] = isHalf ? 0x2578 : color ? 0x2501 : 0x2500
    words[i * 3 + 1] = color ? packRgb(color) : trackLine
    words[i * 3 + 2] = DEFAULT_COLOR
  }
  return base64(new Uint8Array(words.buffer))
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Standard padded base64. */
function base64(bytes: Uint8Array) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0
    const b = bytes[i + 1]
    const c = bytes[i + 2]
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0)
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!
    out += b === undefined ? '=' : B64[(n >> 6) & 63]!
    out += c === undefined ? '=' : B64[n & 63]!
  }
  return out
}

// The strip in the desktop and mobile apps, in CSS pixels.
const SVG_WIDTH = 240
const SVG_HEIGHT = 14
// The beam turns from amber to blue in this many steps, each its own drawing.
const BEAM_STEPS = 8

const svgDocument = (defs: string, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${SVG_WIDTH}" height="${SVG_HEIGHT}" viewBox="0 0 ${SVG_WIDTH} ${SVG_HEIGHT}" preserveAspectRatio="none">` +
  `<defs>${defs}</defs>${body}</svg>`

/*
 * The apps rebuild an interactive Svg (a frame) at every redraw of the band,
 * so one a second, and it blinks. They keep an Svg drawn as an image for as
 * long as nothing about it changes, its alt text included. So each drawing
 * here is fixed and moves on its own, and progress is the width of the Box that
 * holds the beam, which stretches to fill it. A drawing is only swapped as
 * the colour takes a step, or the bar ends or gains or loses its estimate.
 */

/** The dim track under the beam, cooling with it. */
const RAILS = Array.from({ length: BEAM_STEPS + 1 }, (_, k) =>
  svgDocument('', `<rect x="2" y="5.5" width="${SVG_WIDTH - 4}" height="3" rx="1.5" fill="${hex(mix(TRACK_WARM, TRACK_COLD, k / BEAM_STEPS))}"/>`),
)

/** No estimate: a pulse of light glides along the track. */
const PULSE = svgDocument(
  `<linearGradient id="p"><stop offset="0" stop-color="${hex(energyRgb(0.7, 0))}" stop-opacity="0"/><stop offset="1" stop-color="${hex(energyRgb(0.7, 0))}"/></linearGradient>`,
  `<rect x="-60" y="4" width="60" height="6" rx="3" fill="url(#p)"><animate attributeName="x" from="-60" to="${SVG_WIDTH}" dur="2.2s" repeatCount="indefinite"/></rect>`,
)

/** The beam, tail to bright head, with a blurred glow and a shimmer; still once ended. */
function beamSvg(charge: number, status?: BuildJob['status']) {
  const stops = Array.from({ length: 13 }, (_, k) => {
    const x = k / 12
    const color = status ? stripRgb(x, 1, 0, status) : energyRgb(0.5 + 0.4 * Math.exp((x - 1) * 5), charge * (0.8 + 0.2 * x))
    return `<stop offset="${x.toFixed(3)}" stop-color="${hex(color)}"/>`
  }).join('')
  // Ends drawn long, as a running beam is squeezed into its share of the track.
  const round = status ? 3 : 9
  const line = `x="2" width="${SVG_WIDTH - 4}" rx="${round}"`
  const shimmer =
    `<linearGradient id="s" x1="-1" x2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.5" stop-color="#fff" stop-opacity="0.35"/><stop offset="1" stop-color="#fff" stop-opacity="0"/>` +
    `<animate attributeName="x1" from="-1" to="1.5" dur="2.6s" repeatCount="indefinite"/><animate attributeName="x2" from="0" to="2.5" dur="2.6s" repeatCount="indefinite"/></linearGradient>`
  return svgDocument(
    `<linearGradient id="g">${stops}</linearGradient><filter id="b" x="-10%" y="-100%" width="120%" height="300%"><feGaussianBlur stdDeviation="2.5"/></filter>${status ? '' : shimmer}`,
    `<rect ${line} y="3" height="8" ry="4" fill="url(#g)" opacity="0.6" filter="url(#b)"/>` +
      `<rect ${line} y="4" height="6" ry="3" fill="url(#g)"/>` +
      (status ? '' : `<rect ${line} y="4" height="6" ry="3" fill="url(#s)"/>`),
  )
}

const BEAMS = Array.from({ length: BEAM_STEPS + 1 }, (_, k) => beamSvg(k / BEAM_STEPS))
const ENDED = { completed: beamSvg(1, 'completed'), failed: beamSvg(0, 'failed'), stopped: beamSvg(0, 'stopped') }

// Per bar, the move its beam is making: a counted share that jumps is glided
// to over a few redraws, as the apps move a Box at once. A share of the time
// moves by itself, a little every second, and is drawn as it is.
const GLIDE_MS = 600
const glides = new Map<string, { from: number; to: number; at: number }>()

/** The share to draw at `at` on the way to `to`, and whether it has arrived. */
function glideTo(id: string, to: number, at: number) {
  const last = glides.get(id) ?? { from: to, to, at: at - GLIDE_MS }
  const drawn = last.from + (last.to - last.from) * smoothstep(0, GLIDE_MS, at - last.at)
  if (last.to !== to || !glides.has(id)) glides.set(id, { from: drawn, to, at: last.to === to ? last.at : at })
  return last.to === to ? { drawn, isThere: at - last.at >= GLIDE_MS } : { drawn, isThere: false }
}

/** What a strip is made of: its track, what lies on it, and how wide that Box is. */
function beamAt(shown: number | undefined, status?: BuildJob['status']) {
  const step = Math.round(chargeAt(shown, status) * BEAM_STEPS)
  const rail = RAILS[step] ?? ''
  if (status) return { rail, source: ENDED[status], width: '100%' }
  if (shown === undefined) return { rail, source: PULSE, width: '100%' }
  // A Box's width takes whole percents only.
  return { rail, source: BEAMS[step] ?? PULSE, width: `${Math.round(clamp01(shown) * 100)}%` }
}

/* ------------------------------------------------------------------------ */
/* Hooks                                                                     */
/* ------------------------------------------------------------------------ */

export const register: Register = (on, options) => {
  isGuessOn = options.modelGuess !== false
  isPlain = options.style === 'plain'

  on('session.start', async ($, e, next) => {
    ticker?.cancel()
    ticker = $.clock.every(1000, async () => {
      if (isPolling) return
      isPolling = true
      try {
        await poll($)
      } catch {
        // A tick that failed (a reload, a busy store) is tried again next second.
      } finally {
        isPolling = false
      }
    })

    frameTicker?.cancel()
    frameTicker = undefined

    return next(e)
  })

  // A `/clear` or `/resume` moves to another session: its output folder differs.
  on('session.end', async ($, e, next) => {
    tasks = undefined
    for (const id of [...guesses.keys()]) stopGuess(id)
    frameTicker?.cancel()
    frameTicker = undefined
    return next(e)
  }).catch(($, e, next) => next(e))

  // tool.run fires once the command runs, after any permission prompt, so
  // waiting on the person is not counted.
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    if (ENDLESS.test(plain(e.command))) {
      untrackedStarts.push(await $.clock.now())
      return next(e)
    }

    const [startedAt, cwd, outputs, history] = await Promise.all([
      $.clock.now(),
      $.session.cwd().catch(() => ''),
      listOutputs($),
      readHistory($).catch(() => ({}) as Record<string, Runs>),
    ])
    const name = program(e.command)
    // The same command in another folder is another project.
    const key = `${normalise(e.command)}@${cwd}`
    const family = `${familyOf(e.command, name)}@${cwd}`
    const description = (e as { description?: string }).description?.trim()
    const job: BuildJob = {
      id: e.tool_use_id,
      label: (description ? (description.length > 60 ? `${description.slice(0, 59)}…` : description) : name.replace(/ -$/, '')) || 'command',
      key,
      family,
      cwd,
      command: e.command,
      startedAt,
      knownOutputs: outputs.map(f => f.name),
      bytes: 0,
      grewAt: startedAt,
      lastLine: '',
      ...expectFrom(history, key, family),
      sleepMs: sleepMs(e.command),
    }
    const log = logTarget(job)
    if (log) {
      job.logPath = log.path
      job.logAppend = log.isAppend || undefined
      if (log.isAppend) job.logStartBytes = await $.fs.stat(log.path).then(f => f.size, () => 0)
    }
    await update($, jobs, list => [...list.filter(j => j.id !== job.id), job])

    let ran
    try {
      const running = next(e)
      let isSettled = false
      const settled = running.then(
        () => { isSettled = true },
        () => { isSettled = true },
      )
      // The command's output file appears as it starts: claim it now, while
      // few other files can be new. A command that answered already (one
      // sent to the background, a quick one) needs no search.
      for (let i = 0; i < 6 && !isSettled; i++) {
        await Promise.race([settled, $.clock.sleep(150)])
        if (isSettled) break
        if (await claimOutput($, job, await $.clock.now()).catch(() => undefined)) break
      }
      ran = await running
    } catch (error) {
      await finish($, j => j.id === job.id, 'failed')
      throw error
    }

    const record = ran.deny === undefined && !ran.isError ? bashRecord(ran.result) : undefined
    if (record?.backgroundOutputPath && tasks) tasks.dir = dirname(record.backgroundOutputPath)
    if (ran.deny !== undefined) {
      await update($, jobs, list => list.filter(j => j.id !== job.id))
    } else if (record?.backgroundTaskId && record.backgroundEndsWithFinalResponse) {
      // No notification can follow (a subagent's own background command).
      await update($, jobs, list => list.filter(j => j.id !== job.id))
    } else if (record?.backgroundTaskId) {
      // Still running: follow its output file until its notification arrives.
      await update($, jobs, list =>
        list.map(j =>
          j.id === job.id
            ? { ...j, taskId: record.backgroundTaskId, outputPath: record.backgroundOutputPath ?? j.outputPath }
            : j,
        ),
      )
    } else if (ran.isError) {
      const text = typeof ran.result === 'string' ? ran.result : (ran.text ?? '')
      await finish($, j => j.id === job.id, INTERRUPTED.test(text) ? 'stopped' : 'failed')
    } else {
      await finish($, j => j.id === job.id, record?.interrupted ? 'stopped' : 'completed')
    }

    return ran
  }).catch(($, e, next) => next(e))

  // A background task's end comes in as a <task-notification> row naming its
  // id. Only rows the engine adds count: the model writing about one does not.
  on('session.append', async ($, e, next) => {
    // A background agent, workflow or monitor writes an output file into the
    // same folder: no command's file is claimed near its start. The model's
    // row names the call before it runs (it may wait behind a build, or be
    // refused); its result row, which comes as it launches, marks the start.
    for (const block of e.message.content) {
      const isCall = block.type === 'tool_use' && typeof block.name === 'string' && UNTRACKED_TOOLS.has(block.name)
      if (isCall && typeof block.id === 'string') untrackedCalls.add(block.id)
      const callId = block.type === 'tool_result' && typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
      if (callId && untrackedCalls.delete(callId) && block.is_error !== true) untrackedStarts.push(await $.clock.now())
    }
    const isModel = e.message.type === 'assistant' || e.origin?.kind === 'model'
    const running = isModel ? [] : (await read($, jobs)).filter(j => j.taskId && !j.status)
    if (running.length > 0) {
      const text = e.message.content
        .map(block => (block.type === 'text' ? block.text : ''))
        .join('\n')
      for (const [, body] of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
        const taskId = /<task-id>([^<]+)<\/task-id>/.exec(body ?? '')?.[1]?.trim()
        const word = /<status>([^<]+)<\/status>/.exec(body ?? '')?.[1]?.trim()
        if (!taskId || !word || !running.some(j => j.taskId === taskId)) continue
        const status = word === 'completed' ? 'completed' : word === 'killed' ? 'stopped' : 'failed'
        await finish($, j => j.taskId === taskId, status)
      }
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  // Stopping the task by hand ends its bar too, once the stop went through.
  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const ran = await next(e)
    const stopped = (ran.result as { task_id?: string } | undefined)?.task_id
    const taskId = stopped ?? e.task_id ?? e.shell_id
    if (taskId && ran.deny === undefined && !ran.isError) {
      await finish($, j => j.taskId === taskId, 'stopped')
    }
    return ran
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // Reading `now` subscribes the band to the poller's ticks.
    const at = Math.max(await read($, now), await $.clock.now())
    const list = (await read($, jobs)).filter(
      j => !j.isHidden && (j.endedAt ?? Math.max(at, j.startedAt)) - j.startedAt >= SHOW_AFTER_MS,
    )
    if (e.props.hasSurvey || list.length === 0) return next(e)

    const parts = $.ui.resolve(e)
    const { Box, Button, Progress, Text } = parts
    // The terminal paints cells; the apps draw a vector that animates itself.
    const Raster = e.surface === 'terminal' && 'Raster' in parts ? parts.Raster : undefined
    const Svg = e.surface !== 'terminal' ? (parts as { Svg?: ElementConstructor<SvgProps> }).Svg : undefined
    if (Raster && list.some(j => !j.status)) drawnAt = Math.max(polledAt, at - FRAME_MS)
    // Reading `frame` subscribes the energy bars to the animation clock.
    // The apps' drawings move on their own, so only the terminal redraws for it.
    const t = isPlain || !Raster ? 0 : Math.max(await read($, frame), at) / 1000
    for (const id of glides.keys()) if (!list.some(j => j.id === id)) glides.delete(id)
    if (Svg && !isPlain) appDrawnAt = at
    let isGliding = false
    const columns = e.props.bodyColumns ?? 100
    const width = columns >= 130 ? 32 : columns >= 100 ? 24 : 14

    const rows = list.map(job => {
      const { f, source, leftMs } = estimate(job, Math.max(at, job.startedAt))
      const elapsed = (job.endedAt ?? Math.max(at, job.startedAt)) - job.startedAt
      // A variant's times are a looser guide than this very command's: say which.
      const isSimilar = source === 'history' && !job.isExactHistory
      const from = isSimilar ? 'from similar runs' : SOURCE_WORDS[source ?? 'history']
      let detail = duration(elapsed)
      if (job.status) {
        // The bar itself says done, failed or stopped; the detail says how long.
        detail = `${job.status === 'completed' ? 'in' : 'after'} ${detail}`
      } else if (f === undefined) {
        if (isEstimating(job, at)) detail += ' · estimating…'
      } else if (f >= 1 && source === 'output') {
        // The tool says it is done with its count: linking, cleaning up.
        detail += ` · finishing… (${from})`
      } else if (f >= 1 && source === 'history' && job.expectMs) {
        // A time estimate that ran out says nothing more about how far
        // along it is: no 99%, just how long it usually takes.
        detail += isSimilar
          ? ` · longer than similar runs (~${duration(job.expectMs)})`
          : ` · past its usual ~${duration(job.expectMs)} (${from})`
      } else if (f >= 1 && source === 'sleep' && job.sleepMs) {
        detail += ` · past its sleep of ${duration(job.sleepMs)}`
      } else if (f >= 1 && source === 'guess' && job.guessMs) {
        detail += ` · past the guess of ~${duration(job.guessMs)} (${from})`
      } else if (f >= 1 && source === 'crates') {
        detail += ` · more crates than counted (${from})`
      } else if (f >= 1) {
        detail += ` · taking longer than expected (${from})`
      } else if (leftMs !== undefined) {
        detail += ` · ~${duration(leftMs)} left (${from})`
      } else if (f > 0.03) {
        detail += ` · ~${duration((elapsed * (1 - f)) / f)} left (${from})`
      } else {
        detail += ` (${from})`
      }
      const shown = shownShare(job, at)
      const color = job.status === 'completed' ? 'success' : job.status ? 'error' : undefined
      const valueText = job.status
        ? job.status === 'completed' ? 'done' : job.status
        : shown === undefined ? undefined : `${Math.round(shown * 100)}%`

      const isCounted = source === 'output' || source === 'crates'
      if (!isCounted) glides.delete(job.id)
      const glide = Svg && isCounted && shown !== undefined && !job.status ? glideTo(job.id, shown, at) : undefined
      if (glide && !glide.isThere) isGliding = true
      const beam = beamAt(glide?.drawn ?? shown, job.status)
      const label = <Text weight="semibold">{job.label || 'command'}</Text>
      const strip = isPlain ? undefined : Raster ? (
        <Raster key={`strip-${job.id}`} columns={width} rows={1} cells={stripCells(shown, t, width, job.status)} />
      ) : Svg ? (
        // No alt text that changes: an image with a new one is loaded again.
        // Centred, so never stretched by a taller row: the apps centre an image in
        // its Box, but place an absolute one from the top, and the two would part.
        <Box key={`svg-${job.id}`} flexShrink={0} alignSelf="center">
          <Svg source={beam.rail} alt={job.label || 'command'} width={SVG_WIDTH} height={SVG_HEIGHT} />
          <Box position="absolute" top={0} left={0} width={beam.width}>
            <Svg source={beam.source} alt="progress" width={SVG_WIDTH} height={SVG_HEIGHT} />
          </Box>
        </Box>
      ) : undefined
      // The apps squeeze text before anything else in a row, so there the label
      // has a line of its own.
      const isStacked = Svg !== undefined && !isPlain
      const share = valueText ? (
        <Text color={job.status && job.status !== 'completed' ? '#e0644a' : energy(0.8, chargeAt(shown, job.status))} weight="semibold">
          {valueText}
        </Text>
      ) : null
      const bar = strip ? (
        <Box gap="sm">
          {label}
          {strip}
          {share}
        </Box>
      ) : (
        <Progress label={job.label || 'command'} value={shown} valueText={valueText} color={color} />
      )

      const hide = job.status ? null : (
        <Button
          key={`hide-${job.id}`}
          label="Hide"
          onPress={async () => {
            stopGuess(job.id)
            await update($, jobs, all =>
              all.map(j => (j.id === job.id ? { ...j, isHidden: true } : j)),
            )
          }}
        />
      )

      return (
        <Box key={job.id} flexDirection="column">
          {isStacked ? (
            <Box flexDirection="column">
              <Box gap="sm">
                <Box flexGrow={1}>{label}</Box>
                {hide}
              </Box>
              <Box gap="sm" flexWrap="wrap">
                {strip}
                <Box gap="sm">
                  {share}
                  <Text dimColor>{detail}</Text>
                </Box>
              </Box>
            </Box>
          ) : (
            <Box gap="sm">
              {bar}
              <Text dimColor>{detail}</Text>
              {hide}
            </Box>
          )}
          {job.lastLine && !job.status ? <Text dimColor>{job.lastLine}</Text> : null}
        </Box>
      )
    })
    // Reading `frame` subscribes the band to the clock, for as long as a beam glides.
    if (isGliding) await read($, frame)
    return <Box flexDirection="column">{rows}</Box>
  })
}
