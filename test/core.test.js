import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyTaskState, clockSnapshot, effectiveLimit, formatDuration, formatLocal, inferBudgetMs,
  initTaskState, isTaskState, MAX_BUDGET_MS, PROJECTION_KEY, renderClockContext,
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
    { version: 2, task: { seq: 5, startedAt, budgetMs: -1, active: true } }, { version: 2, task: { seq: 5, startedAt, budgetMs: '600000', active: true } },
    { version: 2, task: { seq: 5, startedAt, budgetMs: null } }]) {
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
  assert.deepEqual(revised.task, { seq: 5, startedAt, budgetMs: 2 * MIN, budgetAt: startedAt + 40_000, active: true })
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
    ['最多花一秒', 1000], ['10ms 内完成', null], ['你有一个小时，另外有件事要30分钟', 3_600_000],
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
  assert.equal(MAX_BUDGET_MS, 30 * 24 * 60 * 60 * 1000)
})

test('context renders a soft target and explicitly permits work to continue after it is reached', () => {
  const initial = renderClockContext(clockSnapshot(initTaskState(), null, startedAt), 'UTC')
  assert.match(initial, /No direct human task start is recorded yet/)
  const unlimited = renderClockContext(clockSnapshot({ version: 2, task: { seq, startedAt, budgetMs: null, active: true } }, null, startedAt + 5000), 'UTC')
  assert.match(unlimited, /Time target: none specified/)
  assert.match(unlimited, /Elapsed: 5 s\./)
  assert.match(unlimited, /Call task_clock with action "status"/)
  const state = { version: 2, task: { seq, startedAt, budgetMs: 10 * MIN, active: true } }
  const fresh = renderClockContext(clockSnapshot(state, null, startedAt + 3 * MIN + 20_000), 'Asia/Shanghai')
  assert.match(fresh, /Elapsed: 3 min 20 s\./)
  assert.match(fresh, /Remaining: 6 min 40 s\./)
  assert.match(fresh, /Time target \(soft\): 10 min 0 s total \(specified in the task message\)/)
  assert.match(fresh, /a complete, correct result takes priority over stopping exactly on time/)
  const last = renderClockContext(clockSnapshot(state, null, startedAt + 10 * MIN - 1), 'UTC')
  assert.match(last, /Remaining: 1 s\./)
  assert.doesNotMatch(last, /Time target reached/)
  const reached = renderClockContext(clockSnapshot(state, null, startedAt + 10 * MIN), 'UTC')
  assert.match(reached, /Time target reached/)
  assert.match(reached, /NOT a forced stop/)
  assert.match(reached, /Keep working if you can still make useful progress/)
  assert.match(reached, /never claim unfinished work is complete/)
  assert.doesNotMatch(reached, /Remaining:|host is cancelling|rejects new tool calls/)
  assert.match(fresh, /STANDING USER PREFERENCE: an ordinary time requirement is ALWAYS a soft best-effort target, never a forced stop/)
  assert.match(fresh, /Finishing the task well and correctly is the priority; exceeding the requested time is acceptable/)
  assert.match(fresh, /must not abandon, truncate, or fake work just to hit it/)
  assert.match(fresh, /Only if the user explicitly and emphatically marks a requirement as mandatory or hard/)
  assert.match(fresh, /The host never auto-cancels, blocks tools, or refuses work on expiry/)
  assert.doesNotMatch(fresh, /host cancels the running turn on deadline expiry/)
  const closed = renderClockContext(clockSnapshot({ version: 2, task: { seq, startedAt, budgetMs: 10 * MIN, active: false } }, null, startedAt + 11 * MIN), 'UTC')
  assert.match(closed, /closed because its turn ended/)
  assert.doesNotMatch(closed, /Time target reached/)
  // Follow-up allowance: the remaining time is measured from the follow-up, not the task start.
  const followUpAt = startedAt + 2 * MIN
  const steering = applyTaskState(state, human('再给你3分钟。', followUpAt, 9))
  const followUp = clockSnapshot(steering, null, followUpAt + 30_000)
  assert.equal(followUp.remainingMs, 150_000)
  assert.equal(followUp.elapsedMs, 150_000)
  const followUpContext = renderClockContext(followUp, 'UTC')
  assert.match(followUpContext, /Time target \(soft\): 3 min 0 s total \(follow-up allowance measured from the follow-up message\)/)
  assert.match(followUpContext, /Remaining: 2 min 30 s\./)
  assert.match(followUpContext, /Elapsed: 2 min 30 s\./)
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
