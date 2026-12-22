<p align="center">
  <img src=".claude-plugin/icon.png" width="120" alt="build-progress icon">
</p>

<h1 align="center">build-progress</h1>

<p align="center">
  A progress bar for <a href="https://docs.claude.com/en/docs/claude-code/overview">Claude Code</a>.<br>
  Any shell command Claude runs that takes more than a few seconds gets a bar above your prompt,<br>
  with an honest estimate of the time left and where that estimate comes from.
</p>

<p align="center">
  <img src="docs/band.svg" alt="Illustration: in a terminal, three thin lines of light above the Claude Code prompt, amber turning electric blue near the end. 'Build the release binary', 79% and turning from white heat to electric blue, about 22 seconds left, by crates, with the latest Compiling line under it. 'pip install', 42%, about 17 seconds left, from its output. 'Run the test suite', done in 48 seconds." width="100%">
  <br><sub>In the terminal: a thin line of light, drawn with the terminal's own line characters</sub>
</p>

<p align="center">
  <img src="docs/band-desktop.svg" alt="Illustration: the same three strips in the Claude Code desktop and mobile apps, as vector gradients with a soft glow. 'Build the release binary', 79% and turning from white heat to electric blue, about 22 seconds left, by crates, with the latest Compiling line under it. 'pip install', 42%, about 17 seconds left, from its output. 'Run the test suite', done in 48 seconds." width="100%">
  <br><sub>In the desktop and mobile apps: a vector strip with a soft glow</sub>
</p>

---

## Install

At a Claude Code prompt:

```
/plugin install build-progress --marketplace georgeantonopoulos/claude-build-progress
```

Answer `y` to add the marketplace, then choose a scope. **User** scope turns it on in every session on that machine. The bar appears from the next command Claude runs, with no restart.

From a shell instead:

```sh
claude plugin install build-progress --marketplace georgeantonopoulos/claude-build-progress
```

In the desktop app, click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `georgeantonopoulos/claude-build-progress`, then **Add plugin**.

## What you see

