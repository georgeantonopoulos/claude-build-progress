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
| **The look** | A line of light, not a row of bars. In the terminal it is one thin line of light drawn with the terminal's own line characters, which join seamlessly: a sheen slides along it towards a white-hot head, over a dim track on your terminal's own background. It turns from warm amber to electric blue as the work nears its end (from about 55% done), and a finished strip is electric blue. In the desktop and mobile apps it is a vector gradient with a blurred glow. With no estimate, a pulse of light glides along the track. Only the lit length carries progress: a cell lights once the work covers all of it, and a half-covered cell at the head draws half a line; the animation stops when nothing draws the strip. Prefer a still bar? Set `style` to `plain`. |
| **The bar** | A percentage, the time so far, the time left, and in parentheses where the estimate came from. `estimating…` while one may still come; the time alone when none can. Past a time estimate the strip stops showing a share and a pulse runs along it instead, saying `past its usual ~40s` (past runs) or `past the guess of ~2m` (the model's guess). `finishing…` when the tool says it is done but is still linking or cleaning up. |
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
    E -- yes --> V["<b>from past runs</b><br/>same program, same folder"]
    E -- no --> G["<b>rough guess</b><br/>one small model call"]
```

**1. From its output.** Claude Code writes each command's output to a file as it runs, and the plugin reads that file every second. It only trusts the formats tools use for their own progress, so `100% of tests passed`, `Coverage: 83% | 120 lines` or a date in running text never move the bar. A count it read stays until the tool prints a newer one, so a long step never sends the bar backwards:

| Tool | What it reads |
|---|---|
| ninja, cmake, yarn, docker buildkit | `[12/340]`, `[ 45%]`, `#7 [builder 3/10]` |
| pytest | the trailing `[ 45%]` |
| cargo, cargo nextest, ctest | `Building [==>] 120/254` (or `Checking`, `Testing`), `(12/340)`, `3/120 Test #3` |
| git | `Receiving objects: 45%` |
| pip, uv, tqdm | `━━━ 0.6/1.2 GB`, `45%\|████` |
| rsync, wget, Homebrew, rclone | their percentage lines and bars |
| webpack, gradle, docker | `45% building`, `<==> 45% EXECUTING`, `Step 4/12` |
| ffmpeg | `time=` against the longest input's `Duration:` |
| Blender | `Sample 12/128` |
| any script | a line that is only `45%` |

**2. From past runs of this exact command in this folder.** The longest of its last three successful runs: by time, steadied by how much output it wrote.

**3. By crates,** for cargo. Crates started, against the crates `cargo tree` says the build compiles (it runs `cargo tree --offline` once, in the project's folder). Test dependencies count for `cargo test`, and `-p name` counts that package alone. When only the project's own crates are being rebuilt, only those count. The bar never moves backwards.

**4. From a variant's past runs.** The same program (and subcommand, for tools like `cargo`, `npm` or `git`) in the same folder. A rebuild into a new output folder still has an estimate.

**5. Rough guess.** When none of the above has answered after 8 seconds, the plugin asks a small model (Haiku), once, how long the command should take. It waits for `cargo tree` first, asks nothing for a hidden bar or where nothing is drawn (`claude -p`), stops the call when the command ends, and gives up after 15 seconds. You can turn it off (see [Settings](#settings)).

Past its estimate a bar shows no percentage and says why: `past its usual ~40s` (past runs), `past the guess of ~2m` (the model's guess) or `more crates than counted` (cargo).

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

## Privacy

- **Stays on your machine:** the commands' output it reads, and its history, kept in Claude Code's store for the plugin: for each command, its text, the program and folder it ran in, and the time and output size of its last three runs. 120 entries in all, the oldest dropped first.
- **Sent anywhere:** only the guess. When `modelGuess` is on and a command has nothing else to estimate from, the command line (passed through Claude Code's credential redaction first) and your OS and CPU type go to Haiku on your own Claude account, once for that command. Turn `modelGuess` off to send nothing.
- **Runs on your machine:** for cargo builds only, and only where a bar is drawn, `cargo tree --offline` in the project's folder, once per build, for at most 20 seconds. Nothing else.
- It never changes or blocks a command; it only adds a few quick lookups before each Bash command starts, and notes when a background agent starts. If any part of the plugin fails, the command runs exactly as it would without it.

## Limits

- **It relies on Claude Code internals.** Reading a foreground command's output relies on where Claude Code stores it, which is not a documented API. If a Claude Code update moves it, bars fall back to past runs and the guess.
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
