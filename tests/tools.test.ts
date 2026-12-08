import { describe, expect, test } from 'claude-code/testing'

import { boot, call, endSession, world } from './world'

const finding = (o: Record<string, unknown>) => ({ severity: 'breakage', title: 'op', claim: 'c', file: null, line: null, symbol: null, ...o })
const codexReview = (findings: unknown[]) => [
  { type: 'thread.started' },
  { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ verdict: 'v', response: 'r', findings }) } },
  { type: 'turn.completed' },
]
const start = { reviewer: 'codex', mode: 'red-team', question: 'Q?', instructions: 'Find weaknesses.', artifact: { text: 'body' } }
const startOf = async ($: any, args: Record<string, unknown> = start) => JSON.parse((await call($, 'review_start', args)).result).id as string
const resultOf = async ($: any, runId: string) => JSON.parse((await call($, 'review_results', { runId })).result)
const storedRun = (w: any, id: string) => (w.store.get('runs:s1') as any).runs.find((r: any) => r.id === id)
const row = (o: Record<string, unknown> = {}) => ({ id: 'r1', reviewer: 'codex', mode: 'red-team', model: 'm', effort: 'high', targets: [], startedAt: 0, endedAt: null, status: 'running', response: null, verdict: null, findings: [], deniedSteps: [], failure: null, ...o })
const resume = async ($: any, w: any) => {
  await $.classic.SessionStart({ source: 'resume', session_id: 's1' })
  await w.clock.settle()
}
const startTurn = ($: any) => $.turn.start({ text: 'go', turnId: 't1' })
const endTurn = ($: any) => $.turn.complete({ answer: '', durationMs: 0, isAborted: false, turnId: 't1', reason: 'answer' })

