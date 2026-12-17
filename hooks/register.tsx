import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, Register } from 'claude-code'

import type { BuildJob, Runs, Source } from '../types'

// Change the tag when BuildJob's fields change: a reload then starts clean.
const jobs = atom({ plugin: 'build-progress', key: 'jobs' } as const, [], {
  shape: 'jobs-4',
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
// Each read starts this far before the last one ended, so a line written
// across two polls is still read whole.
const OVERLAP_BYTES = 512
// A printed count is dropped when output goes on without a newer one: soon
// after a finished count, later after one part done. Silence keeps it.
const PHASE_OVER_MS = 30_000
const STALE_COUNT_MS = 120_000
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
  String.raw`sudo(?:${SP}-\w+(?:${SP}(?!-)[^\s;&|]+)?)*?|timeout(?:${SP}-\w+(?:${SP}[A-Z]+)?|${SP}--\S+)*${SP}\S+|` +
  String.raw`nice(?:${SP}-n${SP}\S+|${SP}-\d+)?|env(?:${SP}-u${SP}\S+|${SP}-i)*)${SP}${ASSIGN})*`

/**
 * Commands that run until stopped: a server, a watcher or a log follower has
 * no end to estimate. `cargo run` with no program arguments launches an app;
 * one with `-- args` (a render, a one-off tool) is finite and keeps its bar.
 */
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
      String.raw`(?:npm|pnpm|yarn|bun)(?:${SP}(?:--prefix|-w|--workspace|--filter|-F|-C|--cwd|--dir)${SP}${ARG}|${SP}workspace${SP}${ARG}|${SP}-[\w-]+(?==|${SP}-|${SP}run${END}))*${SP}(?:run${SP})?(?:dev|start|serve|watch|preview)${END}`,
      String.raw`deno${SP}task${SP}(?:dev|start|serve|watch)${END}`,
      String.raw`webpack(?:-dev-server|${SP}serve)${END}`,
      String.raw`ng${SP}serve${END}`,
      String.raw`dotnet${SP}watch${END}`,
      String.raw`make${SP}(?:dev|serve|watch|run)${END}`,
      String.raw`next${SP}(?:dev|start)${END}`,
      String.raw`vite(?!${SP}(?:build|optimize)${END})${END}`,
      String.raw`python3?${SP}(?:-m${SP}http\.server|manage\.py${SP}runserver)${END}`,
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
const PREFIX_WORDS = new Set(['env', 'time', 'nice', 'nohup', 'sudo', 'xcrun', 'npx', 'bunx', 'caffeinate', 'do', 'then', 'else', 'xargs', 'exec', 'command', 'sh', 'bash', 'zsh', 'timeout'])
const PREFIX_VALUE_FLAGS: Record<string, string[]> = {
  sudo: ['-u', '-g', '-C', '-D', '-h', '-p'],
  nice: ['-n'],
  env: ['-u', '-C', '-S'],
  xargs: ['-n', '-P', '-I', '-L', '-s', '-d', '-E', '-a'],
  timeout: ['-s', '-k'],
  caffeinate: ['-t', '-w'],
  time: ['-o', '-f'],
}
// Commands that only set the scene; the work is in a later one.
const SETUP_WORDS = new Set(['cd', 'pushd', 'popd', 'set', 'export', 'unset', 'source', '.', 'echo', 'printf', 'mkdir', 'rm', 'cp', 'mv', 'ln', 'test', '[', 'true', 'false', 'local', 'read', 'trap', 'if', 'fi', 'for', 'while', 'done', 'esac', 'case', 'return', 'exit', 'shift'])
// Programs whose first argument names what they do (`npm install`, `git clone`).
const SUBCOMMAND_TOOLS = new Set(['cargo', 'npm', 'pnpm', 'yarn', 'bun', 'git', 'go', 'docker', 'podman', 'kubectl', 'gh', 'pip', 'pip3', 'uv', 'poetry', 'brew', 'gradle', 'gradlew', 'mvn', 'dotnet', 'terraform', 'helm', 'swift', 'rustup', 'conda', 'apt', 'apt-get', 'dnf', 'gcloud', 'aws', 'az', 'deno', 'make', 'cmake', 'bazel', 'nix', 'flutter', 'pod', 'fastlane', 'xcrun', 'claude'])
// Their flags, before the subcommand, that take a value (`git -C dir clone`).
const TOOL_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--manifest-path', '-f', '--file', '--project', '-n', '--namespace', '--context', '--config', '--prefix', '-w', '--workspace', '--filter', '-F', '-H', '--host', '--cwd', '--dir'])
// The heavy step of a script, preferred as its name when present.
const BUILD =
  /(?:^|[;&|({\n])\s*(?:(?:do|then|else|xargs|env|time|nice|nohup|sudo|xcrun|npx|bunx|caffeinate(?:\s+-\w+)*|timeout\s+\S+|rustup\s+run\s+\S+|pnpm\s+exec|(?:ba|z)?sh(?:\s+-\w+)*)\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(cargo\s+(?:[+-]\S*\s+)*(?:build|test|clippy|check|bench|install|nextest|doc)(?![\w-])|(?:\S*\/)?(?:package|release|build)(?:_\w+)?\.sh(?![\w-])|xcodebuild(?![\w-])|swift\s+build|make(?![\w-])|cmake\s+--build|ninja(?![\w-])|docker\s+(?:buildx\s+)?build|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?![\w-])|tsc(?![\w-]))/

// What an interrupted run's error text starts with; a build's own output
// ("error: aborting due to 2 previous errors") must not count.
const INTERRUPTED = /^\s*(?:\[?Request interrupted|Interrupted|Command (?:was )?(?:interrupted|cancell?ed|aborted))/i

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
 * is left as it is (so a stray `'` hides nothing after it).
 */
function commandText(command: string) {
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
        out += '""'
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
function program(command: string) {
  const text = plain(command)
  const build = BUILD.exec(text)?.[1]
  if (build) return build.replace(/\s+[+-]\S*/g, '').replace(/\s+/g, ' ').replace(/^\S*\//, '')
  for (const segment of text.split(/[;&|(){}\n]+/)) {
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
    if (!first || SETUP_WORDS.has(first)) continue
    // A quoted program (`"$CC" …`) cannot be named.
    if (first.startsWith('""') || first.startsWith('$')) return 'command'
    const name = first.replace(/^\S*\//, '')
    if (!name) return 'command'
    if (!SUBCOMMAND_TOOLS.has(name)) return name
    let at = 1
    while (/^[+-]/.test(words[at] ?? '')) at += TOOL_VALUE_FLAGS.has(words[at] ?? '') ? 2 : 1
    if (words[at] === 'workspace') at += 2
    const sub = words[at]
    if (!sub || !/^[a-z][\w:.-]*$/.test(sub)) return name
    // `npm run build`: the script names the work.
    const script = words[at + 1]
    const isPackageManager = /^(?:npm|pnpm|yarn|bun)$/.test(name)
    return isPackageManager && /^run(?:-script)?$/.test(sub) && script && /^\w[\w:.-]*$/.test(script)
      ? `${name} run ${script}`
      : `${name} ${sub}`
  }
  return 'command'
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

const UNIT: Record<string, number> = { K: 1e3, M: 1e6, G: 1e9 }

/** How many characters of `text` its first `bytes` UTF-8 bytes hold. */
function charsInBytes(text: string, bytes: number) {
  let used = 0
  let i = 0
  while (i < text.length && used < bytes) {
    const code = text.codePointAt(i) ?? 0
    used += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    i += code >= 0x10000 ? 2 : 1
  }
  return i
}

const seconds = (h: string, m: string, s: string) => Number(h) * 3600 + Number(m) * 60 + Number(s)

/**
 * Only the shapes tools use to report their own progress, never any number
 * on a line: so `100% of tests passed`, `Coverage: 83%` or `CPU: 45% | …` are
 * not read. One group: a percentage; two: done and total. A step counter
 * (`isCount`) needs a total of at least 2, so `[1/1]` says nothing.
 */
const PROGRESS_SHAPES: { shape: RegExp; isCount?: true }[] = [
  // ninja, yarn `[1/4]` (no leading zeros, so `[05/2026]` is not one)
  { shape: /^\[\s*([1-9]\d*|0)\s*\/\s*([1-9]\d*)\s*\]/, isCount: true },
  // docker buildkit `#5 [3/10]`, `#7 [builder 3/10]`, `#7 [linux/amd64 builder 3/10]`
  { shape: /^#\d+\s+\[(?:[\w./:-]+\s+)*\s*(\d+)\s*\/\s*(\d+)\s*\]/, isCount: true },
  // cargo nextest `PASS [0.012s] (12/340)`, ctest `3/120 Test #3:`
  { shape: /^\s*(?:PASS|FAIL|SKIP|SIGSEGV|TIMEOUT|LEAK)\s+\[[^\]]*\]\s+\(\s*(\d+)\s*\/\s*(\d+)\)/, isCount: true },
  { shape: /^\s*(\d+)\s*\/\s*(\d+)\s+Test\s+#\d+:/, isCount: true },
  // webpack `45% building`, gradle `<===--> 45% EXECUTING`, Homebrew `### 45.0%`
  { shape: /^(\d{1,3})% (?:building|sealing|emitting|optimizing|after|before|record|hashing|module|chunk)/ },
  { shape: /^<[=>-]+>\s+(\d{1,3})% (?:EXECUTING|CONFIGURING|INITIALIZING)/ },
  { shape: /^#{3,}\s+(\d{1,3}(?:\.\d+)?)%$/ },
  // wget dots `1200K .......... 45% 1.2M 3s`, wget bar `file 45%[=====>   ]`,
  // rclone `Transferred: …, 35%, …`
  { shape: /\.{3,}\s+(\d{1,3})%\s+[\d.]+[KMGB]/ },
  { shape: /(?:^|\s)(\d{1,3})%\[[=> ]*\]/ },
  { shape: /^Transferred:.*?,\s*(\d{1,3})%,/ },
  // Blender `Fra:1 … | Sample 12/128` (a `|` field or the whole line)
  { shape: /(?:^|\|\s*)(?:Path Tracing )?Sample (\d+)\/(\d+)(?:\s*$|\s*\|)/, isCount: true },
  // cmake `[ 45%] Building`, at the start
  { shape: /^\[\s*(\d{1,3}(?:\.\d+)?)%\]/ },
  // pytest `tests/x.py ....  [ 45%]`, at the end
  { shape: /\[\s*(\d{1,3})%\]$/ },
  // git `Receiving objects:  45% (123/273)`
  { shape: /^(?:remote:\s+)?(?:Receiving|Resolving|Counting|Compressing|Writing|Enumerating|Unpacking|Updating) (?:objects|deltas|files):\s+(\d{1,3})%/ },
  // tqdm `45%|████▌     | 45/100`: the bar right after the `|`
  { shape: /(\d{1,3}(?:\.\d+)?)%\|(?:[█▉▊▋▌▍▎▏#]| *\|)/ },
  // cargo on a terminal `Building [=====>   ] 120/254`
  { shape: /(?:Building|Checking|Testing|Documenting) \[[=> -]*\]\s*(\d+)\/(\d+)/, isCount: true },
  // docker classic `Step 4/12 :`, generic `Step 4 of 12`
  { shape: /^Step (\d+)\s*(?:\/|of)\s*(\d{1,3})\b(?!\/)/, isCount: true },
  // pip/uv `━━━━━ 0.6/1.2 GB`, rsync/curl `45%  1.2MB/s`, `45%  512.00B/s`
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
    const sized = /[━─═]{3,}\s+([\d.]+)\s*([kKMG])i?B\/([\d.]+)\s*([kKMG])i?B\b/.exec(line)
    if (sized) {
      const done = Number(sized[1]) * UNIT[(sized[2] ?? 'k').toUpperCase()]!
      const total = Number(sized[3]) * UNIT[(sized[4] ?? 'k').toUpperCase()]!
      if (total > 0 && done <= total) return done / total
    }
    for (const { shape, isCount } of PROGRESS_SHAPES) {
      const m = shape.exec(line)
      if (!m) continue
      const value = m[2] === undefined ? Number(m[1]) / 100 : Number(m[1]) / Number(m[2])
      if (Number.isFinite(value) && value >= 0 && value <= 1 && (!isCount || Number(m[2]) >= 2)) return value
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

type Estimate = {
  /** How far along, unclamped: past 1 means longer than expected. */
  f?: number
  source?: Source
  /** Time left, where the estimate is a duration rather than a share of work. */
  leftMs?: number
}

function estimate(job: BuildJob, at: number): Estimate {
  if (job.status) return { f: 1 }
  const elapsed = at - job.startedAt
  if (job.printed !== undefined) return { f: job.printed, source: 'output' }
  // The same command's past runs beat counting crates; a variant's do not.
  if (job.isExactHistory && job.expectMs) {
    const byTime = elapsed / job.expectMs
    // Output volume says how far along only roughly (a burst of warnings, a
    // silent link), so it is blended with time, and never alone says late.
    if (job.expectBytes && job.bytes > 0 && byTime < 1) {
      return { f: Math.min(0.98, (Math.min(job.bytes / job.expectBytes, 1.5) + byTime) / 2), source: 'history' }
    }
    return { f: byTime, source: 'history', leftMs: job.expectMs - elapsed }
  }
  const share = crateShare(job)
  // Never backwards: a registry crate seen late widens the count.
  if (share !== undefined) return { f: Math.max(share, job.crateFloor ?? 0), source: 'crates' }
  if (job.expectMs) return { f: elapsed / job.expectMs, source: 'history', leftMs: job.expectMs - elapsed }
  if (job.guessMs) return { f: elapsed / job.guessMs, source: 'guess', leftMs: job.guessMs - elapsed }
  return {}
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

/** Reads what the job's output file gained since the last poll. */
async function pollOutput($: Engine, job: BuildJob, at: number): Promise<Partial<BuildJob>> {
  let path = job.outputPath
  if (!path && !job.taskId) path = await claimOutput($, job, at)
  if (!path) return {}

  let size: number
  try {
    size = (await $.fs.stat(path)).size
  } catch {
    // Gone: a background command whose end was never seen.
    return job.goneAt ? {} : { goneAt: at }
  }
  const change: Partial<BuildJob> = { goneAt: undefined }
  // Over its last poll, or rewritten shorter: read on, or from the top.
  if (size === job.bytes) return change
  const start = size < job.bytes ? 0 : job.bytes
  const from = Math.max(0, start - OVERLAP_BYTES, size - CHUNK_BYTES)
  const chunk = await $.fs.read(path, { offset: from, length: size - from })
  // The re-read overlap only completes a line cut at the last read; lines it
  // held whole were read already, and must not count as new progress.
  const seenChars = charsInBytes(chunk, start - from)
  const before = chunk.slice(0, seenChars)
  const fresh = before.slice(before.lastIndexOf('\n') + 1) + chunk.slice(seenChars)
  const tail = fresh.slice(-TAIL_BYTES)

  // Progress a tool printed stays through silence: a silent link after its
  // last count never sends the bar backwards.
  // ffmpeg: the longest input, so a logo before the film does not set the length.
  let media = job.mediaSeconds ?? 0
  for (const [, h, m, s] of chunk.matchAll(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/g)) {
    media = Math.max(media, seconds(h ?? '0', m ?? '0', s ?? '0'))
  }
  if (media > 0) change.mediaSeconds = media

  const names = new Set(job.compiled ?? [])
  let sawDependency = job.sawDependency ?? false
  for (const [, name, isLocal] of chunk.matchAll(COMPILING)) {
    if (name) names.add(name)
    if (!isLocal) sawDependency = true
  }
  if (names.size > 0) {
    change.compiled = [...names]
    change.sawDependency = sawDependency
  }

  const printed = printedProgress(tail, change.mediaSeconds)
  if (printed !== undefined) {
    change.printed = printed
    change.printedAt = at
  } else if (job.printed !== undefined) {
    // Output went on with no count: a finished step (git's 100%, a
    // download) is over and the next source takes the bar; a step part done
    // keeps its count for longer, as its tool may just be talking.
    const quiet = at - (job.printedAt ?? at)
    if ((job.printed >= 0.99 && quiet >= PHASE_OVER_MS) || quiet >= STALE_COUNT_MS) change.printed = undefined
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
      [job.key, { bytes: job.bytes, ms }],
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
  const variants = history[`family:${family}`]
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
  const { exitCode, stdout } = await $.process.run(
    ['cargo', 'tree', '--offline', '-e', kinds, '--prefix', 'none', '-f', '{p}', ...(packages.length ? packages : ['--workspace'])],
    { cwd: workDir(job), timeoutMs: 20000 },
  )
  if (exitCode !== 0) return {}
  const crates = new Set(stdout.split('\n').map(l => l.replace(/ \(\*\)$/, '').trim()).filter(Boolean))
  // The project's own crates print a folder: ` (/repo/lib)`, ` (C:\repo)`;
  // a git or registry source prints a URL: ` (https://…)`, ` (registry+…)`.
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
  if (list.length === 0) return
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
  // The animation clock runs only while a running bar is being drawn.
  const isAnimating = hasMotion && at - drawnAt <= 2000
  if (isAnimating && !frameTicker) {
    frameAt = at
    frameTicker = $.clock.every(FRAME_MS, async () => {
      frameAt += FRAME_MS
      const next = frameAt
      try {
        await update($, frame, () => next)
      } catch {
        // A missed frame is drawn by the next one.
      }
    })
  } else if (!isAnimating && frameTicker) {
    frameTicker.cancel()
    frameTicker = undefined
  }
  await update($, now, () => at)
}

/* ------------------------------------------------------------------------ */
/* The energy bar                                                            */
/* ------------------------------------------------------------------------ */

type Run = { text: string; color: string }

// Amber from embers to white heat, by intensity 0..1.
const AMBER: [number, [number, number, number]][] = [
  [0, [0x3d, 0x1e, 0x03]],
  [0.35, [0xa8, 0x55, 0x07]],
  [0.6, [0xf0, 0x92, 0x0b]],
  [0.8, [0xff, 0xbe, 0x38]],
  [1, [0xff, 0xf1, 0xc8]],
]
const TRACK = '#33260f'
const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█']

/** The amber at an intensity, in a few steps, so neighbouring cells share a run. */
function amber(level: number) {
  const v = Math.round(Math.min(1, Math.max(0, level)) * 20) / 20
  for (let k = 1; k < AMBER.length; k++) {
    const [b, hi] = AMBER[k]!
    const [a, lo] = AMBER[k - 1]!
    if (v <= b) {
      const u = (v - a) / (b - a)
      return `#${lo.map((c, n) => Math.round(c + (hi[n]! - c) * u).toString(16).padStart(2, '0')).join('')}`
    }
  }
  return '#fff1c8'
}

/** A steady pseudo-random number in 0..1 for a cell at a moment. */
function noise(a: number, b: number) {
  const x = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453
  return x - Math.floor(x)
}

/**
 * One bar of flowing amber energy, `width` cells wide at time `t` seconds:
 * waves of heat run through the filled part towards a white-hot head that
 * throws sparks, embers drift along the empty track, and with no estimate a
 * comet sweeps across it. A finished bar holds still.
 */
function energyRuns(f: number | undefined, t: number, width: number, status?: BuildJob['status']): Run[] {
  const cells: { ch: string; color: string }[] = []
  for (let i = 0; i < width; i++) {
    // Embers drift right along the track, a few cells a second.
    const ember = noise(i - Math.floor(t * 4), 7) > 0.9
    cells.push(ember ? { ch: '·', color: amber(0.32) } : { ch: '─', color: TRACK })
  }
  if (status) {
    for (let i = 0; i < width; i++) {
      cells[i] =
        status === 'completed'
          ? { ch: '█', color: amber(0.62 + 0.18 * Math.sin(i / 3)) }
          : { ch: '█', color: status === 'failed' ? '#a3341f' : '#6b5a40' }
    }
  } else if (f === undefined) {
    const head = ((t * 14) % (width + 8)) - 4
    for (let i = 0; i < width; i++) {
      const d = head - i
      if (d < 0 || d >= 5) continue
      cells[i] = { ch: d < 1 ? '█' : d < 2 ? '▓' : d < 3.5 ? '▒' : '░', color: amber(0.25 + 0.75 * Math.exp(-d * 0.7)) }
    }
  } else {
    const fill = Math.min(1, Math.max(0, f)) * width
    const n = Math.min(width, Math.floor(fill))
    for (let i = 0; i < n; i++) {
      const wave = 0.5 + 0.5 * Math.sin(2 * Math.PI * (i / 7 - t * 1.4))
      const ripple = 0.5 + 0.5 * Math.sin(2 * Math.PI * (i / 2.9 - t * 2.3))
      const heat = Math.exp(-(n - 1 - i) / 2.2)
      const flicker = noise(i, Math.floor(t * 8)) > 0.92 ? 0.15 : 0
      cells[i] = { ch: '█', color: amber(0.3 + 0.35 * wave + 0.12 * ripple + 0.3 * heat + flicker) }
    }
    let edge = n
    const part = EIGHTHS[Math.round((fill - n) * 8)] ?? ''
    if (part && edge < width) {
      cells[edge] = { ch: part, color: amber(0.97) }
      edge += 1
    }
    // Sparks thrown off the head.
    const spark = noise(edge, Math.floor(t * 10))
    if (edge < width) cells[edge] = { ch: spark > 0.5 ? '▒' : '░', color: amber(0.55 + 0.3 * spark) }
    if (edge + 1 < width && noise(edge + 1, Math.floor(t * 10)) > 0.55) cells[edge + 1] = { ch: '░', color: amber(0.38) }
  }
  const runs: Run[] = []
  for (const { ch, color } of cells) {
    const last = runs.at(-1)
    if (last && last.color === color) last.text += ch
    else runs.push({ text: ch, color })
  }
  return runs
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

  // A background agent writes an output file into the same folder: no
  // command's file is claimed near its start.
  on('tool.run', { tool: ['Agent', 'Workflow', 'Monitor'] }, async ($, e, next) => {
    untrackedStarts.push(await $.clock.now())
    return next(e)
  }).catch(($, e, next) => next(e))

  // A `/clear` or `/resume` moves to another session: its output folder differs.
  on('session.end', async ($, e, next) => {
    tasks = undefined
    for (const id of [...guesses.keys()]) stopGuess(id)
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
    const family = `${name}@${cwd}`
    const description = (e as { description?: string }).description?.trim()
    const job: BuildJob = {
      id: e.tool_use_id,
      label: (description ? (description.length > 60 ? `${description.slice(0, 59)}…` : description) : name) || 'command',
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

    const { Box, Button, Progress, Text } = $.ui.resolve(e)
    if (list.some(j => !j.status)) drawnAt = Math.max(polledAt, at - FRAME_MS)
    // Reading `frame` subscribes the energy bars to the animation clock.
    const t = isPlain ? 0 : Math.max(await read($, frame), at) / 1000
    const columns = e.props.bodyColumns ?? 100
    const width = columns >= 130 ? 28 : columns >= 100 ? 20 : 12
    // Desktop draws a blurred glow under a bar; a tree holds at most four.
    let glows = e.surface === 'desktop' ? 4 : 0

    return (
      <Box flexDirection="column">
        {list.map(job => {
          const { f, source, leftMs } = estimate(job, Math.max(at, job.startedAt))
          const elapsed = (job.endedAt ?? Math.max(at, job.startedAt)) - job.startedAt
          const from = SOURCE_WORDS[source ?? 'history']
          let detail = duration(elapsed)
          if (job.status) {
            // The bar itself says done, failed or stopped; the detail says how long.
            detail = `${job.status === 'completed' ? 'in' : 'after'} ${detail}`
          } else if (f === undefined) {
            if (isEstimating(job, at)) detail += ' · estimating…'
          } else if (f >= 1 && source === 'output') {
            // The tool says it is done with its count: linking, cleaning up.
            detail += ` · finishing… (${from})`
          } else if (f >= 1 && (job.expectMs ?? job.guessMs)) {
            // A time estimate that ran out says nothing more about how far
            // along it is: no 99%, just how long it usually takes.
            detail += ` · past its usual ~${duration((source === 'guess' ? job.guessMs : job.expectMs) ?? 0)} (${from})`
          } else if (f >= 1) {
            detail += ` · taking longer than expected (${from})`
          } else if (leftMs !== undefined) {
            detail += ` · ~${duration(leftMs)} left (${from})`
          } else if (f > 0.03) {
            detail += ` · ~${duration((elapsed * (1 - f)) / f)} left (${from})`
          } else {
            detail += ` (${from})`
          }
          // Past a time estimate the share is unknown: the bar sweeps instead.
          const isOverrun = !job.status && f !== undefined && f >= 1 && source !== 'output' && source !== 'crates'
          const shown = f === undefined || isOverrun ? undefined : Math.min(f, job.status ? 1 : 0.99)
          const color = job.status === 'completed' ? 'success' : job.status ? 'error' : undefined
          const valueText = job.status
            ? job.status === 'completed' ? 'done' : job.status
            : shown === undefined ? undefined : `${Math.round(shown * 100)}%`

          let bar
          if (isPlain) {
            bar = <Progress label={job.label || 'command'} value={shown} valueText={valueText} color={color} />
          } else {
            const runs = energyRuns(shown, t, width, job.status)
            const cells = (
              <Text>
                {runs.map((run, k) => (
                  <Text key={`${job.id}-${k}`} color={run.color}>
                    {run.text}
                  </Text>
                ))}
              </Text>
            )
            const lit = job.status === 'completed' ? width : shown === undefined || job.status ? 0 : Math.round(shown * width)
            const glow = lit > 0 && glows > 0
            if (glow) glows -= 1
            bar = (
              <Box gap="sm">
                <Text weight="semibold">{job.label || 'command'}</Text>
                {glow ? (
                  <Box mono width={width} height={1}>
                    <Box position="absolute" blur={1} width={lit} height={1} backgroundColor="#ff9a1a" />
                    <Box position="absolute">{cells}</Box>
                  </Box>
                ) : (
                  <Box mono>{cells}</Box>
                )}
                {valueText ? (
                  <Text color={job.status && job.status !== 'completed' ? '#e0644a' : '#ffbe38'} weight="semibold">
                    {valueText}
                  </Text>
                ) : null}
              </Box>
            )
          }

          return (
            <Box key={job.id} flexDirection="column">
              <Box gap="sm">
                {bar}
                <Text dimColor>{detail}</Text>
                {!job.status && (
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
                )}
              </Box>
              {job.lastLine && !job.status ? <Text dimColor>{job.lastLine}</Text> : null}
            </Box>
          )
        })}
      </Box>
    )
  })
}
