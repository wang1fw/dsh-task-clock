import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeBudget, applyTaskState, clockSnapshot, effectiveLimit, formatDuration, formatLocal, inferBudgetMs,
  initTaskState, isTaskState, MAX_BUDGET_MS, MAX_DATE_MS, MIN_BUDGET_MS, PROJECTION_KEY, renderClockContext,
  STATE_VERSION, stateSchema,
} from '../lib/core.js'
import { messageText } from '../lib/core.js'

const MIN = 60_000
const seq = 5
const startedAt = 1_797_742_037_962

function human(text, time = startedAt, atSeq = seq) {
  return { type: 'user/message', seq: atSeq, time, data: { source: { kind: 'user', rpcId: 'test' }, content: [{ type: 'text', text }] } }
}

test('persisted state accepts only the versioned, finite clock schema', () => {
  const empty = initTaskState()
  assert.equal(isTaskState(empty), true)
  assert.equal(stateSchema.safeParse(empty).success, true)
  assert.equal(PROJECTION_KEY, 'task-clock')
  assert.equal(STATE_VERSION, 2)
  for (const invalid of [null, {}, { version: 1, task: null }, { version: 2, task: { seq: -1, startedAt, budgetMs: null, active: true } },
    { version: 2, task: { seq: 5, startedAt: Infinity, budgetMs: null, active: true } },
    { version: 2, task: { seq: 5, startedAt: 8_640_000_000_000_001, budgetMs: null, active: true } },
    { version: 2, task: { seq: 5, startedAt, budgetMs: -1, active: true } }, { version: 2, task: { seq: 5, startedAt, budgetMs: '600000', active: true } },
    { version: 2, task: { seq: 5, startedAt, budgetMs: null } },
    { version: 2, task: { seq: 5, startedAt, budgetMs: null, active: true, budgetRev: -1 } },
    { version: 2, task: { seq: 5, startedAt, budgetMs: null, active: true, ignoredBudget: { budgetMs: 1000, at: startedAt, reason: 'wrong' } } }]) {
    assert.equal(isTaskState(invalid), false)
    assert.equal(stateSchema.safeParse(invalid).success, false)
    assert.throws(() => stateSchema.parse(invalid))
  }
})

test('fold starts only for a direct human message and ignores tool or agent results', () => {
  const initial = initTaskState()
  assert.strictEqual(applyTaskState(initial, { ...human('5 分钟以内'), data: { ...human('5 分钟以内').data, source: { kind: 'agent-message' } } }), initial)
  assert.strictEqual(applyTaskState(initial, { type: 'tool/result', seq, time: startedAt, data: { source: { kind: 'tool' }, content: [{ type: 'text', text: '1 minute' }] } }), initial)
  assert.deepEqual(applyTaskState(initial, human('限时 10 分钟。')), { version: 2, task: { seq, startedAt, budgetMs: 10 * MIN, active: true } })
})

