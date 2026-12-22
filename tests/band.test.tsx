import { expect, mock, test } from 'claude-code/testing'

// The kit's test context, loosely typed for these helpers.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

const TASKS = '/tmp/c/proj/sess/tasks'

const band = (surface: 'terminal' | 'desktop') =>
  ({
    plugin: 'build-progress',
    component: 'AbovePrompt',
    surface,
    props: {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: true,
      maxRows: 20,
      bodyColumns: 140,
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  }) as const

const ok = { result: { stdout: '', stderr: '', interrupted: false } }

/**
 * Stands for the engine: a clock the test moves, a store, a session in /repo
 * whose tasks folder holds one output file the test writes to, and a Bash
 * run that answers after `runMs` (0: at once) with `answer`.
 */
function world(on: Any, opts: { history?: Record<string, unknown>; runMs?: number; answer?: () => unknown } = {}) {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on, opts.history ? { history: opts.history } : {})
  const file = { exists: false, text: '', mtimeMs: 0 }
  // Logs the command writes itself, by path.
  const logs = new Map<string, { text: string; mtimeMs: number }>()
  const toasts: string[] = []
  const calls = { model: 0, cargoTree: 0, treeArgs: [] as string[][] }
  const model: { text: string; fails?: boolean } = { text: '120' }
  const tree = { stdout: '' }

  on('session.start', (_: Any, e: Any) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.info', () => ({
    value: { transcriptPath: '/home/.claude/projects/proj/sess.jsonl', scratchpadDir: '/tmp/c/s/1/scratchpad' },
  }))
  on('session.machine', () => ({ value: { sysname: 'Darwin', machine: 'arm64', release: '', packageManagers: [], runtimes: [] } }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.redact', (_: Any, e: Any) => ({ value: e.text ?? e }))
  on('fs.stat', (_: Any, e: Any) => {
    if (e.path === TASKS) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } }
    if (!e.path.startsWith(TASKS)) {
      const log = logs.get(e.path)
      if (!log) throw new Error('ENOENT')
      return { value: { kind: 'file', size: log.text.length, mtimeMs: log.mtimeMs, isLink: false } }
    }
    return { value: { kind: 'file', size: file.text.length, mtimeMs: file.mtimeMs, isLink: false } }
  })
  on('fs.list', () => ({
    value: file.exists ? [{ name: 'run1.output', kind: 'file', isLink: false, size: file.text.length, mtimeMs: file.mtimeMs }] : [],
  }))
  on('fs.read', (_: Any, e: Any) => {
    const text = e.path.startsWith(TASKS) ? file.text : (logs.get(e.path)?.text ?? '')
    return { value: text.slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? text.length)) }
  })
  on('model.complete', () => {
    calls.model += 1
    if (model.fails) return { value: { isAnswered: false, reason: 'api-error', usage: {} } }
    return { value: { isAnswered: true, text: model.text, usage: {} } }
  })
  on('process.run', (_: Any, e: Any) => {
    calls.cargoTree += 1
    calls.treeArgs.push([...(e.argv ?? e.command ?? [])])
    return { value: { exitCode: 0, stdout: tree.stdout, stderr: '' } }
  })
  on('ui.toast', (_: Any, e: Any) => {
    toasts.push(String(e.text ?? e))
    return { value: undefined }
  })
  const run = async () => {
    if (opts.runMs) await clock.sleep(opts.runMs)
    return (opts.answer ?? (() => ok))()
  }
  on('tool.run', run)
  on('tool.call', run)

  /** The command starts writing output now. */
  const write = (text: string) => {
    file.exists = true
    file.mtimeMs = clock.now()
    file.text += text
  }
  /** The command writes to a log of its own; `old` is one left from before it started. */
  const writeLog = (path: string, text: string, old = false) => {
    const log = logs.get(path) ?? { text: '', mtimeMs: 0 }
    log.text += text
    log.mtimeMs = old ? 0 : clock.now()
    logs.set(path, log)
  }
  const dropLog = (path: string) => logs.delete(path)
  return { clock, toasts, write, writeLog, dropLog, calls, model, tree }
}

const start = ($: Any) => $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
const bash = ($: Any, command: string, more: Record<string, unknown> = {}) =>
  $.tool.call({ tool: 'Bash', command, ...more })

/** Every line of text the band draws, joined. */
async function bandText($: Any, surface: 'terminal' | 'desktop' = 'terminal') {
  const ui = await $.ui.mount(band(surface))
  const texts: string[] = []
  for (const pattern of [/left|estimating|longer|past|done|failed|stopped|\(/, /\[|Compiling|Building|frame/]) {
    const found = await ui.find({ type: 'Text', text: pattern })
    if (found?.text) texts.push(found.text)
  }
  await ui.unmount()
  return texts.join(' | ')
}

test('any command shows a bar estimated from the counter it prints', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'ninja -C build')
  await w.clock.advance(1000)
  w.write('[12/48] Building CXX object foo.o\n')
  await w.clock.advance(4000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const text = await bandText($, surface)
    expect(text).toMatch(/left \(from its output\)/)
    expect(text).toMatch(/\[12\/48\]/)
  }
  await w.clock.advance(60_000)
  await running
  expect(w.toasts.at(-1)).toMatch(/^ninja finished after 1m 0[0-9]s$/)
})

test('a percentage and ffmpeg time= are read too', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'ffmpeg -i in.mov out.mp4')
  await w.clock.advance(1000)
  w.write('  Duration: 00:02:00.00, start: 0\nframe= 100 fps=30 time=00:00:30.00 bitrate=1\n')
  await w.clock.advance(4000)
  expect(await bandText($)).toMatch(/left \(from its output\)/)
  await w.clock.advance(60_000)
  await running
})

test('a cargo build is estimated by crates on its first run', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  w.tree.stdout = ['a v1', 'b v1', 'c v1', 'd v1', 'e v1', 'f v1', 'g v1', 'h v1', 'app v0.1 (/repo)', 'lib v0.1 (/repo/lib)'].join('\n')
  await start($)
  const running = bash($, 'cargo build --release')
  await w.clock.advance(1000)
  w.write('   Compiling a v1\n   Compiling b v1\n')
  await w.clock.advance(4000)
  expect(w.calls.cargoTree).toBe(1)
  expect(await bandText($)).toMatch(/left \(by crates\)/)
  expect(w.calls.model).toBe(0)
  await w.clock.advance(60_000)
  await running
})

test('a first run with nothing to go on asks for a rough guess, once', async ($, on) => {
  const w = world(on, { runMs: 120_000 })
  await start($)
  const running = bash($, 'python3 train.py --epochs 3')
  await w.clock.advance(2000)
  expect(await bandText($)).toBe('')
  await w.clock.advance(4000)
  expect(await bandText($)).toMatch(/estimating/)
  expect(w.calls.model).toBe(0)
  await w.clock.advance(3000)
  expect(w.calls.model).toBe(1)
  expect(await bandText($)).toMatch(/left \(rough guess\)/)
  await w.clock.advance(5000)
  expect(w.calls.model).toBe(1)
  await w.clock.advance(120_000)
  await running
})

test('a variant of an earlier command uses its time', async ($, on) => {
  const w = world(on, {
    runMs: 120_000,
    history: { 'family:cargo build --release@/repo': [{ bytes: 0, ms: 100_000 }] },
  })
  await start($)
  const running = bash($, 'cargo build --release --target-dir /new')
  await w.clock.advance(50_000)
  const text = await bandText($)
  expect(text).toMatch(/50s left \(from similar runs\)/)
  expect(w.calls.model).toBe(0)
  await w.clock.advance(120_000)
  await running
})

test('servers, watchers and quick commands get no bar', async ($, on) => {
  const w = world(on, { runMs: 1000 })
  await start($)
  for (const command of ['cargo run --release', 'npm run dev', 'tail -f app.log', 'vite', 'git status']) {
    const running = bash($, command)
    await w.clock.advance(1500)
    await running
    expect(await bandText($)).toBe('')
  }
  expect(w.toasts).toEqual([])
})

