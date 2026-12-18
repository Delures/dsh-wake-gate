// Smoke test of the plugin logic on a fake Cordis context and fake agents/jobs.
// Mirrors the real semantics: followup/steer/inject are prototype methods of the agent,
// send → splice (insertion + synchronous inserted) → wakeDriver; steer/followup on idle
// start the driver (status becomes running synchronously), inject does not wake.
// The plugin replaces followup/steer/inject with its own instance wrappers.
// Run: node scripts/smoke-test.mjs
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { apply, inject, buildOperatingInstructions, INSTRUCTION_SECTION_NAME, INSTRUCTION_SECTION_ORDER } from '../index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createHarness(pluginConfig = {}, options = {}) {
  const listeners = new Map()
  const disposers = []
  const logs = []
  const jobsTable = new Map()
  const agents = []
  const promptSections = []

  const systemPrompt = {
    section(definition) {
      const entry = { definition, disposed: false }
      promptSections.push(entry)
      return () => {
        entry.disposed = true
      }
    },
  }

  const jobs = {
    get(id, caller) {
      const job = jobsTable.get(id)
      if (!job) throw new Error(`unknown job ${id}`)
      if (caller !== undefined && job.owner !== undefined && caller !== job.owner) throw new Error('not owner')
      return job
    },
    readAt(id, from, caller) {
      const job = this.get(id, caller)
      assert.ok(Number.isSafeInteger(from) && from >= 0, 'from must be non-negative int')
      const start = Math.min(from, job._text.length)
      return { chunks: [{ at: start, text: job._text.slice(start), channel: 'stdout' }], next: job._text.length, lossy: false }
    },
  }

  const registry = {
    list: () => [...agents],
    get: (id) => agents.find((a) => a.id === id),
  }

  class Agent {
    constructor(id, opts = {}) {
      this.id = id
      this.status = 'idle'
      this.nextStep = []
      this.nextTurn = []
      this.model = []
      this.steerCalls = []
      this.injectCalls = []
      this.followupCalls = []
      this.wakeDrivers = 0
      if (opts.origin) this.session = { header: { origin: opts.origin } }
      agents.push(this)
      const self = this
      this.inbox = {
        get nextStep() { return self.nextStep },
        get nextTurn() { return self.nextTurn },
        remove: (id) => self.removeLocal(id),
        replace: () => false,
      }
      for (const fn of [...(listeners.get('agent/created') ?? [])]) fn({ agent: this })
    }
    removeLocal(id) {
      let i = this.nextStep.findIndex((m) => m.id === id)
      if (i >= 0) { this.nextStep.splice(i, 1); return true }
      i = this.nextTurn.findIndex((m) => m.id === id)
      if (i >= 0) { this.nextTurn.splice(i, 1); return true }
      return false
    }
    emitInserted(message) {
      for (const fn of [...(listeners.get('agent/inbox/inserted') ?? [])]) fn({ agent: this, message })
    }
    /** Like ReactLoopAgent.inject: send(..., wakeup=false) — queue only, no wake. */
    inject(message) {
      this.injectCalls.push(message)
      this.nextStep.push(message)
      this.emitInserted(message)
    }
    /** Like ReactLoopAgent.steer: send(..., 'next-step', true) — wakeDriver is called unconditionally. */
    steer(message) {
      this.steerCalls.push(message)
      this.nextStep.push(message)
      this.emitInserted(message)
      if (this.status === 'idle') {
        this.wakeDrivers += 1
        this.status = 'running'
      }
    }
    /** Like ReactLoopAgent.followup: send(..., 'next-turn', true). */
    followup(message) {
      this.followupCalls.push(message)
      this.nextTurn.push(message)
      this.emitInserted(message)
      if (this.status === 'idle') {
        this.wakeDrivers += 1
        this.status = 'running'
      }
    }
    /** Finish the turn: preStep claims all nextStep and one nextTurn, the driver returns to idle. */
    finishTurn() {
      const claimed = []
      while (this.nextStep.length) claimed.push(this.nextStep.shift())
      if (this.nextTurn.length) claimed.push(this.nextTurn.shift())
      this.model.push(...claimed)
      this.status = 'idle'
      return claimed
    }
  }

  const ctx = {
    jobs,
    shell: options.shell,
    systemPrompt: options.withoutSystemPrompt ? undefined : systemPrompt,
    logger: {
      info: (...a) => logs.push(['info', ...a]),
      warn: (...a) => logs.push(['warn', ...a]),
    },
    on(event, fn) {
      const arr = listeners.get(event) ?? []
      arr.push(fn)
      listeners.set(event, arr)
      return () => {
        const i = arr.indexOf(fn)
        if (i >= 0) arr.splice(i, 1)
      }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    // Emulates Cordis ctx.inject(['shell'], cb): the callback runs when the service is available.
    inject(deps, callback) {
      if (!Array.isArray(deps) || typeof callback !== 'function') return
      const available = deps.every((d) =>
        d === 'shell' ? ctx.shell !== undefined
          : d === 'systemPrompt' ? ctx.systemPrompt !== undefined
            : d === 'jobs' || d === 'agents')
      if (!available) return
      const scoped = {
        shell: ctx.shell,
        systemPrompt: ctx.systemPrompt,
        get: (name) => ctx.get(name),
        on: ctx.on,
        effect: ctx.effect,
      }
      callback(scoped)
    },
    get(name) {
      if (name === 'jobs') return jobs
      if (name === 'agents') return registry
      if (name === 'systemPrompt') return ctx.systemPrompt
      return undefined
    },
  }

  // Agents created before the plugin is applied (wrapper check via registry.list).
  const preAgents = []
  if (typeof options.beforeApply === 'function') options.beforeApply({ Agent, agents: preAgents })

  apply(ctx, pluginConfig)

  return {
    Agent, agents, jobs, jobsTable, logs, listeners, registry, preAgents, promptSections,
    dispose() { for (const d of disposers.splice(0)) d() },
  }
}

function addJob(h, { id, label, owner, text = '', status = 'completed', exitCode = 0, detail }) {
  const job = { id, kind: 'bash', label, owner, status, exitCode, detail, _text: text, output: { total: text.length, earliest: 0 } }
  h.jobsTable.set(id, job)
  return job
}

