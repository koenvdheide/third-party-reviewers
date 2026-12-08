import { mock } from 'claude-code/testing'
import type { On, RenderSurface } from 'claude-code'

// A reviewer run as the fake launcher plays it: `error` fails the launch with that text, `silent`
// keeps the wrapper running until the test lets it go (`waiting`) or a cancel ends it, and
// `readError` fails the first read of its recorded output.
export type Script = { lines?: unknown[]; stderr?: string[]; exit?: number; silent?: boolean; error?: string; readError?: string }

// CommandLineToArgvW's rules, for the arguments the Windows launcher passes.
export function argsOf(line: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < line.length) {
    while (line[i] === ' ') i++
    if (i >= line.length) break
    let arg = ''
    let quoted = false
    for (; i < line.length && (quoted || line[i] !== ' '); i++) {
      if (line[i] === '\\') {
        let n = 0
        while (line[i] === '\\') (n++, i++)
        if (line[i] === '"') {
          arg += '\\'.repeat(n >> 1)
          if (n % 2 === 1) arg += '"'
          else quoted = !quoted
        } else {
          arg += '\\'.repeat(n)
          i--
        }
      } else if (line[i] === '"') quoted = !quoted
      else arg += line[i]
    }
    out.push(arg)
  }
  return out
}

const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

const WINDOWS_CODEX_EXE = '/u/npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'