test('the label is the description, else the program doing the work', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  for (const [command, label, description] of [
    ['cd /repo && RUSTUP_TOOLCHAIN=stable cargo test --locked', 'cargo test', undefined],
    ['npm install', 'npm install', undefined],
    ['git clone https://example.com/x.git', 'git clone', undefined],
    ['python3 scripts/fetch.py', 'python3 fetch.py', undefined],
    ['bash scripts/package_app.sh out', 'package_app.sh', undefined],
    [
      'set -e\nOUT=~/x; mkdir -p "$OUT"\npython3 scripts/fetch_deps.py\n# don\'t skip\nrustup run stable env RUSTFLAGS="a=b" scripts/package_app.sh "$OUT/App.app"\necho \'ok\'',
      'package_app.sh',
      undefined,
    ],
    ['make all', 'Build the test bundle', 'Build the test bundle'],
  ] as const) {
    const running = bash($, command, description ? { description } : {})
    await w.clock.advance(30_000)
    await running
    expect(w.toasts.at(-1)).toBe(`${label} finished after 30s`)
  }
})

test('a background command shows until its notification ends it', async ($, on) => {
  const w = world(on, {
    answer: () => ({
      result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 't1', backgroundOutputPath: `${TASKS}/t1.output` },
    }),
  })
  await start($)
  await bash($, 'cargo build --release', { run_in_background: true })
  await w.clock.advance(5000)
  expect(await bandText($)).toMatch(/cargo build|estimating|left/)

  await $.session.append({
    message: { type: 'user', content: [{ type: 'text', text: 'see task t1 <status>completed</status>' }] },
  } as never)
  expect(await bandText($)).not.toMatch(/done/)

  await w.clock.advance(15_000)
  await $.session.append({
    message: {
      type: 'user',
      content: [{ type: 'text', text: '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>' }],
    },
  } as never)
  expect(await bandText($)).toMatch(/done/)
  expect(w.toasts.at(-1)).toBe('cargo build finished after 20s')
})

test('a failed and an interrupted command say so', async ($, on) => {
  let answer: unknown = { isError: true, result: 'Exit code 101\nerror: aborting due to 2 previous errors' }
  const w = world(on, { runMs: 30_000, answer: () => answer })
  await start($)

  let running = bash($, 'make all')
  await w.clock.advance(30_000)
  await running
  expect(w.toasts.at(-1)).toBe('make failed after 30s')

  answer = { isError: true, result: 'Interrupted by user' }
  running = bash($, 'make all')
  await w.clock.advance(30_000)
  await running
  expect(w.toasts.at(-1)).toBe('make was stopped after 30s')
})

test('numbers that are not progress are not read as progress', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'python3 report.py')
  await w.clock.advance(1000)
  w.write('Build started on 12/17\nCoverage: 83.2%\nCPU 45% MEM 12%\n1 of 3 retries failed\n100% of tests passed\n')
  await w.clock.advance(4000)
  expect(await bandText($)).not.toMatch(/from its output/)
  w.write('[ 30%] Building CXX object a.o\n')
  await w.clock.advance(1000)
  expect(await bandText($)).toMatch(/left \(from its output\)/)
  await w.clock.advance(60_000)
  await running
})

test('two commands started together never read one file', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const first = bash($, 'ninja -C a')
  const second = bash($, 'ninja -C b')
  await w.clock.advance(100)
  w.write('[12/48] Building CXX object foo.o\n')
  await w.clock.advance(5000)
  expect(await bandText($)).not.toMatch(/from its output/)
  await w.clock.advance(60_000)
  await Promise.all([first, second])
})

test('more servers and followers are left alone; a cargo run with arguments is not', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  for (const command of [
    'npx vite',
    'python manage.py runserver',
    'docker compose up',
    'kubectl logs -f pod/x',
    'uvicorn app:app --reload',
    'jest --watchAll',
  ]) {
    const running = bash($, command)
    await w.clock.advance(30_000)
    await running
  }
  expect(w.toasts).toEqual([])
  const render = bash($, 'cargo run --release -p cli -- render scene.json')
  await w.clock.advance(30_000)
  await render
  expect(w.toasts).toEqual(['cargo run finished after 30s'])
})

for (const line of [
  '        PASS [   0.012s] (12/340) core::graph tests::connect',
  '  3/120 Test   #3: smoke_render ....   Passed    0.10 sec',
  '#7 [builder 3/10] RUN cargo build --release',
  '<===========--> 45% EXECUTING [12s]',
  'Fra:1 Mem:120M | Time:00:03.12 | Sample 12/128',
]) {
  test(`progress is read from: ${line.trim().slice(0, 40)}`, async ($, on) => {
    const w = world(on, { runMs: 60_000 })
    await start($)
    const running = bash($, 'tool --run')
    await w.clock.advance(1000)
    w.write(`${line}\n`)
    await w.clock.advance(4000)
    expect(await bandText($)).toMatch(/from its output/)
    await w.clock.advance(60_000)
    await running
  })
}

test('a bare date line is not progress; journalctl -f and npm test --watch=false are told apart', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  const running = bash($, 'python3 report.py')
  await w.clock.advance(1000)
  w.write('12/17\n')
  await w.clock.advance(4000)
  expect(await bandText($)).not.toMatch(/from its output/)
  await w.clock.advance(30_000)
  await running

  const before = w.toasts.length
  const follow = bash($, 'journalctl -f')
  await w.clock.advance(30_000)
  await follow
  expect(w.toasts.length).toBe(before)
  const tests = bash($, 'npm test -- --watch=false')
  await w.clock.advance(30_000)
  await tests
  expect(w.toasts.at(-1)).toBe('npm test finished after 30s')
})

test('a pipe ends a command: tsc piped to wc -w is not a watcher', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  const running = bash($, 'tsc --noEmit | wc -w')
  await w.clock.advance(30_000)
  await running
  expect(w.toasts.at(-1)).toBe('tsc finished after 30s')
})

test('a multi-platform buildkit step is read', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'docker buildx build --platform linux/amd64,linux/arm64 .')
  await w.clock.advance(1000)
  w.write('#7 [linux/amd64 builder 3/10] RUN cargo build --release\n')
  await w.clock.advance(4000)
  expect(await bandText($)).toMatch(/from its output/)
  await w.clock.advance(60_000)
  await running
})

test('a line that only mentions a sample count is not progress', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'python3 clean.py')
  await w.clock.advance(1000)
  w.write('Sample 1/2 rows dropped\n')
  await w.clock.advance(4000)
  expect(await bandText($)).not.toMatch(/from its output/)
  await w.clock.advance(60_000)
  await running
})

test('with modelGuess off, a first run asks no model', { options: { modelGuess: false } }, async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'python3 train.py')
  await w.clock.advance(20_000)
  expect(w.calls.model).toBe(0)
  // Nothing more can come, so the bar shows the time alone, not "estimating…".
  expect(await bandText($)).not.toMatch(/estimating/)
  await w.clock.advance(60_000)
  await running
})

test('progress a tool printed stays while the lines after it say nothing new', async ($, on) => {
  const w = world(on, { runMs: 120_000 })
  await start($)
  const running = bash($, 'docker build .')
  await w.clock.advance(1000)
  w.write('Step 4/12 : RUN npm install\n')
  await w.clock.advance(2000)
  w.write('npm warn deprecated something@1.0.0\n')
  await w.clock.advance(3000)
  expect(await bandText($)).toMatch(/left \(from its output\)/)
  await w.clock.advance(120_000)
  await running
})

test('at 100% printed, the bar says finishing, not late', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'cmake --build build')
  await w.clock.advance(1000)
  w.write('[100%] Linking CXX executable app\n')
  await w.clock.advance(4000)
  const text = await bandText($)
  expect(text).toMatch(/finishing/)
  expect(text).not.toMatch(/longer than expected/)
  await w.clock.advance(60_000)
  await running
})