describe('runs', () => {
  for (const { mode, override, expected } of [
    { mode: 'red-team', override: undefined, expected: 'gemini-4-argon-high' },
    { mode: 'explain', override: undefined, expected: 'gemini-4-argon-medium' },
    { mode: 'red-team', override: 'gemini-3.8-flash', expected: 'gemini-3.8-flash-high' },
  ]) {
    test(`Gemini discovery selects ${expected} for ${mode}${override ? ' with override' : ''}`, async ($, on) => {
      const w = world(on, { catalogue: 'gemini-4-argon-high\tArgon\ngemini-4-argon-medium\tArgon\ngemini-3.8-flash-high\tFlash' })
      w.scripts.push({ lines: [{ event: 'result', result: { status: 'SUCCESS', structured_output: { verdict: 'v', response: 'r', findings: [] } } }] })
      await boot($, w)
      const r = JSON.parse((await call($, 'review_start', { ...start, reviewer: 'gemini', mode, ...(override ? { model: override } : {}) })).result)
      expect(r.status).toBe('complete')
      expect(r.model).toBe(expected)
      expect(w.spawns[0]?.argv).toContain(expected)
    })
  }

  test('an Argon-only catalogue enables the Gemini reviewer', async ($, on) => {
    const w = world(on, { catalogue: 'gemini-4-argon-high\tArgon' })
    w.scripts.push({ lines: [{ event: 'result', result: { status: 'SUCCESS', structured_output: { verdict: 'v', response: 'r', findings: [] } } }] })
    await boot($, w)
    const result = await call($, 'review_start', { ...start, reviewer: 'gemini' })
    expect(result.deny).toBeUndefined()
    expect(JSON.parse(result.result).status).toBe('complete')
    expect(w.spawns[0]?.argv).toContain('gemini-4-argon-high')
  })

  for (const windows of [false, true]) {
    test(`clean codex run (${windows ? 'Windows' : 'POSIX'}): returned complete, nothing submitted`, async ($, on) => {
      const w = world(on, { windows })
      w.unreadable.add('/restricted/a.ts')
      w.files.set(`${w.work}/a.ts`, 'x')
      w.scripts.push({ lines: codexReview([finding({ file: 'a.ts', line: 2, symbol: 'add' }), finding({ severity: 'other' }), finding({ file: '/restricted/a.ts', line: 1, symbol: null })]) })
      await boot($, w)
      const r = JSON.parse((await call($, 'review_start', { ...start, artifact: { files: [`${w.work}/a.ts`] } })).result)
      const id = r.id
      expect(id).toMatch(/^r-[0-9a-f]{8}$/)
      expect(r.status).toBe('complete')
      expect(r.findings.map((f: any) => f.id)).toEqual([`${id}.1`, `${id}.2`, `${id}.3`])
      expect(r.findings.map((f: any) => f.citation)).toEqual(['line-out-of-range', 'no-location', 'not-checked'])
      expect(typeof r.durationMs).toBe('number')
      expect(w.spawns[0]?.argv[0]).toBe(w.codexExe)
      expect(w.spawns[0]?.argv).not.toContain('-m')
      expect(r.model).toBe(null)
      expect(w.spawns[0]?.cwd).toBe(w.work)
      expect(w.submitted).toEqual([])
    })
  }

  test('non-zero exit returns a failed run', async ($, on) => {
    const w = world(on)
    w.scripts.push({ exit: 1 })
    await boot($, w)
    const r = JSON.parse((await call($, 'review_start', start)).result)
    expect(r.status).toBe('failed')
    expect(r.failure).toContain('exited 1')
    expect(w.submitted.length).toBe(0)
  })

  for (const { name, reviewer, script, failure } of [
    { name: 'codex preserves launch errors', reviewer: 'codex' },
    { name: 'gemini preserves launch errors', reviewer: 'gemini' },
  ]) {
    test(name, async ($, on) => {
      const w = world(on)
      w.scripts.push({ error: 'EACCES: reviewer executable' })
      await boot($, w)
      const r = JSON.parse((await call($, 'review_start', { ...start, reviewer })).result)
      expect(r.status).toBe('failed')
      expect(r.failure).toContain('could not be started: EACCES: reviewer executable')
      expect(r.findings).toEqual([])
    })
  }

  test('a failed read of the output is tried again, and the run is read once it works', async ($, on) => {
    const w = world(on)
    w.scripts.push({ stderr: ['notice: view_file /x.ts denied'], readError: 'EPIPE: reviewer stream', lines: [{ event: 'result', result: { status: 'SUCCESS', structured_output: { verdict: 'v', response: 'r', findings: [] } } }] })
    await boot($, w)
    const pending = call($, 'review_start', { ...start, reviewer: 'gemini' })
    await w.clock.settle()
    await w.clock.advance(60_000)
    const r = JSON.parse((await pending).result)
    expect(r.status).toBe('complete')
    expect(r.stderr).toBe('notice: view_file /x.ts denied')
    expect(w.reads.length).toBe(2)
  })

  test('cancel ends a silent run and returns it cancelled', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true })
    await boot($, w)
    const pending = call($, 'review_start', start)
    await w.clock.settle()
    const id = w.runs()[0]?.id ?? ''
    const running = await resultOf($, id)
    expect(running.status).toBe('running')
    expect(typeof running.elapsedMs).toBe('number')
    expect((await call($, 'review_cancel', { runId: id })).result).toBe(`Asked ${id} to stop; its result says how it ended.`)
    await w.clock.advance(1000)
    expect(w.killed).toEqual(['4001'])
    await w.clock.advance(1000)
    expect(JSON.parse((await pending).result).status).toBe('cancelled')
    // The call waited on a command, which a hook's budget does not count.
    expect(w.waits).toBeGreaterThan(0)
    expect(w.submitted.length).toBe(0)
  })

  test('session end leaves the review running and clears; the start is refused', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true })
    await boot($, w)
    const pending = call($, 'review_start', start)
    await w.clock.settle()
    const id = w.runs()[0]?.id ?? ''
    await endSession($)
    await w.clock.advance(1000)
    expect((await pending).deny).toContain('conversation changed')
    expect((await call($, 'review_results', { runId: id })).deny).toContain('no run')
    expect(w.procs.get('4001')?.alive).toBe(true)
    expect(w.killed).toEqual([])
    expect(w.submitted.length).toBe(0)
  })

  test('a session that ends while the CLIs resolve admits nothing', async ($, on) => {
    const w = world(on, { slowResolve: true })
    const pending = call($, 'review_start', start)
    await w.clock.settle()
    await endSession($)
    await w.clock.advance(100)
    expect((await pending).deny).toContain('conversation changed')
    expect(w.spawns.length).toBe(0)
  })

  test('a session that ends after the run is allocated admits nothing', async ($, on) => {
    const w = world(on, { slowSetup: true })
    await boot($, w)
    const pending = call($, 'review_start', start)
    await w.clock.settle()
    await endSession($)
    await w.clock.advance(100)
    expect((await pending).deny).toContain('conversation changed')
    expect(w.spawns.length).toBe(0)
  })

  test('a missing target is refused before any run exists', async ($, on) => {
    const w = world(on)
    await boot($, w)
    expect((await call($, 'review_start', { ...start, artifact: { files: [`${w.work}/nope.ts`] } })).deny).toContain('Cannot find')
    w.files.set(`${w.work}/rel.ts`, 'x')
    expect((await call($, 'review_start', { ...start, artifact: { files: ['rel.ts'] } })).deny).toContain('not an absolute path')
    expect(w.spawns.length).toBe(0)
  })

  test('gemini gets target contents numbered in its prompt, and no path to read', async ($, on) => {
    const w = world(on)
    w.files.set(`${w.work}/a.ts`, 'one\ntwo')
    w.scripts.push({ lines: [{ event: 'result', result: { status: 'SUCCESS', structured_output: { verdict: 'v', response: 'r', findings: [] } } }] })
    await boot($, w)
    await startOf($, { ...start, reviewer: 'gemini', artifact: { text: 'note', files: [`${w.work}/a.ts`] } })
    const content = JSON.parse(w.spawns[0]?.input ?? '{}').message.content as string
    expect(content).toMatch(/<<<ARTIFACT BEGIN:\w+>>>\nnote\n\nFile /)
    expect(content).toContain(`File ${w.work}/a.ts:\n1| one\n2| two\n`)
    expect(content).toMatch(/\n<<<ARTIFACT END:\w+>>>/)
    expect(content).not.toContain('to read at these absolute paths')
  })

  test('a gemini target that cannot be read as UTF-8 text is refused', async ($, on) => {
    const w = world(on)
    w.files.set(`${w.work}/w.txt`, 'caf\uFFFD')
    w.files.set(`${w.work}/u16.txt`, 'a\0b\0')
    await boot($, w)
    expect((await call($, 'review_start', { ...start, reviewer: 'gemini', artifact: { files: [`${w.work}/nope.ts`] } })).deny).toContain(`Cannot read ${w.work}/nope.ts`)
    expect((await call($, 'review_start', { ...start, reviewer: 'gemini', artifact: { files: [`${w.work}/w.txt`] } })).deny).toContain('NUL or U+FFFD')
    expect((await call($, 'review_start', { ...start, reviewer: 'gemini', artifact: { files: [`${w.work}/u16.txt`] } })).deny).toContain('NUL or U+FFFD')
    expect(w.spawns.length).toBe(0)
  })

  for (const windows of [false, true]) {
    test(`gemini run (${windows ? 'Windows' : 'POSIX'}) keeps its directory for the next session start and names refused steps`, async ($, on) => {
      const w = world(on, { windows })
      w.scripts.push({ lines: [
        { event: 'init', conversation_id: 'c1' },
        { event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR', tool_name: 'view_file', tool_info: { parameters: { AbsolutePath: `${w.work}/a.ts` } } } },
        { event: 'result', result: { status: 'SUCCESS', structured_output: { verdict: 'v', response: 'r', findings: [] } } },
      ] })
      await boot($, w)
      const r = JSON.parse((await call($, 'review_start', { ...start, reviewer: 'gemini' })).result)
      const id = r.id
      expect(r.status).toBe('complete')
      expect(w.spawns[0]?.argv).toContain('--print=')
      expect(w.spawns[0]?.argv).toContain('gemini-3.8-flash-high')
      expect(w.spawns[0]?.cwd).toBe(`${w.temp}/third-party-reviewers/${id}/work`)
      expect(w.removed).toEqual([])
      expect(w.spawns[0]?.argv).toContain('tpr-reviewer')
      expect(w.files.get(`${w.temp}/third-party-reviewers/${id}/work/.agents/agents/tpr-reviewer.md`)).toContain('tools: [view_file, grep_search, read_url_content, finish]')
      expect(r.deniedSteps).toEqual([`view_file ${w.work}/a.ts`])
    })
  }

  test('agy stderr reaches the result: kept on success, the reason on failure', async ($, on) => {
    const w = world(on)
    w.scripts.push({ stderr: ['notice: view_file /x.ts denied'], lines: [{ event: 'result', result: { status: 'SUCCESS', structured_output: { verdict: 'v', response: 'r', findings: [] } } }] })
    w.scripts.push({ stderr: ['error: bad agent'], exit: 3 })
    await boot($, w)
    const ok = JSON.parse((await call($, 'review_start', { ...start, reviewer: 'gemini' })).result)
    expect(ok.stderr).toBe('notice: view_file /x.ts denied')
    expect(ok.deniedSteps).toEqual([])
    const bad = JSON.parse((await call($, 'review_start', { ...start, reviewer: 'gemini' })).result)
    expect(bad.status).toBe('failed')
    expect(bad.failure).toContain('agy printed: error: bad agent')
  })

  test('session start removes the directories of settled runs and of runs unchanged for a week, and keeps the rest', async ($, on) => {
    const w = world(on)
    const dir = (id: string) => `${w.temp}/third-party-reviewers/${id}`
    const manifest = (id: string) => w.files.set(`${dir(id)}/run.json`, JSON.stringify({ sessionId: 'other', cwd: w.work, run: row({ id }) }))
    w.store.set('runs:other', { savedAt: 0, runs: [row({ id: 'r-0000000a', status: 'complete' }), row({ id: 'r-0000000f', status: 'cancelled' })] })
    const week = 7 * 24 * 60 * 60 * 1000
    for (const id of ['r-0000000a', 'r-0000000b', 'r-0000000c', 'r-0000000d', 'r-0000000e', 'r-0000000f']) w.files.set(`${dir(id)}/input`, 'x')
    // a is delivered and stored ended; b is delivered, but its end is not stored; f is stored cancelled.
    for (const id of ['r-0000000a', 'r-0000000b']) {
      manifest(id)
      w.files.set(`${dir(id)}/delivered`, '')
    }
    manifest('r-0000000f')
    w.files.set(`${dir('r-0000000e')}/stop`, '')
    w.files.set(`${w.temp}/third-party-reviewers/notes/input`, 'x')
    const now = w.clock.now()
    const aged = (id: string, newest: number) => {
      w.mtimes.set(dir(id), now - week)
      for (const f of [...w.files.keys()].filter(f => f.startsWith(`${dir(id)}/`))) w.mtimes.set(f, f.endsWith('/input') ? newest : now - week)
    }
    // b and d changed within the week, if only in one file; c and e, stopped but unsettled, are a week old.
    aged('r-0000000b', now - 1000)
    aged('r-0000000c', now - week)
    aged('r-0000000d', now - 1000)
    aged('r-0000000e', now - week)
    await boot($, w)
    expect(w.removed.sort()).toEqual([dir('r-0000000a'), dir('r-0000000c'), dir('r-0000000e'), dir('r-0000000f')])
  })

  test('a run directory the sweep cannot delete is named in a toast', async ($, on) => {
    const w = world(on, { failRemove: true })
    const dir = `${w.temp}/third-party-reviewers/r-0000000a`
    w.store.set('runs:other', { savedAt: 0, runs: [row({ id: 'r-0000000a', status: 'failed' })] })
    w.files.set(`${dir}/run.json`, JSON.stringify({ sessionId: 'other', cwd: w.work, run: row({ id: 'r-0000000a' }) }))
    w.files.set(`${dir}/delivered`, '')
    await boot($, w)
    expect(w.toasts).toContain(`Could not delete ${dir}; remove it yourself.`)
  })

  test('a launch that fails deletes its folder', async ($, on) => {
    const w = world(on)
    w.scripts.push({ error: 'EACCES: reviewer executable' })
    await boot($, w)
    const failed = JSON.parse((await call($, 'review_start', start)).result)
    expect(failed.status).toBe('failed')
    expect(w.removed).toEqual([`${w.temp}/third-party-reviewers/${failed.id}`])
  })

  test('a run whose record cannot be written says so and is still collected', async ($, on) => {
    const w = world(on, { failWrite: true })
    w.scripts.push({ lines: codexReview([]) })
    await boot($, w)
    const r = JSON.parse((await call($, 'review_start', start)).result)
    expect(r.status).toBe('complete')
    expect(w.toasts.some(t => t.startsWith(`Could not record ${r.id} in its folder`))).toBe(true)
  })

  test('a codex.exe on PATH runs directly', async ($, on) => {
    const w = world(on, { nativeCodex: 'C:\\bin\\codex.exe' })
    w.scripts.push({ lines: codexReview([]) })
    await boot($, w)
    await startOf($)
    expect(w.spawns[0]?.argv[0]).toBe('C:/bin/codex.exe')
  })

  test('simultaneous starts get distinct ids', async ($, on) => {
    const w = world(on)
    w.scripts.push({ lines: codexReview([]) }, { lines: codexReview([]) })
    await boot($, w)
    const [a, b] = await Promise.all([startOf($), startOf($)])
    expect(a).not.toBe(b)
  })

  test('a relative finding path is stored resolved against the review directory', async ($, on) => {
    const w = world(on)
    w.files.set(`${w.work}/a.ts`, 'one\nfunction add() {}\n')
    w.scripts.push({ lines: codexReview([finding({ file: 'a.ts', line: 2, symbol: 'add' }), finding({ file: '//server/share/a.ts', line: 1 }), finding({ file: '\\\\server\\share\\a.ts', line: 1 }), finding({})]) })
    await boot($, w)
    const r = JSON.parse((await call($, 'review_start', start)).result)
    expect(r.findings.map((f: any) => f.file)).toEqual([`${w.work}/a.ts`, '//server/share/a.ts', '\\\\server\\share\\a.ts', null])
    expect(r.findings[0].citation).toBe('ok')
  })
})