test('turn end closes a task; steering keeps its start, while the next turn starts a fresh task', () => {
  const first = applyTaskState(initTaskState(), human('请在 1 分钟内完成', startedAt, 5))
  assert.strictEqual(applyTaskState(first, human('继续处理，没有新的时限。', startedAt + 30_000, 8)), first, 'steering does not restart the clock or clear its budget')
  const revised = applyTaskState(first, human('改成 2 分钟内完成。', startedAt + 40_000, 9))
  assert.deepEqual(revised.task, { seq: 5, startedAt, budgetMs: 2 * MIN, budgetAt: startedAt + 40_000, budgetRev: 1, active: true })
  const ended = applyTaskState(first, { type: 'turn/end', seq: 10, time: startedAt + 50_000, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(ended.task.active, false)
  assert.equal(ended.task.startedAt, startedAt)
  const second = applyTaskState(ended, human('谢谢，完成了。没有时长限制。', startedAt + 60_000, 23))
  assert.deepEqual(second, { version: 2, task: { seq: 23, startedAt: startedAt + 60_000, budgetMs: null, active: true } })
  const foldedAgain = applyTaskState(second, human('你好', startedAt + 60_000, 24))
  assert.strictEqual(foldedAgain, second, 'a same-task follow-up without a budget does not reset time')
})

test('a mid-task follow-up allowance ("再给你 3 分钟") is measured from when the follow-up arrives', () => {
  const first = applyTaskState(initTaskState(), human('请在 1 分钟内完成', startedAt, 5))
  // 50 seconds into the original task the user grants another 3 minutes.
  const followUpAt = startedAt + 50_000
  for (const phrase of ['再给你3分钟', '我再给你三分钟时间', '时间限制改成2分钟', '可以再给你 30 秒']) {
    const next = applyTaskState(first, human(phrase + '。', followUpAt, 9))
    assert.notStrictEqual(next, first, phrase)
    const snap = clockSnapshot(next, null, followUpAt)
    assert.equal(snap.limit.origin, 'follow-up', phrase)
    assert.equal(snap.limit.fromAt, followUpAt, phrase)
    assert.equal(snap.limit.targetAt, followUpAt + inferBudgetMs(phrase), phrase)
    assert.equal(snap.remainingMs, snap.limit.budgetMs, phrase)
    // The original task start is kept: total elapsed keeps growing.
    assert.equal(snap.elapsedMs, 50_000, phrase)
    assert.equal(snap.exceeded, false, phrase)
  }
  const extended = applyTaskState(first, human('再给你3分钟。', followUpAt, 9))
  const beforeEnd = clockSnapshot(extended, null, followUpAt + 3 * MIN - 1)
  assert.equal(beforeEnd.exceeded, false)
  assert.equal(beforeEnd.remainingMs, 1)
  const atEnd = clockSnapshot(extended, null, followUpAt + 3 * MIN)
  assert.equal(atEnd.exceeded, true)
  assert.equal(atEnd.limit.origin, 'follow-up')
  // A follow-up with the same duration restarts the allowance window at the new message.
  const secondGrantAt = followUpAt + 30_000
  const renewed = applyTaskState(extended, human('再给你3分钟。', secondGrantAt, 10))
  assert.equal(renewed.task.budgetAt, secondGrantAt)
  assert.equal(clockSnapshot(renewed, null, secondGrantAt).remainingMs, 3 * MIN)
  // The follow-up must be a direct human message; agent/tool text cannot grant time.
  assert.strictEqual(applyTaskState(first, { type: 'user/message', seq: 30, time: followUpAt, data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: '再给你3分钟' }] } }), first)
})

test('persisted pre-feature state without budgetAt still validates and uses the task start', () => {
  const legacy = { version: 2, task: { seq, startedAt, budgetMs: 5 * MIN, active: true } }
  assert.equal(isTaskState(legacy), true)
  const snap = clockSnapshot(legacy, null, startedAt + 4 * MIN)
  assert.equal(snap.limit.origin, 'message')
  assert.equal(snap.limit.targetAt, startedAt + 5 * MIN)
  assert.equal(snap.remainingMs, MIN)
  assert.equal(isTaskState({ version: 2, task: { ...legacy.task, budgetAt: 'later' } }), false)
})

test('Chinese budgets recognize decimals, integers, units and ceiling phrases', () => {
  const cases = [
    ['请在10分钟以内完成。', 10 * MIN], ['必须在二十分钟之内交付', 20 * MIN],
    ['这题限时45分钟', 45 * MIN], ['在三小时内解决', 180 * MIN],
    ['给你2小时，务必做完', 120 * MIN], ['最多思考一分钟', MIN], ['不超过5分', 5 * MIN],
    ['九十分钟内完成', 90 * MIN], ['30秒之内回复', 30_000], ['必须在1.5分钟内完成', 90_000],
    ['这题限时半小时', 30 * MIN], ['You have 10 minutes to solve this', 10 * MIN],
    ['Finish within 2 hours.', 120 * MIN], ['At most 45 s allowed.', 45_000],
    ['Please solve the problem in 15 minutes.', 15 * MIN], ['Time limit: 30s.', 30_000],
    ['这是一项 2 minute limit 的测试', 120_000],
  ]
  for (const [message, expected] of cases) assert.equal(inferBudgetMs(message), expected, message)
})

