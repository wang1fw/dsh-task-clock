/** Pure rules shared by the task clock's projection, soft target and tool. No DSH imports. */

export const PROJECTION_KEY = 'task-clock'
export const STATE_VERSION = 2
export const DEFAULT_TIME_ZONE = 'Asia/Shanghai'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Supported range for a soft time target. Requests outside this range are ignored
 * (never stored as a target), and the model is told to explain why to the user.
 * The maximum is deliberately below 24 hours and the minimum above 1 second:
 * both extremes are pacing noise rather than useful task budgets.
 */
export const MIN_BUDGET_MS = 10 * SECOND
export const MAX_BUDGET_MS = 12 * HOUR
/** Largest epoch milliseconds representable by a JavaScript Date. */
export const MAX_DATE_MS = 8_640_000_000_000_000

/** Extract human-authored text; images and other blocks are not prompts. */
export function messageText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n')
}

/** Remove code examples and quoted strings before looking for a budget. */
function prose(text) {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ')
    .replace(/“[^”]*”/g, ' ').replace(/"[^"\n]*"/g, ' ')
}

/** Parse Arabic or simple Chinese numerals (up to 999); undefined for malformed input. */
export function parseCount(token) {
  if (/^\d+(?:\.\d+)?$/.test(token)) return Number(token)
  if (token === '半') return 0.5
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const units = { 十: 10, 百: 100 }
  let total = 0
  let current = 0
  let digit = false
  for (const char of token) {
    if (char in digits) {
      current = digits[char]
      digit = true
    } else if (char in units) {
      total += (current || (digit ? 0 : 1)) * units[char]
      current = 0
      digit = false
    } else return undefined
  }
  total += current
  return total > 0 ? total : undefined
}

function unitMs(unit, english) {
  const normalized = unit.toLowerCase()
  if (english) {
    if (/^s/.test(normalized)) return SECOND
    if (/^min/.test(normalized) || normalized === 'm') return MINUTE
    if (/^h/.test(normalized)) return HOUR
    if (/^d/.test(normalized)) return DAY
    return undefined
  }
  if (unit === '秒' || unit === '秒钟') return SECOND
  if (unit === '分' || unit === '分钟') return MINUTE
  if (unit === '小时' || unit === '钟头') return HOUR
  if (unit === '天') return DAY
  return undefined
}

/** Collect positive, finite durations from explicit budget phrases (before range checks). */
function collectBudgetMs(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  const budgets = []
  const clauses = prose(text).split(/[。！？!?；;，,\n]+/)
  const exampleZh = /(?:比如|例如|譬如|如果|假如|要是|假设|假定|倘若|打个比方|举[^。！？!?；;，,\n]{0,28}例|例子|那么限制就是|的话就|就要求我|规则是)/
  const exampleEn = /\b(for example|for instance|e\.g\.|hypothetically|suppose|example)\b/i
  const negatedBudgetEn = /\b(?:do not|don't|never|no need to)\s+(?:use|set|impose|enforce)\b[^.!?;\n]{0,32}\b(?:deadline|limit|budget)\b/i
  const zhPattern = /(?:在\s*)?(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百]+|半)\s*个?\s*(秒钟|秒|分钟|分|小时|钟头|天)\s*(以内|之内|内(?![容部存含])|为限|封顶|上限|完成|做完|解决)|(?:限时|时限|期限|倒计时|时间限制|预算|给你|你有|你只有|你还有|只给你|最长)\s*(?:是|为|在|有|限制为|改为|改成|调整(?:为|成)|缩短(?:为|到)|延长(?:为|到))?\s*个?\s*(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百]+|半)\s*个?\s*(秒钟|秒|分钟|分|小时|钟头|天)|(?:最多|至多|不超过|不得超过|不能超过|不要超过|别超过)(?:你)?(?:思考|花|用|等|耗时|花费|做|写|解决|分析)?\s*(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百]+|半)\s*个?\s*(秒钟|秒|分钟|分|小时|钟头|天)/g
  for (const clause of clauses) {
    if (exampleZh.test(clause) || exampleEn.test(clause)) continue
    for (const match of clause.matchAll(zhPattern)) {
      const count = parseCount(match[1] ?? match[4] ?? match[6])
      const unit = unitMs(match[2] ?? match[5] ?? match[7] ?? '', false)
      if (Number.isFinite(count) && count > 0 && unit !== undefined) budgets.push(count * unit)
    }
    if (exampleEn.test(clause) || negatedBudgetEn.test(clause)) continue
    const amount = '\\d+(?:\\.\\d+)?'
    const unit = '(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|s|m|h|d)'
    const patterns = [
      new RegExp(`\\bwithin\\s+(${amount})\\s*[- ]?\\s*${unit}\\b`, 'gi'),
      new RegExp(`\\b(?:at most|no more than|not exceed|(?:you )?have|limit(?:ed)? to)\\s+(${amount})\\s*${unit}\\b`, 'gi'),
      new RegExp(`\\b(?:finish|complete|solve|deliver|do (?:it|this))\\b[^.!?\\n]{0,32}\\b(?:in|within|under)\\s+(${amount})\\s*${unit}\\b(?![^.!?\\n]{0,26}\\b(?:last time|yesterday|ago|previously)\\b)`, 'gi'),
      new RegExp(`\\b(?:time limit|time budget|deadline)\\s*(?:of|is|:|=)?\\s*(${amount})\\s*${unit}\\b`, 'gi'),
      new RegExp(`\\b(${amount})\\s*[- ]?(minute|min|second|sec|hour|hr|day)(?:\\s+limit|\\s+deadline|\\s+budget|\\s+cap)\\b`, 'gi'),
    ]
    for (const pattern of patterns) {
      for (const match of clause.matchAll(pattern)) {
        const count = Number(match[1])
        const ms = unitMs(match[2], true)
        if (Number.isFinite(count) && count > 0 && ms !== undefined) budgets.push(count * ms)
      }
    }
  }
  return budgets.filter(ms => Number.isFinite(ms) && ms > 0)
}