describe('background', () => {
  // What a call has answered once the event loop settles; undefined while it still waits.
  const answerOf = async (w: ReturnType<typeof world>, pending: Promise<any>) => {
    let answer: any
    void pending.then(a => (answer = a))
    await w.clock.settle()
    return answer
  }

  test('with a surface the call returns the run at once and one message announces its end', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([finding({}), finding({ title: 'second' })]) })
    await boot($, w)
    const pending = call($, 'review_start', start)
    const early = await answerOf(w, pending)
    const sentEarly = w.submitted.length
    await w.finish()
    await pending
    await w.clock.settle()
    const r = JSON.parse(early?.result ?? '{}')
    expect(r.status).toBe('running')
    expect(typeof r.elapsedMs).toBe('number')
    expect(sentEarly).toBe(0)
    expect((await resultOf($, r.id)).status).toBe('complete')
    expect(w.submitted).toEqual([`Codex red-team review ${r.id} finished: "v", 2 findings. Read it with review_results ${r.id}.`])
    expect(w.origins[0]).toMatchObject({ kind: 'plugin', name: 'third-party-reviewers' })
    expect((w.origins[0] as { asUser?: boolean }).asUser).toBe(undefined)
  })

  test('a run that ends mid-turn and that Claude reads in that turn gets no message', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([finding({})]) })
    await boot($, w)
    await startTurn($)
    const id = await startOf($)
    await w.finish()
    await w.clock.settle()
    expect((await resultOf($, id)).status).toBe('complete')
    await endTurn($)
    await w.clock.settle()
    expect(w.submitted).toEqual([])
  })

  test("a subagent's read of a run that ends mid-turn leaves the main conversation its message", async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([]) })
    await boot($, w)
    await startTurn($)
    const id = await startOf($)
    await w.finish()
    await w.clock.settle()
    expect(JSON.parse((await call($, 'review_results', { runId: id, agentId: 'a1' })).result).status).toBe('complete')
    await endTurn($)
    await w.clock.settle()
    expect(w.submitted).toEqual([`Codex red-team review ${id} finished: "v", 0 findings. Read it with review_results ${id}.`])
  })

  test('a run that ends mid-turn gets its message when the turn ends, though Claude read it while it ran', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([]) })
    await boot($, w)
    await startTurn($)
    const id = await startOf($)
    expect((await resultOf($, id)).status).toBe('running')
    await w.finish()
    await w.clock.settle()
    // A subagent's turn ending is not the main turn's.
    await $.turn.complete({ answer: '', durationMs: 0, isAborted: false, turnId: 'sub', reason: 'answer' })
    await w.clock.settle()
    expect(w.submitted).toEqual([])
    await endTurn($)
    await w.clock.settle()
    expect(w.submitted).toEqual([`Codex red-team review ${id} finished: "v", 0 findings. Read it with review_results ${id}.`])
  })

  for (const { name, env, answer } of [
    { name: 'in the desktop app the call returns the run at once', env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, answer: 'running' },
    { name: 'in its third-party-provider build too', env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop-3p' }, answer: 'running' },
    { name: 'a claude -p a desktop shell or hook started waits', env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_CHILD_SESSION: '1' }, answer: 'waiting' },
    { name: 'a claude -p a desktop MCP server started waits', env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDECODE: '1' }, answer: 'waiting' },
  ]) {
    test(`with no surface, ${name}`, async ($, on) => {
      const w = world(on, { env })
      w.scripts.push({ silent: true, lines: codexReview([]) })
      await boot($, w)
      const pending = call($, 'review_start', start)
      const early = await answerOf(w, pending)
      await w.finish()
      await pending
      await w.clock.settle()
      expect(early === undefined ? 'waiting' : JSON.parse(early.result).status).toBe(answer)
    })
  }

  test('with no surface the call waits for the review and nothing is submitted', async ($, on) => {
    const w = world(on)
    w.scripts.push({ lines: codexReview([finding({})]) })
    await boot($, w)
    const r = JSON.parse((await call($, 'review_start', start)).result)
    await w.clock.settle()
    expect(r.status).toBe('complete')
    expect(r.findings.length).toBe(1)
    expect(w.submitted).toEqual([])
  })

  test('a run that fails at once is announced with the first line of its failure', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ exit: 1, stderr: ['not signed in', 'run codex login'] })
    await boot($, w)
    const { id } = JSON.parse((await call($, 'review_start', start)).result)
    await w.clock.settle()
    expect((await resultOf($, id)).status).toBe('failed')
    expect(w.submitted).toEqual([`Codex red-team review ${id} failed: Codex exited 1; Codex printed: not signed in. Read it with review_results ${id}.`])
  })

  test('a ledger write refused as the run settles keeps the run and its directory, and is tried again', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([]) })
    await boot($, w)
    const pending = call($, 'review_start', start)
    const early = await answerOf(w, pending)
    const id = w.runs()[0]?.id ?? ''
    w.failRunsWrites = 1
    await w.finish()
    await pending
    await w.clock.settle()
    expect(JSON.parse(early?.result ?? '{}').status).toBe('running')
    expect(w.runs()[0]).toMatchObject({ status: 'running' })
    expect(w.removed).toEqual([])
    expect(w.submitted).toEqual([])
    await w.clock.advance(60_000)
    expect(w.submitted).toEqual([`Codex red-team review ${id} finished: "v", 0 findings. Read it with review_results ${id}.`])
    expect(w.removed).toEqual([])
  })

  test('a stopped run whose ledger write is refused as it settles is saved cancelled on the next try and not announced', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true })
    await boot($, w)
    void call($, 'review_start', start)
    await w.clock.settle()
    const id = w.runs()[0]?.id ?? ''
    expect((await call($, 'review_cancel', { runId: id })).result).toBe(`Asked ${id} to stop; its result says how it ended.`)
    w.failRunsWrites = 1
    await w.clock.advance(2000)
    expect(w.runs()[0]).toMatchObject({ status: 'running' })
    await w.clock.advance(60_000)
    const r = await resultOf($, id)
    expect(r.status).toBe('cancelled')
    // What the reviewer reported as it stopped is kept.
    expect(r.failure).toContain('exited 143')
    expect(w.submitted).toEqual([])
  })

  for (const { name, opts } of [
    { name: 'a refused message', opts: { dropPrompts: true } },
    { name: 'a message whose submission fails', opts: { failPrompts: true } },
  ]) {
    test(`${name} leaves the run complete and names it in a toast`, async ($, on) => {
      const w = world(on, opts)
      w.surfaces = ['desktop']
      w.scripts.push({ silent: true, lines: codexReview([finding({})]) })
      await boot($, w)
      const pending = call($, 'review_start', start)
      const early = await answerOf(w, pending)
      const id = w.runs()[0]?.id ?? ''
      await w.finish()
      await pending
      await w.clock.settle()
      expect(JSON.parse(early?.result ?? '{}').status).toBe('running')
      // Either way it stays owed, for when the conversation is back.
      expect(w.files.has(`${w.temp}/third-party-reviewers/${id}/delivered`)).toBe(false)
      const r = await resultOf($, id)
      expect(r.status).toBe('complete')
      expect(r.findings.length).toBe(1)
      expect(w.toasts).toContain(`Codex red-team review ${id} has ended; ask Claude to read it with review_results ${id}.`)
    })
  }

  test('a run stopped by review_cancel or by the end of its conversation is not announced', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true }, { silent: true })
    await boot($, w)
    const first = call($, 'review_start', start)
    await w.clock.settle()
    const second = call($, 'review_start', start)
    await w.clock.settle()
    const [cancelled, ended] = w.runs().map(r => r.id)
    expect((await call($, 'review_cancel', { runId: cancelled })).result).toBe(`Asked ${cancelled} to stop; its result says how it ended.`)
    await w.clock.advance(2000)
    expect((await resultOf($, cancelled ?? '')).status).toBe('cancelled')
    await endSession($)
    await Promise.all([first, second])
    await w.clock.advance(1000)
    expect((await call($, 'review_results', { runId: ended })).deny).toContain('no run')
    expect(w.submitted).toEqual([])
  })
})