test('budgets in examples, quotes, code, or questions are not assigned', () => {
  const nonBudgets = [
    '你在帮我解决问题时总是会思考很长时间，因此我需要你帮我给你自己写一个看时间的插件。我下达任务之后，你在思考并解决任务的过程中要清晰知道你花了多长时间，比如我要求你10分钟以内解决问题，你就不能思考超过10分钟',
    '举一个10分钟内完成的例子。', '用户说“请在10分钟内完成”，这样解析对吗？',
    'For example, if the user said "finish within 10 minutes", enforce that time limit.',
    '如果要求是 10 分钟以内完成，就按这个规则处理。', 'What does "10 minutes within" mean?',
    '```text\nfinish within 10 minutes\n```',
    '我的建议是：`deadline: 10 minutes`。', '请解释一下“限时 10 分钟”这条规则。',
    'I remember you asked me to solve this under 10 minutes last time.',
    'Do not use a deadline of 10 minutes.', 'Suppose I asked you to finish in 10 minutes.',
    '也许需要做几十分钟的推导。', '没有时长限制。', '请告诉我时间。',
    '解析 “你在 10 分钟以内完成” 这句话。', 'For instance: at most 2 hours.',
  ]
  for (const message of nonBudgets) assert.equal(inferBudgetMs(message), null, message)
})

test('imperative deadline phrases and the tightest explicit budget are recognized', () => {
  const cases = [
    ['任务开始。10分钟内给出答案。', 10 * MIN], ['你有30分钟，10分钟以内完成', 10 * MIN],
    ['思考不能超过 12 分钟；另外有别的任务要1小时。你的任务是2小时内交付', 12 * MIN],
    ['不用半小时，20分钟以内完成', 20 * MIN], ['请在一刻钟内完成', null],
    ['最多花一秒', null], ['最多花十秒', 10_000], ['10ms 内完成', null], ['你有一个小时，另外有件事要30分钟', 3_600_000],
    ['再给你3分钟。', 3 * MIN], ['我再给你三分钟时间', 3 * MIN], ['时间限制改成2分钟', 2 * MIN],
  ]
  for (const [message, expected] of cases) assert.equal(inferBudgetMs(message), expected, message)
})

test('clock arithmetic accounts for model time, tool time, and wait using one wall clock', () => {
  const state = { version: 2, task: { seq, startedAt, budgetMs: 10 * MIN, active: true } }
  const tickAt = (delta, override) => clockSnapshot(state, override, startedAt + delta)
  assert.equal(tickAt(0).remainingMs, 10 * MIN)
  assert.equal(tickAt(7 * MIN + 342).remainingMs, 3 * MIN - 342)
  assert.equal(tickAt(10 * MIN).exceeded, true)
  assert.equal(tickAt(11 * MIN).exceeded, true)
  assert.equal(tickAt(11 * MIN).remainingMs, 0)
  assert.equal(formatDuration(tickAt(7 * MIN + 342).remainingMs, { roundUp: true }), '3 min 0 s')
  assert.equal(clockSnapshot(state, null, startedAt - 500).elapsedMs, 0)
  const noBudget = { version: 2, task: { seq, startedAt, budgetMs: null, active: true } }
  assert.deepEqual(clockSnapshot(noBudget, null, startedAt + 5 * MIN).limit, null)
  assert.equal(clockSnapshot(noBudget, null, startedAt + 5 * MIN).elapsedMs, 5 * MIN)
})