test('a failed guess leaves the time, not "estimating…" forever', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  w.model.fails = true
  await start($)
  const running = bash($, 'python3 train.py')
  await w.clock.advance(12_000)
  expect(w.calls.model).toBe(1)
  expect(await bandText($)).not.toMatch(/estimating/)
  await w.clock.advance(60_000)
  await running
})

test('a hidden bar asks no model', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'python3 train.py')
  await w.clock.advance(4000)
  const ui = await $.ui.mount(band('terminal'))
  const hide = await ui.find({ type: 'Button' })
  expect(hide?.key).toBeTruthy()
  await ui.press({ key: hide?.key ?? '' })
  await ui.unmount()
  await w.clock.advance(20_000)
  expect(w.calls.model).toBe(0)
  await w.clock.advance(60_000)
  await running
})

test('the same command in another folder has its own history', async ($, on) => {
  const w = world(on, { runMs: 60_000, history: { 'make@/elsewhere': [{ bytes: 0, ms: 6000 }] } })
  await start($)
  const running = bash($, 'make')
  await w.clock.advance(20_000)
  expect(await bandText($)).not.toMatch(/longer than expected/)
  await w.clock.advance(60_000)
  await running
})

test('a cargo build of one package counts that package', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  w.tree.stdout = 'a v1\nb v1\ncli v0.1 (/repo/cli)'
  await start($)
  const running = bash($, 'cargo build -p cli')
  await w.clock.advance(1000)
  w.write('   Checking a v1\n')
  await w.clock.advance(3000)
  expect(w.calls.treeArgs.at(-1)).toContain('cli')
  expect(w.calls.treeArgs.at(-1)).not.toContain('--workspace')
  await w.clock.advance(30_000)
  await running
})

test('only engine rows end a background task, one notification at a time', async ($, on) => {
  const w = world(on, {
    answer: () => ({
      result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 't1', backgroundOutputPath: `${TASKS}/t1.output` },
    }),
  })
  await start($)
  await bash($, 'cargo build --release', { run_in_background: true })
  await w.clock.advance(25_000)
  await $.session.append({
    message: { type: 'assistant', content: [{ type: 'text', text: '<task-notification><task-id>t1</task-id><status>completed</status></task-notification>' }] },
  } as never)
  expect(await bandText($)).not.toMatch(/done/)
  await $.session.append({
    message: {
      type: 'user',
      content: [{ type: 'text', text: '<task-notification><task-id>t9</task-id></task-notification>\n<task-notification><task-id> t1 </task-id><status>completed</status></task-notification>' }],
    },
  } as never)
  expect(await bandText($)).toMatch(/done/)
  expect(w.toasts.filter(t => /finished/.test(t))).toHaveLength(1)
})

test('commands are read as a shell reads them', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  for (const [command, label] of [
    ['bash -c "cargo build --release"', 'cargo build'],
    ['nice -n 10 cargo test', 'cargo test'],
    ['git -C sub clone https://example.com/x.git', 'git clone'],
    ['cat <<EOF > notes.txt && python3 fetch.py\nnpm run dev\nEOF', 'python3 fetch.py'],
    ['tsc --watch=false', 'tsc'],
    ['make run-tests', 'make'],
    ['npm run dev:build', 'npm run dev:build'],
    ['docker compose up --detach --build', 'docker compose up'],
    ['tsc --noEmit\ngrep -w foo bar.txt', 'tsc'],
  ] as const) {
    const before = w.toasts.length
    const running = bash($, command)
    await w.clock.advance(30_000)
    await running
    expect([command, w.toasts.length]).toEqual([command, before + 1])
    expect(w.toasts.at(-1)).toBe(`${label} finished after 30s`)
  }
  for (const command of ['tail -n 20 -f app.log', 'kubectl logs --follow pod/x', 'vite --port 5173', 'cargo +nightly run', 'nohup npm run dev', 'cat <<\\EOF\nhi\nEOF\nnpm run dev']) {
    const before = w.toasts.length
    const running = bash($, command)
    await w.clock.advance(30_000)
    await running
    expect([command, w.toasts.length]).toEqual([command, before])
  }
})

for (const [line, isProgress] of [
  ['━━━━━━━━━━ 0.6/1.2 GB 45.0 MB/s', true],
  ['   Checking [=====>    ] 120/254', true],
  ['\x1b(B[12/48] Building foo.o', true],
  ['file.tar.gz 45%[=====>       ] 12.3M 1.2MB/s', true],
  ['Coverage: 83.2% | 120 lines', false],
  ['CPU: 45% | MEM: 12%', false],
  ['[05/2026] Syncing index', false],
  ['[INFO 1/2] Starting worker', false],
] as const) {
  test(`${isProgress ? 'reads' : 'ignores'}: ${JSON.stringify(line).slice(1, 40)}`, async ($, on) => {
    const w = world(on, { runMs: 60_000 })
    await start($)
    const running = bash($, 'tool --run')
    await w.clock.advance(1000)
    w.write(`${line}\n`)
    await w.clock.advance(4000)
    const text = await bandText($)
    if (isProgress) expect(text).toMatch(/from its output/)
    else expect(text).not.toMatch(/from its output/)
    await w.clock.advance(60_000)
    await running
  })
}

test('a finished run is remembered and estimates the next one', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  let running = bash($, 'make all')
  await w.clock.advance(30_000)
  await running
  running = bash($, 'make all')
  await w.clock.advance(10_000)
  expect(await bandText($)).toMatch(/20s left \(from past runs\)/)
  await w.clock.advance(30_000)
  await running
})

test('servers behind workspace flags, prefixes and other tools get no bar; installs do', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  for (const command of [
    'npm --prefix web run dev',
    'npm -w web run dev',
    'pnpm --filter web dev',
    'yarn workspace web dev',
    'sudo -u bob npm run dev',
    'timeout 600 npm run dev',
    'deno task dev',
    'webpack serve',
    'ng serve',
    'dotnet watch run',
  ]) {
    const before = w.toasts.length
    const running = bash($, command)
    await w.clock.advance(30_000)
    await running
    expect([command, w.toasts.length]).toEqual([command, before])
  }
})

test('servers behind arithmetic, here-strings and other runners get no bar', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  for (const command of [
    'cat <<< "hi"\nnpm run dev',
    'echo $((1<<3))\nnpm run dev',
    'npm --workspace=web run dev',
    'pnpm --filter=web dev',
    'npm --loglevel warn run dev',
    'pnpm -r dev',
    'npm run --silent dev',
    'nice -n10 npm run dev',
    'timeout -k 5 60 npm run dev',
    'command npm run dev',
    'make -C web dev',
    'python -m uvicorn app:app',
    'turbo dev',
    'wrangler dev',
    'php -S localhost:8000',
  ]) {
    const before = w.toasts.length
    const running = bash($, command)
    await w.clock.advance(30_000)
    await running
    expect([command, w.toasts.length]).toEqual([command, before])
  }
  for (const [command, label] of [
    ['yarn add serve', 'yarn add'],
    ['grep -rn -- --watch src', 'grep'],
    ['npm --prefix web run build', 'npm run build'],
    ['sh -c "$CMD"', 'command'],
  ] as const) {
    const running = bash($, command)
    await w.clock.advance(30_000)
    await running
    expect(w.toasts.at(-1)).toBe(`${label} finished after 30s`)
  }
})

for (const [line, isProgress] of [
  ['#7 [ 3/10] RUN make', true],
  ['━━━━━━━━━━ 512.0 kB/1.2 MB 2.1 MB/s', true],
  ['Step 2/2026 of the import', false],
  ['step 1/2 done', false],
] as const) {
  test(`${isProgress ? 'reads' : 'ignores'} too: ${line.slice(0, 40)}`, async ($, on) => {
    const w = world(on, { runMs: 60_000 })
    await start($)
    const running = bash($, 'tool --run')
    await w.clock.advance(1000)
    w.write(`${line}\n`)
    await w.clock.advance(4000)
    const text = await bandText($)
    if (isProgress) expect(text).toMatch(/from its output/)
    else expect(text).not.toMatch(/from its output/)
    await w.clock.advance(60_000)
    await running
  })
}