describe('records', () => {
  test('concurrent records both land; unknown and bad status refused', async ($, on) => {
    const w = world(on)
    w.scripts.push({ lines: codexReview([finding({}), finding({ title: 'second' })]) })
    await boot($, w)
    const id = await startOf($)
    await Promise.all([
      call($, 'review_record', { findingId: `${id}.1`, status: 'applied', evidence: 'fixed' }),
      call($, 'review_record', { findingId: `${id}.2`, status: 'rejected', evidence: 'contradicted' }),
    ])
    expect((await resultOf($, id)).findings.map((f: any) => [f.status, f.evidence])).toEqual([['applied', 'fixed'], ['rejected', 'contradicted']])
    expect((await call($, 'review_record', { findingId: 'r-00000000.1', status: 'applied', evidence: 'x' })).deny).toContain('no finding')
    expect((await call($, 'review_record', { findingId: `${id}.1`, status: 'done', evidence: 'x' })).deny).toContain('one of')
  })
})

describe('resume', () => {
  test('a resumed conversation gets its own reviews back and collects the one still running', async ($, on) => {
    const w = world(on)
    w.scripts.push({ lines: codexReview([finding({})]) }, { silent: true, lines: codexReview([]) }, { lines: codexReview([]) })
    await boot($, w)
    const done = await startOf($)
    await call($, 'review_record', { findingId: `${done}.1`, status: 'applied', evidence: 'fixed' })
    const pending = call($, 'review_start', start)
    await w.clock.settle()
    const running = w.runs()[1]?.id ?? ''
    await endSession($)
    await w.clock.advance(1000)
    await pending
    w.sessionId = 's2'
    expect((await call($, 'review_results', { runId: done })).deny).toContain('no run')
    const other = await startOf($)
    await $.session.end({ reason: 'resume', sessionId: 's2', resume: { id: 's2' } })

    // As in Claude Code, the session id names the conversation left behind until the hook is done.
    await $.classic.SessionStart({ source: 'resume', session_id: 's1' })
    w.sessionId = 's1'
    await w.clock.advance(250)
    expect((w.store.get('runs:s2') as any).runs.map((r: any) => r.id)).toEqual([other])
    expect((await resultOf($, done)).findings[0].status).toBe('applied')
    expect((await resultOf($, running)).status).toBe('running')
    await w.finish()
    expect((await resultOf($, running)).status).toBe('complete')
    expect(storedRun(w, running).status).toBe('complete')
    expect((await call($, 'review_results', { runId: other })).deny).toContain('no run')
    // Compaction keeps the conversation, so the store is not read back.
    w.store.delete('runs:s1')
    await $.classic.SessionStart({ source: 'compact', session_id: 's1' })
    expect((await resultOf($, done)).status).toBe('complete')
  })

  test('a change waits for the save before it, and one queued before the conversation ended never lands', async ($, on) => {
    const w = world(on)
    w.scripts.push({ lines: codexReview([finding({}), finding({})]) })
    await boot($, w)
    const id = await startOf($)
    await w.clock.settle()
    w.holdStore = true
    const first = call($, 'review_record', { findingId: `${id}.1`, status: 'applied', evidence: 'e' })
    await w.clock.settle()
    const second = call($, 'review_record', { findingId: `${id}.2`, status: 'applied', evidence: 'e' })
    await w.clock.settle()
    expect((w.runs()[0] as any).findings[1].status).toBe('unresolved')
    await endSession($)
    w.holdStore = false
    w.heldStore.forEach(release => release())
    await Promise.all([first, second])
    expect((w.store.get('runs:s1') as any).runs.map((r: any) => r.findings.map((f: any) => f.status))).toEqual([['applied', 'unresolved']])
  })

  test('a change whose conversation ends while it is written is not stored under the next one', async ($, on) => {
    const w = world(on)
    w.scripts.push({ lines: codexReview([finding({})]) })
    await boot($, w)
    const id = await startOf($)
    w.holdWrites = true
    const pending = call($, 'review_record', { findingId: `${id}.1`, status: 'applied', evidence: 'e' })
    await w.clock.settle()
    w.holdWrites = false
    await endSession($)
    w.sessionId = 's2'
    w.heldWrites.forEach(release => release())
    await pending
    expect(w.store.has('runs:s2')).toBe(false)
    expect((w.store.get('runs:s1') as any).runs[0].findings[0].status).toBe('unresolved')
  })

  test('a run whose conversation ends before it is allocated lands in neither', async ($, on) => {
    const w = world(on)
    w.files.set(`${w.work}/a.ts`, 'x')
    await boot($, w)
    w.holdRead = true
    const pending = call($, 'review_start', { ...start, reviewer: 'gemini', artifact: { files: [`${w.work}/a.ts`] } })
    await w.clock.settle()
    w.holdRead = false
    await endSession($)
    w.sessionId = 's2'
    w.heldRead.forEach(release => release())
    expect((await pending).deny).toContain('conversation changed')
    expect(w.runs()).toEqual([])
    expect(w.store.has('runs:s2')).toBe(false)
  })

  test('a run allocated across the end of its conversation lands in neither', async ($, on) => {
    const w = world(on)
    await boot($, w)
    w.holdWrites = true
    const pending = call($, 'review_start', start)
    await w.clock.settle()
    w.holdWrites = false
    await endSession($)
    w.sessionId = 's2'
    w.heldWrites.forEach(release => release())
    expect((await pending).deny).toContain('conversation changed')
    expect(w.runs()).toEqual([])
    expect(w.store.has('runs:s2')).toBe(false)
  })

  test('a reload collect that a resume overtakes saves nothing under the conversation it moved to', async ($, on) => {
    const w = world(on)
    const stopped = row()
    w.seed([stopped])
    w.store.set('runs:s1', { savedAt: 0, runs: [stopped] })
    w.store.set('runs:s2', { savedAt: 0, runs: [{ ...stopped, id: 'r2', status: 'complete' }] })
    w.holdWrites = true
    const started = boot($, w)
    await w.clock.settle()
    w.holdWrites = false
    await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
    // As in Claude Code, the session id names the conversation left behind until the resume is done.
    const resumed = $.classic.SessionStart({ source: 'resume', session_id: 's2' })
    await w.clock.settle()
    w.heldWrites.forEach(release => release())
    await Promise.all([started, resumed])
    expect((w.store.get('runs:s1') as any).runs.map((r: any) => r.id)).toEqual(['r1'])
    expect((w.store.get('runs:s2') as any).runs.map((r: any) => r.id)).toEqual(['r2'])
  })

  test('a resume waits for a save still in flight', async ($, on) => {
    const w = world(on)
    w.scripts.push({ lines: codexReview([finding({})]) })
    await boot($, w)
    const id = await startOf($)
    await w.clock.settle()
    w.holdStore = true
    const pending = call($, 'review_record', { findingId: `${id}.1`, status: 'applied', evidence: 'e' })
    await w.clock.settle()
    w.holdStore = false
    await endSession($)
    const resumed = $.classic.SessionStart({ source: 'resume', session_id: 's1' })
    await w.clock.settle()
    w.heldStore.forEach(release => release())
    await Promise.all([pending, resumed])
    expect((await resultOf($, id)).findings[0].status).toBe('applied')
    expect((w.store.get('runs:s1') as any).runs[0].findings[0].status).toBe('applied')
  })

  test('session start drops the least recently saved conversations past the budget, never the current one', async ($, on) => {
    const w = world(on)
    const MiB = 1024 * 1024
    // Two UTF-8 bytes a character, so a budget counted in characters would keep them all.
    const saved = (savedAt: number, size: number) => ({ savedAt, runs: [{ id: 'r', response: 'é'.repeat(size / 2), findings: [{ status: 'applied', overrule: null }, { status: 'applied', overrule: 'reject' }] }] })
    w.store.set('runs:s1', saved(0, 0.5 * MiB))
    w.store.set('runs:new', saved(3, 0.5 * MiB))
    w.store.set('runs:mid', saved(2, 0.5 * MiB))
    w.store.set('runs:old', saved(1, 0.75 * MiB))
    // A per-run finding count an earlier version kept.
    w.store.set('count:r-0000000a', 3)
    await boot($, w)
    expect([...w.store.keys()].sort()).toEqual(['runs:mid', 'runs:new', 'runs:s1'])
  })

  test('a store that refuses the end of a run leaves it out, and the resume collects it again from its folder', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([finding({})]) })
    await boot($, w)
    const id = await startOf($)
    w.failStore = true
    await w.finish()
    await w.clock.settle()
    expect((await resultOf($, id)).status).toBe('complete')
    expect(w.toasts.some(t => t.includes('Could not save'))).toBe(true)
    expect(w.store.has('runs:s1')).toBe(false)
    w.failStore = false
    await endSession($)
    await resume($, w)
    await w.clock.advance(1000)
    expect(storedRun(w, id).status).toBe('complete')
    expect(storedRun(w, id).findings.length).toBe(1)
  })

  test('a resume that the conversation leaves while it waits for a save restores nothing', async ($, on) => {
    const w = world(on)
    w.store.set('runs:s1', { savedAt: 0, runs: [row({ id: 'r-0000000a', status: 'complete' })] })
    await boot($, w)
    w.holdStore = true
    const pending = call($, 'review_record', { findingId: 'r-x.1', status: 'applied', evidence: 'e' })
    await w.clock.settle()
    const resumed = $.classic.SessionStart({ source: 'resume', session_id: 's1' })
    await w.clock.settle()
    await endSession($)
    w.holdStore = false
    w.heldStore.forEach(release => release())
    await Promise.all([pending, resumed])
    expect(w.runs()).toEqual([])
  })
})