function ignoredBudgetOf(ms) {
  return { budgetMs: ms, reason: ms < MIN_BUDGET_MS ? 'too-short' : 'too-long' }
}

/**
 * Analyze an explicit budget phrase. The tightest recognized budget within
 * [MIN_BUDGET_MS, MAX_BUDGET_MS] wins. If the message only contains out-of-range
 * durations, no budget is accepted and the first (smallest) rejected request is
 * reported so the model can tell the user it was ignored.
 * @returns {{ budgetMs: number | null, ignored: { budgetMs: number, reason: 'too-short' | 'too-long' } | null }}
 */
export function analyzeBudget(text) {
  const budgets = collectBudgetMs(text) ?? []
  const valid = budgets.filter(ms => ms >= MIN_BUDGET_MS && ms <= MAX_BUDGET_MS)
  if (valid.length > 0) return { budgetMs: Math.min(...valid), ignored: null }
  if (budgets.length > 0) return { budgetMs: null, ignored: ignoredBudgetOf(Math.min(...budgets)) }
  return { budgetMs: null, ignored: null }
}

/**
 * Infer a task-wide limit from a direct human message.
 * This deliberately recognizes explicit budget phrases, not every number + unit.
 * Examples, quoted text and code are ignored. The tightest recognized budget wins.
 * Budgets outside the supported range are ignored (see analyzeBudget).
 * @returns positive milliseconds within the supported range, or null.
 */
export function inferBudgetMs(text) {
  return analyzeBudget(text).budgetMs
}

function validNullableNumber(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

function validOptionalTime(value) {
  return value === undefined || validNullableNumber(value)
}

function validTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_DATE_MS
}

function validOptionalTimestamp(value) {
  return value === undefined || validTimestamp(value)
}

function validIgnoredBudget(value) {
  return value === undefined || value === null || Boolean(value && typeof value === 'object'
    && Number.isFinite(value.budgetMs) && value.budgetMs > 0
    && validTimestamp(value.at)
    && (value.reason === 'too-short' || value.reason === 'too-long'))
}

/** Validate a persisted projection value before it can seed a fold. */
export function isTaskState(value) {
  if (!value || typeof value !== 'object' || value.version !== STATE_VERSION) return false
  const task = value.task
  if (task === null) return true
  return Boolean(task && typeof task === 'object'
    && Number.isSafeInteger(task.seq) && task.seq >= 0
    && validTimestamp(task.startedAt)
    && validNullableNumber(task.budgetMs) && validOptionalTimestamp(task.budgetAt)
    && (task.budgetRev === undefined || (Number.isSafeInteger(task.budgetRev) && task.budgetRev >= 0))
    && validIgnoredBudget(task.ignoredBudget)
    && typeof task.active === 'boolean')
}

/** Minimal Zod-compatible validator: the runtime only needs synchronous safeParse/parse. */
export const stateSchema = {
  safeParse(value) {
    return isTaskState(value)
      ? { success: true, data: value }
      : { success: false, error: new Error('Invalid task-clock projection state') }
  },
  parse(value) {
    if (!isTaskState(value)) throw new TypeError('Invalid task-clock projection state')
    return value
  },
}

/** Initial state. It contains no wall-clock values; the task clock only starts on a human event. */
export function initTaskState() {
  return { version: STATE_VERSION, task: null }
}

/**
 * Pure projection fold. A direct human message after a turn has ended starts a
 * new wall-clock task. A message committed while the same turn is still active
 * is mid-task steering: it does not restart the clock. When it specifies a new
 * budget ("再给你 3 分钟"), that budget is measured from when the follow-up was
 * received and replaces the previous target. A turn/end closes the task, so an
 * old target can never leak into the next user assignment.
 */