test('out-of-range requests are ignored, never stored as a budget, and explained with a stable marker', () => {
  assert.equal(MIN_BUDGET_MS, 10_000)
  assert.equal(MAX_BUDGET_MS, 12 * 60 * 60 * 1000)
  assert.equal(inferBudgetMs('限时999999999天'), null)
  assert.equal(inferBudgetMs('24小时内完成'), null)
  assert.equal(inferBudgetMs('1秒内完成'), null)
  for (const [text, reason] of [['24小时内完成', 'too-long'], ['1秒内完成', 'too-short'], ['限时999999999天', 'too-long']]) {
    const first = applyTaskState(initTaskState(), human(text))
    assert.equal(first.task.budgetMs, null, text)
    assert.equal(first.task.ignoredBudget.reason, reason, text)
    assert.equal(isTaskState(first), true, text)
    const snap = clockSnapshot(first, null, startedAt + 2 * 60_000)
    assert.equal(snap.limit, null, text)
    assert.equal(snap.ignoredBudget.reason, reason, text)
    const context = renderClockContext(snap, 'Asia/Shanghai')
    assert.match(context, /Ignored the requested time limit of /, text)
    assert.match(context, /Tell the user plainly that this time limit was ignored and why; do not enforce it/, text)
    // Same accepted state still renders the same context as the marker moves (stable, no per-second churn).
    assert.equal(renderClockContext(clockSnapshot(first, null, startedAt + 3 * 60_000), 'Asia/Shanghai'), context, text)
  }
  // Endpoints are accepted.
  assert.equal(inferBudgetMs('10秒内完成'), MIN_BUDGET_MS)
  assert.equal(inferBudgetMs('限时12小时'), MAX_BUDGET_MS)
  // A valid budget in the same message wins over an extreme alternative.
  assert.equal(inferBudgetMs('24小时内完成，最好30分钟内完成'), 30 * MIN)
  // A later follow-up with no numeric budget clears the old ignored marker.
  const rejected = applyTaskState(initTaskState(), human('24小时内完成'))
  assert.strictEqual(applyTaskState(rejected, human('继续，谢谢', startedAt + 5000, 7)), rejected)
  const accepted = applyTaskState(rejected, human('时间限制改成30分钟', startedAt + 6000, 8))
  assert.equal(accepted.task.budgetMs, 30 * MIN)
  assert.equal(accepted.task.ignoredBudget, undefined)
  assert.equal(accepted.task.budgetRev, 1)
})

test('an ignored follow-up leaves an earlier accepted target untouched', () => {
  const base = applyTaskState(initTaskState(), human('请在10分钟内完成'))
  for (const phrase of ['再给你1秒', '限时24小时', '再给你999999999天']) {
    const next = applyTaskState(base, human(phrase, startedAt + 60_000, 9))
    assert.equal(next.task.budgetMs, 10 * MIN, phrase)
    assert.equal(next.task.budgetAt, undefined, phrase)
    assert.equal(next.task.budgetRev, undefined, phrase)
    assert.deepEqual(next.task.ignoredBudget, { ...analyzeBudget(phrase).ignored, at: startedAt + 60_000 })
    assert.equal(clockSnapshot(next, null, startedAt + 2 * MIN).limit.budgetMs, 10 * MIN)
    const context = renderClockContext(clockSnapshot(next, null, startedAt + 2 * MIN), 'UTC')
    assert.match(context, /an earlier target, if any, is unchanged/)
  }
  // The parser itself reports the rejected amount and category without persisting it.
  assert.deepEqual(analyzeBudget('再给你1秒'), { budgetMs: null, ignored: { budgetMs: 1000, reason: 'too-short' } })
  assert.deepEqual(analyzeBudget('限时999999999天'), { budgetMs: null, ignored: { budgetMs: 86_399_999_913_600_000, reason: 'too-long' } })
})

test('legacy or corrupted oversized budgets never reach Date or throw from rendering', () => {
  const huge = { version: 2, task: { seq, startedAt, budgetMs: 86_399_999_913_600_000, active: true } }
  assert.equal(effectiveLimit(huge, null), null)
  const snap = clockSnapshot(huge, null, startedAt + 5 * MIN)
  assert.equal(snap.limit, null)
  assert.equal(snap.elapsedMs, 5 * MIN)
  assert.doesNotThrow(() => renderClockContext(snap, 'Asia/Shanghai'))
  assert.match(formatLocal(Number.POSITIVE_INFINITY), /invalid host time/)
  assert.equal(formatLocal(MAX_DATE_MS, 'UTC'), '275760-09-13 00:00:00 UTC')
  // Only the supported window is used for messages, and a persisted state just past the window is ignored.
  const boundary = { version: 2, task: { seq, startedAt, budgetMs: MAX_BUDGET_MS + 1, active: true } }
  assert.equal(effectiveLimit(boundary, null), null)
})

