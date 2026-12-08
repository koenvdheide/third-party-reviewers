import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Finding, FindingStatus, Reviewer, Run } from '../types'
import { AGY_AGENT_FILE, AGY_AGENT_TEXT, EFFORTS, Lines, NAME, SAFE_ID, TAKEN, agyArgv, agyInput, agyParser, buildPrompt, checkCommand, codexArgv, codexParser, defaultEffort, launchCommand, newestGemini, readCommand, snapshot, verified, waitCommand, wrapperOf } from './cli'
import type { Exe, Outcome, Parser, RawFinding } from './cli'
import { STATUSES, applyOverrule, applyRecord, citationOf, findingOf, outcome, overrulePrompt } from './findings'
import type { RecordResult } from './findings'
import { PANE, paneTree } from './pane'

// Everything that calls the engine lives in this file: the mod loader follows `$` only into
// functions declared here, never across an import. cli.ts holds the pure parts.

type Engine = EngineInterface
type Installed = { codex: Exe | null; gemini: { exe: Exe; model: string } | null; errors: Record<Reviewer, string> }

const T = <N extends string>(name: N) => `mcp__third-party-reviewers__${name}` as const
const BUTTON = 'external-review'
const FINDINGS = 'findings'
const choiceKey = (reviewer: Reviewer, depth: string) => `${BUTTON}|${reviewer}|${depth}`
const CHOICES = (Object.keys(NAME) as Reviewer[]).flatMap(r => [choiceKey(r, 'One round'), choiceKey(r, 'To convergence')])
const ENDED = 'The conversation changed; a review that had started runs on, and its conversation collects it once it is back.'
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/])/
// The CLAUDE_CODE_ENTRYPOINT the desktop app gives its CLI, the second for its third-party-provider build.
const DESKTOP = ['claude-desktop', 'claude-desktop-3p']

const runs = atom({ plugin: 'third-party-reviewers', key: 'runs' } as const, [])
// The finding the pane has open, if any.
const selected = atom({ plugin: 'third-party-reviewers', key: 'selected' } as const, null)
// The reviewers the band offers while its review choices are open; null when closed.
const picker = atom({ plugin: 'third-party-reviewers', key: 'picker' } as const, null)

// Each conversation's ended runs are also kept in the store, since `$.state` does not outlive the
// process; a resumed conversation finds them there. A running review's record is its folder.
type Saved = { savedAt: number; runs: Run[] }
// What a run's folder says about it, in `run.json`, for whoever collects it later.
type Manifest = { sessionId: string; cwd: string; run: Run }
const savedKey = (sessionId: string) => `runs:${sessionId}`
// Half the store's 4 MiB, so the conversation in progress has room to grow.
const STORE_BUDGET = 2 * 1024 * 1024
let saving: Promise<void> = Promise.resolve()
// The generation whose conversation could not be restored: saving its ledger would overwrite the stored one.
let unrestored = -1

let installed: Installed | null = null
const progress = new Map<string, { label: string; startedAt: number }>()
// Each run this module collects, with the generation it collects it for.
const following = new Map<string, number>()
// Runs whose wrapper is checked at the next poll: a stop was just asked for, or just ended it.
const recheck = new Set<string>()
// The main conversation's tool results that report a run's end, by tool_use_id, with the run;
// once the transcript keeps one, the run is owed no message.
const delivering = new Map<string, string>()
// The messages being sent, by generation and run, so a conversation sends each once.
const announcing = new Set<string>()
// Moves on every session end; work captured under an older value is dropped, so a run that
// /clear ended never delivers into the next conversation.
let generation = 0
// The conversation this process was last bound to, and in which generation: its id is known from
// the resume or session start itself, never read from `$.session.id()` mid-resume.
let bound: { sessionId: string; gen: number } | null = null
let ticker: { cancel: () => void } | null = null
// The main conversation's model turn while one runs, and what waits for its end.
let runningTurn: string | null = null
const afterTurn: (() => void)[] = []

// The engine delivers a plugin's message once the session is idle, after the turn in progress, in
// which Claude may read the runs it names. So a message waits for that turn to end and leaves out
// the runs read by then; a module loaded mid-turn never saw the turn start and sends at once.
const turnEnded = () => (runningTurn === null ? Promise.resolve() : new Promise<void>(resolve => afterTurn.push(resolve)))
const releaseTurn = () => {
  runningTurn = null
  afterTurn.splice(0).forEach(resolve => resolve())
}

async function probe($: Engine, exe: Exe, args: string[]): Promise<string> {
  const r = await $.process.run([...exe.argv, ...args], { timeoutMs: 30_000, env: exe.env })
  if (r.exitCode !== 0) throw new Error(`${[...exe.argv, ...args].join(' ')} exited ${r.exitCode}: ${(r.stderr || r.stdout).slice(-2000)}`)
  return r.stdout
}

// npm installs Codex on Windows as script shims only, so a bare `codex` goes through
// cmd.exe, which parses the arguments. Run a codex.exe on PATH directly, or else the binary
// the npm launcher (@openai/codex/bin/codex.js) runs, found where the launcher looks for it
// (the platform package nested or beside @openai/codex, then its vendor folder), with the
// two variables the launcher sets.
async function windowsCodex($: Engine): Promise<Exe | null> {
  const found = await probe($, { argv: ['where.exe'] }, ['codex'])
  const paths = found.split(/\r?\n/).map(p => p.trim().replaceAll('\\', '/')).filter(p => p !== '')
  const native = paths.find(p => p.toLowerCase().endsWith('.exe'))
  if (native !== undefined) return (await probe($, { argv: [native] }, ['--version'])) ? { argv: [native] } : null
  const shim = paths.find(p => p.toLowerCase().endsWith('.cmd'))
  if (shim === undefined) return null
  const prefix = shim.slice(0, shim.lastIndexOf('/'))
  const root = `${prefix}/node_modules/@openai/codex`
  const arm = (await $.env.get('PROCESSOR_ARCHITECTURE')) === 'ARM64'
  const pkg = arm ? 'codex-win32-arm64' : 'codex-win32-x64'
  const bin = `vendor/${arm ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'}/bin/codex.exe`
  for (const candidate of [`${root}/node_modules/@openai/${pkg}/${bin}`, `${prefix}/node_modules/@openai/${pkg}/${bin}`, `${root}/${bin}`]) {
    if (!(await $.fs.exists(candidate))) continue
    const exe: Exe = { argv: [candidate], env: { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: root } }
    return (await probe($, exe, ['--version'])) ? exe : null
  }
  return null
}