test('a count stays through a long silent step', async ($, on) => {
  const w = world(on, { runMs: 180_000 })
  await start($)
  const running = bash($, 'ninja -C build')
  await w.clock.advance(1000)
  w.write('[48/48] Linking CXX executable app\n')
  await w.clock.advance(90_000)
  expect(await bandText($)).toMatch(/finishing/)
  expect(w.calls.model).toBe(0)
  await w.clock.advance(180_000)
  await running
})

test('a background agent started with a command keeps its file from being claimed', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  // The model writes the agent's call, then it launches with the command.
  await $.session.append({
    message: { type: 'assistant', content: [{ type: 'tool_use', id: 'a1', name: 'Agent', input: { prompt: 'look' } }] },
  } as Any)
  await $.session.append({
    message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'Async agent launched' }] },
  } as Any)
  const running = bash($, 'make all')
  await w.clock.advance(200)
  w.write('[12/48] agent line\n')
  await w.clock.advance(5000)
  expect(await bandText($)).not.toMatch(/from its output/)
  await w.clock.advance(60_000)
  await running
})

test('an agent waiting behind a build does not take the build\'s output', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  // One reply: the build, then an agent that runs only once the build ends.
  await $.session.append({
    message: { type: 'assistant', content: [{ type: 'tool_use', id: 'a2', name: 'Agent', input: { prompt: 'look' } }] },
  } as Any)
  const running = bash($, 'make all')
  await w.clock.advance(1000)
  w.write('[12/48] Building CXX object a.o\n')
  await w.clock.advance(5000)
  expect(await bandText($)).toMatch(/from its output/)
  await w.clock.advance(60_000)
  await running
})

test('git dependencies are not counted as the project\'s own crates', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  w.tree.stdout = ['a v1', 'b v1', 'gitdep v0.3 (https://github.com/x/gitdep#abc)', 'app v0.1 (/repo)'].join('\n')
  await start($)
  const running = bash($, 'cargo build')
  await w.clock.advance(1000)
  w.write('   Compiling app v0.1 (/repo)\n')
  await w.clock.advance(4000)
  // Only the project's own crate is being rebuilt: 1 of 1, so half done at
  // 5s means ~5s left (counting the git crate as local would say ~15s).
  expect(await bandText($)).toMatch(/~5s left \(by crates\)/)
  await w.clock.advance(30_000)
  await running
})

test('finite package scripts that only mention dev or start keep their bar', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  for (const command of ['npm run deploy -- --env dev', 'yarn deploy --stage dev', 'npm run build -- --mode dev', 'npm test dev', 'npm update dev']) {
    const before = w.toasts.length
    const running = bash($, command)
    await w.clock.advance(30_000)
    await running
    expect([command, w.toasts.length]).toEqual([command, before + 1])
  }
  for (const command of ['npm run dev -- --mode ci', 'pnpm --filter x dev', 'nice -n 10 npm run dev', 'env -u X npm run dev', 'timeout -s KILL 60 npm run dev', '((x = 1<<3))\nnpm run dev']) {
    const before = w.toasts.length
    const running = bash($, command)
    await w.clock.advance(30_000)
    await running
    expect([command, w.toasts.length]).toEqual([command, before])
  }
})

test("an earlier step's 100% gives way once more output follows", async ($, on) => {
  const w = world(on, { runMs: 120_000, history: { 'family:git pull@/repo': [{ bytes: 0, ms: 100_000 }] } })
  await start($)
  const running = bash($, 'git pull && make')
  await w.clock.advance(1000)
  w.write('Resolving deltas: 100% (12/12), done.\n')
  await w.clock.advance(5000)
  expect(await bandText($)).toMatch(/finishing/)
  for (let i = 0; i < 8; i++) {
    w.write(`cc -c file${i}.c\n`)
    await w.clock.advance(5000)
  }
  expect(await bandText($)).not.toMatch(/finishing/)
  await w.clock.advance(120_000)
  await running
})

test('the energy strip is pixels lit to exactly the progress', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'ninja -C build')
  await w.clock.advance(1000)
  w.write('[24/48] Building CXX object foo.o\n')
  await w.clock.advance(4000)
  // The terminal: a one-row Raster lit for exactly half its width.
  let ui = await $.ui.mount(band('terminal'))
  const raster = (await ui.findAll({})).find(x => x.type === 'Raster')
  expect(raster).toBeTruthy()
  const columns = raster?.props.columns as number
  const words = decodeCells(raster?.props.cells as string)
  // Lit cells are the heavy line `━`; the rest the thin track `─`.
  const glyphs = Array.from({ length: columns }, (_, i) => words[i * 3])
  expect(glyphs.filter(g => g === 0x2501).length).toBe(columns / 2)
  expect(glyphs.filter(g => g === 0x2500).length).toBe(columns / 2)
  expect(await ui.find({ type: 'Text', text: /^50%$/ })).toBeTruthy()
  await ui.unmount()
  // The apps: one vector strip.
  ui = await $.ui.mount(band('desktop'))
  expect((await ui.findAll({})).some(x => x.type === 'Svg')).toBe(true)
  expect(await ui.find({ type: 'Text', text: /^50%$/ })).toBeTruthy()
  await ui.unmount()
  await w.clock.advance(60_000)
  await running
})

test('the plain style draws a standard bar', { options: { style: 'plain' } }, async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'ninja -C build')
  await w.clock.advance(1000)
  w.write('[24/48] Building CXX object foo.o\n')
  await w.clock.advance(4000)
  const ui = await $.ui.mount(band('terminal'))
  expect((await ui.findAll({})).some(x => x.type === 'Raster')).toBe(false)
  await ui.unmount()
  await w.clock.advance(60_000)
  await running
})

test('past its usual time, a bar stops claiming a share and says the usual time', async ($, on) => {
  const w = world(on, { runMs: 120_000, history: { 'make release@/repo': [{ bytes: 0, ms: 40_000 }] } })
  await start($)
  const running = bash($, 'make release')
  await w.clock.advance(60_000)
  const ui = await $.ui.mount(band('terminal'))
  expect(await ui.find({ type: 'Text', text: /past its usual ~40s \(from past runs\)/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^99%$/ })).toBeFalsy()
  await ui.unmount()
  await w.clock.advance(120_000)
  await running
})

test('the energy turns from amber to electric blue as it nears the end', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'ninja -C build')
  await w.clock.advance(1000)
  w.write('[10/48] Building CXX object a.o\n')
  await w.clock.advance(4000)
  let ui = await $.ui.mount(band('terminal'))
  const early = (await ui.find({ type: 'Text', text: /^21%$/ }))?.props.color as string | undefined
  await ui.unmount()
  w.write('[47/48] Building CXX object z.o\n')
  await w.clock.advance(2000)
  ui = await $.ui.mount(band('terminal'))
  const late = (await ui.find({ type: 'Text', text: /^98%$/ }))?.props.color as string | undefined
  await ui.unmount()
  // Warm: red above blue. Electric: blue above red.
  const rgb = (c?: string) => [1, 3, 5].map(k => parseInt((c ?? '#000000').slice(k, k + 2), 16))
  const [er, , eb] = rgb(early)
  const [lr, , lb] = rgb(late)
  expect(er! > eb!).toBe(true)
  expect(lb! > lr!).toBe(true)
  await w.clock.advance(60_000)
  await running
})

test('a finite publish with a dev tag keeps its bar', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  const running = bash($, 'npm --tag dev publish')
  await w.clock.advance(30_000)
  await running
  expect(w.toasts).toEqual(['npm publish finished after 30s'])
})