/** Native dsh-tool-jobs notice (inline variant for small outputs). */
function jobNotice(h, job) {
  const output = job._text.replace(/\n+$/, '')
  const text = `background job ${job.id} (${job.kind}: ${job.label}) finished status=${job.status}, exitCode=${job.exitCode}.\nOutput:\n${output}`
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'tool-jobs', form: 'notice', summary: `bash ${job.label} completed` } }
}

function settlementNotice(childId, stopReason, closingText) {
  const blocks = [{ type: 'text', text: `subagent worker finished (${stopReason})` }]
  blocks.push(closingText ? { type: 'text', text: closingText } : { type: 'text', text: 'It left no closing message.' })
  return {
    id: randomUUID(), role: 'user', content: blocks,
    source: { kind: 'subagent-settled', form: 'notice', summary: 'worker finished', stopReason, senderSessionId: childId },
  }
}

function userMessage(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function textOf(message) {
  return message.content.map((b) => b.text ?? '').join('\n')
}

// ---------------------------------------------------------------------------
const results = []
async function test(name, fn) {
  try { await fn(); results.push(['PASS', name]) }
  catch (err) { results.push(['FAIL', name, err]) }
}

await test('manifest exports: apply + inject=[jobs, agents]', () => {
  assert.equal(typeof apply, 'function')
  assert.deepEqual(inject, ['jobs', 'agents'])
})

await test('idle + marked job: native followup intercepted BEFORE insertion; stays idle; one debounced steer; compact tail; budget 1/4', async () => {
  const h = createHarness({ batchWindowMs: 40, verbose: true })
  const a = new h.Agent('s1')
  assert.ok(Object.hasOwn(a, 'followup'), 'followup wrapped')
  assert.ok(Object.hasOwn(a, 'steer'), 'steer wrapped')
  assert.ok(Object.hasOwn(a, 'inject'), 'inject wrapped')
  const lines = Array.from({ length: 51 }, (_, i) => `line-${String(i + 1).padStart(2, '0')}`)
  lines[50] = 'wake_ok'
  const job = addJob(h, { id: 'bash-7', label: 'sleep 5 && echo wake_ok # dsh:wake', owner: 's1', text: lines.join('\n') + '\n' })
  a.followup(jobNotice(h, job))
  // Native call intercepted: followup never reached splice/wakeDriver.
  assert.equal(a.followupCalls.length, 0, 'native followup suppressed')
  assert.equal(a.status, 'idle', 'still idle during debounce window')
  assert.equal(a.wakeDrivers, 0, 'no native wake driver was started')
  assert.equal(a.nextTurn.length, 0)
  assert.equal(a.nextStep.length, 0)
  await sleep(10)
  assert.equal(a.steerCalls.length, 0, 'debounce not yet elapsed')
  await sleep(70)
  assert.equal(a.steerCalls.length, 1, 'exactly one steer after debounce')
  assert.equal(a.status, 'running', 'steer woke the agent')
  assert.equal(a.wakeDrivers, 1, 'only the plugin steer started a driver')
  const claimed = a.finishTurn()
  assert.equal(claimed.length, 1)
  const text = textOf(claimed[0])
  assert.match(text, /auto-wake 1\/4 — 1 background task\(s\) finished:/)
  assert.match(text, /job bash-7 \(bash\): status=completed, exitCode=0/)
  assert.ok(text.includes('wake_ok'), 'last line present')
  assert.ok(!text.includes('line-01'), 'head output must not be included')
  assert.ok(!text.includes('line-31'), 'only last 20 lines')
  assert.ok(text.includes('line-32'), 'line 32 is the 20th from the end')
  for (const line of lines.slice(-20)) if (line !== 'wake_ok') assert.ok(text.includes(line), `missing ${line}`)
  assert.equal(claimed[0].source.kind, 'wake-gate')
  assert.ok(!text.includes('background job'), 'native notice text is not used')
  assert.equal(h.logs.filter((l) => l[0] === 'warn').length, 0, 'no warnings: ' + JSON.stringify(h.logs.filter((l) => l[0] === 'warn')))
  h.dispose()
})

await test('idle + unmarked job: no wake, deferred; delivered as compact wake-gate notice after next real user message', async () => {
  const h = createHarness({ wakeOnComplete: 'marked', batchWindowMs: 30 })
  const a = new h.Agent('s1')
  const job = addJob(h, { id: 'bash-8', label: 'echo hi', owner: 's1', text: 'hi\n' })
  a.followup(jobNotice(h, job))
  assert.equal(a.status, 'idle')
  assert.equal(a.followupCalls.length, 0, 'native followup suppressed')
  assert.equal(a.wakeDrivers, 0)
  await sleep(70)
  assert.equal(a.status, 'idle')
  assert.equal(a.steerCalls.length, 0, 'unmarked job must not wake')
  assert.equal(a.injectCalls.length, 0, 'nothing queued while idle')
  assert.equal(a.followupCalls.length, 0)
  // the user sends a message
  a.followup(userMessage('hello'))
  assert.equal(a.followupCalls.length, 1, 'real user message goes through natively')
  const claimed = a.finishTurn()
  assert.equal(claimed.length, 2, 'deferred compact notice + user message')
  assert.equal(claimed[0].source.kind, 'wake-gate', 'delivered by the plugin, not native')
  assert.equal(claimed[1].source.kind, 'user')
  assert.ok(textOf(claimed[0]).includes('job bash-8'), 'job id present')
  assert.ok(textOf(claimed[0]).includes('hi'), 'tail present')
  assert.ok(!textOf(claimed[0]).includes('auto-wake'), 'no auto-wake header for a queued notice')
  assert.ok(!textOf(claimed[0]).includes('background job'), 'native notice was not reinserted')
  h.dispose()
})

await test('busy + marked job: only queued via inject after debounce; no steer/wake, budget untouched; then delivered at next step', async () => {
  const h = createHarness({ batchWindowMs: 30 })
  const a = new h.Agent('s1')
  a.status = 'running' // the agent is busy (a turn is in progress)
  a.nextTurn.push(userMessage('carry on'))
  const job = addJob(h, { id: 'bash-9', label: 'build # dsh:wake', owner: 's1', text: 'compiling\nok\n' })
  // Native tool-jobs calls owner.inject(message) for a busy owner.
  a.inject(jobNotice(h, job))
  assert.equal(a.injectCalls.length, 0, 'native inject intercepted before insertion')
  assert.equal(a.steerCalls.length, 0, 'no forced steer for busy agent')
  assert.equal(a.status, 'running')
  assert.equal(a.wakeDrivers, 0)
  await sleep(70)
  assert.equal(a.steerCalls.length, 0, 'debounce must not steer a busy agent')
  assert.equal(a.wakeDrivers, 0)
  assert.equal(a.injectCalls.length, 1, 'plugin queued compact notice via inject')
  assert.equal(a.injectCalls[0].source.kind, 'wake-gate')
  assert.equal(a.nextStep.length, 1, 'only one compact notice queued')
  const queuedText = textOf(a.nextStep[0])
  assert.ok(!queuedText.includes('auto-wake'), 'queued notice has no auto-wake header')
  assert.match(queuedText, /job bash-9 \(bash\): status=completed, exitCode=0/)
  assert.ok(queuedText.includes('compiling'))
  const claimed = a.finishTurn()
  assert.equal(claimed.length, 2)
  assert.equal(claimed[0].source.kind, 'wake-gate')
  assert.equal(claimed[1].source.kind, 'user')
  // Budget untouched: the next watched completion while idle yields auto-wake 1/4.
  const job2 = addJob(h, { id: 'bash-10', label: 'build2 # dsh:wake', owner: 's1', text: 'ok2\n' })
  a.followup(jobNotice(h, job2))
  assert.equal(a.status, 'idle')
  await sleep(70)
  assert.equal(a.steerCalls.length, 1)
  assert.match(textOf(a.finishTurn()[0]), /auto-wake 1\/4/)
  h.dispose()
})

await test('busy at completion, idle by flush time: still only inject (no wake after the fact)', async () => {
  const h = createHarness({ batchWindowMs: 40 })
  const a = new h.Agent('s1')
  a.status = 'running'
  const job = addJob(h, { id: 'bash-11', label: 'late # dsh:wake', owner: 's1', text: 'late-output\n' })
  a.steer(jobNotice(h, job)) // the native path for a busy resident may also be steer
  assert.equal(a.steerCalls.length, 0, 'native steer intercepted')
  await sleep(10)
  a.status = 'idle' // turn ended while the batch window was ticking
  await sleep(70)
  assert.equal(a.steerCalls.length, 0, 'must not steer: it was busy when the task completed')
  assert.equal(a.wakeDrivers, 0)
  assert.equal(a.injectCalls.length, 1)
  assert.equal(a.status, 'idle', 'inject does not wake')
  assert.equal(a.nextStep.length, 1)
  assert.equal(a.nextStep[0].source.kind, 'wake-gate')
  assert.ok(!textOf(a.nextStep[0]).includes('auto-wake'))
  assert.ok(textOf(a.nextStep[0]).includes('late-output'))
  // the message sits in next-step and will be delivered with the next step/turn
  const claimed = a.finishTurn()
  assert.equal(claimed.length, 1)
  h.dispose()
})

await test('budget: max 2 consecutive auto-wakes, 3rd deferred, reset by real user message', async () => {
  const h = createHarness({ batchWindowMs: 20, maxConsecutiveWakes: 2 })
  const a = new h.Agent('s1')
  const deliver = async (n) => {
    const job = addJob(h, { id: `j-${n}`, label: `echo ${n} # dsh:wake`, owner: 's1', text: `out-${n}\n` })
    const before = a.steerCalls.length
    a.followup(jobNotice(h, job))
    await sleep(50)
    return { job, steered: a.steerCalls.length > before }
  }
  assert.equal((await deliver(1)).steered, true)
  const first = a.finishTurn()
  assert.equal(first.length, 1)
  assert.match(textOf(first[0]), /auto-wake 1\/2/)
  assert.equal((await deliver(2)).steered, true)
  assert.match(textOf(a.finishTurn()[0]), /auto-wake 2\/2/)
  const third = await deliver(3)
  assert.equal(third.steered, false, 'budget exhausted -> no wake')
  assert.equal(a.status, 'idle')
  assert.equal(a.wakeDrivers, 2, 'no third driver')
  // the user sent a message: the limit is reset, the deferred notice is delivered compactly
  a.followup(userMessage('continue'))
  const claimed = a.finishTurn()
  assert.equal(claimed.length, 2)
  assert.equal(claimed[0].source.kind, 'wake-gate')
  assert.ok(textOf(claimed[0]).includes('job j-3'))
  assert.ok(!textOf(claimed[0]).includes('auto-wake'), 'deferred notice is queued, not an auto-wake')
  assert.equal(claimed[1].source.kind, 'user')
  assert.equal((await deliver(4)).steered, true)
  assert.match(textOf(a.finishTurn()[0]), /auto-wake 1\/2/, 'budget reset after user message')
  h.dispose()
})

await test('batching: two completions inside the debounce window produce one steer (one driver)', async () => {
  const h = createHarness({ batchWindowMs: 40 })
  const a = new h.Agent('s1')
  const j1 = addJob(h, { id: 'b-1', label: 'one # dsh:wake', owner: 's1', text: 'first\n' })
  const j2 = addJob(h, { id: 'b-2', label: 'two # dsh:wake', owner: 's1', text: 'second\n' })
  a.followup(jobNotice(h, j1))
  a.followup(jobNotice(h, j2))
  assert.equal(a.status, 'idle')
  await sleep(15)
  assert.equal(a.steerCalls.length, 0)
  assert.equal(a.wakeDrivers, 0)
  await sleep(70)
  assert.equal(a.steerCalls.length, 1, 'one steer for both')
  assert.equal(a.wakeDrivers, 1)
  const text = textOf(a.finishTurn()[0])
  assert.match(text, /auto-wake 1\/4 — 2 background task\(s\) finished/)
  assert.ok(text.includes('job b-1') && text.includes('job b-2'))
  assert.ok(text.indexOf('job b-1') < text.indexOf('job b-2'), 'stable order')
  h.dispose()
})

await test('batch flush when agent became busy from another trigger queues via inject without steer', async () => {
  const h = createHarness({ batchWindowMs: 40 })
  const a = new h.Agent('s1')
  const j1 = addJob(h, { id: 'c-1', label: 'x # dsh:wake', owner: 's1', text: 'x\n' })
  a.followup(jobNotice(h, j1))
  assert.equal(a.status, 'idle')
  a.status = 'running' // e.g. the user started a new turn before the window elapsed
  await sleep(70)
  assert.equal(a.steerCalls.length, 0, 'must not steer busy agent')
  assert.equal(a.wakeDrivers, 0)
  assert.equal(a.injectCalls.length, 1, 'batch queued instead')
  const text = textOf(a.nextStep[0])
  assert.equal(a.nextStep[0].source.kind, 'wake-gate')
  assert.ok(!text.includes('auto-wake'))
  assert.ok(text.includes('job c-1'))
  // limit not spent: after the turn ends the next watched completion wakes with 1/4
  a.finishTurn()
  a.status = 'idle'
  const j2 = addJob(h, { id: 'c-2', label: 'y # dsh:wake', owner: 's1', text: 'y\n' })
  a.followup(jobNotice(h, j2))
  await sleep(70)
  assert.equal(a.steerCalls.length, 1)
  assert.match(textOf(a.finishTurn()[0]), /auto-wake 1\/4/)
  h.dispose()
})

await test('subagent: marker captured from first agent-message prompt; idle settlement intercepted and steered compactly after debounce', async () => {
  const h = createHarness({ batchWindowMs: 30 })
  const parent = new h.Agent('s1')
  const child = new h.Agent('c-1', { origin: 'subagent' })
  assert.ok(!Object.hasOwn(child, 'steer'), 'subagent child is not wrapped')
  // starting task for the subagent (createAgentMessage) with the marker
  const prompt = 'Agent main sent a message: fix the bug and report back # dsh:wake'
  child.emitInserted({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 's1' } })
  // native settlement notice to the parent while idle
  const closing = Array.from({ length: 25 }, (_, i) => `child-line-${i + 1}`).join('\n') + '\nDONE_OK'
  parent.followup(settlementNotice('c-1', 'completed', closing))
  assert.equal(parent.status, 'idle', 'native followup intercepted: no immediate wake')
  assert.equal(parent.followupCalls.length, 0)
  assert.equal(parent.wakeDrivers, 0)
  await sleep(10)
  assert.equal(parent.steerCalls.length, 0, 'debounce not elapsed')
  await sleep(60)
  assert.equal(parent.steerCalls.length, 1)
  assert.equal(parent.wakeDrivers, 1)
  assert.equal(parent.status, 'running')
  const text = textOf(parent.finishTurn()[0])
  assert.match(text, /auto-wake 1\/4 — 1 background task\(s\) finished/)
  assert.match(text, /subagent c-1: stopReason=completed/)
  assert.ok(text.includes('child-line-25') && text.includes('DONE_OK'), 'last lines of closing message')
  assert.ok(!text.includes('child-line-1\n'), 'head lines not included')
  assert.ok(!text.includes('subagent worker finished (completed)'), 'native summary block dropped')
  h.dispose()
})