async function resolveCodex($: Engine): Promise<Exe | null> {
  if ((await $.env.get('OS')) === 'Windows_NT') return windowsCodex($)
  const bare: Exe = { argv: ['codex'] }
  return (await probe($, bare, ['--version'])) ? bare : null
}

async function resolveGemini($: Engine): Promise<Installed['gemini']> {
  const exe: Exe = { argv: ['agy'] }
  const listing = await probe($, exe, ['models'])
  const model = newestGemini(listing)
  return model === null ? null : { exe, model }
}

async function ensure($: Engine): Promise<Installed> {
  if (installed === null) {
    const [codex, gemini] = await Promise.allSettled([resolveCodex($), resolveGemini($)])
    installed = {
      codex: codex.status === 'fulfilled' ? codex.value : null,
      gemini: gemini.status === 'fulfilled' ? gemini.value : null,
      errors: {
        codex: codex.status === 'rejected' ? String(codex.reason).slice(-2000) : 'No runnable Codex executable was found.',
        gemini: gemini.status === 'rejected' ? String(gemini.reason).slice(-2000) : 'agy models returned no supported Gemini model.',
      },
    }
  }
  return installed
}

function available(i: Installed): Reviewer[] {
  return (Object.keys(NAME) as Reviewer[]).filter(r => i[r] !== null)
}

// The directory goes in through the environment, so no shell parses it: cmd.exe would expand
// `%NAME%` and act on `&` inside a path.
async function removeDir($: Engine, dir: string): Promise<void> {
  const argv = (await isWindows($))
    ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', 'Remove-Item -LiteralPath $env:TPR_DIR -Recurse -Force']
    : ['rm', '-rf', '--', dir]
  await $.process.run(argv, { env: { TPR_DIR: dir } }).catch(() => undefined)
  if (await $.fs.exists(dir).catch(() => false)) $.ui.toast(`Could not delete ${dir}; remove it yourself.`)
}

// Without a temp folder of the user's own, the shared /tmp gets a folder per user: the launcher
// creates it readable by its owner alone.
async function runsRoot($: Engine): Promise<string> {
  const tmp = (await $.env.get('TEMP')) ?? (await $.env.get('TMPDIR'))
  if (tmp !== undefined) return `${tmp.replaceAll('\\', '/')}/third-party-reviewers`
  const user = (await $.env.get('USER')) ?? (await $.env.get('LOGNAME'))
  return user === undefined ? '/tmp/third-party-reviewers' : `/tmp/third-party-reviewers-${user}`
}

const runDirOf = async ($: Engine, id: string) => `${await runsRoot($)}/${id}`
const RUN_ID = /^r-[0-9a-f]{8}$/

// A record that is missing, partly written or not one of ours reads as none.
async function manifestOf($: Engine, dir: string): Promise<Manifest | null> {
  const text = await $.fs.read(`${dir}/run.json`).catch(() => null)
  try {
    const m = text === null ? null : (JSON.parse(text) as Manifest)
    return typeof m?.sessionId === 'string' && typeof m.run?.id === 'string' ? m : null
  } catch {
    return null
  }
}

// The runs of conversation `sessionId` whose folders are in `root`.
async function manifests($: Engine, root: string, sessionId: string): Promise<(Manifest & { dir: string })[]> {
  const found: (Manifest & { dir: string })[] = []
  for (const entry of await $.fs.list(root).catch(() => [])) {
    if (entry.kind !== 'dir' || !RUN_ID.test(entry.name)) continue
    const dir = `${root}/${entry.name}`
    const m = await manifestOf($, dir)
    if (m?.sessionId === sessionId && m.run.id === entry.name) found.push({ ...m, dir })
  }
  return found
}

// A run is owed its message once it has ended, unless it was cancelled or its folder records that
// the conversation has the result. A run whose folder is gone, as an older version's, is owed none.
async function owes($: Engine, run: Run, sessionId: string): Promise<boolean> {
  if (run.status === 'running' || run.status === 'cancelled') return false
  const dir = await folderOf($, run.id, sessionId)
  return dir !== null && !(await $.fs.exists(`${dir}/delivered`))
}

// The folder of conversation `sessionId`'s run, unless it is gone or another conversation's run
// has since drawn its id.
async function folderOf($: Engine, id: string, sessionId: string): Promise<string | null> {
  const dir = await runDirOf($, id)
  if (!(await $.fs.exists(dir).catch(() => false))) return null
  const m = await manifestOf($, dir)
  return m === null || (m.run.id === id && m.sessionId === sessionId) ? dir : null
}

// Best effort: a mark that is not written leaves the run owed, and a resume sends its message again.
async function markDelivered($: Engine, id: string, sessionId: string): Promise<void> {
  const dir = await folderOf($, id, sessionId)
  if (dir !== null) await $.fs.write(`${dir}/delivered`, '').catch(() => undefined)
}