test('scripts of one interpreter keep their own history', async ($, on) => {
  const w = world(on, { runMs: 60_000, history: { 'family:python train.py@/repo': [{ bytes: 0, ms: 7_200_000 }] } })
  await start($)
  const running = bash($, 'python manage.py migrate')
  await w.clock.advance(20_000)
  const ui = await $.ui.mount(band('terminal'))
  expect(await ui.find({ type: 'Text', text: /1h 59m/ })).toBeFalsy()
  await ui.unmount()
  await w.clock.advance(60_000)
  await running
})

/** The Raster's cells: base64 of little-endian u32 triplets. */
function decodeCells(text: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const bytes: number[] = []
  for (let i = 0; i < text.length; i += 4) {
    const n = [0, 1, 2, 3].reduce((acc, k) => (acc << 6) | Math.max(0, alphabet.indexOf(text[i + k] ?? 'A')), 0)
    bytes.push((n >> 16) & 255)
    if (text[i + 2] !== '=') bytes.push((n >> 8) & 255)
    if (text[i + 3] !== '=') bytes.push(n & 255)
  }
  const words: number[] = []
  for (let i = 0; i + 3 < bytes.length; i += 4) {
    words.push(((bytes[i] ?? 0) | ((bytes[i + 1] ?? 0) << 8) | ((bytes[i + 2] ?? 0) << 16) | ((bytes[i + 3] ?? 0) << 24)) >>> 0)
  }
  return words
}

test('a command that sends its output to a log of its own is read from that log', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const command = [
    'S=/tmp/scratch; cat > $S/build.sh <<\'EOF\'',
    '#!/bin/sh',
    'cargo build > /tmp/elsewhere.log',
    'EOF',
    'chmod +x $S/build.sh; cd /repo && $S/build.sh > $S/build.log 2>&1; echo exit=$?; tail -5 $S/build.log',
  ].join('\n')
  const running = bash($, command, { description: 'Build the test bundle' })
  await w.clock.advance(1000)
  w.write('')
  await w.clock.advance(1000)
  w.writeLog('/tmp/scratch/build.log', '[3/12] Building CXX object a.o\n')
  await w.clock.advance(3000)
  const text = await bandText($)
  // 3 of 12 at 5s in: a quarter done.
  expect(text).toMatch(/5s · ~15s left \(from its output\)/)
  expect(text).toMatch(/\[3\/12\]/)
  await w.clock.advance(60_000)
  await running
  expect(w.toasts.at(-1)).toMatch(/^Build the test bundle finished/)
})

test('a log left from an earlier run is not read until the command writes it', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  w.writeLog('/repo/out.log', '[11/12] Building old\n', true)
  const running = bash($, 'make -j8 > out.log')
  await w.clock.advance(5000)
  expect(await bandText($)).not.toMatch(/\[11\/12\]/)
  w.writeLog('/repo/out.log', '[2/8] Building new\n')
  await w.clock.advance(2000)
  expect(await bandText($)).toMatch(/\[2\/8\]/)
  await w.clock.advance(60_000)
  await running
})

test('an appended log is read from where it ended; tee and &> are logs too', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  w.writeLog('/repo/b.log', '[9/10] Building old\n', true)
  const running = bash($, 'ninja 2>&1 | tee --append b.log')
  await w.clock.advance(2000)
  w.writeLog('/repo/b.log', 'nothing counted yet\n')
  await w.clock.advance(3000)
  const text = await bandText($)
  expect(text).not.toMatch(/9\/10|old/)
  await w.clock.advance(60_000)
  await running

  const again = bash($, 'make -j8 &> m.log')
  await w.clock.advance(1000)
  w.writeLog('/repo/m.log', '[1/4] Building new\n')
  await w.clock.advance(4000)
  expect(await bandText($)).toMatch(/5s · ~15s left \(from its output\) \| \[1\/4\]/)
  await w.clock.advance(60_000)
  await again
})

test('a background command that writes a log is read from it until its notification', async ($, on) => {
  const w = world(on, {
    answer: () => ({
      result: {
        stdout: '',
        stderr: '',
        interrupted: false,
        backgroundTaskId: 'bg1',
        backgroundOutputPath: `${TASKS}/run1.output`,
      },
    }),
  })
  await start($)
  await bash($, 'S=/tmp/s2; $S/build.sh > $S/build.log 2>&1; tail -5 $S/build.log', { description: 'Build it' })
  w.write('')
  await w.clock.advance(1000)
  w.writeLog('/tmp/s2/build.log', '[6/12] Building b.o\n')
  await w.clock.advance(4000)
  expect(await bandText($)).toMatch(/~5s left \(from its output\) \| \[6\/12\]/)
})

// Each case runs a minute of polls: split in two to stay within a test's time.
const LOG_CASES = [
  'echo hi > note.txt; ninja',
  'python3 gen.py > config.h && ninja',
  'echo $(date) >> run.log; ninja',
  'ninja 2> err.log',
  'cargo build 2>&1 > out.log',
  'ninja > a.log | tee b.log',
  'ninja > /dev/null 2>&1',
]
for (const [from, to] of [[0, 4], [4, LOG_CASES.length]] as const) {
  test(`only the last step of work has a log: setup files, reports and others are not followed (${from + 1}-${to})`, async ($, on) => {
    const w = world(on, { runMs: 60_000 })
    await start($)
    for (const [n, command] of LOG_CASES.entries()) {
      if (n < from || n >= to) continue
      const running = bash($, command)
      await w.clock.advance(1000)
      for (const name of ['note.txt', 'config.h', 'run.log', 'err.log', 'out.log', 'a.log', 'b.log']) {
        w.writeLog(`/repo/${name}`, '[1/10] Building wrong\n')
      }
      w.write(`[${n + 2}/10] Building from the output file\n`)
      await w.clock.advance(4000)
      const text = await bandText($)
      expect(text).not.toMatch(/\[1\/10\]/)
      if (n === 0) expect(text).toMatch(/\[2\/10\]/)
      await w.clock.advance(60_000)
      await running
    }
  })
}

test('a script run through a variable is named by its file', async ($, on) => {
  const w = world(on, { history: { 'family:run.sh@/repo': [{ bytes: 0, ms: 100_000 }] }, runMs: 30_000 })
  await start($)
  const running = bash($, 'S=/tmp/s1; $S/run.sh')
  await w.clock.advance(5000)
  expect(await bandText($)).toMatch(/1m 35s left \(from similar runs\)/)
  await w.clock.advance(30_000)
  await running
  expect(w.toasts.at(-1)).toBe('run.sh finished after 30s')
})

test('an appended log keeps only this run in history', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  w.writeLog('/repo/c.log', 'x'.repeat(5000), true)
  let running = bash($, 'make >> c.log')
  await w.clock.advance(2000)
  w.writeLog('/repo/c.log', 'y'.repeat(300))
  await w.clock.advance(30_000)
  await running
  await w.clock.advance(10_000)
  // The next run has written half of last run's 300 bytes, a sixth of its time.
  running = bash($, 'make >> c.log')
  await w.clock.advance(2000)
  w.writeLog('/repo/c.log', 'z'.repeat(150))
  await w.clock.advance(3000)
  expect(await bandText($)).toMatch(/5s · ~10s left \(from past runs\)/)
  await w.clock.advance(30_000)
  await running
})

test('${VAR} logs, ${PIPESTATUS[0]} after them and tee --append are followed', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  for (const [n, [command, log]] of ([
    ['S=/tmp/v; make > ${S}/build.log 2>&1; echo exit=${PIPESTATUS[0]}', '/tmp/v/build.log'],
    ['make 2>&1 | tee --append t.log; exit ${PIPESTATUS[0]}', '/repo/t.log'],
  ] as const).entries()) {
    const running = bash($, command)
    await w.clock.advance(1000)
    w.writeLog(log, `[${n + 3}/12] Building from the log\n`)
    await w.clock.advance(4000)
    expect(await bandText($)).toMatch(new RegExp(`\\[${n + 3}/12\\]`))
    await w.clock.advance(60_000)
    await running
  }
})

