/**
 * Task clock: a zero-dependency host plugin for DeepSeek Harness.
 * It measures wall-clock time from each direct human task, renders a stable
 * host-clock summary into runtime context, exposes exact readings via the
 * task_clock tool, and tracks a SOFT best-effort time target.
 * It never cancels a turn, rejects a tool call, or blocks work when the target passes.
 */
import {
  applyTaskState, clockSnapshot, DEFAULT_TIME_ZONE, formatDuration, formatLocal, MAX_DATE_MS,
  initTaskState, MAX_BUDGET_MS, MIN_BUDGET_MS, PROJECTION_KEY, renderClockContext, STATE_VERSION,
  stateSchema,
} from './lib/core.js'

export const name = 'task-clock'
export const inject = ['sessionProjections', 'systemPrompt', 'tools']

/** @param {any} ctx @param {{timeZone?: string}} [config] */
export async function apply(ctx, config = {}) {
  let timeZone = DEFAULT_TIME_ZONE
  try {
    if (typeof config.timeZone === 'string' && config.timeZone.length > 0) {
      new Intl.DateTimeFormat('en', { timeZone: config.timeZone }).format(0)
      timeZone = config.timeZone
    }
  } catch { /* use the documented default for an invalid configuration */ }

  // Persisted, pure projection of the committed human task boundaries and time budgets.
  const projection = await ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateSchema,
    stateVersion: STATE_VERSION,
    init() { return initTaskState() },
    apply(state, event) { return applyTaskState(state, event) },
  })

  /**
   * Per-agent explicit tool targets. Each is stamped with the task's budget
   * revision so that a later accepted human allowance retires it automatically.
   */
  const overrides = new Map()

  function stateOf(agent) {
    try { return projection.stateOf(agent.session) }
    catch { return initTaskState() }
  }

  function snapshotOf(agent, now = Date.now()) {
    return clockSnapshot(stateOf(agent), overrides.get(agent.id), now)
  }

  ctx.effect(function* () {
    yield () => { overrides.clear() }
  }, 'task-clock state')

  // Stable task summary. DSH persists every changed context snapshot, so this
  // deliberately has no seconds-level values; exact readings live in task_clock.
  ctx.systemPrompt.context({
    name: 'task-clock',
    order: 900,
    required: true,
    interpolate: false,
    text: ({ session }) => {
      if (!session) return ''
      try {
        const state = projection.stateOf(session)
        return renderClockContext(clockSnapshot(state, overrides.get(session.id), Date.now()), timeZone)
      } catch {
        // A soft clock must never block request assembly.
        return '[Task clock unavailable: the host clock could not be read. Continue the task; report honestly that timing is unavailable.]'
      }
    },
  })

  ctx.tools.register({
    name: 'task_clock',
    description: 'Read the host wall-clock elapsed time for the current human task, or set/clear its SOFT best-effort time target. The runtime context carries only a coarse remaining-time band and does not update every second; call status whenever you need an exact reading, because the model cannot reliably count elapsed thinking time. Use limit only for an explicit user time target that the context does not already show (never re-set an allowance the context already captured, such as a follow-up); call clear only when the user removes the target. Supported targets are 10 seconds to 12 hours, endpoints included. Requests outside that range (for example 1 second or 24 hours) must be ignored: do not set a target; tell the user plainly it was ignored and why. Ordinary time requirements are soft pacing goals, never forced stops; a correct, complete result has priority and honest overtime is acceptable. The host never auto-cancels, blocks tools, or refuses work on expiry.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'limit', 'clear'],
          description: 'status: read current host time and exact elapsed/remaining time; limit: set/replace this task’s soft duration target; clear: remove this task’s target (until the user grants a new one).',
        },
        seconds: {
          type: 'number',
          description: 'Only for action=limit: soft target duration in seconds, from 10 to 43200 (12 hours), both inclusive.',
        },
        anchor: {
          type: 'string',
          enum: ['now', 'task-start'],
          description: 'Only for action=limit. "task-start" (default): a total budget measured from the original task start. "now": a fresh allowance measured from the moment of this call, for an explicit user statement such as "再给你 3 分钟". Re-setting an allowance the context already shows is unnecessary and must be avoided.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'nowMs', 'hasTask', 'startedAtMs', 'elapsedMs', 'hasLimit', 'limitMs', 'targetAtMs', 'remainingMs', 'exceeded'],
        properties: {
          text: { type: 'string' }, nowMs: { type: 'number' }, hasTask: { type: 'boolean' },
          startedAtMs: { type: 'number' }, elapsedMs: { type: 'number' },
          hasLimit: { type: 'boolean' }, limitMs: { type: 'number' }, targetAtMs: { type: 'number' },
          remainingMs: { type: 'number' }, exceeded: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('task_clock requires a calling agent')
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      const action = args.action
      if (action !== 'status' && action !== 'limit' && action !== 'clear') {
        throw new Error('task_clock: action must be "status", "limit", or "clear"')
      }
      const state = stateOf(agent)
      const task = state.task
      if (!task) throw new Error('task_clock: no direct human task has started in this session yet')
      let seconds
      if (action === 'limit') {
        seconds = args.seconds
        if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds * 1000 < MIN_BUDGET_MS || seconds * 1000 > MAX_BUDGET_MS) {
          throw new Error(`task_clock: seconds must be a finite number from ${MIN_BUDGET_MS / 1000} to ${MAX_BUDGET_MS / 1000}; ignore out-of-range requests and tell the user`)
        }
        const anchor = args.anchor ?? 'task-start'
        if (anchor !== 'now' && anchor !== 'task-start') {
          throw new Error('task_clock: anchor must be "now" or "task-start"')
        }
        const fromAt = anchor === 'now' ? Date.now() : task.startedAt
        const targetAt = fromAt + seconds * 1000
        if (!Number.isFinite(targetAt) || targetAt > MAX_DATE_MS) {
          throw new Error('task_clock: target time is outside the supported calendar range')
        }
        overrides.set(agent.id, {
          taskSeq: task.seq, kind: 'limit', budgetRev: task.budgetRev ?? 0,
          seconds, fromAt, targetAt,
        })
      } else if (action === 'clear') {
        overrides.set(agent.id, { taskSeq: task.seq, kind: 'unlimited', budgetRev: task.budgetRev ?? 0 })
      }
      const snap = snapshotOf(agent, Date.now())
      const lines = [`Host clock: ${formatLocal(snap.now, timeZone)} (${timeZone}).`,
        `Task elapsed (wall clock): ${formatDuration(snap.elapsedMs)}.`]
      if (snap.limit) {
        const origin = snap.limit.origin === 'tool' ? 'set via task_clock'
          : snap.limit.origin === 'follow-up' ? 'follow-up allowance measured from the follow-up message'
          : 'inferred from the human task message'
        lines.push(snap.limit.origin === 'follow-up'
          ? `Task time target (soft): ${formatDuration(snap.limit.budgetMs)} total (${origin}).`
          : `Task time target (soft): ${formatDuration(snap.limit.budgetMs)} (${origin}).`)
        if (snap.limit.origin === 'follow-up') lines.push(`Follow-up received at: ${formatLocal(snap.limit.fromAt, timeZone)}.`)
        else if (snap.limit.origin === 'tool' && snap.limit.fromAt !== task.startedAt) lines.push(`Allowance starts at: ${formatLocal(snap.limit.fromAt, timeZone)}.`)
        lines.push(`Target time: ${formatLocal(snap.limit.targetAt, timeZone)}.`)
        lines.push(snap.exceeded
          ? 'The soft target time has been reached. This is not a stop instruction: keep working if useful progress is still possible, do not abandon unfinished work merely because of the clock, and never claim unfinished work is complete. Report the overrun honestly.'
          : `Remaining to soft target: ${formatDuration(snap.remainingMs, { roundUp: true })}. Aim to finish within it when reasonably possible; a correct complete result takes priority over stopping on time.`)
      } else lines.push('Task time target: none. Elapsed time is still being measured.')
      if (snap.ignoredBudget) {
        const reason = snap.ignoredBudget.reason === 'too-short' ? 'too short' : 'too long'
        lines.push(`The most recent requested time limit (${formatDuration(snap.ignoredBudget.budgetMs)}) was ignored because it is ${reason}, outside the supported soft range of ${formatDuration(MIN_BUDGET_MS)} to ${formatDuration(MAX_BUDGET_MS)}. Tell the user plainly that it was ignored and why; do not enforce it.`)
      }
      if (action === 'limit') lines.push(`Applied a soft best-effort target of ${formatDuration(seconds * 1000)} for this task. It will never auto-stop the task.`)
      if (action === 'clear') lines.push('Cleared the time target for this task; elapsed time is still being measured. A later user allowance will take effect even if it has the same length as an old target.')
      lines.push('Elapsed values are host-measured, not estimated.')
      return {
        text: lines.join(' '), nowMs: Math.floor(snap.now), hasTask: true,
        startedAtMs: Math.floor(snap.task?.startedAt ?? 0), elapsedMs: snap.elapsedMs,
        hasLimit: Boolean(snap.limit), limitMs: snap.limit?.budgetMs ?? 0,
        targetAtMs: snap.limit?.targetAt ?? 0, remainingMs: snap.remainingMs ?? 0,
        exceeded: snap.exceeded,
      }
    },
  })

  // No timers, cancellation hooks, pre-step interception, or tool guard:
  // exceeding the soft target must never stop or block the agent.
  ctx.on('agent/disposed', ({ agent }) => { overrides.delete(agent.id) })
}