// Every ledger change saved to the store goes through here; restore, a start and the session-end
// wipe write `$.state` only. Changes queue, each stored with the ledger it wrote, so the store holds
// them in order; a dispatch's own reads would see only its moment. One made after the conversation
// changed is dropped, so it never lands in, or under the key of, another conversation. `gen` is the
// generation the caller's work began in. A change the store refused stays in `$.state` for this
// process; a resume finds the ledger as last stored, and collects a run it lacks from its folder.
async function change($: Engine, fn: (list: Run[]) => Run[], gen = generation): Promise<void> {
  const turn = saving.then(async () => {
    const id = await $.session.id()
    let list = null as Run[] | null
    await update($, runs, current => (gen === generation ? (list = fn(current)) : current))
    if (list === null || gen !== generation || unrestored === gen) return
    try {
      await $.store.set(savedKey(id), { savedAt: await $.clock.now(), runs: (list as Run[]).filter(r => r.status !== 'running') })
    } catch (err) {
      $.ui.toast(`Could not save the reviews for resuming this conversation: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  saving = turn.then(() => undefined, () => undefined)
  return turn
}

async function restore($: Engine, sessionId: string): Promise<void> {
  const gen = generation
  try {
    // A write still in flight may be this conversation's latest.
    await saving
    const saved = (await $.store.get(savedKey(sessionId))) as Saved | undefined
    await update($, runs, current => (gen === generation ? saved?.runs ?? [] : current))
  } catch (err) {
    if (gen === generation) unrestored = gen
    $.ui.toast(`Could not restore this conversation's reviews, so none are saved until it is resumed again: ${err instanceof Error ? err.message : String(err)}`)
  }
  // Its running reviews are in their folders, whatever the store holds.
  if (gen === generation) {
    bound = { sessionId, gen }
    detach(reattach($, sessionId, gen))
  }
}

const SWEEP_AFTER_MS = 7 * 24 * 60 * 60 * 1000

const savedRuns = async ($: Engine, key: string) => ((await $.store.get(key)) as Saved | undefined) ?? null

// Drops the least recently saved conversations past the budget; the current one stays.
async function prune($: Engine): Promise<void> {
  const current = savedKey(await $.session.id())
  const keys = await $.store.keys()
  // Per-run finding counts, which earlier versions kept.
  for (const key of keys.filter(k => k.startsWith('count:'))) await $.store.delete(key)
  const others = await Promise.all(keys.filter(k => k.startsWith('runs:') && k !== current).map(async key => ({ key, saved: await savedRuns($, key) })))
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value ?? null)).length
  let size = bytes(await $.store.get(current))
  for (const { key, saved } of others.flatMap(o => (o.saved === null ? [] : [{ key: o.key, saved: o.saved }])).sort((a, b) => b.saved.savedAt - a.saved.savedAt)) {
    size += bytes(saved)
    if (size > STORE_BUDGET) await $.store.delete(key)
  }
}

// Whether a run folder is done with: its end stored, and its message settled, which a cancelled
// run is owed none of. A store that cannot be read proves nothing.
async function settled($: Engine, dir: string, id: string): Promise<boolean> {
  const m = await manifestOf($, dir)
  const saved = m === null ? null : await savedRuns($, savedKey(m.sessionId)).catch(() => null)
  const end = saved?.runs.find(r => r.id === id && r.status !== 'running')
  return end !== undefined && (end.status === 'cancelled' || (await $.fs.exists(`${dir}/delivered`)))
}

// Removes the run folders no review needs: one that is settled, and one in which nothing has
// changed for a week, even one whose reviewer still runs.
async function sweep($: Engine): Promise<void> {
  const root = await runsRoot($)
  if (!(await $.fs.exists(root))) return
  const now = await $.clock.now()
  for (const entry of await $.fs.list(root)) {
    if (entry.kind !== 'dir' || !RUN_ID.test(entry.name)) continue
    const dir = `${root}/${entry.name}`
    try {
      if (!(await settled($, dir, entry.name))) {
        const paths = [dir, ...(await $.fs.list(dir)).map(f => `${dir}/${f.name}`)]
        const changed = Math.max(...(await Promise.all(paths.map(path => $.fs.stat(path)))).map(t => t.mtimeMs))
        if (now - changed < SWEEP_AFTER_MS) continue
      }
      await removeDir($, dir)
    } catch {
      // gone already, or unreadable; the next session start looks again
    }
  }
}

function mmss(ms: number): string {
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

function tick($: Engine): void {
  if (ticker !== null) return
  ticker = $.clock.every(1000, () => {
    void $.clock.now().then(now => {
      if (progress.size === 0) {
        $.ui.status(undefined)
        ticker?.cancel()
        ticker = null
        return
      }
      $.ui.status([...progress.values()].map(p => `${p.label} · ${mmss(now - p.startedAt)}`).join('  |  '))
    })
  })
}

type StartRequest = {
  reviewer: Reviewer
  mode: string
  question: string
  instructions: string
  text: string | null
  files: string[]
  effort: string
  model: string | null
  exe: Exe
}

type Started = { run: Run; collected: Promise<void>; stuck: Promise<string> }

// Launches the reviewer. Resolves with the run as started, its collection, and the
// first fault that keeps the collection from making progress; a run that could not be launched is
// returned failed.
async function startRun($: Engine, req: StartRequest, gen: number, signal?: AbortSignal): Promise<Started | { deny: string }> {
  const startedAt = await $.clock.now()
  const session = await $.session.cwd()
  const sessionId = await $.session.id()
  const root = await runsRoot($)
  for (;;) {
    // Random, so an id is unlikely to come back after /clear or a resume; redrawn while this
    // conversation has it, or another run's folder does.
    const id = `r-${crypto.randomUUID().slice(0, 8)}`
    if ((await read($, runs)).some(r => r.id === id) || following.has(id)) continue
    // Claimed before the folder exists, so a reattach that finds the folder leaves the run to this start.
    following.set(id, gen)
    const dir = `${root}/${id}`
    const cwd = req.reviewer === 'gemini' ? `${dir}/work` : session
    const run: Run = {
      id, reviewer: req.reviewer, mode: req.mode, model: req.model, effort: req.effort, targets: req.files,
      startedAt, endedAt: null, status: 'running', response: null, verdict: null, findings: [], deniedSteps: [], failure: null,
    }
    const launched = await launch($, req, dir, cwd, gen)
    if (launched !== 'launched') following.delete(id)
    if (launched === 'taken') continue
    if (launched === 'ended') return { deny: ENDED }
    if (launched !== 'launched') {
      // The folder holds the reviewed material, and no reviewer writes to it.
      await removeDir($, dir)
      const ended: Run = { ...run, status: 'failed', endedAt: await $.clock.now(), failure: launched.failure }
      await change($, list => [...list, ended], gen)
      if (gen !== generation) return { deny: ENDED }
      return { run: ended, collected: Promise.resolve(), stuck: new Promise<string>(() => undefined) }
    }
    // Written once the pid is, so whoever finds it can check the reviewer.
    await $.fs.write(`${dir}/run.json`, JSON.stringify({ sessionId, cwd, run } satisfies Manifest)).catch((err: unknown) =>
      $.ui.toast(`Could not record ${id} in its folder, so a resumed conversation cannot collect it: ${err instanceof Error ? err.message : String(err)}`),
    )
    const shown = await update($, runs, list => (gen === generation && !list.some(r => r.id === id) ? [...list, run] : list)).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    )
    if (gen !== generation || shown !== null) {
      if (following.get(id) === gen) following.delete(id)
      // A resume of this conversation while the launcher ran looked for the run before its record was written.
      if (bound?.gen === generation && bound.sessionId === sessionId) detach(reattach($, sessionId, generation))
      if (gen !== generation) return { deny: ENDED }
      return { deny: `${id} started, but this conversation could not list it (${shown}); it is collected once the conversation is resumed.` }
    }
    const target = req.files.length > 0 ? req.files.map(f => f.split(/[\\/]/).pop()).join(', ') : 'inline text'
    $.ui.toast(`${labelOf(run)} started on ${target}`)
    let reportStuck: (fault: string) => void = () => undefined
    const stuck = new Promise<string>(resolve => (reportStuck = resolve))
    const collected = collect($, run, dir, cwd, gen, { signal, stuck: reportStuck })
    return { run, collected, stuck }
  }
}

type Launched = 'launched' | 'taken' | 'ended' | { failure: string }

// Starts the run's wrapper in a folder the launcher creates: `taken` when another run has the
// folder, `ended` when the conversation ended before it started.
async function launch($: Engine, req: StartRequest, dir: string, cwd: string, gen: number): Promise<Launched> {
  try {
    const isRepo = (await $.session.repo()) !== null
    const schema = `${$.plugin.root}/schemas/review.schema.json`
    const prompt = buildPrompt({
      mode: req.mode, question: req.question, instructions: req.instructions, text: req.text,
      files: req.reviewer === 'gemini' ? [] : req.files,
      nonce: Math.random().toString(36).slice(2, 10),
    })
    const gemini = req.reviewer === 'gemini'
    const argv = gemini ? agyArgv(req.exe, { model: req.model ?? '', schema }) : codexArgv(req.exe, { model: req.model, effort: req.effort, isRepo, schema })
    const windows = await isWindows($)
    if (gen !== generation) return 'ended'
    const command = launchCommand(windows, argv, dir, cwd, gemini ? { file: AGY_AGENT_FILE, text: AGY_AGENT_TEXT } : undefined)
    const r = await $.process.run(command.argv, { env: { ...req.exe.env, ...command.env }, stdin: gemini ? agyInput(prompt) : prompt })
    if (r.exitCode === TAKEN) return 'taken'
    if (r.exitCode !== 0) throw new Error(`the reviewer could not be started: ${(r.stderr || r.stdout).trim().slice(-2000)}`)
    return 'launched'
  } catch (err) {
    return { failure: `The review failed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

// Waits for the collection, the first fault that holds it up, or the call's interruption, and
// resolves to the fault, if any. Each wait runs a command, since a hook's budget counts its own
// `$.clock` waits but not a command it has running; without one, the budget would run out under a
// long review, so a wait that fails is a fault.
async function waitFor($: Engine, started: Started, signal: AbortSignal): Promise<string | null> {
  let done = false
  const outcome = Promise.race([started.collected.then(() => null, () => null), started.stuck])
  void outcome.then(() => (done = true))
  const interrupted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
  const wait = waitCommand(await isWindows($))
  while (!done && !signal.aborted) {
    const waited = $.process.run(wait.argv, { env: wait.env, timeoutMs: 120_000 }).then(
      r => (r.exitCode === 0 ? null : `the wait command exited ${r.exitCode}`),
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    )
    const fault = await Promise.race([outcome.then(() => null), interrupted.then(() => null), waited])
    if (fault !== null && !done) return `could not wait for it: ${fault}`
  }
  return done ? outcome : null
}

const labelOf = (r: Run) => `${NAME[r.reviewer]} · ${r.mode}`
const isWindows = async ($: Engine) => (await $.env.get('OS')) === 'Windows_NT'

async function toFindings($: Engine, runId: string, raw: RawFinding[], root: string): Promise<Finding[]> {
  return Promise.all(
    raw.map(async (f, i) => {
      const path = f.file === null ? null : ABSOLUTE.test(f.file) ? f.file : `${root}/${f.file}`
      let text: string | null | undefined = null
      if (path !== null) {
        text = await $.fs.read(path).then(
          t => (typeof t === 'string' ? t : undefined),
          // exists rejects a network location; that citation goes unchecked
          async () => ((await $.fs.exists(path).catch(() => true)) ? undefined : null),
        )
      }
      // The resolved path, so the finding still names its file once the session is gone.
      return { id: `${runId}.${i + 1}`, ...f, file: path, citation: citationOf(f, text), status: 'unresolved' as const, evidence: null, overrule: null }
    }),
  )
}

type Seen = 'none' | 'alive' | 'gone' | 'stopped'

// Checks the run's wrapper: `none` while the launcher has recorded no pid. With `kill`, a live
// wrapper is ended. A pid file or check that cannot be read rejects, so the caller tries again.
async function look($: Engine, dir: string, kill: boolean): Promise<Seen> {
  if (!(await $.fs.exists(`${dir}/pid`))) return 'none'
  const wrapper = wrapperOf(await $.fs.read(`${dir}/pid`))
  if (wrapper === null) throw new Error(`${dir}/pid holds no pid yet`)
  const check = checkCommand(await isWindows($), wrapper, dir, kill)
  const r = await $.process.run(check.argv, { env: check.env })
  const seen = r.stdout.trim()
  if (r.exitCode !== 0 || !['alive', 'gone', 'stopped'].includes(seen)) {
    throw new Error(`could not check the reviewer process: ${(r.stderr || r.stdout).trim().slice(-2000)}`)
  }
  return seen as Seen
}

// Marks the run stopped and ends its wrapper.
async function halt($: Engine, id: string): Promise<void> {
  const dir = await runDirOf($, id)
  await $.fs.write(`${dir}/stop`, '')
  await look($, dir, true)
}

const POLL_MS = 1000
// How often a running review's wrapper is checked, for a wrapper that died without recording an
// end, and how long a failed step waits before it is tried again.
const CHECK_MS = 60_000
const NOT_LAUNCHED = 'This review has no record of its reviewer process: an older version of the plugin ran it.'
const LOST = 'The reviewer process ended without recording how, as a restart of the computer does, so its result is lost.'

// Waits for the run's wrapper to record the reviewer's exit or to end, reads how the run ended from
// its folder and saves it; the folder stays for the session-start sweep, so a collection that did
// not finish can be repeated, by any process, to the same end. The caller has claimed the run in
// `following` for `gen`. Once the conversation `gen` began in has ended it returns, touching
// neither the row nor the folder: the review runs on, and its conversation collects it once it is
// back. A step that fails is tried again; a fault that lasts past one retry is reported once, and
// `stuck` hears of it.
async function collect($: Engine, run: Run, dir: string, cwd: string, gen: number, opts: { signal?: AbortSignal; stuck?: (fault: string) => void } = {}): Promise<void> {
  const { id } = run
  const owned = () => gen === generation && following.get(id) === gen
  progress.set(id, { label: labelOf(run), startedAt: run.startedAt })
  tick($)
  // A call that waits for the result and is interrupted stops the run; the stop is tried until it lands.
  let stopAsked = false
  const abort = () => {
    if (!owned()) return
    stopAsked = true
    recheck.add(id)
  }
  if (opts.signal?.aborted) abort()
  opts.signal?.addEventListener('abort', abort)
  let checkedAt = -Infinity
  let seen: Seen = 'none'

  // One look at the run: how it ended, once its exit is recorded or its wrapper is gone; null while it runs.
  const poll = async (): Promise<Partial<Run> | null> => {
    if (stopAsked) {
      await $.fs.write(`${dir}/stop`, '')
      stopAsked = false
    }
    let exited = await $.fs.exists(`${dir}/exit`)
    if (!exited) {
      const now = await $.clock.now()
      if (now - checkedAt < CHECK_MS && !recheck.has(id)) return null
      seen = await look($, dir, await $.fs.exists(`${dir}/stop`))
      checkedAt = now
      // A wrapper just ended is looked at again at the next poll, to see it gone.
      if (seen === 'stopped') recheck.add(id)
      else recheck.delete(id)
      if (seen === 'alive' || seen === 'stopped') return null
      // The wrapper records the exit just before it ends.
      exited = await $.fs.exists(`${dir}/exit`)
    }
    const stopped = await $.fs.exists(`${dir}/stop`)
    const outcome: Outcome = exited
      ? await readOutcome($, run, dir)
      : { review: null, deniedSteps: [], failure: seen === 'gone' ? LOST : NOT_LAUNCHED }
    const findings = outcome.review ? await toFindings($, id, outcome.review.findings, cwd) : []
    // The exit's own time, since a resume can collect the run long after it ended.
    const endedAt = exited ? await $.fs.stat(`${dir}/exit`).then(t => t.mtimeMs, () => $.clock.now()) : await $.clock.now()
    // A review the reviewer finished stands, whatever stop raced it. One asked to stop is otherwise
    // cancelled, keeping what the reviewer reported if it recorded an end.
    const status = outcome.review ? 'complete' : stopped ? 'cancelled' : 'failed'
    return {
      status, endedAt, response: outcome.review?.response ?? null, verdict: outcome.review?.verdict ?? null,
      findings, deniedSteps: outcome.deniedSteps, stderr: outcome.stderr, failure: status === 'cancelled' && !exited ? null : outcome.failure,
    }
  }

  try {
    let failing = false
    let reported = false
    for (;;) {
      if (!owned()) return
      let wait = POLL_MS
      try {
        const end = await poll()
        if (end !== null) {
          // A store that refuses leaves the end out of the stored ledger, and a resume collects the run again.
          await change($, list => list.map(r => (r.id === id && r.status === 'running' ? { ...r, ...end } : r)), gen)
          return
        }
        failing = false
      } catch (err) {
        if (!owned()) return
        if (failing && !reported) {
          const fault = err instanceof Error ? err.message : String(err)
          $.ui.toast(`${labelOf(run)} ${id} cannot be collected yet (${fault}); the plugin keeps trying.`)
          opts.stuck?.(fault)
          reported = true
        }
        failing = true
        wait = CHECK_MS
      }
      await $.clock.sleep(wait)
    }
  } finally {
    opts.signal?.removeEventListener('abort', abort)
    if (following.get(id) === gen) {
      following.delete(id)
      progress.delete(id)
    }
  }
}

// Parses what the reviewer wrote, with the exit code its wrapper recorded. Rejects when the output
// cannot be read, so the collector tries again.
async function readOutcome($: Engine, run: Run, dir: string): Promise<Outcome> {
  const parser: Parser = run.reviewer === 'gemini' ? agyParser() : codexParser()
  const lines = new Lines()
  const note = (line: string) => {
    try {
      parser.line(JSON.parse(line))
    } catch {
      // not a JSON event
    }
  }
  const marker = await $.fs.read(`${dir}/exit`)
  const read = readCommand(await isWindows($), dir)
  const stream = $.process.spawn({ argv: read.argv, env: read.env })
  for await (const chunk of stream) {
    if (chunk.stream === 'stdout') lines.push(chunk.text).forEach(note)
    else parser.stderr(chunk.text)
  }
  lines.flush().forEach(note)
  const { code } = await stream.result
  if (code !== 0) throw new Error(`could not read the reviewer's output (exit ${code})`)
  return parser.finish(/^-?\d+\s*$/.test(marker) ? Number(marker.trim()) : null)
}

// review_cancel's stop: the run's folder records the request, and its collector ends the reviewer.
async function cancelRun($: Engine, id: string): Promise<{ result: string } | { deny: string }> {
  const gen = generation
  const running = async () => (await read($, runs)).find(r => r.id === id)?.status === 'running'
  if (following.get(id) !== gen || !(await running())) return { deny: `${id} is not running.` }
  const dir = await runDirOf($, id)
  // A reviewer that has recorded its exit has ended, and its result stands.
  if (await $.fs.exists(`${dir}/exit`)) return { deny: `${id} has already finished; its result stands.` }
  const wrapper = wrapperOf(await $.fs.read(`${dir}/pid`).catch(() => ''))
  if (wrapper !== null && !verified(wrapper)) return { deny: `${id} cannot be stopped: its reviewer process cannot be told from one that later reuses its pid. It runs to its end.` }
  const failed = await $.fs.write(`${dir}/stop`, '').then(() => null, (err: unknown) => (err instanceof Error ? err.message : String(err)))
  if (gen !== generation) return { deny: ENDED }
  if (failed !== null) return { deny: `Could not stop ${id}: ${failed}` }
  if (!(await running())) return { result: `${id} had already ended; its result stands.` }
  recheck.add(id)
  return { result: `Asked ${id} to stop; its result says how it ended.` }
}

// A run as review_start and review_results return it.
async function asResult($: Engine, run: Run): Promise<{ result: string }> {
  const extra = run.status === 'running'
    ? { elapsedMs: (await $.clock.now()) - run.startedAt }
    : run.endedAt === null ? {} : { durationMs: run.endedAt - run.startedAt }
  return { result: JSON.stringify({ ...run, ...extra }, null, 2) }
}

// Notes a main-conversation tool result that reports a run's end, for `session.append` to settle
// the run's message by; a subagent's result stays in its own loop.
function reportsEnd(e: { tool_use_id?: string; agentId?: string }, run: Run): void {
  if (run.status !== 'running' && run.status !== 'cancelled' && e.agentId === undefined && e.tool_use_id !== undefined) delivering.set(e.tool_use_id, run.id)
}

// The plugin's message to the conversation that started a review, once the review ends; a run
// that was cancelled or that Claude has read gets none. One whose conversation ended first, or
// whose message was not accepted, stays owed, and gets it once that conversation is back.
async function announce($: Engine, id: string, gen: number): Promise<void> {
  await turnEnded()
  const key = `${gen} ${id}`
  if (gen !== generation || announcing.has(key)) return
  announcing.add(key)
  try {
    // Taken first: the conversation can change while the message is being sent.
    const sessionId = await $.session.id()
    const run = (await read($, runs)).find(r => r.id === id)
    if (run === undefined || !(await owes($, run, sessionId)) || gen !== generation) return
    const name = `${NAME[run.reviewer]} ${run.mode} review ${run.id}`
    const n = run.findings.length
    const end = run.status === 'complete'
      ? `finished: ${JSON.stringify(run.verdict)}, ${n} ${n === 1 ? 'finding' : 'findings'}`
      : `failed: ${(run.failure ?? '').split(/\r?\n/)[0]}`
    const sent = await $.prompt.submit({ text: `${name} ${end}. Read it with review_results ${run.id}.` }).catch(() => null)
    if (sent === null || sent.drop !== undefined) {
      $.ui.toast(`${name} has ended; ask Claude to read it with review_results ${run.id}.`)
      return
    }
    await markDelivered($, id, sessionId)
  } finally {
    announcing.delete(key)
  }
}

// For work nothing awaits. What rejects it is the module unloading under it, and the next module
// collects the reviews it left.
const detach = (work: Promise<unknown>) => void work.catch(() => undefined)

const BIND_POLL_MS = 250

// Collects every running review of conversation `sessionId` that no one collects for `gen`: one
// its process left behind when it ended, or a reload stopped collecting. Where a prompt submitted
// during an in-process /resume lands is unspecified, and until the resume hook has returned
// `$.session.id()` still names the conversation left, under whose key a save would land, so it
// waits for the id first, for as long as the conversation lasts.
async function reattach($: Engine, sessionId: string, gen: number): Promise<void> {
  while ((await $.session.id()) !== sessionId) {
    if (gen !== generation) return
    await $.clock.sleep(BIND_POLL_MS)
  }
  const isBackground = await returnsAtOnce($)
  const root = await runsRoot($)
  const found = await manifests($, root, sessionId)
  await update($, runs, list => (gen === generation ? [...list, ...found.filter(m => !list.some(r => r.id === m.run.id)).map(m => m.run)] : list))
  for (const r of await read($, runs)) {
    if (gen !== generation) return
    if (r.status !== 'running') {
      if (isBackground) detach(announce($, r.id, gen))
      continue
    }
    if (following.get(r.id) === gen) continue
    following.set(r.id, gen)
    const m = found.find(f => f.run.id === r.id)
    const collected = collect($, r, m?.dir ?? `${root}/${r.id}`, m?.cwd ?? (await $.session.cwd()), gen)
    detach(isBackground ? collected.then(() => announce($, r.id, gen)) : collected)
  }
}

async function endSession($: Engine): Promise<void> {
  generation += 1
  progress.clear()
  recheck.clear()
  delivering.clear()
  ticker?.cancel()
  ticker = null
  // A turn the ending conversation left running would hold the next conversation's messages.
  releaseTurn()
  $.ui.status(undefined)
  await update($, runs, () => [])
  await update($, selected, () => null)
  await update($, picker, () => null)
}

// Where nothing draws (a -p run, an SDK host) the session may end with the run, so review_start
// waits for it and no message is sent; elsewhere it returns the run at once and the plugin
// announces its end. The desktop app draws only while its session has focus, yet the session
// outlives the run, so its entrypoint counts. A claude -p started under it inherits that
// entrypoint; the markers Claude Code sets on its shells, hooks and MCP servers tell such a child
// apart, but one started by a mod's process or an LSP server carries none, so its review's result
// reaches no one unless that session is resumed.
async function returnsAtOnce($: Engine): Promise<boolean> {
  const isDesktop = DESKTOP.includes((await $.env.get('CLAUDE_CODE_ENTRYPOINT')) ?? '')
  const isChild = Boolean((await $.env.get('CLAUDE_CODE_CHILD_SESSION')) || (await $.env.get('CLAUDECODE')))
  return (await $.session.surfaces()).length > 0 || (isDesktop && !isChild)
}

async function registerTools($: Engine, i: Installed): Promise<void> {
  const reviewers = available(i)
  // Without a reviewer no review starts, but one a resume collects can still be read, recorded or stopped.
  if (reviewers.length > 0) await $.tool.register({
    name: 'review_start',
    description: `Start an independent review by ${reviewers.map(r => NAME[r]).join(' or ')}. Returns the run at once while the reviewer works; when it ends, the plugin sends a message naming the run, none if you have already read its result with review_results: read the result then with review_results, without polling. A review outlives the conversation's process and plugin reloads: once the conversation is back, the plugin collects it and sends that message, by the same rule. Where nothing draws, as in a -p run, the call waits and returns the result; a desktop app session gets the run at once. Read the codex or antigravity skill and its required skills/review-guide.md for mode instructions and handling findings; the provider skill supplies execution and recovery rules.`,
    inputSchema: {
      type: 'object',
      required: ['reviewer', 'mode', 'question', 'instructions', 'artifact'],
      properties: {
        reviewer: { type: 'string', enum: reviewers },
        mode: { type: 'string' },
        question: { type: 'string' },
        instructions: { type: 'string', description: 'the mode instructions from skills/review-guide.md, plus task context' },
        artifact: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'inline material, fenced as data' },
            files: { type: 'array', items: { type: 'string' }, description: 'absolute paths; Codex reads them, Gemini gets their contents in its prompt' },
          },
        },
        effort: { type: 'string', description: `defaults by mode; codex: ${EFFORTS.codex.join(', ')}; gemini: ${EFFORTS.gemini.join(', ')}` },
        model: { type: 'string', description: 'override; for gemini a base id without an effort suffix' },
      },
    },
  })
  await $.tool.register({ name: 'review_results', description: 'A review run: its status while running, or its full result.', inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } } })
  await $.tool.register({
    name: 'review_record',
    description: 'Record what you did with one finding, with the evidence: applied (fixed and re-checked), rejected (the evidence contradicts it), or unresolved (open, or a question for the user). rejected also covers a finding the user decided against. The user may overrule you from the findings pane; a record that contradicts their overrule is refused.',
    inputSchema: { type: 'object', required: ['findingId', 'status', 'evidence'], properties: { findingId: { type: 'string' }, status: { type: 'string', enum: [...STATUSES] }, evidence: { type: 'string' } } },
  })
  await $.tool.register({ name: 'review_cancel', description: 'Stop a running review.', inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } } })
}