test('a log moved away mid-run does not drop the bar as lost', async ($, on) => {
  const w = world(on, { runMs: 180_000 })
  await start($)
  const running = bash($, './build.sh > m2.log; mv m2.log out/', { description: 'Make and package' })
  await w.clock.advance(1000)
  w.writeLog('/repo/m2.log', '[4/8] Building\n')
  await w.clock.advance(4000)
  expect(await bandText($)).toMatch(/\[4\/8\]/)
  w.dropLog('/repo/m2.log')
  await w.clock.advance(120_000)
  expect(w.toasts.join()).not.toMatch(/not seen/)
  await w.clock.advance(60_000)
  await running
  expect(w.toasts.at(-1)).toMatch(/^Make and package finished/)
})

test('a release build does not take a debug build\'s time', async ($, on) => {
  const w = world(on, {
    runMs: 120_000,
    history: { 'family:cargo build@/repo': [{ bytes: 0, ms: 10_000 }] },
  })
  await start($)
  const running = bash($, 'cargo build --release -p app')
  await w.clock.advance(20_000)
  expect(await bandText($)).not.toMatch(/from past runs|past its usual|similar runs/)
  await w.clock.advance(120_000)
  await running
})

test('a command is named by its work, not the quick steps before it', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  for (const [command, label] of [
    ['cargo fmt --all && zsh /tmp/bench/run.sh $PWD fix 1; grep -E "BENCH" /tmp/out.txt', 'run.sh'],
    ['kill 2811; sleep 2; rm -rf out.app; env -u PYO3_PYTHON -u DYLD_LIBRARY_PATH A=1 scripts/package_macos.sh out.app > /tmp/p.log 2>&1; echo exit $?', 'package_macos.sh'],
    ['pgrep -fl "App" | head; rm -rf out.app; env -u PYO3_PYTHON RUSTUP_TOOLCHAIN=stable cargo test --locked --lib 2>&1 | tail -3', 'cargo test'],
    ['T=/tmp/j; $T/env.sh cargo clippy --locked -p app -- -D warnings 2>&1 | tail -2', 'cargo clippy'],
    ['E=/tmp/env.sh; $E cargo test --locked --lib -- nodes:: 2>&1 | grep "test result"', 'cargo test'],
    ["sed -i '' 's/a/b/' src/x.rs && zsh /tmp/suite.sh", 'suite.sh'],
    ['sleep 540; gh api repos/o/r/pulls/1/comments', 'gh api'],
    ['pkill -f App; sleep 3; git status --short', 'pkill'],
  ] as const) {
    const before = w.toasts.length
    const running = bash($, command)
    await w.clock.advance(30_000)
    await running
    expect([command, w.toasts.length]).toEqual([command, before + 1])
    expect(w.toasts.at(-1)).toBe(`${label} finished after 30s`)
  }
})

test("a command's own sleep sets how long it takes at least", async ($, on) => {
  const w = world(on, { runMs: 130_000 })
  await start($)
  const running = bash($, 'sleep 120; gh pr view 7 --json reviews')
  await w.clock.advance(60_000)
  expect(await bandText($)).toMatch(/~1m 00s left \(from its sleep\)/)
  expect(w.calls.model).toBe(0)
  await w.clock.advance(65_000)
  expect(await bandText($)).toMatch(/past its sleep of 2m 00s/)
  await w.clock.advance(10_000)
  await running
})

test('sleeps in a loop or too short to show say nothing of the length', async ($, on) => {
  const w = world(on, { runMs: 30_000 })
  await start($)
  for (const command of ['until [ -s out.txt ]; do sleep 15; done; cat out.txt', 'for i in $(seq 1 40); do sleep 10; done', 'sleep 1; ./slow-tool', 'test -f ready || sleep 120; ./work.sh', 'sleep 60 & ./work.sh']) {
    const running = bash($, command)
    await w.clock.advance(5000)
    expect([command, await bandText($)]).not.toEqual([command, expect.stringMatching(/from its sleep/)])
    await w.clock.advance(30_000)
    await running
  }
})

test('cargo test counts the tests it has run against the total it announced', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'cargo test --lib')
  await w.clock.advance(1000)
  w.write('     Running unittests src/lib.rs (target/debug/deps/app-1)\n\nrunning 8 tests\ntest a::one ... ok\ntest a::two ... ok\n')
  await w.clock.advance(2500)
  expect(await bandText($)).toMatch(/left \(from its output\)/)
  const ui = await $.ui.mount(band('terminal'))
  expect((await ui.find({ type: 'Text', text: /%$/ }))?.text).toBe('25%')
  await ui.unmount()
  // A line already read never counts again, a cut line counts once whole.
  w.write('test a::three ... ok\ntest a::fo')
  await w.clock.advance(1000)
  w.write('ur ... FAILED\n')
  await w.clock.advance(1000)
  const again = await $.ui.mount(band('terminal'))
  expect((await again.find({ type: 'Text', text: /%$/ }))?.text).toBe('50%')
  await again.unmount()
  await w.clock.advance(60_000)
  await running
})

test('the next test binary adds to the count instead of starting over', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'cargo test')
  await w.clock.advance(1000)
  w.write('running 2 tests\ntest a ... ok\ntest b ... ok\n')
  await w.clock.advance(2500)
  w.write('running 2 tests\ntest c ... ok\n')
  await w.clock.advance(1000)
  const ui = await $.ui.mount(band('terminal'))
  expect((await ui.find({ type: 'Text', text: /%$/ }))?.text).toBe('75%')
  await ui.unmount()
  await w.clock.advance(60_000)
  await running
})

test('sleeps of different lengths and program arguments after -- keep their own history', async ($, on) => {
  const w = world(on, {
    runMs: 70_000,
    history: {
      'family:sleep after sleep 600s@/repo': [{ bytes: 0, ms: 610_000 }],
      'family:sleep@/repo': [{ bytes: 0, ms: 610_000 }],
      'family:cargo test --release@/repo': [{ bytes: 0, ms: 600_000 }],
    },
  })
  await start($)
  let running = bash($, 'sleep 60; gh pr view 7')
  await w.clock.advance(30_000)
  expect(await bandText($)).toMatch(/~30s left \(from its sleep\)/)
  await w.clock.advance(45_000)
  await running
  running = bash($, 'cargo test -- -r')
  await w.clock.advance(30_000)
  expect(await bandText($)).not.toMatch(/from past runs|similar runs/)
  await w.clock.advance(45_000)
  await running
})

test('a release build after a sleep still keeps apart from a debug one', async ($, on) => {
  const w = world(on, {
    runMs: 70_000,
    history: { 'family:cargo build after sleep 5s@/repo': [{ bytes: 0, ms: 600_000 }] },
  })
  await start($)
  const running = bash($, 'sleep 5; cargo build --release')
  await w.clock.advance(30_000)
  expect(await bandText($)).not.toMatch(/from past runs|similar runs/)
  await w.clock.advance(45_000)
  await running
})

test('a generic runner after a sleep still shares no history', async ($, on) => {
  const w = world(on, {
    runMs: 70_000,
    history: { 'family:ssh after sleep 5s@/repo': [{ bytes: 0, ms: 600_000 }] },
  })
  await start($)
  const running = bash($, 'sleep 5; ssh host ./work.sh')
  await w.clock.advance(30_000)
  expect(await bandText($)).not.toMatch(/from past runs|similar runs/)
  await w.clock.advance(45_000)
  await running
})

test("curl's own meter is read", async ($, on) => {
  const w = world(on, { runMs: 120_000 })
  await start($)
  const running = bash($, 'curl -L -o big.gguf https://example.com/big.gguf')
  await w.clock.advance(1000)
  w.write(' 40 1796M   40 718M    0     0  34.3M      0  0:00:52  0:00:20  0:00:32 35.9M\r')
  await w.clock.advance(4000)
  const ui = await $.ui.mount(band('desktop'))
  expect(await ui.find({ type: 'Text', text: /^40%$/ })).toBeTruthy()
  await ui.unmount()
  await w.clock.advance(120_000)
  await running
})

