/**
 * Task clock: a zero-dependency host plugin for DeepSeek Harness.
 * It measures wall-clock time from each direct human task, renders a fresh host-clock
 * reading into the model's runtime context, and tracks a SOFT best-effort time target.
 * It never cancels a turn, rejects a tool call, or blocks work when the target passes.
 */
import {
  applyTaskState, clockSnapshot, DEFAULT_TIME_ZONE, formatDuration, formatLocal,
  initTaskState, MAX_BUDGET_MS, PROJECTION_KEY, renderClockContext, STATE_VERSION,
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

  /** Per-agent explicit target overrides for the task seq they were issued on. */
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

  // Dynamic host-clock context: assembled for every new model request, not a cached model guess.
  ctx.systemPrompt.context({
    name: 'task-clock',
    order: 900,
    required: true,
    interpolate: false,
    text: ({ session }) => {
      if (!session) return ''
      const state = (() => { try { return projection.stateOf(session) } catch { return initTaskState() } })()
      return renderClockContext(clockSnapshot(state, overrides.get(session.id), Date.now()), timeZone)
    },
  })

  ctx.tools.register({
    name: 'task_clock',
    description: 'Read the host wall-clock elapsed time for the current human task, or set/clear its SOFT best-effort time target. Use status when you need an exact reading (seconds); the model cannot reliably count elapsed thinking time. If the user states a time budget that the runtime context did not capture, call limit with seconds. Call clear only when the user removes the target. The user’s standing preference: ordinary time requirements are soft pacing goals for the whole task, never forced stops. Finishing the task well is the priority and honest overtime is acceptable; continue useful work if time runs short. Only an explicit, emphatic mandatory/hard requirement is stricter. The host never auto-cancels, blocks tools, or refuses work on expiry.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'limit', 'clear'],
          description: 'status: read current host time; limit: set/replace this task’s soft duration target; clear: remove this task’s target.',
        },
        seconds: {
          type: 'number',
          description: 'Only for action=limit: soft total target for the whole current task in seconds, greater than 0 and at most 2592000 (30 days).',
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
        if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > MAX_BUDGET_MS) {
          throw new Error(`task_clock: seconds must be a finite number greater than 0 and no more than ${MAX_BUDGET_MS / 1000}`)
        }
        overrides.set(agent.id, { taskSeq: task.seq, kind: 'limit', seconds })
      } else if (action === 'clear') {
        overrides.set(agent.id, { taskSeq: task.seq, kind: 'unlimited' })
      }
      const snap = snapshotOf(agent, Date.now())
      const lines = [`Host clock: ${formatLocal(snap.now, timeZone)} (${timeZone}).`,
        `Task elapsed (wall clock): ${formatDuration(snap.elapsedMs)}.`]
      if (snap.limit) {
        const origin = snap.limit.origin === 'tool' ? 'set via task_clock'
          : snap.limit.origin === 'follow-up' ? 'follow-up allowance measured from the follow-up message'
          : 'inferred from the human task message'
        lines.push(`Task time target (soft): ${formatDuration(snap.limit.budgetMs)} total (${origin}).`)
        if (snap.limit.origin === 'follow-up') lines.push(`Follow-up received at: ${formatLocal(snap.limit.fromAt, timeZone)}.`)
        lines.push(`Target time: ${formatLocal(snap.limit.targetAt, timeZone)}.`)
        lines.push(snap.exceeded
          ? 'The soft target time has been reached. This is not a stop instruction: keep working if useful progress is still possible, do not abandon unfinished work merely because of the clock, and never claim unfinished work is complete. Report the overrun honestly.'
          : `Remaining to soft target: ${formatDuration(snap.remainingMs, { roundUp: true })}. Aim to finish within it when reasonably possible; a correct complete result takes priority over stopping on time.`)
      } else lines.push('Task time target: none. Elapsed time is still being measured.')
      if (action === 'limit') lines.push(`Applied a soft best-effort target of ${formatDuration(seconds * 1000)} for this task. It will never auto-stop the task.`)
      if (action === 'clear') lines.push('Cleared the time target for this task; elapsed time is still being measured.')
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