export function world(on: On, opts: { windows?: boolean; codex?: boolean; nativeCodex?: string; gemini?: boolean; catalogueError?: string; catalogue?: string; slowResolve?: boolean; slowSetup?: boolean; failWrite?: boolean; failRemove?: boolean; dropPrompts?: boolean; failPrompts?: boolean; holdPrompts?: boolean; failStore?: boolean; env?: Record<string, string> } = {}) {
  const clock = mock.clock(on)
  const work = '/work'
  const temp = '/tmp/tpr'
  const windows = opts.windows ?? opts.nativeCodex !== undefined
  mock.env(on, { OS: windows ? 'Windows_NT' : 'Linux', TEMP: temp, ...opts.env })
  const files = new Map<string, string>([[WINDOWS_CODEX_EXE, '']])
  const state = new Map<string, { value: unknown; version: number }>()
  const store = new Map<string, unknown>()
  const readErrors = new Map<string, string>()
  const w = {
    clock, files, store, work, temp,
    unreadable: new Set<string>(),
    unwritable: new Set<string>(),
    // That many launches find their run's directory taken by an earlier run; each is listed in `taken`.
    leftDirs: 0,
    taken: [] as string[],
    // While set, the store refuses every write.
    failStore: false,
    // While set, each check of a wrapper fails with this text.
    checkError: null as string | null,
    // Modification times by path; a path without one cannot be stat'ed.
    mtimes: new Map<string, number>(),
    // How many waits a waiting review_start ran; with failWait set, each fails with that text.
    waits: 0,
    failWait: null as string | null,
    codexExe: windows ? WINDOWS_CODEX_EXE : 'codex',
    sessionId: 's1',
    // With holdRead on, each file read waits here until the test releases it.
    holdRead: false,
    heldRead: [] as (() => void)[],
    // With holdWrite on, each file write waits here until the test releases it.
    holdWrite: false,
    heldWrite: [] as (() => void)[],
    // With holdLaunch on, each launcher waits here until the test releases it.
    holdLaunch: false,
    heldLaunch: [] as (() => void)[],
    // With holdStore on, each store write waits here until the test releases it.
    holdStore: false,
    heldStore: [] as (() => void)[],
    scripts: [] as Script[],
    // Each reviewer launched: its argv, working directory and prompt.
    spawns: [] as { argv: readonly string[]; cwd?: string; input?: string }[],
    // Each wrapper by pid; a test ends one with `alive = false` to stand for a wrapper that died.
    procs: new Map<string, { dir: string; alive: boolean }>(),
    // The pids a cancel ended, and the directories whose output was read.
    killed: [] as string[],
    reads: [] as string[],
    removed: [] as string[],
    submitted: [] as string[],
    origins: [] as unknown[],
    filled: [] as { text: string; mode?: string }[],
    opened: [] as string[],
    toasts: [] as string[],
    // With holdPrompts, each submitted prompt waits here until the test answers it.
    held: [] as ((answer: { drop?: string }) => void)[],
    // With holdWrites on, each write of the runs ledger waits here until the test releases it.
    holdWrites: false,
    heldWrites: [] as (() => void)[],
    // Where the session draws; empty in a -p run.
    surfaces: [] as RenderSurface[],
    // Each silent child waits here until the test lets it write its lines.
    waiting: [] as (() => void)[],
    // Lets the first waiting reviewer end, and moves the clock one poll so its run is collected.
    async finish() {
      w.waiting.shift()?.()
      await clock.advance(1000)
    },
    // That many writes of the runs ledger are refused.
    failRunsWrites: 0,
    seed(runs: unknown[]) {
      state.set('third-party-reviewers/runs', { value: runs, version: 1 })
    },
    // The ledger, for a run whose review_start has not returned yet.
    runs: () => (state.get('third-party-reviewers/runs')?.value ?? []) as { id: string }[],
  }
  const codex = opts.codex ?? true
  const gemini = opts.gemini ?? true

  // The engine hands fs hooks the platform's own path form.
  // A root-relative fixture is on the current drive on Windows. Hide that drive
  // at the mock boundary so both hosts address the same in-memory files.
  const key = (path: string) => path.replaceAll('\\', '/').replace(/^[A-Za-z]:/, '')
  // The engine rejects a network location, as the real one does.
  const inDir = (dir: string) => [...files.keys()].filter(f => f.startsWith(`${dir}/`))
  on('fs.exists', ($, e) => {
    const path = key(e.path)
    if (path.startsWith('//') || w.unreadable.has(path)) return { deny: `cannot access: ${e.path}` }
    return { value: files.has(path) || inDir(path).length > 0 }
  })
  on('fs.list', ($, e) => {
    const dir = key(e.path ?? work)
    const names = new Map<string, 'file' | 'dir'>()
    for (const f of inDir(dir)) {
      const [name = '', ...rest] = f.slice(dir.length + 1).split('/')
      names.set(name, rest.length > 0 ? 'dir' : 'file')
    }
    if (names.size === 0 && !files.has(dir)) return { deny: `ENOENT: ${e.path}` }
    return { value: [...names].sort().map(([name, kind]) => ({ name, kind, size: 0, isLink: false })) }
  })
  on('fs.stat', ($, e) => {
    const path = key(e.path)
    const mtimeMs = w.mtimes.get(path)
    if (mtimeMs === undefined) return { deny: `no time for ${e.path}` }
    return { value: { kind: files.has(path) ? 'file' : 'dir', size: 0, mtimeMs, isLink: false } }
  })
  on('fs.read', async ($, e) => {
    if (w.holdRead) await new Promise<void>(resolve => w.heldRead.push(resolve))
    return files.has(key(e.path)) ? { value: files.get(key(e.path)) as string } : { deny: `ENOENT: ${e.path}` }
  })
  on('prompt.fill', ($, e) => {
    w.filled.push({ text: e.text, mode: e.mode })
    return { isFilled: true }
  })
  on('ui.open', ($, e) => {
    w.opened.push(e.id)
    return { value: { isPlaced: true as const } }
  })
  on('fs.write', async ($, e) => {
    if (w.holdWrite) await new Promise<void>(resolve => w.heldWrite.push(resolve))
    if (opts.failWrite || w.unwritable.has(key(e.path))) return { deny: `EACCES: ${e.path}` }
    files.set(key(e.path), e.text)
    return { value: undefined }
  })
  on('state.get', ($, e: any) => {
    const s = state.get(`${e.plugin}/${e.key}`)
    return { value: { value: s?.value, version: s?.version ?? 0 } }
  })
  on('state.set', async ($, e: any) => {
    if (w.holdWrites && e.key === 'runs') await new Promise<void>(resolve => w.heldWrites.push(resolve))
    if (w.failRunsWrites > 0 && e.key === 'runs') {
      w.failRunsWrites -= 1
      return { deny: 'EIO: the ledger write failed' }
    }
    const k = `${e.plugin}/${e.key}`
    const current = state.get(k)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== current) return { value: { isSet: false, version: current } }
    state.set(k, { value: e.value, version: current + 1 })
    return { value: { isSet: true, version: current + 1 } }
  })
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', async ($, e) => {
    if (w.holdStore) await new Promise<void>(resolve => w.heldStore.push(resolve))
    if (opts.failStore || w.failStore) return { deny: 'EACCES: the store is not writable' }
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('store.delete', ($, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('session.id', () => ({ value: w.sessionId }))
  on('session.cwd', async () => {
    if (opts.slowSetup) await clock.sleep(100)
    return { value: work }
  })
  on('session.repo', () => ({ value: { root: work, remote: null, internal: false, name: null } }))
  on('session.surfaces', () => ({ value: w.surfaces }))
  on('ui.toast', ($, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('tool.register', ($, e) => ({ value: { tool: `mcp__third-party-reviewers__${e.name}` } }))
  on('process.run', async ($, e) => {
    const cmd = e.argv.join(' ')
    if (cmd === 'where.exe codex') {
      if (!codex) return { value: { exitCode: 1, stdout: '', stderr: 'not found', isStdoutTruncated: false, isStderrTruncated: false } }
      return ok(opts.nativeCodex ? `${opts.nativeCodex}\r\n` : '/u/npm/codex\r\n/u/npm/codex.cmd\r\n')
    }
    if (cmd === `${opts.nativeCodex?.replaceAll('\\', '/') ?? (windows ? WINDOWS_CODEX_EXE : 'codex')} --version`) {
      if (!codex) return { deny: 'ENOENT: codex' }
      if (opts.slowResolve) await clock.sleep(100)
      return ok('codex-cli 0.159.3')
    }
    if (cmd === 'agy models' && opts.catalogueError) return { value: { exitCode: 1, stdout: '', stderr: opts.catalogueError, isStdoutTruncated: false, isStderrTruncated: false } }
    if (cmd === 'agy models') return gemini ? ok(opts.catalogue ?? 'gemini-3.8-flash-high\tGemini 3.8 Flash (High)') : { deny: 'ENOENT: agy' }
    const env = e.init?.env ?? {}
    if (e.init?.stdin !== undefined && env.TPR_DIR !== undefined) {
      if (w.holdLaunch) await new Promise<void>(resolve => w.heldLaunch.push(resolve))
      const dir = key(env.TPR_DIR)
      if (w.leftDirs > 0) {
        w.leftDirs -= 1
        w.taken.push(dir)
        return { value: { exitCode: 3, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
      }
      const argv = windows ? [(env.TPR_EXE ?? '').replaceAll('\\', '/'), ...argsOf(env.TPR_ARGS ?? '')] : e.argv.slice(4)
      w.spawns.push({ argv, cwd: key(env.TPR_CWD ?? ''), input: e.init.stdin })
      const s = w.scripts.shift() ?? {}
      if (s.error) return { value: { exitCode: 1, stdout: '', stderr: s.error, isStdoutTruncated: false, isStderrTruncated: false } }
      if (env.TPR_AGENT_FILE !== undefined) files.set(`${dir}/work/${key(env.TPR_AGENT_FILE)}`, env.TPR_AGENT_TEXT ?? '')
      const pid = String(4000 + w.spawns.length)
      const proc = { dir, alive: true }
      w.procs.set(pid, proc)
      files.set(`${dir}/input`, e.init.stdin)
      files.set(`${dir}/pid`, `${pid} start ${pid}\n`)
      if (s.readError) readErrors.set(dir, s.readError)
      const finish = () => {
        if (!proc.alive) return
        proc.alive = false
        files.set(`${dir}/stdout`, (s.lines ?? []).map(l => JSON.stringify(l) + '\n').join(''))
        files.set(`${dir}/stderr`, (s.stderr ?? []).map(l => l + '\n').join(''))
        files.set(`${dir}/exit`, `${s.exit ?? 0}\n`)
      }
      if (s.silent) w.waiting.push(finish)
      else finish()
      return ok('')
    }
    if (cmd === 'sleep 60' || e.argv[e.argv.length - 1] === 'Start-Sleep -Seconds 60') {
      w.waits += 1
      if (w.failWait !== null) return { value: { exitCode: 1, stdout: '', stderr: w.failWait, isStdoutTruncated: false, isStderrTruncated: false } }
      await clock.sleep(60_000)
      return ok('')
    }
    const check = env.TPR_PID !== undefined ? { pid: env.TPR_PID, start: env.TPR_START, kill: env.TPR_KILL, dir: env.TPR_DIR } : e.argv[0] === 'sh' && e.argv[2]?.includes('ps -p') ? { pid: e.argv[4], start: e.argv[5], kill: e.argv[6], dir: e.argv[7] } : null
    if (check !== null) {
      if (w.checkError !== null) return { value: { exitCode: 1, stdout: '', stderr: w.checkError, isStdoutTruncated: false, isStderrTruncated: false } }
      const proc = w.procs.get(check.pid ?? '')
      const alive = proc?.alive === true && check.start === `start ${check.pid}`
      if (!alive) return ok('gone\n')
      if (!check.kill || files.has(`${key(check.dir ?? '')}/exit`)) return ok('alive\n')
      proc.alive = false
      w.killed.push(check.pid ?? '')
      // A POSIX wrapper outlives the TERM and records the exit of the reviewer it ended.
      if (!windows) files.set(`${proc.dir}/exit`, '143\n')
      return ok('stopped\n')
    }
    if (e.argv[0] === 'powershell.exe' || e.argv[0] === 'rm') {
      const dir = e.argv[0] === 'rm' ? e.argv[3] : e.init?.env?.TPR_DIR ?? ''
      w.removed.push(key(dir))
      if (opts.failRemove) return { value: { exitCode: 1, stdout: '', stderr: 'in use', isStdoutTruncated: false, isStderrTruncated: false } }
      inDir(key(dir)).forEach(f => files.delete(f))
      return ok('')
    }
    return { deny: `not installed: ${cmd}` }
  })
  // Only the read of a run's recorded output is spawned.
  on('process.spawn', async function* ($, e) {
    const dir = key(e.env?.TPR_DIR ?? e.argv[4] ?? '')
    w.reads.push(dir)
    const out = files.get(`${dir}/stdout`)
    if (out) yield { stream: 'stdout' as const, text: out }
    const err = files.get(`${dir}/stderr`)
    if (err) yield { stream: 'stderr' as const, text: err }
    const fail = readErrors.get(dir)
    readErrors.delete(dir)
    if (fail) return { deny: fail }
    return { value: { code: 0, signal: null } }
  })
  on('prompt.submit', async ($, e) => {
    if (opts.failPrompts) throw new Error('the prompt hook failed')
    if (opts.dropPrompts) return { drop: 'blocked by a policy hook' }
    if (opts.holdPrompts) {
      const answer = await new Promise<{ drop?: string }>(resolve => w.held.push(resolve))
      if (answer.drop !== undefined) return { drop: answer.drop }
    }
    w.submitted.push(e.text)
    w.origins.push(e.origin)
    return { text: e.text }
  })
  on('session.append', ($, e, next) => next(e))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('classic.SessionStart', () => ({}))
  on('skill.prompt', ($, e) => ({ text: e.text }))
  return w
}

export const T = <N extends string>(name: N) => `mcp__third-party-reviewers__${name}` as const

let calls = 0
// As the engine does, the transcript keeps the main conversation's result of the call.
export async function call($: any, name: string, args: Record<string, unknown>) {
  const id = `tu${(calls += 1)}`
  const result = await $.tool.call({ tool: T(name), tool_use_id: id, ...args })
  if (args.agentId === undefined) {
    const content = [{ type: 'tool_result', tool_use_id: id, content: result.deny ?? result.result, is_error: result.deny !== undefined }]
    await $.session.append({ message: { type: 'user', role: 'user', content }, door: 'tool-result', origin: { kind: 'tool', tool: T(name) }, uuid: `row-${id}` })
  }
  return result
}

export async function boot($: any, w: ReturnType<typeof world>) {
  await $.session.start({ cwd: w.work, surface: null, isInteractive: true })
  await w.clock.settle()
}

export const endSession = ($: any) => $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