test("the app's strip keeps its images as the numbers change: only a Box's width moves", async ($, on) => {
  const w = world(on, { runMs: 120_000 })
  await start($)
  const running = bash($, 'ninja')
  await w.clock.advance(1000)
  w.write('[100/1000] a.o\n')
  await w.clock.advance(3000)
  const strip = async () => {
    const m = await $.ui.mount(band('desktop'))
    const all = await m.findAll({})
    await m.unmount()
    return {
      svgs: all.filter(x => x.type === 'Svg').map(x => x.props),
      width: all.find(x => x.type === 'Box' && x.props.position === 'absolute')?.props.width,
    }
  }
  const first = await strip()
  expect(first.svgs.length).toBe(2)
  // An interactive Svg is a frame, which the apps rebuild at every redraw.
  expect(first.svgs.some(p => p.isInteractive)).toBe(false)
  expect(first.width).toBe('10%')
  // Time passes, then the count moves: the very same images, a wider Box.
  await w.clock.advance(2000)
  expect(await strip()).toEqual(first)
  w.write('[450/1000] b.o\n')
  await w.clock.advance(1000)
  // It sets off from where it was, and glides there.
  expect((await strip()).width).toBe('10%')
  await w.clock.advance(300)
  expect(Number.parseInt((await strip()).width as string)).toBeGreaterThan(15)
  expect(Number.parseInt((await strip()).width as string)).toBeLessThan(40)
  await w.clock.advance(700)
  const later = await strip()
  expect(later.svgs).toEqual(first.svgs)
  expect(later.width).toBe('45%')
  // Near its end the beam is another drawing, in blue.
  w.write('[950/1000] c.o\n')
  await w.clock.advance(1000)
  await strip()
  await w.clock.advance(1000)
  expect((await strip()).svgs[1]?.source).not.toBe(first.svgs[1]?.source)
  await w.clock.advance(120_000)
  await running
})

test('only curl-shaped rows are read as its meter', async ($, on) => {
  const w = world(on, { runMs: 120_000 })
  await start($)
  const running = bash($, 'make-report')
  await w.clock.advance(1000)
  w.write('1 2 3 4 5 6 7 8 9 10 11 12\r')
  await w.clock.advance(4000)
  expect(await bandText($)).not.toMatch(/from its output/)
  w.write('  0     0    0     0    0     0      0      0 --:--:-- --:--:-- --:--:--     0\r')
  w.write(' 12 1.2M   12  512k    0     0  34.3M      0  0:00:52  0:00:20  0:00:32 35.9M\r')
  await w.clock.advance(2000)
  expect(await bandText($)).toMatch(/from its output/)
  await w.clock.advance(120_000)
  await running
})

test('the time left goes by the pace of the count, not the steps before it', async ($, on) => {
  const w = world(on, { runMs: 200_000 })
  await start($)
  const running = bash($, './prepare.sh && ninja')
  await w.clock.advance(1000)
  w.write('preparing\n')
  await w.clock.advance(59_000)
  w.write('[10/100] Building a.o\n')
  await w.clock.advance(1000)
  // One reading has no pace yet: the whole time so far is all there is.
  expect(await bandText($)).toMatch(/~9m \d\ds left \(from its output\)/)
  await w.clock.advance(9000)
  w.write('[20/100] Building b.o\n')
  await w.clock.advance(1000)
  // 10% in 10s: 80s for the other 80%, though a minute went by before it.
  expect(await bandText($)).toMatch(/~1m 2\ds left \(from its output\)/)
  await w.clock.advance(200_000)
  await running
})

test('a next step that starts its count over has its own pace', async ($, on) => {
  const w = world(on, { runMs: 200_000 })
  await start($)
  const running = bash($, './two-steps.sh')
  await w.clock.advance(1000)
  w.write('[10/100] one\n')
  await w.clock.advance(50_000)
  w.write('[90/100] one\n')
  await w.clock.advance(1000)
  w.write('[10/100] two\n')
  for (const n of [13, 16, 20]) {
    await w.clock.advance(n === 20 ? 4000 : 3000)
    w.write(`[${n}/100] two\n`)
  }
  await w.clock.advance(1000)
  // 10% in about 10s, not 80% in 50s.
  expect(await bandText($)).toMatch(/~1m [23]\ds left \(from its output\)/)
  await w.clock.advance(200_000)
  await running
})

for (const [line, share] of [
  ['[1,234 / 4,936] Compiling src/main.cc; 3s linux-sandbox', '25%'],
  ['[gw3] [ 45%] PASSED tests/test_a.py::test_b', '45%'],
  ['...............F.....S......................................... 63 / 189 ( 33%)', '33%'],
  ['Progress: [ 45%]', '45%'],
  ['Completed 512.0 MiB/1.0 GiB (120.3 MiB/s) with 1 file(s) remaining', '50%'],
] as const) {
  test(`counts are read from: ${line.slice(0, 40)}`, async ($, on) => {
    const w = world(on, { runMs: 30_000 })
    await start($)
    const running = bash($, './work.sh')
    await w.clock.advance(1000)
    w.write(`${line}\n`)
    await w.clock.advance(4000)
    const ui = await $.ui.mount(band('terminal'))
    expect((await ui.find({ type: 'Text', text: /%$/ }))?.text).toBe(share)
    await ui.unmount()
    await w.clock.advance(30_000)
    await running
  })
}

/** Runs each command and says whether it took the time of a variant held in history. */
async function takesPast($: Any, w: Any, command: string) {
  const running = bash($, command)
  await w.clock.advance(4000)
  const text = await bandText($)
  await w.clock.advance(40_000)
  await running
  return /from (past|similar) runs/.test(text)
}

const past = (...names: string[]) => Object.fromEntries(names.map(n => [`family:${n}@/repo`, [{ bytes: 0, ms: 30_000 }]]))

test('an inline edit, a helper or a brace list is not taken for the work', async ($, on) => {
  const w = world(on, { runMs: 30_000, history: past('slow.sh') })
  await start($)
  expect(await takesPast($, w, "python3 - <<'EOF'\nprint(1)\nEOF\n./slow.sh 2>&1 | tail -5")).toBe(true)
  expect(await takesPast($, w, 'log(){ date "$1"; }; log a; ./slow.sh a')).toBe(true)
  expect(await takesPast($, w, 'mkdir -p out/{a,b} && ./slow.sh b')).toBe(true)
  expect(await takesPast($, w, 'cp ${A} b && ./slow.sh c')).toBe(true)
})

test('inline and unnamed scripts share no time; the same command still does', async ($, on) => {
  const w = world(on, { runMs: 30_000, history: past('python3 -', 'python3') })
  await start($)
  expect(await takesPast($, w, "python3 - <<'EOF'\nprint(1)\nEOF")).toBe(false)
  expect(await takesPast($, w, 'python3 "$X"')).toBe(false)
  expect(await takesPast($, w, 'python3 "$X"')).toBe(true)
})

test('subcommands of a group keep their own time', async ($, on) => {
  const w = world(on, { runMs: 30_000, history: past('docker compose build') })
  await start($)
  expect(await takesPast($, w, 'docker compose -f a.yml build web')).toBe(true)
  expect(await takesPast($, w, 'docker compose pull')).toBe(false)
})