test('an explicit tool limit replaces only this task, and clear removes only the limit', () => {
  const state = { version: 2, task: { seq, startedAt, budgetMs: 10 * MIN, active: true } }
  const shorter = { taskSeq: seq, kind: 'limit', seconds: 90 }
  assert.equal(effectiveLimit(state, shorter).budgetMs, 90_000)
  assert.equal(effectiveLimit(state, shorter).origin, 'tool')
  assert.equal(effectiveLimit(state, { taskSeq: 20, kind: 'limit', seconds: 1 }).budgetMs, 10 * MIN)
  const cleared = effectiveLimit(state, { taskSeq: seq, kind: 'unlimited' })
  assert.equal(cleared, null)
  assert.equal(clockSnapshot(state, { taskSeq: seq, kind: 'unlimited' }, startedAt + 60_000).elapsedMs, 60_000)
  assert.equal(effectiveLimit(state, shorter).budgetMs, 90_000)
  assert.equal(effectiveLimit(state, { taskSeq: seq, kind: 'limit', seconds: -1 }).origin, 'message')
  assert.equal(effectiveLimit(state, null).origin, 'message')
  assert.equal(effectiveLimit(state, { taskSeq: seq, kind: 'limit', seconds: 9 }).origin, 'message')
  assert.equal(effectiveLimit(state, { taskSeq: seq, kind: 'limit', seconds: MAX_BUDGET_MS / 1000 + 1 }).origin, 'message')
  assert.equal(effectiveLimit(state, { ...shorter, fromAt: startedAt + 2 * MIN, targetAt: startedAt + 3.5 * MIN }).fromAt, startedAt + 2 * MIN)
  // An override ties to a budget revision: a human change of allowance retires it.
  const revised = applyTaskState(state, human('再给你3分钟。', startedAt + 2 * MIN, 9))
  assert.equal(revised.task.budgetRev, 1)
  const stale = { taskSeq: seq, kind: 'limit', seconds: 90, budgetRev: 0 }
  assert.equal(effectiveLimit(revised, stale).origin, 'follow-up')
  assert.equal(effectiveLimit(revised, stale).budgetMs, 3 * MIN)
  const rc = effectiveLimit(state, { taskSeq: seq, kind: 'limit', seconds: 90, budgetRev: 0 })
  assert.equal(rc.origin, 'tool')
  assert.equal(rc.fromAt, startedAt)
  assert.equal(rc.targetAt, startedAt + 90_000)
  // A persisted budget only covers the supported range; a legacy 1000-second budget still works.
  assert.equal(effectiveLimit(state, null).budgetMs, 10 * MIN)
})