| | |
|---|---|
| **When** | Any Bash command Claude runs, in the foreground or the background, once it has run for 3 seconds. Quick commands never flash a bar. |
| **The label** | The description Claude gave the command, or else the program doing the work (`cargo test`, `npm install`, `git clone`). |
| **The look** | A line of light, not a row of bars. In the terminal it is one thin line of light drawn with the terminal's own line characters, which join seamlessly: a sheen slides along it towards a white-hot head, over a dim track on your terminal's own background. It turns from warm amber to electric blue as the work nears its end (from about 55% done), and a finished strip is electric blue. In the desktop and mobile apps it is a vector gradient with a blurred glow, drawn from fixed images that move on their own, so the numbers beside it change without redrawing it; the label and Hide have a line of their own above it; the beam glides when a count jumps, and its drawing is swapped only as its colour takes a step. With no estimate, a pulse of light glides along the track. Only the lit length carries progress: a cell lights once the work covers all of it, and a half-covered cell at the head draws half a line; the animation stops when nothing draws the strip. Prefer a still bar? Set `style` to `plain`. |
| **The bar** | A percentage, the time so far, the time left, and in parentheses where the estimate came from. `estimating…` while one may still come; the time alone when none can. Past a time estimate the strip stops showing a share and a pulse runs along it instead, saying `past its usual ~40s` (past runs), `longer than similar runs (~40s)` or `past the guess of ~2m` (the model's guess). `finishing…` when the tool says it is done but is still linking or cleaning up. |
| **Under it** | The command's latest line of output. |
| **At the end** | For 8 seconds: electric blue for done, red for failed, dull brown for stopped (with `style` set to `plain`, green for done and red otherwise). Runs over 20 seconds also end with a toast saying how long they took. |
| **Hide** | Hides a bar. The command is still followed, and still toasts when it ends. |

## How the estimate works

The plugin takes the first source, in this order, that has an answer, and says which one it used. A bar can change source as it runs: a cargo build starts on past runs and moves to counting crates once `Compiling` lines appear.

```mermaid
flowchart LR
    A["Command running"] --> B{"Does its output<br/>show progress?"}
    B -- yes --> O["<b>from its output</b><br/>[12/340] · 45% · time="]
    B -- no --> C{"Has this exact<br/>command run before?"}
    C -- yes --> H["<b>from past runs</b><br/>output size, else time"]
    C -- no --> D{"A cargo build?"}
    D -- yes --> K["<b>by crates</b><br/>Compiling … vs cargo tree"]
    D -- no --> E{"Has a variant<br/>run before?"}
    E -- yes --> V["<b>from similar runs</b><br/>same program, same folder"]
    E -- no --> S{"Does it<br/>sleep first?"}
    S -- yes --> Z["<b>from its sleep</b><br/>sleep 540; gh pr view"]
    S -- no --> G["<b>rough guess</b><br/>one small model call"]
```

**1. From its output.** Claude Code writes each command's output to a file as it runs, and the plugin reads that file every second. It only trusts the formats tools use for their own progress, so `100% of tests passed`, `Coverage: 83% | 120 lines` or a date in running text never move the bar. A count it read stays until the tool prints a newer one, so a long step never sends the bar backwards:

| Tool | What it reads |
|---|---|
| ninja, cmake, yarn, docker buildkit | `[12/340]`, `[ 45%]`, `#7 [builder 3/10]` |
| bazel, maven | `[1,234 / 5,678]`, `[INFO] Building app 1.0 [3/12]` (two modules built) |
| pytest, pytest-xdist, phpunit | the trailing `[ 45%]`, `[gw0] [ 45%]`, `63 / 189 ( 33%)` |
| cargo, cargo nextest, ctest | `Building [==>] 120/254` (or `Checking`, `Testing`), `(12/340)`, `3/120 Test #3` |
| cargo test | the tests that have ended (`test a::b ... ok`) against the `running 120 tests` before them |
| git | `Receiving objects: 45%` |
| pip, uv, tqdm | `━━━ 0.6/1.2 GB`, `45%\|████` |
| rsync, wget, Homebrew, rclone, apt | their percentage lines and bars |
| aws s3 | `Completed 1.2 MiB/3.4 GiB` |
| webpack, gradle, docker | `45% building`, `<==> 45% EXECUTING`, `Step 4/12` |
| ffmpeg | `time=` against the longest input's `Duration:` |
| Blender | `Sample 12/128` |
| any script | a line that is only `45%` |

The time left goes by the count's own pace, from where it was first read: in `sleep 60; ninja` or `npm ci && ninja`, the wait before the first `[1/340]` is not counted as part of the build's speed. Until the count has moved 5% over 3 seconds, the bar goes by the whole time so far. A next step that starts its count over gets its own pace, once that count has risen three times. Docker's build stages count in turn, each its own steps, so they go by the whole time.

A command that sends its output to a log of its own (`./build.sh > build.log 2>&1`, `make &> out.log`, `ninja 2>&1 | tee -a b.log`) may leave Claude Code's output file empty, so the plugin reads that log instead, once the command writes to it while its output file is still empty. A log left over from an earlier run is not read, and an appended log is read only from where it ended when the command started. Only the log of the command's last step of work counts, so in `python3 gen.py > config.h && make` the bar reads make's output, not `config.h`. Steps that write a file or report on one (`cat > build.sh <<EOF`, `echo … > f`, `tail -5 build.log`) are not that step. The log must be one plain file, a path or one through a variable the same command sets (`S=/tmp/x; … > $S/build.log`). It is not followed when it gets only errors (`2> err.log`) or when the progress still goes to the output file (`cargo build 2>&1 > log`), or when it is `/dev/null`.

**2. From past runs of this exact command in this folder.** The longest of its last three successful runs: by time, steadied by how much output it wrote. Past runs, these or a variant's, cannot tell that a script now does more work than it did last time: only a count the script prints can.

**3. By crates,** for cargo. Crates started, against the crates `cargo tree` says the build compiles (it runs `cargo tree --offline` once, in the project's folder). Test dependencies count for `cargo test`, and `-p name` counts that package alone. When only the project's own crates are being rebuilt, only those count. The bar never moves backwards.

**4. From a variant's past runs,** shown as `from similar runs`. The same program (and subcommand, for tools like `cargo`, `npm` or `git`) in the same folder, and for cargo the same profile: a `--release` build never takes a debug build's time. A rebuild into a new output folder still has an estimate. The program is the command's work, not the quick steps around it: `cargo fmt --all && ./run.sh` is `run.sh`, `kill 2811; sleep 2; env -u X scripts/package.sh` is `package.sh`, and a build behind a wrapper (`env -u NAME cargo test`, `$T/env.sh cargo clippy`) is still the build. An inline edit before the work (`python3 - <<EOF … EOF` and then `./test.sh`) is a quick step too, so its time counts towards that work. What a function the command defines does names it only when nothing outside the function does. Tools with groups of subcommands keep them apart: `docker compose build` and `docker compose up` share no time. Inline scripts, and an interpreter whose script cannot be named (`python3 "$X"`), share none either: only the exact same command does. A command's own `sleep`s count too: `sleep 540; gh pr view` takes at least nine minutes, whatever a variant took.

**5. From its sleep.** With none of the above, a command that sleeps before its work (outside any loop) is estimated by those sleeps: `sleep 120; cat out.txt` shows about two minutes. Sleeps inside a loop repeat an unknown number of times and say nothing.

**6. Rough guess.** When none of the above has answered after 8 seconds, the plugin asks a small model (Haiku), once, how long the command should take. It waits for `cargo tree` first, asks nothing for a hidden bar or where nothing is drawn (`claude -p`), stops the call when the command ends, and gives up after 15 seconds. You can turn it off (see [Settings](#settings)).

Past its estimate a bar shows no percentage and says why: `past its usual ~40s` (past runs), `longer than similar runs (~40s)` (a variant's), `past its sleep of 2m 00s`, `past the guess of ~2m` (the model's guess) or `more crates than counted` (cargo).

## What it leaves alone

Commands that run until you stop them have no end to estimate, so they get no bar:

- **Servers:** `npm run dev`, `next dev`, `vite`, `runserver`, `uvicorn`, `flask run`, `rails server`, `hugo server`, `php artisan serve`, `jupyter lab`, `ollama serve`, `redis-server`, `nodemon`, `docker compose up` without `-d` or `--detach`, `deno task dev`, `webpack serve`, `ng serve`, `dotnet watch`, `make dev`/`serve`/`watch`/`run`. Package scripts count with workspace flags too (`npm --prefix web run dev`, `pnpm --filter web dev`), and behind `sudo`, `timeout`, `nice` or `env`.
- **Watchers:** `--watch`, `--watchAll`, `tsc -w`, `cargo watch`, `gh run watch`. A `--watch=false` run is finite and keeps its bar.
- **Log followers:** `tail -f` (or `--follow`, anywhere in its arguments), `docker logs -f`, `kubectl logs -f`, `journalctl -f`.
- **Others:** `open -W`, `sleep infinity`, and `cargo run` with no program arguments, which usually starts an app. `cargo run … -- args` is finite and keeps its bar.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `style` | energy | `energy`: the flowing amber-to-electric-blue bar. `plain`: Claude Code's own progress bar, still. |
| `modelGuess` | on | When a command has no other estimate, ask Haiku once for a guess. Off: such a bar shows the time so far until it ends. |

Change it in Claude Code's plugin settings (`/plugin`, then **build-progress**).

## Privacy: what it reads, runs and sends

Everything the plugin touches, in one place.

**What it reads**

- **Your commands' output.** Claude Code writes each shell command's output to a file in its own task folder for this session. The plugin finds that folder from the session's own paths (`$.session.info`), lists it, and reads the output file of each command it follows (every Bash command that is not a server or watcher, whether or not its bar is showing), a new part at a time, to find progress lines like `[12/48]` or `45%`.
- **A file the command redirects its output into.** When a command's last step of work sends its output to a file (`> build.log`, `&> log`, `| tee log`) and Claude Code's output file stays empty, the plugin reads that file the same way, while the command runs, and shows its latest line. It reads only that one file, and only once this run has written to it.
- **Rows added to the conversation** (a `session.append` hook). It looks at three kinds of row only: a `<task-notification>` that says a background command finished, which ends that command's bar; the model's call of an Agent, Workflow or Monitor; and that call's result as it launches, so its output file is never mistaken for a command's. It passes every row on unchanged.
- **Each Bash call and its result:** the command, Claude's short description of it (the bar's label), the folder it runs in (`$.session.cwd`), and from its result whether it went to the background, its task id and output file, and whether it was interrupted. A TaskStop call's result, to end that task's bar.
- **Whether anything draws the band** (`$.session.surfaces`), so it asks for no guess where no bar is seen.
- **Its own history,** kept in Claude Code's store for the plugin: for each command, its text, the program and folder it ran in, and the time and output size of its last three runs. 120 entries in all, the oldest dropped first.
- **Your OS and CPU type** (`$.session.machine`), only to word the guess below.
- It never reads environment variables, credentials, keys or any other file: only the session's task folder and a file the command itself redirects its output into.

**What it runs**

- **One program: `cargo tree`.** For cargo builds only, and only where a bar is drawn, it runs `cargo tree --offline` in the project's folder, once per build, for at most 20 seconds, to count the crates the build will compile, so the bar can show `12 of 48 crates`. The command is always `cargo tree --offline -e normal,build --prefix none -f {p}` (with `-e normal,build,dev` for tests and benches), followed by the build's own `--features`, `--all-features`, `--no-default-features`, `--target` and `-p` choices, or `--workspace`. `--offline` means it never downloads anything. Nothing else is ever started.

**What it sends, and where**

- **Only the rough guess, only to Claude.** When `modelGuess` is on and a command has nothing else to estimate from, the plugin makes one call through Claude Code's own model call (`$.model.complete`) to Haiku on your own Claude account: the command line, cut to 1,500 characters, and your OS and CPU type. Before sending, the command line goes through Claude Code's own redaction call (`$.session.redact`), which replaces anything that looks like a credential. No folder path, no output, no conversation text is sent. Turn `modelGuess` off and the plugin sends nothing at all.
- It makes no other network calls and names no servers.

**What it never does**

- It never changes, blocks or approves a command, a tool call or a permission. Its hooks on Bash and TaskStop let each call run exactly as it would without the plugin and only watch it start and end. If any part of the plugin fails, the command runs as it would without it.

## Limits

- **It relies on Claude Code internals.** Reading a foreground command's output relies on where Claude Code stores it, which is not a documented API. If a Claude Code update moves it, bars fall back to past runs and the guess.
- **Logs it cannot name.** A log named through a variable the command does not set (`> "$LOG"`), with `~`, inside `if … then` or a `{ …; } > log` group, or one of several logs in one step gets no reading of its own; the bar uses past runs or the guess.
- **Two commands at once.** When two commands start together, or a command starts beside a server or a background agent, and their output files cannot be told apart, neither reads its output. Their bars use past runs or the guess, so they never show each other's progress.
- **Background subagents.** A subagent's background command that ends with the subagent sends no finish notice, so it gets no bar.
- **Estimates are estimates.** Builds with a slow last step, such as a long link, can sit near the end for a while.
- **An end it never sees.** A bar whose command has written nothing for 20 minutes, or whose output file is gone, with no end seen, is taken down with a toast.
- **Short runs are not remembered.** Runs under 5 seconds (a cache hit, nothing to rebuild) are not kept as history.

## Development

```
hooks/register.tsx      the plugin: hooks, estimates, the bar
types/index.d.ts        the shape of a job, as kept in session state
tests/band.test.tsx     tests, run against Claude Code's test kit
.claude-plugin/         manifest, marketplace entry, icon
```

Run the plugin once (`claude --plugin-dir .`) to have Claude Code write its type definitions to `.claude-plugin/types/`, which `tsconfig.json` extends; they are not checked in.

```sh
claude plugin validate .   # checks the manifest and module, and type-checks them
claude plugin test .       # runs the tests
claude --plugin-dir .      # a session with your working copy loaded
```

## License

[MIT](LICENSE)