test('a mounted app band redraws while its beam glides, then rests', async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, 'ninja')
  await w.clock.advance(1000)
  w.write('[10/100] a.o\n')
  await w.clock.advance(3000)
  const ui = await $.ui.mount(band('desktop'))
  const width = async () =>
    Number.parseInt((await ui.findAll({})).find(x => x.type === 'Box' && x.props.position === 'absolute')?.props.width as string)
  expect(await width()).toBe(10)
  w.write('[50/100] b.o\n')
  await w.clock.advance(1000)
  const seen = [await width()]
  for (let i = 0; i < 6; i++) {
    await w.clock.advance(120)
    seen.push(await width())
  }
  // Every step on the way moves forward, with no jump over half of it.
  expect(seen.at(-1)).toBe(50)
  for (let i = 1; i < seen.length; i++) {
    expect(seen[i]! - seen[i - 1]!).toBeGreaterThanOrEqual(0)
    expect(seen[i]! - seen[i - 1]!).toBeLessThan(20)
  }
  await ui.unmount()
  await w.clock.advance(60_000)
  await running
})

test('two counts printed in turn give no pace', async ($, on) => {
  const w = world(on, { runMs: 300_000 })
  await start($)
  const running = bash($, 'docker build .')
  await w.clock.advance(2000)
  w.write('#8 [builder 2/10] RUN a\n')
  await w.clock.advance(58_000)
  w.write('#12 [web 5/8] RUN b\n')
  await w.clock.advance(60_000)
  w.write('#9 [builder 3/10] RUN c\n')
  await w.clock.advance(4000)
  w.write('#13 [web 7/8] RUN d\n')
  await w.clock.advance(1000)
  // By the whole time so far, not the four seconds between two stages.
  expect(await bandText($)).toMatch(/~1[78]s left \(from its output\)/)
  await w.clock.advance(300_000)
  await running
})

test("docker's stages have no pace before the first fall either", async ($, on) => {
  const w = world(on, { runMs: 300_000 })
  await start($)
  const running = bash($, 'npm ci && docker build .')
  await w.clock.advance(1000)
  w.write('added 12 packages\n')
  await w.clock.advance(59_000)
  w.write('#8 [builder 2/10] RUN a\n')
  await w.clock.advance(4000)
  w.write('#12 [web 7/8] RUN b\n')
  await w.clock.advance(1000)
  expect(await bandText($)).toMatch(/~(?:9|10)s left \(from its output\)/)
  await w.clock.advance(300_000)
  await running
})

test('on a time estimate the app beam is where the percentage says', async ($, on) => {
  const w = world(on, { runMs: 9000, history: { 'ninja@/repo': [{ bytes: 0, ms: 10_000 }] } })
  await start($)
  const running = bash($, 'ninja')
  await w.clock.advance(3000)
  const ui = await $.ui.mount(band('desktop'))
  for (let i = 0; i < 4; i++) {
    await w.clock.advance(1000)
    const width = (await ui.findAll({})).find(x => x.type === 'Box' && x.props.position === 'absolute')?.props.width
    expect(width).toBe((await ui.find({ type: 'Text', text: /^\d+%$/ }))?.text)
  }
  await ui.unmount()
  await w.clock.advance(60_000)
  await running
})

test("maven's modules are counted as they are built, under any output", async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const running = bash($, './mvnw package')
  await w.clock.advance(1000)
  const noise = '[INFO] --- compiler:3.11.0:compile @ app ---\n'.repeat(10)
  w.write(`[INFO] Building app-core 1.0-SNAPSHOT                   [4/12]\n${noise}`)
  await w.clock.advance(3000)
  let ui = await $.ui.mount(band('terminal'))
  expect((await ui.find({ type: 'Text', text: /%$/ }))?.text).toBe('25%')
  await ui.unmount()
  w.write(`[INFO] Building app-web 1.0-SNAPSHOT                   [12/12]\n${noise}`)
  await w.clock.advance(1000)
  ui = await $.ui.mount(band('terminal'))
  expect((await ui.find({ type: 'Text', text: /%$/ }))?.text).toBe('92%')
  await ui.unmount()
  await w.clock.advance(60_000)
  await running
})

test('a command is named by its work behind tests, loops, helpers and group flags', async ($, on) => {
  const w = world(on, { runMs: 21_000 })
  await start($)
  for (const [command, name] of [
    ['[[ -f a && -f b ]] && ./z.sh', 'z.sh'],
    ['until ./ready.sh; do sleep 1; done', 'ready.sh'],
    ['function go { ./real.sh; }; go', 'real.sh'],
    ['notify(){ curl -s https://x; }; ./slow.sh', 'slow.sh'],
    ['retry(){ for i in 1 2; do "$@" && return; done; }; retry ./slow.sh', 'slow.sh'],
    ['retry(){ "$@"; }; retry 3 pytest -q ./tests', 'pytest'],
    ['run(){ echo "+ $*"; "$@"; }; run npm ci', 'npm ci'],
    ['log(){ date "$1"; }; log done; ./slow.sh', 'slow.sh'],
    ['t(){ timeout 60 "$@"; }; t npm test', 'npm test'],
    ['t(){ out=$("$@" 2>&1); }; t ./slow.sh', 'slow.sh'],
    ['t(){ eval "$@"; }; t npm test', 'npm test'],
    ['step(){ echo "== $1"; shift; "$@"; }; step "Unit tests" npm run lint', 'npm run lint'],
    ['run(){ "$@"; }; LOG=/tmp/run.log run npm ci', 'npm ci'],
    ['run(){ "$@"; }; run "$X"', 'run'],
    ['mk(){ make -j8; }; ./slow.sh', 'slow.sh'],
    ['mk(){ make -j8; }; mk', 'make'],
    ['cd x && (main(){ ./k.sh; }; main)', 'k.sh'],
    ['docker compose -p foo build', 'docker compose build'],
    ['docker compose --profile dev build', 'docker compose build'],
    ['aws s3 --region x sync a b', 'aws s3 sync'],
  ] as const) {
    const running = bash($, command)
    await w.clock.advance(22_000)
    await running
    expect(w.toasts.at(-1)).toBe(`${name} finished after 21s`)
  }
})

test("past a similar command's time, a bar does not call it its usual one", async ($, on) => {
  const w = world(on, { runMs: 120_000, history: { 'family:make@/repo': [{ bytes: 0, ms: 40_000 }] } })
  await start($)
  const running = bash($, 'make release')
  await w.clock.advance(20_000)
  expect(await bandText($)).toMatch(/~20s left \(from similar runs\)/)
  await w.clock.advance(40_000)
  const text = await bandText($)
  expect(text).toMatch(/longer than similar runs \(~40s\)/)
  expect(text).not.toMatch(/usual/)
  await w.clock.advance(120_000)
  await running
})

test("in the apps a long label has its own line, and the strip's two layers stay together", async ($, on) => {
  const w = world(on, { runMs: 60_000 })
  await start($)
  const label = 'Render the full-quality restored film'
  const running = bash($, './make.sh', { description: label })
  await w.clock.advance(5000)
  const ui = await $.ui.mount(band('desktop'))
  const all = await ui.findAll({})
  const strip = all.find(x => x.type === 'Box' && x.props.alignSelf === 'center' && x.props.flexShrink === 0)
  expect(strip).toBeTruthy()
  const inside = (x: Any): Any[] => (x?.children ?? []).flatMap((c: Any) => [c, ...inside(c)])
  const rows = all.filter(x => x.type === 'Box' && x.props.gap === 'sm').map(inside)
  const isLabel = (c: Any) => c?.type === 'Text' && (c.children ?? []).join('') === label
  const withStrip = rows.filter(r => r.some(c => c?.type === 'Svg'))
  expect(withStrip.length).toBeGreaterThan(0)
  expect(withStrip.some(r => r.some(isLabel))).toBe(false)
  expect(rows.filter(r => r.some(isLabel) && r.some(c => c?.type === 'Button')).length).toBe(1)
  // In a narrow window the numbers go under the strip rather than out of the card.
  expect(all.some(x => x.type === 'Box' && x.props.flexWrap === 'wrap')).toBe(true)
  expect(all.filter(x => x.type === 'Button').length).toBe(1)
  await ui.unmount()
  await w.clock.advance(60_000)
  await running
})