describe('refusals', () => {
  test('gemini xhigh, unsafe model, missing reviewer: no child', async ($, on) => {
    const w = world(on, { codex: false })
    await boot($, w)
    expect((await call($, 'review_start', { ...start, reviewer: 'gemini', effort: 'xhigh' })).deny).toContain('xhigh')
    expect((await call($, 'review_start', { ...start, reviewer: 'gemini', model: 'gemini & calc' })).deny).toContain('model')
    expect((await call($, 'review_start', start)).deny).toContain('unavailable')
    expect(w.spawns.length).toBe(0)
  })
  test('codex max refused', async ($, on) => {
    const w = world(on)
    await boot($, w)
    expect((await call($, 'review_start', { ...start, effort: 'max' })).deny).toContain('max')
    expect(w.spawns.length).toBe(0)
  })
})

describe('skill note', () => {
  test('missing CLI preserves the skill text and names the other reviewer', async ($, on) => {
    const w = world(on, { codex: false })
    await boot($, w)
    const r = await $.skill.prompt({ skill: 'third-party-reviewers:codex', text: 'original' })
    expect(r.text).toContain('unavailable')
    expect(r.text).toContain('Gemini')
    expect(r.text).toContain('original')
  })
  test('a failed model catalogue preserves recovery instructions and the diagnostic', async ($, on) => {
    const w = world(on, { catalogueError: 'catalogue unavailable' })
    await boot($, w)
    const r = await $.skill.prompt({ skill: 'third-party-reviewers:antigravity', text: 'original recovery instructions' })
    expect(r.text).toContain('catalogue unavailable')
    expect(r.text).toContain('original recovery instructions')
    expect(r.text).not.toContain('not installed')
    expect((await call($, 'review_start', { ...start, reviewer: 'gemini' })).deny).toContain('catalogue unavailable')
    expect(w.spawns.length).toBe(0)
  })

  test('an installed CLI leaves the skill text alone', async ($, on) => {
    const w = world(on)
    await boot($, w)
    expect((await $.skill.prompt({ skill: 'third-party-reviewers:codex', text: 'original' })).text).toBe('original')
    expect((await $.skill.prompt({ skill: 'constructor', text: 'original' })).text).toBe('original')
  })
})