export function applyTaskState(state, event) {
  if (!isTaskState(state)) return state
  if (event?.type === 'turn/end') {
    const task = state.task
    if (!task?.active) return state
    return { version: STATE_VERSION, task: { ...task, active: false } }
  }
  if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') return state
  const { budgetMs, ignored } = analyzeBudget(messageText(event.data))
  if (state.task?.active) {
    if (ignored) {
      return {
        version: STATE_VERSION,
        task: { ...state.task, ignoredBudget: { ...ignored, at: event.time } },
      }
    }
    if (budgetMs === null) return state
    const nextTask = { ...state.task, budgetMs, budgetAt: event.time, budgetRev: (state.task.budgetRev ?? 0) + 1 }
    delete nextTask.ignoredBudget
    return { version: STATE_VERSION, task: nextTask }
  }
  const task = { seq: event.seq, startedAt: event.time, budgetMs, active: true }
  if (ignored) task.ignoredBudget = { ...ignored, at: event.time }
  return { version: STATE_VERSION, task }
}

/**
 * An explicit tool override belongs to one task and one user-budget revision.
 * Any accepted mid-task human budget increments budgetRev, which retires the old
 * override (limit or clear) so a later human follow-up is never silently masked.
 * Overrides without budgetRev are legacy values applying to the whole task.
 */
function overrideApplies(task, override) {
  return override?.taskSeq === task.seq
    && (override.budgetRev === undefined || override.budgetRev === (task.budgetRev ?? 0))
}

function supportedBudgetMs(ms) {
  return Number.isFinite(ms) && ms >= MIN_BUDGET_MS && ms <= MAX_BUDGET_MS
}

/** Effective limit: a current tool override, else the message-derived budget if it is in range. */
export function effectiveLimit(state, override) {
  const task = state?.task
  if (!task) return null
  if (overrideApplies(task, override)) {
    if (override.kind === 'unlimited') return null
    if (override.kind === 'limit' && supportedBudgetMs(override.seconds * SECOND)) {
      const budgetMs = override.seconds * SECOND
      const fromAt = validTimestamp(override.fromAt) ? override.fromAt : task.startedAt
      const targetAt = fromAt + budgetMs
      if (!validTimestamp(fromAt) || !validTimestamp(targetAt)) return null
      return { budgetMs, targetAt, origin: 'tool', fromAt }
    }
  }
  // Out-of-range persisted budgets (including legacy oversized values) are ignored.
  if (task.budgetMs !== null && supportedBudgetMs(task.budgetMs)) {
    const budgetAt = task.budgetAt ?? task.startedAt
    if (!validTimestamp(budgetAt) || !validTimestamp(budgetAt + task.budgetMs)) return null
    return {
      budgetMs: task.budgetMs,
      targetAt: budgetAt + task.budgetMs,
      origin: task.budgetAt == null ? 'message' : 'follow-up',
      fromAt: budgetAt,
    }
  }
  return null
}

/**
 * Snapshot of the task clock at one instant. All elapsed values are host wall-clock
 * milliseconds. `exceeded` only describes the reading: it never triggers a stop.
 */
export function clockSnapshot(state, override, now) {
  const task = state?.task ?? null
  if (!task) return { now, task: null, active: false, elapsedMs: 0, limit: null, remainingMs: null, exceeded: false, ignoredBudget: null }
  const limit = effectiveLimit(state, override)
  const elapsedMs = Math.max(0, now - task.startedAt)
  const remainingMs = limit ? Math.max(0, limit.targetAt - now) : null
  return {
    now,
    task: { seq: task.seq, startedAt: task.startedAt },
    active: task.active,
    elapsedMs,
    limit,
    remainingMs,
    exceeded: Boolean(limit && task.active && now >= limit.targetAt),
    ignoredBudget: task.ignoredBudget ?? null,
  }
}

