import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, name, inject } from '../index.js'
import { applyTaskState as fold, MAX_BUDGET_MS, STATE_VERSION } from '../lib/core.js'

const realDateNow = Date.now
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

// A small host fake exercises our extension-point contracts; it is not a full DSH runtime.
function harness() {
  let state = { version: STATE_VERSION, task: null }
  const tools = new Map()
  const contexts = []
  const listener = {}
  const disposers = []
  const registered = { projection: 0, prompt: 0, tools: 0, events: 0, effect: 0, guard: 0 }
  const ctx = {
    sessionProjections: { async register(def) {
      registered.projection++
      state = def.init()
      return { stateOf(session) {
        assert.equal(session.id, 'agent-1')
        return state
      } }
    } },
    systemPrompt: { context(def) {
      registered.prompt++
      contexts.push(def)
      const dispose = () => contexts.splice(contexts.indexOf(def), 1)
      disposers.push(dispose)
      return dispose
    } },
    tools: {
      register(def) {
        registered.tools++
        tools.set(def.name, def)
        const dispose = () => tools.delete(def.name)
        disposers.push(dispose)
        return dispose
      },
      guard() { registered.guard++ }, // the plugin must never install a blocking guard
    },
    on(event, fn) {
      registered.events++
      listener[event] = fn
      const dispose = () => delete listener[event]
      disposers.push(dispose)
      return dispose
    },
    effect(fn) {
      registered.effect++
      const iterator = fn()
      const step = iterator.next()
      disposers.push(() => {
        if (typeof step.value === 'function') step.value()
        assert.equal(iterator.next().done, true, 'one teardown yield')
      })
      return () => {}
    },
  }
  const agent = { id: 'agent-1', session: { id: 'agent-1' }, status: 'running', cancelCalls: [], cancel(cause) { this.cancelCalls.push(cause) } }
  /** Feed a direct human message through the same pure fold used by the durable projection. */
  function human(text, seq, time) {
    const event = { type: 'user/message', seq, time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
    state = fold(state, event)
    return event
  }
  function event(type, data = {}) {
    const ev = { type, seq: 10000, time: Date.now(), data }
    state = fold(state, ev)
    return ev
  }
  return { ctx, tools, contexts, agent, disposers, registered, human, event, get state() { return state }, listener }
}

/** Replace the wall clock and timer primitives to prove the plugin schedules no timers. */
async function withFakeTimers(fn) {
  let now = realDateNow()
  let next = 1
  const tasks = new Map()
  function advance(ms) { now += ms }
  Date.now = () => now
  globalThis.setTimeout = (fn, delay) => {
    const id = next++
    tasks.set(id, { id, fn, at: now + delay })
    return { id, unref() {} }
  }
  globalThis.clearTimeout = id => { tasks.delete(id?.id) }
  try { await fn({ advance, tasks, get now() { return now } }) }
  finally { Date.now = realDateNow; globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout }
}

function disposable(h) { for (const d of [...h.disposers].reverse()) d() }

test('plugin registers only the clock context and tool: no timers, guard, or turn interception', async () => {
  assert.equal(name, 'task-clock')
  assert.deepEqual(inject, ['sessionProjections', 'systemPrompt', 'tools'])
  const h = harness()
  await apply(h.ctx)
  assert.equal(h.registered.projection, 1)
  assert.equal(h.registered.prompt, 1)
  assert.equal(h.registered.tools, 1)
  assert.equal(h.registered.guard, 0, 'no tool-call blocking guard')
  assert.equal(h.contexts[0].required, true)
  assert.equal(h.contexts[0].interpolate, false)
  assert.equal(h.contexts[0].name, 'task-clock')
  assert.equal(h.contexts[0].text({}), '')
  assert.deepEqual(Object.keys(h.listener), ['agent/disposed'], 'no pre-step, status, or session enforcement hooks')
  const tool = h.tools.get('task_clock')
  assert.match(tool.description, /SOFT best-effort/)
  assert.match(tool.description, /Ordinary time requirements are soft pacing goals, never forced stops/)
  assert.match(tool.description, /a correct, complete result has priority and honest overtime is acceptable/)
  assert.match(tool.description, /Supported targets are 10 seconds to 12 hours/)
  assert.match(tool.description, /must be ignored: do not set a target; tell the user plainly it was ignored and why/)
  assert.match(tool.description, /never re-set an allowance the context already captured/)
  assert.match(tool.description, /never auto-cancels/)
  assert.equal(tool.host, undefined, 'default local host')
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.deepEqual(tool.parameters.properties.anchor.enum, ['now', 'task-start'])
  assert.match(tool.parameters.properties.seconds.description, /from 10 to 43200 \(12 hours\)/)
  disposable(h)
})

test('runtime context measures real wall time and treats a reached target as soft guidance', async () => {
  await withFakeTimers(async ({ advance, tasks }) => {
    const h = harness()
    await apply(h.ctx)
    const start = Date.now()
    h.human('任务耗时测试：请在 10 分钟以内给出答案。', 5, start)
    advance(10_000)
    const fresh = h.contexts[0].text({ session: h.agent.session })
    assert.match(fresh, /UTC\+08:00/)
    assert.match(fresh, /Soft time target: 10 min 0 s total/)
    assert.match(fresh, /roughly 5 to 10 minutes remain/)
    assert.doesNotMatch(fresh, /Current local time|Elapsed:|Remaining:/, 'no per-second values in durable context')
    assert.match(fresh, /a correct, complete result has priority/)
    const exact = await h.tools.get('task_clock').execute({ action: 'status' }, { agent: h.agent })
    assert.equal(exact.elapsedMs, 10_000)
    assert.equal(exact.remainingMs, 590_000)
    assert.match(exact.text, /Host clock: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/)
    assert.match(exact.text, /Task elapsed \(wall clock\): 10 s\./)
    assert.match(exact.text, /Remaining to soft target: 9 min 50 s\./)
    assert.equal(tasks.size, 0, 'the clock creates no deadline timer')

    advance(590_000) // 10 minutes total: the soft target has now been reached
    const reached = h.contexts[0].text({ session: h.agent.session })
    assert.match(reached, /soft target has been reached/)
    assert.match(reached, /NOT a forced stop/)
    assert.match(reached, /keep working if you can still make useful progress/)
    assert.match(reached, /never claim unfinished work is complete/)
    assert.doesNotMatch(reached, /host is cancelling|rejects new tool calls|Do not continue work/)
    assert.equal(h.agent.cancelCalls.length, 0, 'the agent is never cancelled')
    assert.equal(tasks.size, 0)
    disposable(h)
  })
})

test('status reports measured values and every declared output field', async () => {
  await withFakeTimers(async ({ advance }) => {
    const h = harness()
    await apply(h.ctx)
    const tool = h.tools.get('task_clock')
    await assert.rejects(tool.execute({ action: 'status' }, { agent: h.agent }), /no direct human task/)
    await assert.rejects(tool.execute({ action: 'status' }, {}), /calling agent/)
    h.human('不限时', 5, Date.now())
    advance(12_345)
    const value = await tool.execute({ action: 'status' }, { agent: h.agent, signal: new AbortController().signal })
    assert.equal(value.hasTask, true)
    assert.equal(value.hasLimit, false)
    assert.equal(value.startedAtMs, Date.now() - 12_345)
    assert.equal(value.elapsedMs, 12_345)
    assert.match(value.text, /Task time target: none/)
    assert.match(value.text, /Elapsed values are host-measured/)
    assert.deepEqual(Object.keys(value).sort(), Object.keys(tool.output.schema.properties).sort())
    for (const key of Object.keys(value)) {
      const type = tool.output.schema.properties[key].type
      assert.equal(typeof value[key], type, key)
      if (type === 'number') assert.ok(Number.isFinite(value[key]), key)
    }
    const content = tool.output.render({ action: 'status' }, value)
    assert.equal(content[0].type, 'text')
    assert.equal(content[0].text, value.text)
    assert.match(value.text, /Host clock: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC\+08:00/)
    assert.match(value.text, /Task elapsed \(wall clock\): 12 s\./)
    disposable(h)
  })
})

test('setting and exceeding a tool target never cancels an agent or prevents more tool calls', async () => {
  await withFakeTimers(async ({ advance, tasks }) => {
    const h = harness()
    await apply(h.ctx)
    const tool = h.tools.get('task_clock')
    const exec = { agent: h.agent }
    const start = Date.now()
    h.human('按这个时间目标尽量完成', 9, start)
    for (const seconds of [undefined, null, '10', NaN, Infinity, 0, -1, MAX_BUDGET_MS / 1000 + 1]) {
      await assert.rejects(tool.execute({ action: 'limit', seconds }, exec), /seconds must be a finite number/)
    }
    const value = await tool.execute({ action: 'limit', seconds: 15 }, exec)
    assert.equal(value.hasLimit, true)
    assert.equal(value.limitMs, 15_000)
    assert.equal(value.targetAtMs, start + 15_000)
    assert.equal(value.exceeded, false)
    assert.match(value.text, /soft best-effort target/)
    assert.match(value.text, /never auto-stop/)
    assert.match(value.text, /Remaining to soft target: 15 s\./)
    advance(14_999)
    assert.equal(h.agent.cancelCalls.length, 0)
    advance(1)
    assert.equal(h.agent.cancelCalls.length, 0, 'reaching the target does not call cancel')
    assert.equal(tasks.size, 0, 'no timeout was scheduled')
    const reached = await tool.execute({ action: 'status' }, exec)
    assert.equal(reached.exceeded, true)
    assert.match(tool.output.render({ action: 'status' }, reached)[0].text, /This is not a stop instruction/)
    advance(60_000)
    const later = await tool.execute({ action: 'status' }, exec)
    assert.equal(later.elapsedMs, 75_000, 'the clock keeps measuring after the target')
    assert.equal(h.agent.cancelCalls.length, 0)
    const fresh = h.contexts[0].text({ session: h.agent.session })
    assert.match(fresh, /keep working if you can still make useful progress/)
    disposable(h)
  })
})

test('clear removes only the target; elapsed measurement and work continue', async () => {
  await withFakeTimers(async ({ advance }) => {
    const h = harness()
    await apply(h.ctx)
    const tool = h.tools.get('task_clock')
    const start = Date.now()
    h.human('2分钟以内', 3, start)
    const cleared = await tool.execute({ action: 'clear' }, { agent: h.agent })
    assert.equal(cleared.hasLimit, false)
    assert.equal(cleared.exceeded, false)
    assert.match(cleared.text, /Cleared the time target/)
    advance(300_000)
    assert.equal(h.agent.cancelCalls.length, 0)
    const status = await tool.execute({ action: 'status' }, { agent: h.agent })
    assert.equal(status.hasLimit, false)
    assert.equal(status.elapsedMs, 300_000)
    assert.equal(status.startedAtMs, start)
    disposable(h)
    // Teardown clears the in-process override; the message-derived soft target is visible again.
    const afterUnload = await tool.execute({ action: 'status' }, { agent: h.agent })
    assert.equal(afterUnload.hasLimit, true)
    assert.equal(afterUnload.limitMs, 120_000)
  })
})

test('task boundary: a closed or exceeded old target never affects a new task or steering', async () => {
  await withFakeTimers(async ({ advance }) => {
    const h = harness()
    await apply(h.ctx)
    const tool = h.tools.get('task_clock')
    h.human('旧任务，2分钟以内完成', 5, Date.now())
    advance(120_000)
    assert.equal(h.agent.cancelCalls.length, 0, 'old task is not cancelled')
    const ended = h.event('turn/end', { turn: 1, reason: { kind: 'completed' } })
    assert.equal(ended.type, 'turn/end')
    advance(180_000)
    let assembled = 0
    const assemble = async () => { assembled++ }
    await assemble()
    assert.equal(assembled, 1)
    const freshStart = Date.now()
    h.human('新任务，3分钟内完成', 20, freshStart)
    const fresh = await tool.execute({ action: 'status' }, { agent: h.agent })
    assert.equal(fresh.startedAtMs, freshStart)
    assert.equal(fresh.limitMs, 180_000)
    assert.equal(fresh.exceeded, false)
    advance(30_000)
    h.human('补充要求，继续使用原来的时间目标', 21, Date.now())
    const steered = await tool.execute({ action: 'status' }, { agent: h.agent })
    assert.equal(steered.startedAtMs, freshStart, 'mid-task steering does not restart the clock')
    assert.equal(steered.limitMs, 180_000, 'a follow-up does not clear the original target')
    advance(150_000)
    assert.equal(h.agent.cancelCalls.length, 0, 'there is no automatic stop at the target')
    const exceeded = await tool.execute({ action: 'status' }, { agent: h.agent })
    assert.equal(exceeded.elapsedMs, 180_000)
    assert.equal(exceeded.exceeded, true)
    disposable(h)
  })
})

test('an accepted mid-task allowance retires a tool override, counts from the follow-up, and keeps context stable inside a band', async () => {
  await withFakeTimers(async ({ advance, tasks }) => {
    const h = harness()
    await apply(h.ctx)
    const tool = h.tools.get('task_clock')
    const exec = { agent: h.agent }
    const start = Date.now()
    h.human('请完成这个任务，最多 20 分钟。', 1, start)
    await tool.execute({ action: 'limit', seconds: 1200, anchor: 'now' }, exec)
    advance(60_000)
    h.human('再给你 3 分钟。', 2, Date.now())

    const status = await tool.execute({ action: 'status' }, exec)
    assert.equal(status.limitMs, 180_000, 'the follow-up replaces the earlier tool override')
    assert.equal(status.targetAtMs, start + 60_000 + 180_000, 'the allowance starts when the follow-up was received')
    assert.equal(status.exceeded, false)
    assert.match(status.text, /Follow-up received at:/)
    assert.match(status.text, /Remaining to soft target: 3 min 0 s\./)

    const context = h.contexts[0].text({ session: h.agent.session })
    assert.match(context, /Soft time target: 3 min 0 s total \(follow-up allowance measured from the follow-up message\)/)
    assert.match(context, /roughly 2 to 5 minutes remain/)
    advance(10_000)
    const sameBandLater = h.contexts[0].text({ session: h.agent.session })
    assert.equal(sameBandLater, context, 'no durable-context churn while the coarse band is unchanged')
    advance(119_000)
    const changedBand = h.contexts[0].text({ session: h.agent.session })
    assert.notEqual(changedBand, context)
    assert.match(changedBand, /roughly 30 seconds to 1 minute remain/)
    advance(51_000) // 180s after the follow-up, 240s after task start
    const reached = await tool.execute({ action: 'status' }, exec)
    assert.equal(reached.exceeded, true)
    assert.equal(reached.elapsedMs, 240_000)
    assert.equal(h.agent.cancelCalls.length, 0)
    assert.equal(tasks.size, 0)
    disposable(h)
  })
})

test('out-of-range human requests are ignored and explained without masking a valid target', async () => {
  await withFakeTimers(async ({ advance, tasks }) => {
    const h = harness()
    await apply(h.ctx)
    const tool = h.tools.get('task_clock')
    const exec = { agent: h.agent }
    const start = Date.now()
    h.human('限时999999999天内完成', 1, start)
    let status = await tool.execute({ action: 'status' }, exec)
    assert.equal(status.hasLimit, false)
    assert.equal(status.exceeded, false)
    assert.equal(status.targetAtMs, 0)
    assert.match(status.text, /was ignored because it is too long, outside the supported soft range/)
    let context = h.contexts[0].text({ session: h.agent.session })
    assert.match(context, /Ignored the requested time limit of .*too long/)
    assert.match(context, /supported soft targets are 10 s to 12 h/)
    assert.match(context, /Tell the user plainly that this time limit was ignored and why; do not enforce it/)
    assert.doesNotMatch(context, /invalid host time|NaN|Infinity|RangeError/)
    advance(7_200_000)
    context = h.contexts[0].text({ session: h.agent.session })
    status = await tool.execute({ action: 'status' }, exec)
    assert.equal(status.hasLimit, false, 'an enormous rejected duration never becomes a target later')
    assert.match(status.text, /Task elapsed \(wall clock\): 2 h 0 min 0 s\./)

    // A valid tool target survives only an ignored follow-up, not an accepted one.
    await tool.execute({ action: 'limit', seconds: 60, anchor: 'now' }, exec)
    advance(10_000)
    h.human('再给你24小时内完成。', 2, Date.now())
    status = await tool.execute({ action: 'status' }, exec)
    assert.equal(status.hasLimit, true)
    assert.equal(status.limitMs, 60_000)
    assert.equal(status.targetAtMs, start + 7_200_000 + 60_000)
    assert.equal(status.exceeded, false)
    assert.match(status.text, /The most recent requested time limit \(24 h 0 min 0 s\) was ignored/)
    advance(50_000)
    status = await tool.execute({ action: 'status' }, exec)
    assert.equal(status.exceeded, true)
    assert.equal(h.agent.cancelCalls.length, 0)
    assert.equal(tasks.size, 0)
    disposable(h)
  })
})

test('tool limits measure from now when anchored to a follow-up and reject durations outside 10 s to 12 h', async () => {
  await withFakeTimers(async ({ advance }) => {
    const h = harness()
    await apply(h.ctx)
    const tool = h.tools.get('task_clock')
    const exec = { agent: h.agent }
    const start = Date.now()
    h.human('先做起来', 1, start)
    advance(100_000)
    for (const seconds of [9.99, 43200.01, 86_400, 1]) {
      await assert.rejects(tool.execute({ action: 'limit', seconds }, exec), /ignore out-of-range requests and tell the user/)
    }
    await assert.rejects(tool.execute({ action: 'limit', seconds: 30, anchor: 'later' }, exec), /anchor must be/)
    const atNow = Date.now()
    const allowed = await tool.execute({ action: 'limit', seconds: 43200, anchor: 'now' }, exec)
    assert.equal(allowed.limitMs, 43_200_000)
    assert.equal(allowed.targetAtMs, atNow + 43_200_000)
    assert.equal(allowed.exceeded, false)
    assert.match(allowed.text, /set via task_clock/)
    assert.match(allowed.text, /Allowance starts at:/)
    const context = h.contexts[0].text({ session: h.agent.session })
    assert.match(context, /Soft time target: 12 h 0 min 0 s total \(set via task_clock\)/)
    assert.match(context, /at least 2 hours remain/)
    assert.doesNotMatch(context, /Follow-up received at:|follow-up allowance measured/)

    const min = await tool.execute({ action: 'limit', seconds: 10, anchor: 'task-start' }, exec)
    assert.equal(min.targetAtMs, start + 10_000)
    assert.equal(min.exceeded, true, 'a task-start limit already reached is reported honestly, not enforced')
    assert.equal(h.agent.cancelCalls.length, 0)
    disposable(h)
  })
})