describe('detached runs', () => {
  const dirOf = (w: ReturnType<typeof world>, id: string) => `${w.temp}/third-party-reviewers/${id}`

  test('a review outlives its conversation, and the resume collects and announces it', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([finding({})]) })
    await boot($, w)
    const id = await startOf($)
    await $.session.end({ reason: 'other', sessionId: 's1', resume: { id: 's1' } })
    await w.clock.advance(1000)
    expect(w.killed).toEqual([])
    expect(w.store.has('runs:s1')).toBe(false)
    const manifest = JSON.parse(w.files.get(`${dirOf(w, id)}/run.json`) ?? '{}')
    expect(manifest).toMatchObject({ sessionId: 's1', cwd: w.work, run: { id, status: 'running' } })
    expect(w.removed).toEqual([])
    await w.finish()
    // The exit's own time, however long after it the conversation is back.
    w.mtimes.set(`${dirOf(w, id)}/exit`, manifest.run.startedAt + 5000)
    await w.clock.advance(3_600_000)
    await resume($, w)
    await w.clock.advance(1000)
    expect((await resultOf($, id)).durationMs).toBe(5000)
    expect((await resultOf($, id)).status).toBe('complete')
    expect(storedRun(w, id).findings.length).toBe(1)
    expect(w.removed).toEqual([])
    expect(w.submitted).toEqual([`Codex red-team review ${id} finished: "v", 1 finding. Read it with review_results ${id}.`])
  })

  test('a reload collects what the replaced module was collecting, and a row with no wrapper fails unless it recorded an exit', async ($, on) => {
    const w = world(on)
    w.seed([row({ id: 'r-0000000a' }), row({ id: 'r-0000000b' }), row({ id: 'r-0000000c' })])
    const noPid = dirOf(w, 'r-0000000c')
    w.files.set(`${noPid}/stdout`, codexReview([]).map(l => JSON.stringify(l) + '\n').join(''))
    w.files.set(`${noPid}/exit`, '0\n')
    const dir = dirOf(w, 'r-0000000a')
    w.procs.set('7', { dir, alive: false })
    w.files.set(`${dir}/pid`, '7 start 7\n')
    w.files.set(`${dir}/stdout`, codexReview([]).map(l => JSON.stringify(l) + '\n').join(''))
    w.files.set(`${dir}/exit`, '0 \r\n')
    await boot($, w)
    await w.clock.advance(1000)
    expect((await resultOf($, 'r-0000000a')).status).toBe('complete')
    const lost = await resultOf($, 'r-0000000b')
    expect(lost.status).toBe('failed')
    expect(lost.failure).toContain('no record of its reviewer process')
    expect((await resultOf($, 'r-0000000c')).status).toBe('complete')
  })

  test('a run directory that cannot be read keeps the run and its directory, says so once that lasts, and is collected once it can', async ($, on) => {
    const w = world(on)
    w.seed([row({ id: 'r-0000000a' })])
    const dir = dirOf(w, 'r-0000000a')
    w.procs.set('7', { dir, alive: true })
    w.files.set(`${dir}/pid`, '7 start 7\n')
    w.unreadable.add(`${dir}/exit`)
    await boot($, w)
    await w.clock.advance(1000)
    expect((await resultOf($, 'r-0000000a')).status).toBe('running')
    expect(w.toasts.filter(t => t.includes('cannot be collected yet'))).toEqual([])
    await w.clock.advance(60_000)
    expect(w.toasts.filter(t => t.includes('cannot be collected yet')).length).toBe(1)
    expect(w.removed).toEqual([])
    w.unreadable.delete(`${dir}/exit`)
    w.files.set(`${dir}/stdout`, codexReview([]).map(l => JSON.stringify(l) + '\n').join(''))
    w.files.set(`${dir}/exit`, '0\n')
    await w.clock.advance(60_000)
    expect((await resultOf($, 'r-0000000a')).status).toBe('complete')
  })

  test('a stop whose process check fails is tried until the check works', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    w.checkError = 'EPERM: ps'
    expect((await call($, 'review_cancel', { runId: id })).result).toBe(`Asked ${id} to stop; its result says how it ended.`)
    // A check that fails is no sign the wrapper ended.
    await w.clock.advance(60_000)
    expect((await resultOf($, id)).status).toBe('running')
    w.checkError = null
    await w.clock.advance(60_000)
    expect(w.killed).toEqual(['4001'])
    await w.clock.advance(1000)
    expect((await resultOf($, id)).status).toBe('cancelled')
  })

  test('a stop whose mark cannot be written is refused with the reason, and the run runs on', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    w.unwritable.add(`${dirOf(w, id)}/stop`)
    const denied = String((await call($, 'review_cancel', { runId: id })).deny)
    expect(denied).toStartWith(`Could not stop ${id}: `)
    expect(denied).toContain('EACCES')
    await w.clock.advance(1000)
    expect(w.killed).toEqual([])
    expect((await resultOf($, id)).status).toBe('running')
  })

  test('a stop asked for before a reviewer that failed on its own is collected reads cancelled, with the failure kept', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true, exit: 1, stderr: ['not signed in'] })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    expect((await call($, 'review_cancel', { runId: id })).result).toBe(`Asked ${id} to stop; its result says how it ended.`)
    // The reviewer ends on its own before the collector acts on the stop.
    w.waiting.shift()?.()
    await w.clock.advance(1000)
    const r = await resultOf($, id)
    expect(r.status).toBe('cancelled')
    expect(r.failure).toContain('not signed in')
    expect(w.killed).toEqual([])
    expect(w.submitted).toEqual([])
  })

  test('a stop that lands after the run was collected says its result stands', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true, exit: 1, stderr: ['not signed in'] })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    w.holdWrite = true
    const stop = call($, 'review_cancel', { runId: id })
    await w.clock.settle()
    w.waiting.shift()?.()
    await w.clock.advance(1000)
    expect(w.runs()[0]).toMatchObject({ status: 'failed' })
    w.holdWrite = false
    w.heldWrite.splice(0).forEach(release => release())
    expect((await stop).result).toBe(`${id} had already ended; its result stands.`)
  })

  test('a run whose pid has no start time cannot be stopped', async ($, on) => {
    const w = world(on, { windows: true })
    w.scripts.push({ silent: true })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    w.files.set(`${dirOf(w, id)}/pid`, '4001 0')
    expect((await call($, 'review_cancel', { runId: id })).deny).toContain('cannot be stopped')
    expect(w.files.has(`${dirOf(w, id)}/stop`)).toBe(false)
  })

  test('a waiting call whose wait command fails returns the run id instead of running out its budget', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true, lines: codexReview([]) })
    await boot($, w)
    w.failWait = 'EPERM: sleep'
    const denied = String((await call($, 'review_start', start)).deny)
    expect(denied).toContain('could not wait for it: the wait command exited 1')
    const id = w.runs()[0]?.id ?? ''
    await w.finish()
    expect((await resultOf($, id)).status).toBe('complete')
  })

  test('a resume while the launch is still under way collects the run once the launcher returns', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true, lines: codexReview([]) })
    w.surfaces = ['desktop']
    await boot($, w)
    w.holdLaunch = true
    const pending = call($, 'review_start', start)
    await w.clock.settle()
    await endSession($)
    await resume($, w)
    await w.clock.advance(1000)
    w.holdLaunch = false
    w.heldLaunch.splice(0).forEach(release => release())
    expect((await pending).deny).toContain('conversation changed')
    await w.clock.advance(1000)
    const id = w.runs()[0]?.id ?? ''
    expect((await resultOf($, id)).status).toBe('running')
    await w.finish()
    expect((await resultOf($, id)).status).toBe('complete')
  })

  test('a new run is not given the directory an earlier run left behind', async ($, on) => {
    const w = world(on)
    w.scripts.push({ lines: codexReview([]) })
    await boot($, w)
    w.leftDirs = 1
    const id = await startOf($)
    expect(w.taken.length).toBe(1)
    expect(w.taken[0]).not.toBe(dirOf(w, id))
    expect(w.spawns.length).toBe(1)
  })

  test('a result read in a turn that never reaches the transcript leaves the message owed', async ($, on) => {
    const w = world(on)
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([]) })
    await boot($, w)
    await startTurn($)
    const id = await startOf($)
    await w.finish()
    await w.clock.settle()
    // An interrupted call: the engine keeps no tool result for it.
    expect(JSON.parse((await $.tool.call({ tool: 'mcp__third-party-reviewers__review_results', tool_use_id: 'lost', runId: id })).result).status).toBe('complete')
    await endTurn($)
    await w.clock.settle()
    expect(w.submitted).toEqual([`Codex red-team review ${id} finished: "v", 0 findings. Read it with review_results ${id}.`])
  })

  test('a message still being sent when its conversation ends and resumes does not keep the resumed one from sending it', async ($, on) => {
    const w = world(on, { holdPrompts: true })
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([]) })
    await boot($, w)
    const id = await startOf($)
    await w.finish()
    await w.clock.settle()
    expect(w.held.length).toBe(1)
    await endSession($)
    await resume($, w)
    expect(w.held.length).toBe(2)
    w.held.splice(0).forEach(answer => answer({}))
    await w.clock.settle()
    expect(w.files.has(`${dirOf(w, id)}/delivered`)).toBe(true)
  })

  test('a message accepted after the conversation id has changed still marks its run delivered', async ($, on) => {
    const w = world(on, { holdPrompts: true })
    w.surfaces = ['desktop']
    w.scripts.push({ silent: true, lines: codexReview([]) })
    await boot($, w)
    const id = await startOf($)
    await w.finish()
    await w.clock.settle()
    expect(w.held.length).toBe(1)
    w.sessionId = 's2'
    w.held.splice(0).forEach(answer => answer({}))
    await w.clock.settle()
    expect(w.files.has(`${dirOf(w, id)}/delivered`)).toBe(true)
  })

  test('a run that ends mid-turn in a conversation that ends before the turn does gets its message on resume', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true, lines: codexReview([]) })
    w.surfaces = ['desktop']
    await boot($, w)
    await startTurn($)
    const id = await startOf($)
    await w.finish()
    expect(storedRun(w, id).status).toBe('complete')
    await endSession($)
    await w.clock.settle()
    expect(w.submitted).toEqual([])
    await resume($, w)
    await $.session.start({ cwd: w.work, surface: null, isInteractive: true })
    await w.clock.settle()
    expect(w.submitted).toEqual([`Codex red-team review ${id} finished: "v", 0 findings. Read it with review_results ${id}.`])
    expect((await resultOf($, id)).owed).toBe(undefined)
  })

  test('a cancel after the reviewer recorded its exit is refused, and the result stands', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true, lines: codexReview([]) })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    w.holdRead = true
    w.waiting.shift()?.()
    await w.clock.advance(1000)
    expect((await call($, 'review_cancel', { runId: id })).deny).toBe(`${id} has already finished; its result stands.`)
    w.holdRead = false
    w.heldRead.forEach(release => release())
    await w.clock.settle()
    expect((await resultOf($, id)).status).toBe('complete')
  })

  test('a resume and the session start it raises collect a run once', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true, lines: codexReview([]) })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    await endSession($)
    await w.clock.advance(1000)
    await $.classic.SessionStart({ source: 'resume', session_id: 's1' })
    await $.session.start({ cwd: w.work, surface: null, isInteractive: true })
    await w.finish()
    await w.clock.advance(1000)
    expect((await resultOf($, id)).status).toBe('complete')
    expect(w.reads.filter(d => d === dirOf(w, id)).length).toBe(1)
    expect(w.submitted.length).toBe(1)
  })

  test('a cancel the conversation ended before collecting stays cancelled on resume', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    expect((await call($, 'review_cancel', { runId: id })).result).toBe(`Asked ${id} to stop; its result says how it ended.`)
    await endSession($)
    await w.clock.advance(1000)
    expect(w.files.has(`${dirOf(w, id)}/stop`)).toBe(true)
    await resume($, w)
    await w.clock.advance(1000)
    expect((await resultOf($, id)).status).toBe('cancelled')
    expect(w.submitted).toEqual([])
  })

  test('a wrapper that ends without recording an exit fails the run as lost', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    const proc = w.procs.get('4001')
    if (proc) proc.alive = false
    await w.clock.advance(60_000)
    const r = await resultOf($, id)
    expect(r.status).toBe('failed')
    expect(r.failure).toContain('ended without recording how')
  })

  test('cancelling a run another conversation collects is refused', async ($, on) => {
    const w = world(on)
    w.scripts.push({ silent: true })
    w.surfaces = ['desktop']
    await boot($, w)
    const id = await startOf($)
    await endSession($)
    expect((await call($, 'review_cancel', { runId: id })).deny).toContain('not running')
    expect(w.killed).toEqual([])
  })

})
