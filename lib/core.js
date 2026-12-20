/** Pure rules shared by the task clock's projection, soft target and tool. No DSH imports. */

export const PROJECTION_KEY = 'task-clock'
export const STATE_VERSION = 2
export const MAX_BUDGET_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_TIME_ZONE = 'Asia/Shanghai'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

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

/**
 * Infer a task-wide limit from a direct human message.
 * This deliberately recognizes explicit budget phrases, not every number + unit.
 * Examples, quoted text and code are ignored. The tightest recognized budget wins.
 * @returns positive milliseconds, or null when the message does not specify a recognized limit.
 */
export function inferBudgetMs(text) {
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
  const valid = budgets.filter(ms => Number.isFinite(ms) && ms > 0)
  return valid.length === 0 ? null : Math.min(...valid)
}

function validNullableNumber(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

function validOptionalTime(value) {
  return value === undefined || validNullableNumber(value)
}

/** Validate a persisted projection value before it can seed a fold. */
export function isTaskState(value) {
  if (!value || typeof value !== 'object' || value.version !== STATE_VERSION) return false
  const task = value.task
  if (task === null) return true
  return Boolean(task && typeof task === 'object'
    && Number.isSafeInteger(task.seq) && task.seq >= 0
    && typeof task.startedAt === 'number' && Number.isFinite(task.startedAt) && task.startedAt >= 0
    && validNullableNumber(task.budgetMs) && validOptionalTime(task.budgetAt)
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
  const budgetMs = inferBudgetMs(messageText(event.data))
  if (state.task?.active) {
    if (budgetMs === null) return state
    return { version: STATE_VERSION, task: { ...state.task, budgetMs, budgetAt: event.time } }
  }
  return {
    version: STATE_VERSION,
    task: { seq: event.seq, startedAt: event.time, budgetMs, active: true },
  }
}

/** Effective limit: an explicit tool override for this exact task, else the message-derived budget. */
export function effectiveLimit(state, override) {
  const task = state?.task
  if (!task) return null
  if (override?.taskSeq === task.seq) {
    if (override.kind === 'unlimited') return null
    if (override.kind === 'limit' && Number.isFinite(override.seconds) && override.seconds > 0) {
      const budgetMs = override.seconds * SECOND
      return { budgetMs, targetAt: task.startedAt + budgetMs, origin: 'tool' }
    }
  }
  if (task.budgetMs !== null) {
    const budgetAt = task.budgetAt ?? task.startedAt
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
  if (!task) return { now, task: null, active: false, elapsedMs: 0, limit: null, remainingMs: null, exceeded: false }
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
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(new Date(epochMs))
  const get = type => parts.find(part => part.type === type)?.value ?? ''
  const offset = get('timeZoneName').replace('GMT', 'UTC')
  const label = !offset || /^UTC[+-]00:00$/.test(offset) ? 'UTC' : offset
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} ${label}`
}

/**
 * Model-facing runtime context. Dynamic values are measured on the host, never
 * guessed by the model. A time target is guidance for pacing, never permission
 * to abandon an achievable result or a reason to stop automatically.
 */
export function renderClockContext(snapshot, timeZone = DEFAULT_TIME_ZONE) {
  const lines = ['[Task clock — host-measured elapsed wall time]']
  lines.push(`Current local time: ${formatLocal(snapshot.now, timeZone)} (${timeZone}).`)
  if (!snapshot.task) {
    lines.push('No direct human task start is recorded yet. If you are working on a user-assigned task, call task_clock with action "status" before estimating its duration.')
  } else {
    lines.push(`This task started on the host clock: ${formatLocal(snapshot.task.startedAt, timeZone)}. Elapsed: ${formatDuration(snapshot.elapsedMs)}.`)
    if (!snapshot.active) {
      lines.push('This task is closed because its turn ended. A new direct human message starts a fresh task and clock.')
    } else if (!snapshot.limit) {
      lines.push('Time target: none specified for this task. You can still inspect elapsed time with task_clock action "status".')
    } else if (snapshot.exceeded) {
      lines.push(`Time target reached: the requested soft target was ${formatDuration(snapshot.limit.budgetMs)} total. Elapsed: ${formatDuration(snapshot.elapsedMs)}. This is NOT a forced stop. Keep working if you can still make useful progress. Do not abandon an unfinished task merely because the target was reached, and never claim unfinished work is complete. If the budget was a completion request, honestly report that the target was exceeded; finish the highest-value work or give a useful partial result with what remains.`)
    } else {
      const origin = snapshot.limit.origin === 'tool' ? 'set via task_clock'
        : snapshot.limit.origin === 'follow-up' ? 'follow-up allowance measured from the follow-up message'
        : 'specified in the task message'
      const from = snapshot.limit.origin === 'follow-up' ? ` Follow-up received at: ${formatLocal(snapshot.limit.fromAt, timeZone)}.` : ''
      lines.push(`Time target (soft): ${formatDuration(snapshot.limit.budgetMs)} total (${origin}).${from} Target time: ${formatLocal(snapshot.limit.targetAt, timeZone)}. Remaining: ${formatDuration(snapshot.remainingMs, { roundUp: true })}. Aim to finish within the target when reasonably possible, but a complete, correct result takes priority over stopping exactly on time.`)
    }
  }
  lines.push('Use these host timestamps, not intuition, for elapsed time and remaining time. Call task_clock with action "status" when you need a fresh reading or exact seconds. Elapsed time includes model requests, tool execution and waiting for the user. If the user specifies a total time budget you must call task_clock action "limit" with seconds for the whole task (or "clear" if the user removes it). When a direct human follow-up grants a fresh allowance such as "再给你 3 分钟", the plugin starts the target at that follow-up message (origin: follow-up), not at the original task start: treat the remaining time as measured from the follow-up.')
  lines.push('STANDING USER PREFERENCE: an ordinary time requirement is ALWAYS a soft best-effort target, never a forced stop. Finishing the task well and correctly is the priority; exceeding the requested time is acceptable, and you must not abandon, truncate, or fake work just to hit it. If time runs short, continue as long as useful work remains, prioritize the most valuable valid result, and honestly report actual elapsed time or any overrun. Only if the user explicitly and emphatically marks a requirement as mandatory or hard (for example 强制要求/硬性要求) may you treat that emphasized instruction as stricter; never infer a hard stop from a normal duration, reminder, or this clock. The host never auto-cancels, blocks tools, or refuses work on expiry. Do not let clock-watching waste time; check at decision points and never claim work or checks that did not finish.')
  return lines.join('\n')
}