function instruction(reviewer: Reviewer, depth: string): string {
  const skill = reviewer === 'codex' ? 'the third-party-reviewers:codex skill' : 'the third-party-reviewers:antigravity skill'
  // Deliberately not diff-bound: the target is whatever is salient in the session,
  // which may be a spec, a plan, a file or a decision rather than a diff.
  const target = 'whatever we are working on'
  // Naming it first lets the user stop a review of the wrong thing.
  const confirm = 'First name the target and the question in one line; if more than one thing could be meant, ask me which before starting.'
  return depth === 'To convergence'
    ? `Use ${skill} to review ${target}, following the shared review guide through convergence and its finishing checks; carry prior findings forward and stop to report any blocker needing my input or evidence you cannot reach. ${confirm}`
    : `Use ${skill} to review ${target}, one round. ${confirm}`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const gen = generation
    const started = await next(e)
    installed = null
    // After a reload, the reviews the replaced module collected.
    const sessionId = await $.session.id()
    if (gen === generation) bound = { sessionId, gen }
    detach(reattach($, sessionId, gen))
    await registerTools($, await ensure($))
    await prune($).catch(() => undefined)
    detach(sweep($))
    return started
  })

  // Raised for `--resume` and `--continue` (ahead of `session.start`) and for an in-process
  // /resume, once the left conversation's `session.end` has returned; no `session.start` follows.
  on('classic.SessionStart', async ($, e, next) => {
    if (e.source === 'resume') await restore($, e.session_id)
    return next(e)
  })

  // The reviews run on; their conversation collects them once it is back.
  on('session.end', async ($, e, next) => {
    await endSession($)
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    runningTurn = e.turnId
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.turnId === runningTurn) releaseTurn()
    return next(e)
  })

  on('skill.prompt', async ($, e, next) => {
    // `skill.prompt` carries the plugin-qualified name.
    const reviewer: Reviewer | null = e.skill === 'third-party-reviewers:codex' ? 'codex' : e.skill === 'third-party-reviewers:antigravity' ? 'gemini' : null
    if (reviewer === null) return next(e)
    const i = await ensure($)
    if (available(i).includes(reviewer)) return next(e)
    const other = available(i).find(r => r !== reviewer)
    const cli = reviewer === 'codex' ? 'Codex CLI (`codex`)' : 'Antigravity CLI (`agy`)'
    return { text: `The ${cli} is unavailable: ${i.errors[reviewer]}\nTell the user${other ? `, and offer a review by ${NAME[other]} instead` : ''}. After correcting discovery, start a new session to check availability again.\n\n${e.text}` }
  })

  on('tool.call', { tool: T('review_start') }, async ($, e, next) => {
    const gen = generation
    const input = e as unknown as { reviewer: Reviewer; mode: string; question: string; instructions: string; artifact?: { text?: string; files?: string[] }; effort?: string; model?: string }
    const i = await ensure($)
    if (gen !== generation) return { deny: ENDED }
    const exe = input.reviewer === 'codex' ? i.codex : input.reviewer === 'gemini' ? i.gemini?.exe : null
    if (!exe) return { deny: `${NAME[input.reviewer] ?? input.reviewer} is unavailable: ${i.errors[input.reviewer] ?? 'Unknown reviewer.'} Available: ${available(i).map(r => NAME[r]).join(', ') || 'none'}.` }
    const effort = input.effort ?? defaultEffort(input.reviewer, input.mode)
    if (!EFFORTS[input.reviewer].includes(effort)) return { deny: `Effort ${effort} is not allowed for ${NAME[input.reviewer]}; use one of ${EFFORTS[input.reviewer].join(', ')}.` }
    if (input.model !== undefined && !SAFE_ID.test(input.model)) return { deny: `The model id ${JSON.stringify(input.model)} has characters a model id never has.` }
    const model = input.reviewer === 'codex' ? (input.model ?? null) : `${input.model ?? i.gemini?.model}-${effort}`
    const files = input.artifact?.files ?? []
    const texts = input.artifact?.text === undefined ? [] : [input.artifact.text]
    for (const file of files) {
      if (!ABSOLUTE.test(file)) return { deny: `${file} is not an absolute path; artifact.files takes absolute paths.` }
      if (input.reviewer === 'codex') {
        if (!(await $.fs.exists(file))) return { deny: `Cannot find ${file}.` }
        continue
      }
      // Gemini gets the contents in its prompt, so reviewing them needs none of the user's
      // Antigravity permissions.
      const content = await $.fs.read(file).catch((err: unknown) => new Error(err instanceof Error ? err.message : String(err)))
      if (content instanceof Error) return { deny: `Cannot read ${file}: ${content.message}` }
      if (/[\0\uFFFD]/.test(content)) return { deny: `${file} contains NUL or U+FFFD characters, as a file that is not UTF-8 text reads, so it cannot go into Gemini's prompt.` }
      texts.push(snapshot(file, content))
    }
    // A call that returns at once leaves the review to its collector; one that waits stops it when interrupted.
    const isBackground = await returnsAtOnce($)
    const started = await startRun($, {
      reviewer: input.reviewer, mode: input.mode, question: input.question, instructions: input.instructions,
      text: texts.length > 0 ? texts.join('\n\n') : null, files, effort, model, exe,
    }, gen, isBackground ? undefined : next.signal)
    if ('deny' in started) return started
    const { id } = started.run
    const fault = isBackground ? null : await waitFor($, started, next.signal)
    const run = (await read($, runs)).find(r => r.id === id) ?? started.run
    const result = await asResult($, run)
    // Stopped before the call returns, since a host that ends with the call leaves no next poll.
    if (!isBackground && next.signal.aborted && run.status === 'running' && gen === generation) await halt($, id).catch(() => undefined)
    if (gen !== generation) return { deny: ENDED }
    if (run.status === 'running' && fault !== null) return { deny: `${id} cannot be collected yet: ${fault}. The plugin keeps trying; read it later with review_results ${id}.` }
    if (run.status !== 'running') reportsEnd(e, run)
    // Started last: a message sent while this call still held the turn would be refused.
    if (isBackground) detach(started.collected.then(() => announce($, id, gen)))
    return result
  })

  on('tool.call', { tool: T('review_results') }, async ($, e) => {
    const { runId } = e as unknown as { runId: string }
    const run = (await read($, runs)).find(r => r.id === runId)
    if (!run) return { deny: `There is no run ${runId} in this conversation.` }
    reportsEnd(e, run)
    return asResult($, run)
  })

  // Once the transcript keeps a tool result that reports a run's end, the run is owed no message;
  // an interrupted call's result never gets there.
  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    const sessionId = await $.session.id()
    const kept = await next(e)
    if (kept.deny !== undefined || e.agentId !== undefined) return kept
    for (const block of kept.message.content) {
      const id = block.type === 'tool_result' ? delivering.get(String(block.tool_use_id)) : undefined
      if (id === undefined) continue
      delivering.delete(String(block.tool_use_id))
      // Before the turn ends, so the message that would follow it finds the mark.
      await markDelivered($, id, sessionId)
    }
    return kept
  })

  on('tool.call', { tool: T('review_record') }, async ($, e) => {
    const input = e as unknown as { findingId: string; status: FindingStatus; evidence: string }
    if (!STATUSES.includes(input.status)) return { deny: `Status must be one of ${STATUSES.join(', ')}.` }
    let recorded = { ok: false, reason: 'not recorded' } as RecordResult
    await change($, list => {
      const r = applyRecord(list, input.findingId, input.status, input.evidence)
      recorded = r.result
      return r.next
    })
    return recorded.ok ? { result: `Recorded ${input.findingId} as ${input.status}.` } : { deny: recorded.reason }
  })

  on('tool.call', { tool: T('review_cancel') }, async ($, e) => {
    const { runId } = e as unknown as { runId: string }
    return cancelRun($, runId)
  })

  /**
   * The flow lives in a `ui.press` hook rather than in the Button's `onPress`, because
   * `onPress` is declared `(e) => void`: the engine does not await it, so an async chain
   * started there runs unawaited past the point the engine considers the press finished.
   * A hook is `($, e, next)` and is awaited, so `$.prompt.submit` is safe.
   * A press raises `ui.press` with `onPress` as its bottom, so a hook that answers for
   * itself (returning without `next`) keeps the stub from running.
   *
   * The choices are band Buttons rather than `$.ui.ask` dialogs: a dialog is an
   * AskUserQuestion tool call, so every PreToolUse hook the user has runs before it shows.
   */
  on('ui.press', { element: BUTTON }, async ($, e) => {
    const answered = { element: e.element }
    const i = await ensure($)
    const reviewers = available(i)
    if (reviewers.length === 0) {
      $.ui.toast(`No reviewer is available. Codex: ${i.errors.codex} Gemini: ${i.errors.gemini}`)
      return answered
    }
    await update($, picker, current => (current === null ? reviewers : null))
    return answered
  })

  on('ui.press', { element: CHOICES }, async ($, e) => {
    const answered = { element: e.element }
    const [, who, depth] = e.element.split('|') as [string, Reviewer, string]
    // Two presses before a redraw both land, so only the one that closes the choices submits.
    let claimed = false
    await update($, picker, current => {
      claimed = current?.includes(who) ?? false
      return claimed ? null : current
    })
    if (!claimed) return answered
    // asUser so the transcript reads as the instruction it is, not as a plugin message.
    await $.prompt.submit({ text: instruction(who, depth), asUser: true })
    return answered
  })

  on('ui.press', { element: FINDINGS }, async ($, e) => {
    await $.ui.open({ id: PANE, title: 'Review findings' })
    return { element: e.element }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => paneTree($.ui.resolve(e), await read($, runs), await read($, selected)))

  // The pane shows Claude's judgement; the user overrules it. The instruction goes as the
  // user's prompt, so Claude answers it, and the overrule is stored only once that prompt is
  // accepted: a refused one changes nothing, and the stored overrule is always the last
  // instruction Claude received. A stored overrule makes a contradicting review_record fail.
  on('ui.press', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const answered = { element: e.element }
    const [kind, id] = e.element.split('|')
    if (!id) return answered
    if (kind === 'pick') {
      await update($, selected, current => (current === id ? null : id))
    } else if (kind === 'apply' || kind === 'reject' || kind === 'withdraw') {
      const overrule = kind === 'withdraw' ? null : kind
      const finding = findingOf(await read($, runs), id)
      if (finding === undefined || finding.overrule === overrule) return answered
      // A refused prompt shows its reason to the user itself.
      const sent = await $.prompt.submit({ text: overrulePrompt(id, overrule), asUser: true })
      if (sent.drop !== undefined) return answered
      // Changes apply in the order they are made, so the later accepted instruction lands last.
      await change($, list => applyOverrule(list, id, overrule))
    } else if (kind === 'ask') {
      const title = findingOf(await read($, runs), id)?.title ?? id
      // insert, so a draft already in the box survives
      const filled = await $.prompt.fill({ text: `About finding ${id} (${title}): `, mode: 'insert' })
      if (!filled.isFilled) $.ui.toast('The prompt box is busy; try Ask again when it is free.')
    }
    return answered
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // Yield the row while the engine has a survey in it.
    if (e.props.hasSurvey) return next(e)
    // The band holds one tree, so keep what the plugins beneath drew.
    const beneath = await next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const all = await read($, runs)
    const offered = await read($, picker)
    const open = all.flatMap(r => r.findings).filter(f => outcome(f) === 'unresolved').length
    // Quiet at rest: dim until pointed at, no chrome in a terminal (a desktop draws its own).
    // The choices are numbered as a survey's rows are, so a bare digit in an empty prompt picks one.
    return (
      <Box gap={2}>
        {beneath}
        <Box flexDirection="column">
          <Box>
            <Button key={BUTTON} plain dimColor hotkey="r" label="review" onPress={() => {}} />
            {all.length > 0 ? <Text dimColor> · </Text> : null}
            {all.length > 0 ? <Button key={FINDINGS} plain dimColor hotkey="f" label={open > 0 ? `findings (${open} open)` : 'findings'} onPress={() => {}} /> : null}
          </Box>
          {(offered ?? []).map((r, i) => (
            <Box key={r}>
              <Text dimColor>{`${NAME[r]}: `}</Text>
              <Button key={choiceKey(r, 'One round')} plain hotkey={`${2 * i + 1}`} label="one round" onPress={() => {}} />
              <Text dimColor> · </Text>
              <Button key={choiceKey(r, 'To convergence')} plain hotkey={`${2 * i + 2}`} label="to convergence" onPress={() => {}} />
            </Box>
          ))}
        </Box>
      </Box>
    )
  })
}