await test('subagent: unmarked prompt -> no idle wake; deferred; delivered compactly after real user message', async () => {
  const h = createHarness({ wakeOnComplete: 'marked', batchWindowMs: 30 })
  const parent = new h.Agent('s1')
  const child = new h.Agent('c-2', { origin: 'subagent' })
  child.emitInserted({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Agent main sent a message: do quiet work' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 's1' } })
  parent.followup(settlementNotice('c-2', 'completed', 'quiet result'))
  assert.equal(parent.status, 'idle')
  assert.equal(parent.followupCalls.length, 0)
  await sleep(60)
  assert.equal(parent.steerCalls.length, 0)
  assert.equal(parent.status, 'idle')
  assert.equal(parent.wakeDrivers, 0)
  parent.followup(userMessage('so what?'))
  const claimed = parent.finishTurn()
  assert.equal(claimed.length, 2)
  assert.equal(claimed[0].source.kind, 'wake-gate')
  assert.ok(textOf(claimed[0]).includes('subagent c-2'))
  assert.ok(textOf(claimed[0]).includes('quiet result'))
  assert.ok(!textOf(claimed[0]).includes('auto-wake'))
  assert.equal(claimed[1].source.kind, 'user')
  h.dispose()
})

await test('subagent: busy parent gets compact queue after debounce (native manager steer path intercepted, no steer)', async () => {
  const h = createHarness({ batchWindowMs: 30 })
  const parent = new h.Agent('s1')
  parent.status = 'running'
  const child = new h.Agent('c-3', { origin: 'subagent' })
  child.emitInserted({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Agent main sent a message: watch # dsh:wake' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 's1' } })
  // native path for a busy resident: parent.steer(message) (wakeup=true, next-step)
  parent.steer(settlementNotice('c-3', 'completed', 'busy result'))
  assert.equal(parent.steerCalls.length, 0, 'native steer intercepted before insertion')
  assert.equal(parent.status, 'running')
  await sleep(60)
  assert.equal(parent.steerCalls.length, 0, 'plugin did not steer')
  assert.equal(parent.injectCalls.length, 1, 'plugin queued compact via inject')
  assert.equal(parent.injectCalls[0].source.kind, 'wake-gate')
  assert.ok(!textOf(parent.injectCalls[0]).includes('auto-wake'))
  const text = textOf(parent.nextStep[0])
  assert.match(text, /subagent c-3: stopReason=completed/)
  assert.ok(text.includes('busy result'))
  parent.finishTurn()
  h.dispose()
})

await test('fallback (unwrapped subagent-parent): native wake unavoidable, inserted notice is withdrawn and replaced by one immediate steered wake', async () => {
  const h = createHarness({ batchWindowMs: 40 })
  const parent = new h.Agent('p-sub', { origin: 'subagent' })
  assert.ok(!Object.hasOwn(parent, 'followup'), 'subagent-origin parent is not wrapped')
  assert.ok(!Object.hasOwn(parent, 'steer'), 'subagent-origin parent is not wrapped')
  const child = new h.Agent('c-4', { origin: 'subagent' })
  child.emitInserted({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Agent main sent a message: go # dsh:wake' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'p-sub' } })
  const native = settlementNotice('c-4', 'completed', 'fallback result')
  parent.followup(native)
  // Native followup reached splice: notice inserted, inserted synchronously handled by the plugin:
  // removed the native one and immediately queued steer with the counter (no batch window). wakeDriver called once.
  assert.equal(parent.followupCalls.length, 1, 'native call happened (cannot divert subagent parent)')
  assert.equal(parent.wakeDrivers, 1, 'single driver: plugin steer replaced the latched native wake')
  assert.equal(parent.status, 'running')
  assert.equal(parent.steerCalls.length, 1)
  assert.equal(parent.steerCalls[0].source.kind, 'wake-gate')
  assert.ok(!parent.nextTurn.some((m) => m.id === native.id), 'native notice removed from inbox')
  assert.equal(parent.nextStep.length, 1)
  const text = textOf(parent.finishTurn()[0])
  assert.match(text, /auto-wake 1\/4 — 1 background task\(s\) finished/)
  assert.match(text, /subagent c-4: stopReason=completed/)
  assert.ok(text.includes('fallback result'))
  h.dispose()
})

await test('fallback + unwatched: notice withdrawn and deferred; delivered at next user message (accepted native-wake limitation)', async () => {
  const h = createHarness({ wakeOnComplete: 'marked', batchWindowMs: 40 })
  const parent = new h.Agent('p-sub2', { origin: 'subagent' })
  const child = new h.Agent('c-5', { origin: 'subagent' })
  child.emitInserted({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Agent main sent a message: quiet' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'p-sub2' } })
  const native = settlementNotice('c-5', 'completed', 'quiet fallback')
  parent.followup(native)
  assert.equal(parent.wakeDrivers, 1, 'native wake already started for an unwrapped agent')
  assert.equal(parent.steerCalls.length, 0)
  assert.ok(!parent.nextTurn.some((m) => m.id === native.id), 'native notice removed')
  parent.finishTurn() // native boundary (without our text)
  await sleep(60)
  assert.equal(parent.steerCalls.length, 0)
  assert.equal(parent.status, 'idle')
  parent.followup(userMessage('next'))
  const claimed = parent.finishTurn()
  assert.equal(claimed.length, 2)
  assert.equal(claimed[0].source.kind, 'wake-gate')
  assert.ok(textOf(claimed[0]).includes('quiet fallback'))
  assert.ok(!textOf(claimed[0]).includes('auto-wake'))
  h.dispose()
})

await test('mode off: native behaviour untouched (unmarked job still wakes natively)', async () => {
  const h = createHarness({ wakeOnComplete: 'off' })
  const a = new h.Agent('s1')
  const job = addJob(h, { id: 'n-1', label: 'echo native', owner: 's1', text: 'native\n' })
  a.followup(jobNotice(h, job))
  assert.equal(a.status, 'running')
  assert.equal(a.wakeDrivers, 1)
  assert.equal(a.followupCalls.length, 1)
  const claimed = a.finishTurn()
  assert.equal(claimed.length, 1)
  assert.equal(claimed[0].source.kind, 'tool-jobs')
  h.dispose()
})

await test('mode all: unmarked job wakes idle parent; still batched and budgeted; empty output handled', async () => {
  const h = createHarness({ wakeOnComplete: true, batchWindowMs: 25, maxConsecutiveWakes: 1 })
  const a = new h.Agent('s1')
  const job = addJob(h, { id: 'a-1', label: 'true', owner: 's1', text: '' })
  a.followup(jobNotice(h, job))
  assert.equal(a.status, 'idle')
  await sleep(50)
  assert.equal(a.steerCalls.length, 1)
  const text = textOf(a.finishTurn()[0])
  assert.match(text, /auto-wake 1\/1/)
  assert.match(text, /job a-1 \(bash\): status=completed, exitCode=0/)
  assert.match(text, /stdout\/stderr: \(empty\)/)
  // the second one immediately — limit 1 exhausted
  a.followup(jobNotice(h, addJob(h, { id: 'a-2', label: 'true', owner: 's1', text: 'x\n' })))
  await sleep(45)
  assert.equal(a.steerCalls.length, 1)
  assert.equal(a.status, 'idle')
  h.dispose()
})

await test('enabled:false -> plugin does not subscribe or wrap; native path works', async () => {
  const h = createHarness({ enabled: false })
  assert.equal((h.listeners.get('agent/inbox/inserted') ?? []).length, 0)
  assert.equal((h.listeners.get('agent/created') ?? []).length, 0)
  const a = new h.Agent('s1')
  assert.ok(!Object.hasOwn(a, 'followup'), 'not wrapped when disabled')
  const job = addJob(h, { id: 'd-1', label: 'echo x # dsh:wake', owner: 's1', text: 'x\n' })
  a.followup(jobNotice(h, job))
  assert.equal(a.wakeDrivers, 1, 'native path works as without plugin')
  assert.equal(a.followupCalls.length, 1)
  h.dispose()
})

await test('fail-open: unrecognized notice is left to native path', async () => {
  const h = createHarness({ batchWindowMs: 20 })
  const a = new h.Agent('s1')
  const msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'background job ended; use job_list for id.' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'x completed' } }
  a.followup(msg)
  assert.equal(a.status, 'running')
  assert.equal(a.wakeDrivers, 1)
  assert.equal(a.followupCalls.length, 1)
  await sleep(40)
  assert.equal(a.steerCalls.length, 0)
  assert.equal(a.finishTurn()[0].source.kind, 'tool-jobs')
  h.dispose()
})

await test('maxOutputBytes caps the tail in UTF-8 bytes without breaking characters', async () => {
  const h = createHarness({ batchWindowMs: 20, tailLines: 50, maxOutputBytes: 300 })
  const a = new h.Agent('s1')
  const text = Array.from({ length: 100 }, (_, i) => `line-${i + 1}-` + 'x'.repeat(10)).join('\n')
  const job = addJob(h, { id: 'big-1', label: 'big # dsh:wake', owner: 's1', text })
  a.followup(jobNotice(h, job))
  await sleep(50)
  const body = textOf(a.finishTurn()[0])
  const tailStart = body.indexOf('stdout/stderr (last')
  const tail = body.slice(body.indexOf('\n', tailStart) + 1, body.indexOf('(automatic notification'))
  // strip the two-space indentation of formatting lines — it is not part of the output budget
  const rawTail = tail.trimEnd().split('\n').map((l) => (l.startsWith('  ') ? l.slice(2) : l)).join('\n')
  assert.ok(Buffer.byteLength(rawTail, 'utf8') <= 303, 'tail within byte cap (+ellipsis): ' + Buffer.byteLength(rawTail, 'utf8'))
  assert.ok(tail.includes('line-100-'), 'newest line present')
  assert.ok(!tail.includes('line-1-'), 'old lines dropped')
  assert.ok(!tail.includes('\uFFFD'), 'no broken UTF-8')
  h.dispose()
})

await test('dispose: clears timer, removes listeners and restores original methods (native path works again)', async () => {
  const h = createHarness({ batchWindowMs: 40 })
  const a = new h.Agent('s1')
  const job = addJob(h, { id: 'e-1', label: 'echo x # dsh:wake', owner: 's1', text: 'x\n' })
  a.followup(jobNotice(h, job))
  assert.equal(a.status, 'idle')
  h.dispose()
  assert.ok(!Object.hasOwn(a, 'followup'), 'own wrapper removed')
  assert.ok(!Object.hasOwn(a, 'steer'), 'own wrapper removed')
  assert.ok(!Object.hasOwn(a, 'inject'), 'own wrapper removed')
  await sleep(70)
  assert.equal(a.steerCalls.length, 0)
  assert.equal((h.listeners.get('agent/inbox/inserted') ?? []).length, 0)
  assert.equal((h.listeners.get('agent/created') ?? []).length, 0)
  assert.equal((h.listeners.get('agent/disposed') ?? []).length, 0)
  // after dispose the plugin no longer interferes
  const job2 = addJob(h, { id: 'e-2', label: 'echo y', owner: 's1', text: 'y\n' })
  a.followup(jobNotice(h, job2))
  assert.equal(a.wakeDrivers, 1)
  assert.equal(a.finishTurn()[0].source.kind, 'tool-jobs')
})

await test('agent created before apply is intercepted via registry.list()', async () => {
  let pre = null
  const h = createHarness({ batchWindowMs: 20 }, {
    beforeApply({ Agent, agents }) { pre = new Agent('pre-1'); agents.push(pre) },
  })
  assert.ok(pre, 'pre-existing agent constructed')
  assert.ok(h.agents.includes(pre), 'pre-existing agent registered before apply')
  assert.ok(Object.hasOwn(pre, 'followup'), 'pre-existing agent wrapped on activation')
  const job = addJob(h, { id: 'pre-job', label: 'work # dsh:wake', owner: 'pre-1', text: 'pre-out\n' })
  pre.followup(jobNotice(h, job))
  assert.equal(pre.status, 'idle', 'native followup intercepted')
  assert.equal(pre.followupCalls.length, 0)
  await sleep(45)
  assert.equal(pre.steerCalls.length, 1)
  assert.match(textOf(pre.finishTurn()[0]), /auto-wake 1\/4/)
  h.dispose()
  assert.ok(!Object.hasOwn(pre, 'followup'))
})

await test('agent/disposed clears state and wrappers', async () => {
  const h = createHarness({ batchWindowMs: 40 })
  const a = new h.Agent('s1')
  const job = addJob(h, { id: 'g-1', label: 'work # dsh:wake', owner: 's1', text: 'g\n' })
  a.followup(jobNotice(h, job)) // pending wake
  for (const fn of [...(h.listeners.get('agent/disposed') ?? [])]) fn({ agent: a })
  assert.ok(!Object.hasOwn(a, 'followup'), 'wrapper removed on dispose')
  await sleep(70)
  assert.equal(a.steerCalls.length, 0, 'pending timer cleared on agent disposal')
  assert.equal(a.status, 'idle')
  h.dispose()
})

await test('steer failure rollback: budget restored and notice deferred, delivered after user message', async () => {
  const h = createHarness({ batchWindowMs: 20, maxConsecutiveWakes: 1 })
  class BrokenSteerAgent extends h.Agent {
    steer(message) {
      if (message.source?.kind === 'wake-gate') { this.steerCalls.push(message); throw new Error('steer boom') }
      return super.steer(message)
    }
  }
  const a = new BrokenSteerAgent('broken-1')
  const job = addJob(h, { id: 'h-1', label: 'work # dsh:wake', owner: 'broken-1', text: 'h-out\n' })
  a.followup(jobNotice(h, job))
  assert.equal(a.status, 'idle')
  await sleep(50)
  assert.equal(a.steerCalls.length, 1, 'steer attempted')
  assert.equal(a.status, 'idle')
  assert.ok(h.logs.some((l) => l[0] === 'warn' && String(l[1]).includes('steer to idle agent')), 'failure logged')
  // after user participation the notice is delivered (budget was restored, but steer still throws —
  // inject does not throw; the deferred notice goes out as a queue)
  a.followup(userMessage('check'))
  const claimed = a.finishTurn()
  assert.equal(claimed.length, 2)
  assert.equal(claimed[0].source.kind, 'wake-gate')
  assert.ok(textOf(claimed[0]).includes('h-out'))
  h.dispose()
})

await test('foreign job owner in notice is not touched (fail-open)', async () => {
  const h = createHarness({ batchWindowMs: 20 })
  const a = new h.Agent('s1')
  const job = addJob(h, { id: 'f-1', label: 'x # dsh:wake', owner: 'other', text: 'x\n' })
  const msg = jobNotice(h, job)
  // jobs.get(id, 's1') throws "not owner" -> fail-open: the native call goes through
  a.followup(msg)
  assert.equal(a.wakeDrivers, 1)
  assert.equal(a.followupCalls.length, 1)
  h.dispose()
})

await test('default config: wakeOnComplete defaults to all — unmarked job wakes idle parent (batched, budget 1/4)', async () => {
  const h = createHarness({ batchWindowMs: 25 })
  const a = new h.Agent('s1')
  const job = addJob(h, { id: 'def-1', label: 'echo hi', owner: 's1', text: 'hi-default\n' })
  a.followup(jobNotice(h, job))
  assert.equal(a.status, 'idle', 'native followup intercepted')
  await sleep(55)
  assert.equal(a.steerCalls.length, 1, 'default mode wakes on an unmarked task')
  const text = textOf(a.finishTurn()[0])
  assert.match(text, /auto-wake 1\/4/)
  assert.ok(text.includes('hi-default'))
  h.dispose()
})

await test('auto-background: shell.resolve foreground wait capped at 20s by default; shorter explicit, kill-deadline and non-none onExpiry untouched; dispose restores', async () => {
  const calls = []
  class FakeShell {
    constructor() {
      this.config = { timeoutMs: { get: () => 120000 } }
    }
    resolve(request) {
      calls.push(request)
      return { ...request, timeoutMs: request.timeoutMs ?? 120000 }
    }
  }
  const shell = new FakeShell()
  const original = shell.resolve
  const h = createHarness({}, { shell })
  assert.ok(Object.hasOwn(shell, 'resolve'), 'resolve is wrapped as an own property')
  assert.ok(Object.getOwnPropertyDescriptor(shell, 'resolve').configurable, 'wrapper is configurable')

  shell.resolve({ command: 'sleep 25 && echo wake_ok', onExpiry: 'none' })
  assert.equal(calls[0].timeoutMs, 20000, 'default foreground wait capped to 20s')
  assert.equal(calls[0].onExpiry, 'none', 'promotion semantics kept')
  assert.equal(calls[0].command, 'sleep 25 && echo wake_ok')

  shell.resolve({ command: 'quick', onExpiry: 'none', timeoutMs: 5000 })
  assert.equal(calls[1].timeoutMs, 5000, 'shorter explicit timeout kept')

  shell.resolve({ command: 'long', onExpiry: 'none', timeoutMs: 90000 })
  assert.equal(calls[2].timeoutMs, 20000, 'longer explicit timeout capped')

  shell.resolve({ command: 'kill-deadline', timeoutMs: 500 })
  assert.equal(calls[3].timeoutMs, 500, 'kill-deadline request untouched')

  shell.resolve({ command: 'kill-deadline-default' })
  assert.equal('timeoutMs' in calls[4], false, 'request without onExpiry untouched')

  shell.resolve({ command: 'promote', onExpiry: 'promote', timeoutMs: 90000 })
  assert.equal(calls[5].timeoutMs, 90000, 'non-none onExpiry untouched')

  shell.resolve({ command: 'explicit-bg', onExpiry: 'none', runInBackground: true })
  assert.equal(calls[6].timeoutMs, 20000, 'explicit background call has no foreground wait anyway')

  h.dispose()
  assert.equal(shell.resolve, original, 'original resolve restored on dispose')
  assert.equal(Object.hasOwn(shell, 'resolve'), false, 'own wrapper property removed')
})

await test('auto-background: autoBackgroundAfterMs overrides the threshold; false disables wrapping entirely', async () => {
  const calls = []
  class FakeShell {
    constructor() {
      this.config = { timeoutMs: { get: () => 120000 } }
    }
    resolve(request) {
      calls.push(request)
      return { ...request, timeoutMs: request.timeoutMs ?? 120000 }
    }
  }
  const shell1 = new FakeShell()
  const h1 = createHarness({ autoBackgroundAfterMs: 5000 }, { shell: shell1 })
  shell1.resolve({ command: 'x', onExpiry: 'none' })
  shell1.resolve({ command: 'y', onExpiry: 'none', timeoutMs: 8000 })
  assert.equal(calls[0].timeoutMs, 5000)
  assert.equal(calls[1].timeoutMs, 5000)
  h1.dispose()

  const shell2 = new FakeShell()
  const original = shell2.resolve
  const h2 = createHarness({ autoBackgroundAfterMs: false }, { shell: shell2 })
  assert.equal(shell2.resolve, original, 'disabled: resolve not wrapped')
  shell2.resolve({ command: 'z', onExpiry: 'none' })
  assert.equal('timeoutMs' in calls[2], false, 'request passed through unchanged')
  h2.dispose()
})

await test('enabled:false disables auto-background too (shell.resolve not wrapped)', () => {
  class FakeShell {
    constructor() {
      this.config = { timeoutMs: { get: () => 120000 } }
    }
    resolve(request) {
      return request
    }
  }
  const shell = new FakeShell()
  const original = shell.resolve
  const h = createHarness({ enabled: false }, { shell })
  assert.equal(shell.resolve, original)
  h.dispose()
})

await test('budget: maxConsecutiveWakes -1 means unlimited auto-wakes (header n/∞)', async () => {
  const h = createHarness({ batchWindowMs: 10, maxConsecutiveWakes: -1 })
  const a = new h.Agent('s1')
  for (let n = 1; n <= 6; n += 1) {
    const job = addJob(h, { id: `u-${n}`, label: `echo ${n} # dsh:wake`, owner: 's1', text: `out-${n}\n` })
    const before = a.steerCalls.length
    a.followup(jobNotice(h, job))
    await sleep(35)
    assert.equal(a.steerCalls.length, before + 1, `wake #${n} steered`)
    assert.equal(a.wakeDrivers, n, `driver #${n}`)
    const claimed = a.finishTurn()
    assert.equal(claimed.length, 1)
    assert.match(textOf(claimed[0]), new RegExp(`auto-wake ${n}/∞ — 1 background task\\(s\\) finished`))
    assert.ok(textOf(claimed[0]).includes(`job u-${n}`))
  }
  h.dispose()
})

function ruleNumbersIn(text) {
  return text
    .split('\n')
    .filter((line) => /^\d+\. /.test(line))
    .map((line) => Number(line.slice(0, line.indexOf('.'))))
}

await test('instructions: system prompt section registered once with stable name/order; text covers the workflow; disposed with plugin', () => {
  const h = createHarness({})
  assert.equal(h.promptSections.length, 1, 'exactly one section registered')
  const entry = h.promptSections[0]
  const def = entry.definition
  assert.equal(def.name, INSTRUCTION_SECTION_NAME)
  assert.equal(def.name, 'wake-gate:instructions')
  assert.equal(def.order, INSTRUCTION_SECTION_ORDER)
  assert.equal(def.interpolate, false, 'no prompt-variable interpolation')
  assert.equal(typeof def.text, 'function', 'text is a live callback')
  assert.ok(typeof def.replacement === 'string' && def.replacement.includes('[dsh-wake-gate]'))
  assert.ok(typeof def.retirement === 'string' && def.retirement.includes('no longer apply'))
  const text = def.text()
  assert.ok(text.startsWith('## Background tasks: dsh-wake-gate'))
  assert.ok(text.includes('currently 20s'), 'auto-background timer from current settings')
  assert.ok(text.includes('do not estimate how long they will take'))
  assert.ok(text.includes('do not wait for it and do not poll it'))
  assert.ok(text.includes('end your turn'))
  assert.ok(text.includes('Background subagents (subagent, subagent_fork)'))
  assert.ok(text.includes('no shell sleep, no cyclic wait_agent'))
  assert.ok(text.includes('[dsh-wake-gate] auto-wake n/limit'))
  assert.ok(text.includes('limited to 4 in a row without a new user message'))
  assert.ok(text.includes('end your turn again'))
  assert.ok(text.includes('on the plugin page in DSH. Do not change them or ask the user'))
  assert.ok(!text.includes('{{'), 'no template placeholders')
  assert.deepEqual(ruleNumbersIn(text), [1, 2, 3, 4, 5, 6], 'all mode: rules numbered consecutively without gaps')
  assert.equal(entry.disposed, false)
  h.dispose()
  assert.equal(entry.disposed, true, 'section disposer called on plugin dispose')
})

await test('instructions: text follows live (volatile) settings: all → marked → off, budgets, unlimited, auto-background off', () => {
  let mode = 'all'
  let marker = 'dsh:wake'
  let autoMs = 20000
  let maxWakes = 4
  const liveConfig = {
    wakeOnComplete: { get: () => mode },
    marker: { get: () => marker },
    autoBackgroundAfterMs: { get: () => autoMs },
    maxConsecutiveWakes: { get: () => maxWakes },
  }
  const h = createHarness(liveConfig)
  assert.equal(h.promptSections.length, 1)
  const def = h.promptSections[0].definition
  let t = def.text()
  assert.ok(t.includes('auto-wake n/limit'))
  assert.ok(!t.includes('explicitly marked tasks'))
  assert.ok(t.includes('limited to 4 in a row'))

  mode = 'marked'
  marker = 'WAKE_39'
  t = def.text()
  assert.ok(t.includes('Auto-wake is limited to explicitly marked tasks'))
  assert.ok(t.includes('"WAKE_39"'), 'marker from live settings')
  assert.deepEqual(ruleNumbersIn(t), [1, 2, 3, 4, 5, 6, 7], 'marked mode: seven rules numbered consecutively')

  mode = 'all'
  marker = 'dsh:wake'
  maxWakes = -1
  assert.ok(def.text().includes('unlimited (-1 in settings)'))
  maxWakes = 0
  assert.ok(def.text().includes('automatic-wake limit is currently 0'))
  maxWakes = 7
  assert.ok(def.text().includes('limited to 7 in a row'))

  autoMs = 0
  t = def.text()
  assert.ok(t.includes('automatic backgrounding of long shell commands is currently disabled in settings'))
  assert.ok(t.includes('use the shell tool\'s own background option'))

  autoMs = 20000
  mode = 'off'
  t = def.text()
  assert.ok(t.includes('wake management is currently off'))
  assert.ok(t.includes('standard DSH format'))
  assert.ok(!t.includes('[dsh-wake-gate] auto-wake n/limit'))
  assert.ok(!t.includes('explicitly marked tasks'))
  assert.deepEqual(ruleNumbersIn(t), [1, 2, 3, 4, 5], 'off mode: five rules numbered consecutively')

  autoMs = 0
  assert.equal(def.text(), '', 'nothing active → empty section text')
  autoMs = 1500
  assert.ok(def.text().includes('currently 1.5s'), 'fractional seconds are formatted')
  h.dispose()
})

await test('instructions: buildOperatingInstructions is pure and handles edge states', () => {
  assert.equal(buildOperatingInstructions({ mode: 'off', marker: 'x', autoBackgroundMs: 0, maxWakes: 4 }), '')
  const markedOff = buildOperatingInstructions({ mode: 'off', marker: 'm', autoBackgroundMs: 20000, maxWakes: 4 })
  assert.ok(markedOff.includes('currently 20s'))
  assert.ok(markedOff.includes('wake management is currently off'))
  const marked = buildOperatingInstructions({ mode: 'marked', marker: 'm', autoBackgroundMs: 0, maxWakes: -1 })
  assert.ok(marked.includes('explicitly marked tasks'))
  assert.ok(marked.includes('"m"'))
  assert.ok(marked.includes('automatic backgrounding of long shell commands is currently disabled'))
  assert.ok(marked.includes('unlimited (-1 in settings)'))
  assert.ok(!marked.includes('Consecutive automatic wakes are limited to'))
})

await test('instructions: enabled:false registers no section; missing systemPrompt service does not break the plugin', async () => {
  const h1 = createHarness({ enabled: false })
  assert.equal(h1.promptSections.length, 0)
  h1.dispose()

  const h2 = createHarness({ batchWindowMs: 10 }, { withoutSystemPrompt: true })
  assert.equal(h2.promptSections.length, 0)
  const a = new h2.Agent('s1')
  const job = addJob(h2, { id: 'ns-1', label: 'echo ns', owner: 's1', text: 'still works\n' })
  const before = a.steerCalls.length
  a.followup(jobNotice(h2, job))
  await sleep(30)
  assert.equal(a.steerCalls.length, before + 1, 'notifications still work without systemPrompt')
  h2.dispose()
})

let failed = 0
for (const [status, name, err] of results) {
  console.log(`${status}  ${name}`)
  if (err) { failed += 1; console.log('      ', err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n       ') : err) }
}
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exitCode = failed ? 1 : 0
