# third-party-reviewers

Codex and Gemini reviews inside [Claude Code](https://claude.ai/code), with live status, a cancel that stops the CLI, and structured findings. A review outlives Claude Code and is collected once its conversation is back.

## What it does

- `review_start` starts a review and returns at once (in a `-p` run it waits for the result), and the plugin tells Claude when it ends; `review_results` reads a run; `review_cancel` asks one to stop.
- `review_record`: Claude records what it did with each finding, with its evidence: applied, rejected or unresolved. Each finding also gets a quick textual check of the file, line and symbol it cites.
- The findings pane, from `findings` above the prompt: every review in the conversation, each finding with Claude's judgement. Apply or Reject overrules it, and Ask starts a question about a finding.
- The `/codex` and `/antigravity` skills offer the same modes and use one [review guide](skills/review-guide.md) for mode prompts, evidence standards and finding handling. Each skill supplies its own model, file-access, permission and recovery instructions.
- `review` above the prompt opens one row per reviewer CLI it finds, each offering one round or to convergence. Click a choice, or type its number into an empty prompt; `review` again closes the rows. The [convergence workflow](skills/review-guide.md#convergence) resolves breakage, then reviews simplifications, reviews churn for changes to a codebase others maintain, and verifies final correctness.

## Prerequisites

- Claude Code v2.1.299 or later, with mods on.
- At least one signed-in reviewer: the [Codex CLI](https://github.com/openai/codex) (`codex`) or the [Antigravity CLI](https://antigravity.google/docs/cli/install) (`agy`).

## Installation

In Claude Code, from the `agent-tools` marketplace:

```text
/plugin marketplace add koenvdheide/agent-tools
/plugin install third-party-reviewers@agent-tools
/reload-plugins
```

## Examples

Prompts that work:

- "Ask Codex to red-team the plan in docs/plan.md."
- "Have Gemini check my uncommitted changes for breakage."
- "Get Codex's view on why this test only fails on Windows."
- "Ask Gemini for a strategic review of src/parser: is it structured for the next file format?"
- "Ask Codex to check the dashboard page for redundant text and headers."
- "Review this branch with Codex until convergence."

## What it runs, sends and writes

The plugin is a mod, code that Claude Code runs. It has no server and makes no network request of its own: a review leaves through the reviewer CLI you installed. [PRIVACY.md](PRIVACY.md) covers what is sent, to whom, and what is kept.

### Programs it runs

- A Codex review, in the session's working directory, with the review prompt on standard input: `codex exec --json --output-schema <plugin>/schemas/review.schema.json -s read-only -c model_reasoning_effort=<effort> -c web_search=live -c model_reasoning_summary=concise --ephemeral`, plus `-m <model>` when a review overrides the model and `--skip-git-repo-check` outside a git repository.
- A Gemini review, in the `work` folder of the review's temporary directory, with the review prompt on standard input as one JSON line: `agy --print= --input-format stream-json --output-format stream-json --json-schema <plugin>/schemas/review.schema.json --agent tpr-reviewer --model <model>`.
- Each review through a launcher, so the review keeps running when Claude Code exits. The launcher saves the prompt in the review's temporary directory and starts the reviewer with that file as its input and its output and exit code saved beside it, then records the process id and start time of the wrapper it started. On Windows the launcher is `powershell.exe -NoProfile -NonInteractive -Command <script>`, and the wrapper is `cmd.exe /d /v:on /s /c`, started with `Start-Process`, with the reviewer's path and arguments in `TPR_*` environment variables. Elsewhere `sh -c <script>` runs the reviewer in the background in its own process group, started with `setsid` where it exists and under `set -m` otherwise.
- While a review runs, about once a minute, a check that its wrapper is still running: a `powershell.exe` command that compares `Get-Process`'s start time, or `ps -p <pid> -o lstart=`. To stop a review, the same check also ends the wrapper and the reviewer under it, with `taskkill.exe /PID <pid> /T /F` or `kill -TERM -<pid>`, unless the reviewer has saved its exit code; outside Windows the wrapper outlives that signal and saves the reviewer's exit code.
- Once a review ends, to read its saved output: `sh -c 'cat …'`, or a `powershell.exe` command that copies the two files to its own output.
- While a `review_start` call waits for a review's result, a minute's sleep, run again until the review ends: `sleep 60`, or `powershell.exe … Start-Sleep -Seconds 60`.
- When a session starts, to find the CLIs and pick the newest supported Gemini model: `codex --version` and `agy models`. On Windows it runs `where.exe codex` first, then `--version` on the `codex.exe` it finds, on `PATH` or in npm's Codex installation (that one with the `CODEX_MANAGED_BY_NPM` and `CODEX_MANAGED_PACKAGE_ROOT` variables npm's launcher sets).
- When a session starts, to delete the temporary directories of reviews that need them no longer: `rm -rf -- <dir>`, or on Windows `powershell.exe -NoProfile -NonInteractive -Command "Remove-Item -LiteralPath $env:TPR_DIR -Recurse -Force"` with the directory in `TPR_DIR`.

### What it sends, and where

- The review prompt: the mode, the question, the instructions, any inline text and the paths of the files to review (for Gemini, the files' contents too), inside the plugin's own framing: the material marked as data, review checklists and the JSON format for the answer. The CLI sends it, and any file the reviewer reads, to the provider it is configured for (OpenAI or Google by default). Codex may also search the web.
- A message to Claude, under the plugin's name, when a review ends: the reviewer, mode and run id, with the verdict and finding count or the failure. A message that comes due during one of Claude's turns waits for that turn to end and leaves out any review whose result Claude has read with `review_results` by then, unless the plugin was reloaded during that turn. A message that is refused stays due, and is sent again once the conversation is back; so can one whose `delivered` mark could not be written. In a `-p` run the review's result comes back from `review_start` instead.
- A prompt to Claude as you, only when you choose one of its buttons (by click or key):
  - A choice under `review` asks Claude to use the codex or antigravity skill to review whatever you are working on, either one round or through the review guide's convergence workflow (carrying earlier findings forward and stopping for blockers), and to name the target and question in one line first.
  - Apply, Reject or Withdraw in the findings pane sends a one-line instruction about that finding: make and record the fix, leave it and undo any fix, or go back to Claude's own judgement.
  - Ask puts `About finding <id> (<title>): ` in the prompt box and sends nothing.

### Files it writes

- A temporary directory for each review, `third-party-reviewers/<run id>/` under `TEMP` or `TMPDIR`, or else `third-party-reviewers-<user>/<run id>/` under `/tmp`. The launcher creates it and refuses one that exists. It holds the review prompt (`input`), what the reviewer prints (`stdout`, `stderr`), its exit code (`exit`, written first as `exit.tmp`), the wrapper's process id (`pid`), and the plugin's record of the review (`run.json`: the conversation's id, the review's settings and targets, and its working directory). An empty `stop` records that the review was asked to stop, and an empty `delivered` that the conversation has its result. A Gemini review also gets `work/.agents/agents/tpr-reviewer.md`, the agent definition `agy` loads, which gives the reviewer tools to read and search files, fetch URLs and return its answer, and none that write.
- Each conversation's reviews and decisions, in Claude Code's plugin store.

It writes no other file, and none of your build, settings or instructions files.

### What its hooks change

- It registers four tools, `review_results`, `review_record`, `review_cancel` and, when at least one reviewer is available, `review_start`, and answers their calls itself. Other tool calls pass through untouched. It reads the tool results the conversation keeps, without changing them, to see which of its own answers reported a review's end and so which reviews need no message.
- When the codex or antigravity skill loads while its CLI is missing, it adds the discovery error to the skill's text, so Claude tells you (and offers the other reviewer, if that one is available).
- Above the prompt, it adds `review` (and `findings` once there is a review) beside whatever Claude Code and other plugins draw there, and gives the row back while Claude Code shows a survey in it.
- While a review runs, the status line shows its reviewer, mode and elapsed time. Short notices report a review starting and problems outside a review's result, such as a failed cleanup.
- When a session starts it trims the store, then deletes the directories of reviews whose end the store holds and that are marked `delivered` or were stopped, and of reviews whose directory and the files directly in it have not changed for a week, even one still running. On a resume it restores that conversation's ended reviews from the store, and its running ones from the `run.json` files in the temporary directory. A review keeps running when its conversation ends (`/clear` included), when Claude Code exits and when the plugin reloads, and keeps using the reviewer's quota. Once its conversation is back, after a resume or the session start that follows a reload, the plugin collects the review and sends its message, unless Claude has already read it with `review_results`. `review_cancel` asks a review to stop, and so does interrupting a `review_start` call that waits for its result; the plugin writes `stop` and ends the reviewer at its next check, or for an interrupted call before the call returns. A review whose wrapper's start time could not be read cannot be stopped, since its process id alone could name a later process. A review asked to stop reads `cancelled`, unless the reviewer had already finished it, and then it keeps its result. A review whose wrapper ended without saving an exit code, as when the computer restarts, reads `failed`. A step of collecting a review that fails, such as reading its output, is tried again a minute later; when it fails again the plugin says so. A result the store does not save is collected again from the review's directory once the conversation is back. The directory is looked for under the temporary folder of the session that resumes, so a review started under another `TEMP` is not found.

## Troubleshooting

- No `review` above the prompt: Claude Code draws it only in the terminal and the Desktop app's Code tab, and claude.ai chat and Cowork load no mods. In a terminal, run `/plugin` and check that its `mods active` line names third-party-reviewers. If it doesn't, update Claude Code to v2.1.299 or later and check that `disableAllHooks` or `--safe-mode` isn't stopping mods.
- A reviewer is missing under `review`, or Claude says its CLI is unavailable: run `codex --version` or `agy models` in a terminal, install or sign in until that works, then start a new session. The plugin looks for the CLIs when a session starts.
- A review fails: Claude reports the failure, including the CLI's own error when it printed one, such as a sign-in or usage-limit message. Fix the cause it names, then ask again.

## License

MIT