test('context is stable within a remaining-time band and grants no automatic stop', () => {
  const initial = renderClockContext(clockSnapshot(initTaskState(), null, startedAt), 'UTC')
  assert.match(initial, /No task is being timed/)
  assert.equal(renderClockContext(clockSnapshot(initTaskState(), null, startedAt + 7200_000), 'UTC'), initial)
  const unlimited = renderClockContext(clockSnapshot({ version: 2, task: { seq, startedAt, budgetMs: null, active: true } }, null, startedAt + 5000), 'UTC')
  assert.match(unlimited, /Soft time target: none/)
  assert.match(unlimited, /Task started on the host clock/)
  assert.match(unlimited, /Call task_clock action "status" for the host-measured elapsed time/)
  assert.equal(renderClockContext(clockSnapshot({ version: 2, task: { seq, startedAt, budgetMs: null, active: true } }, null, startedAt + 90_000), 'UTC'), unlimited)
  const state = { version: 2, task: { seq, startedAt, budgetMs: 10 * MIN, active: true } }
  const fresh = renderClockContext(clockSnapshot(state, null, startedAt + 3 * MIN + 20_000), 'Asia/Shanghai')
  assert.match(fresh, /roughly 5 to 10 minutes remain/)
  assert.match(fresh, /Soft time target: 10 min 0 s total \(specified in the task message\)/)
  assert.doesNotMatch(fresh, /Elapsed: 3 min 20 s|Remaining: 6 min 40 s|Current local time/)
  assert.match(fresh, /a correct, complete result has priority/)
  // Cross a band: text changes once, then is stable again.
  assert.notEqual(renderClockContext(clockSnapshot(state, null, startedAt + 6 * MIN), 'Asia/Shanghai'), fresh)
  assert.equal(renderClockContext(clockSnapshot(state, null, startedAt + 6 * MIN), 'Asia/Shanghai'), renderClockContext(clockSnapshot(state, null, startedAt + 7 * MIN + 59_000), 'Asia/Shanghai'))
  const last = renderClockContext(clockSnapshot(state, null, startedAt + 10 * MIN - 1), 'UTC')
  assert.match(last, /less than 30 seconds remain/)
  assert.doesNotMatch(last, /soft target has been reached/)
  const reached = renderClockContext(clockSnapshot(state, null, startedAt + 10 * MIN), 'UTC')
  assert.match(reached, /soft target has been reached/)
  assert.match(reached, /NOT a forced stop/)
  assert.match(reached, /keep working if you can still make useful progress/)
  assert.match(reached, /never claim unfinished work is complete/)
  assert.doesNotMatch(reached, /Remaining:|host is cancelling|rejects new tool calls/)
  assert.match(fresh, /The target is a soft best-effort goal, never a forced stop: a correct, complete result has priority; report overruns honestly/)
  assert.match(fresh, /The host never auto-cancels or blocks work on expiry/)
  assert.equal(renderClockContext(clockSnapshot(state, null, startedAt + 25 * MIN), 'UTC'), reached, 'exceeded context is stable too')
  const closed = renderClockContext(clockSnapshot({ version: 2, task: { seq, startedAt, budgetMs: 10 * MIN, active: false } }, null, startedAt + 11 * MIN), 'UTC')
  assert.match(closed, /No task is active/)
  assert.doesNotMatch(closed, /Target time|remaining/)
  assert.equal(renderClockContext(clockSnapshot({ version: 2, task: { seq, startedAt, budgetMs: 10 * MIN, active: false } }, null, startedAt + 99 * 60 * 1000), 'UTC'), closed)
  // Follow-up allowance: the remaining time is measured from the follow-up, not the task start.
  const followUpAt = startedAt + 2 * MIN
  const steering = applyTaskState(state, human('再给你3分钟。', followUpAt, 9))
  const followUp = clockSnapshot(steering, null, followUpAt + 30_000)
  assert.equal(followUp.remainingMs, 150_000)
  assert.equal(followUp.elapsedMs, 150_000)
  const followUpContext = renderClockContext(followUp, 'UTC')
  assert.match(followUpContext, /Soft time target: 3 min 0 s total \(follow-up allowance measured from the follow-up message\)/)
  assert.match(followUpContext, /Follow-up received at: 2026-12-20 04:\d\d:\d\d UTC/)
  assert.match(followUpContext, /roughly 2 to 5 minutes remain/)
  assert.match(followUpContext, /use anchor "now" for a new allowance measured from the current message/)
  assert.match(followUpContext, /not for an allowance already shown here \(including a follow-up\)/)
  // Exact values stay available from status at any second.
  const exact = clockSnapshot(steering, null, followUpAt + 30_000)
  assert.equal(exact.remainingMs, 150_000)
  assert.equal(exact.elapsedMs, 150_000)
})

test('wall-clock formatting is deterministic, locale-independent and includes the UTC offset', () => {
  const at = Date.UTC(2026, 11, 20, 5, 29, 43)
  assert.equal(formatLocal(at, 'Asia/Shanghai'), '2026-12-20 13:29:43 UTC+08:00')
  assert.equal(formatLocal(at, 'UTC'), '2026-12-20 05:29:43 UTC')
  assert.equal(formatLocal(0, 'America/New_York'), '1969-12-31 19:00:00 UTC-05:00')
  assert.equal(formatDuration(600_000), '10 min 0 s')
  assert.equal(formatDuration(3_600_000), '1 h 0 min 0 s')
  assert.equal(formatDuration(0), '0 s')
  assert.equal(formatDuration(950, { roundUp: true }), '1 s')
  assert.equal(messageText({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }), 'a\nb')
  assert.equal(messageText(null), '')
})