/** Human-readable duration with explicit units; never rounds a positive remaining time down to zero. */
export function formatDuration(ms, { roundUp = false } = {}) {
  const sign = ms < 0 ? '-' : ''
  const absolute = Math.abs(ms)
  const totalSeconds = roundUp ? Math.ceil(absolute / 1000) : Math.floor(absolute / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${sign}${hours} h ${minutes} min ${seconds} s`
  if (minutes > 0) return `${sign}${minutes} min ${seconds} s`
  return `${sign}${seconds} s`
}

/** Local civil time with numeric UTC offset, independent of the process display locale. */
export function formatLocal(epochMs, timeZone = DEFAULT_TIME_ZONE) {
  if (!Number.isFinite(epochMs) || Math.abs(epochMs) > MAX_DATE_MS) return `invalid host time (${String(epochMs)})`
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(new Date(epochMs))
  const get = type => parts.find(part => part.type === type)?.value ?? ''
  const offset = get('timeZoneName').replace('GMT', 'UTC')
  const label = !offset || /^UTC[+-]00:00$/.test(offset) ? 'UTC' : offset
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} ${label}`
}

/** A stable, model-facing explanation of an ignored out-of-range time request. */
export function describeIgnoredBudget(ignored) {
  if (!ignored) return ''
  const kind = ignored.reason === 'too-short' ? 'too short' : 'too long'
  return `Ignored the requested time limit of ${formatDuration(ignored.budgetMs)}: it is ${kind}; supported soft targets are ${formatDuration(MIN_BUDGET_MS)} to ${formatDuration(MAX_BUDGET_MS)}. No target was accepted from that request (an earlier target, if any, is unchanged). Tell the user plainly that this time limit was ignored and why; do not enforce it.`
}

/** Coarse remaining-time window. Stable inside each band so context does not churn every second. */
function remainingBand(remainingMs) {
  if (remainingMs >= 2 * HOUR) return 'at least 2 hours remain'
  if (remainingMs >= 30 * MINUTE) return 'roughly 30 minutes to 2 hours remain'
  if (remainingMs >= 10 * MINUTE) return 'roughly 10 to 30 minutes remain'
  if (remainingMs >= 5 * MINUTE) return 'roughly 5 to 10 minutes remain'
  if (remainingMs >= 2 * MINUTE) return 'roughly 2 to 5 minutes remain'
  if (remainingMs >= MINUTE) return 'roughly 1 to 2 minutes remain'
  if (remainingMs >= 30 * SECOND) return 'roughly 30 seconds to 1 minute remain'
  return 'less than 30 seconds remain'
}

/**
 * Model-facing runtime context. This text is deliberately stable per task state
 * (and coarse remaining-time band): DSH persists every changed context snapshot,
 * so per-second elapsed/remaining values here would append a large message every
 * step. Exact host readings come from task_clock action "status" on demand.
 * A time target is guidance for pacing, never permission to abandon an achievable
 * result or a reason to stop automatically.
 */
export function renderClockContext(snapshot, timeZone = DEFAULT_TIME_ZONE) {
  const lines = ['[Task clock — host-measured elapsed wall time]']
  if (!snapshot.task) {
    lines.push('No task is being timed. A new direct human message starts a task and clock. Call task_clock action "status" for the current host time.')
    return lines.join('\n')
  }
  if (!snapshot.active) {
    lines.push('No task is active: the previous task is closed because its turn ended. A new direct human message starts a new task and clock. Call task_clock action "status" for the current host time.')
    return lines.join('\n')
  }
  lines.push(`Task started on the host clock: ${formatLocal(snapshot.task.startedAt, timeZone)} (${timeZone}).`)
  if (!snapshot.limit) {
    lines.push('Soft time target: none. Call task_clock action "status" for the host-measured elapsed time.')
  } else {
    const origin = snapshot.limit.origin === 'tool' ? 'set via task_clock'
      : snapshot.limit.origin === 'follow-up' ? 'follow-up allowance measured from the follow-up message'
      : 'specified in the task message'
    const from = snapshot.limit.origin === 'follow-up' ? ` Follow-up received at: ${formatLocal(snapshot.limit.fromAt, timeZone)}.` : ''
    lines.push(`Soft time target: ${formatDuration(snapshot.limit.budgetMs)} total (${origin}).${from} Target time: ${formatLocal(snapshot.limit.targetAt, timeZone)}.`)
    if (snapshot.exceeded) {
      lines.push('Status at the last host check: the soft target has been reached. This is NOT a forced stop: keep working if you can still make useful progress, do not abandon an unfinished task, and never claim unfinished work is complete. Report any overrun honestly.')
    } else {
      lines.push(`Status at the last host check: ${remainingBand(snapshot.remainingMs)}. This is only a coarse window that changes when its band changes; call task_clock action "status" for the exact current time, elapsed time, and remaining seconds.`)
    }
  }
  if (snapshot.ignoredBudget) lines.push(describeIgnoredBudget(snapshot.ignoredBudget))
  lines.push('Use host-measured values, not intuition. Call task_clock action "status" for the current host time and exact elapsed/remaining seconds; elapsed time includes model requests, tool execution, and waiting for the user.')
  lines.push('The target is a soft best-effort goal, never a forced stop: a correct, complete result has priority; report overruns honestly. Only an explicit mandatory/hard requirement is stricter. Call limit only for an explicit user time target that this context does not already show, not for an allowance already shown here (including a follow-up): use anchor "now" for a new allowance measured from the current message, or "task-start" for a total from task start. Call clear only when the user removes the target. The host never auto-cancels or blocks work on expiry.')
  return lines.join('\n')
}
