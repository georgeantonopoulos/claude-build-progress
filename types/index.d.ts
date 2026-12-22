/** Where a job's estimate comes from, best first. */
export type Source = 'output' | 'crates' | 'history' | 'sleep' | 'guess'

export type BuildJob = {
  /** The Bash call's tool_use id. */
  id: string
  /** What the bar says: the call's description, else the command's program. */
  label: string
  /** Normalised command and its folder: the exact history key. */
  key: string
  /** Program (and subcommand) plus folder: the history key shared by variants. */
  family: string
  /** The folder the session ran the command in. */
  cwd: string
  /** The command, for the first-run guess. */
  command: string
  startedAt: number
  /** The background task id, once the command went to the background. */
  taskId?: string
  /** The output file Claude Code streams the command's output into. */
  outputPath?: string
  /** A log the command sends its output to itself (`> build.log`), whether
   *  it appends to it and how long it was then, and whether the bar reads it
   *  now in place of the output file. */
  logPath?: string
  logAppend?: boolean
  logStartBytes?: number
  isReadingLog?: boolean
  /** Output files that already existed when the command started. */
  knownOutputs?: string[]
  /** Bytes of output read so far, and when it last grew. */
  bytes: number
  grewAt: number
  lastLine: string
  /** Progress the command itself printed (a percentage or a counter), 0..1,
   *  kept until it prints a newer one, and when it last printed one. */
  printed?: number
  printedAt?: number
  /** Where that count was when first read, and when: the time left goes by its
   *  pace since then, not by the steps before it. */
  countFrom?: number
  countAt?: number
  /** How many more times it must rise before it has a pace: some, once it fell. */
  countNeeds?: number
  /** cargo test: the current test binary's tests, and how many have ended. */
  tests?: { total: number; done: number }
  /** The end of the output's last line, cut off by the last read. */
  partial?: string
  /** When its output file was found gone, with no end seen. */
  goneAt?: number
  /** ffmpeg: the input's length, from its `Duration:` line, in seconds. */
  mediaSeconds?: number
  /** cargo: crates started so far, whether a registry crate was among them,
   *  and from `cargo tree` the crates a full build and the project compile. */
  compiled?: string[]
  sawDependency?: boolean
  crates?: number
  localCrates?: number
  isCrateQueryStarted?: boolean
  isCrateQueryDone?: boolean
  /** The highest crate share shown so far: the bar never moves back. */
  crateFloor?: number
  /** Earlier runs: the same command's bytes and time, or a variant's time. */
  expectBytes?: number
  expectMs?: number
  /** The command's own `sleep`s outside any loop: it runs at least this long. */
  sleepMs?: number
  /** True when the history is this very command's, not a variant's. */
  isExactHistory?: boolean
  /** A model's guess of the duration, asked once on a first run. */
  guessMs?: number
  isGuessStarted?: boolean
  /** The guess has answered, failed or been stopped. */
  isGuessDone?: boolean
  /** Hidden by the person: still followed, toasted at its end, not drawn. */
  isHidden?: boolean
  /** Set once finished: shown briefly, then dropped. */
  endedAt?: number
  status?: 'completed' | 'failed' | 'stopped'
}

/** Earlier successful runs of one command or family, newest last. */
export type Runs = { bytes: number; ms: number }[]

declare module 'claude-code' {
  interface PluginState {
    'build-progress': { jobs: Shaped<BuildJob[]>; now: number; frame: number }
  }
}
