import type { AgentInfo } from 'claude-code'

import type { Configured, Main, Roles, Run, Status, StepStatus } from '../types'

// Slots beside the orchestrator: the bar always shows 1 + SLOTS columns.
export const SLOTS = 4

// Role labels from `Label = agent` pairs, e.g. "Planner = planner-agent,
// Backend = `api-agent`". Labels are the person's own; nothing is assumed.
export const parseRoles = (text: string): Roles => {
  const out: Roles = {}

  for (const [, label, agent] of text.matchAll(/([\p{L}\p{N}][\p{L}\p{N} _-]*?)\s*=\s*`?([\w.:-]+)`?/gu)) {
    if (label && agent) {
      out[agent.toLowerCase()] = label.trim()
    }
  }

  return out
}

// The `Roles map to agents:` line of a CLAUDE.md, if it has one.
export const rolesFromClaudeMd = (text: string | null): Roles => {
  const line = text ? /roles map to agents:([^\n]*)/i.exec(text)?.[1] : undefined

  return line ? parseRoles(line) : {}
}

export const INITIAL_MAIN: Main = {
  status: 'idle',
  sessionModel: null,
  apiModel: null,
  isAsking: false,
  askingAt: null,
  startedAt: null,
  tookMs: null,
  updatedAt: 0,
}

const MAX_RUNS = 50

export type DisplayStatus = Status | 'empty'

export type Cell = {
  key: string
  // Who: the role label (or agent type), and the color that stands for it.
  role: string
  color: string
  // What: the task the run was given.
  title: string
  model: string
  status: DisplayStatus
  // It waits on the person, not on another loop.
  needsYou: boolean
  // Milliseconds in the current status, or the last turn's length; null when
  // not known.
  timeMs: number | null
  // Silence of a working loop, once it is long enough to mention.
  quietMs: number | null
  steps: { done: number; total: number } | null
  calls: number
  lastTool: string | null
  summary: string | null
}

export type Bar = {
  cells: Cell[]
  // Active runs that found no slot.
  hiddenActive: number
  // No subagent has run yet: the bar is one thin line.
  isQuiet: boolean
}

// A working loop silent for this long gets a `Quiet` note. It says only what
// was measured: a long command is silent too.
export const QUIET_AFTER_MS = 120_000

const ORCHESTRATOR_COLOR = '#d9772b'

const KNOWN_COLORS: Record<string, string> = {
  planner: '#8b6fe8',
  backend: '#3b82f6',
  frontend: '#d6559b',
  reviewer: '#149e93',
}

// Green, yellow and red are left out: they mean a status.
const OTHER_COLORS = ['#6f7bf0', '#2b9ccf', '#a65fd0', '#a0704f', '#7c8798']

// A role's color: fixed for the common labels, else picked from its name, so
// it is the same in every session.
export const roleColor = (role: string): string => {
  const name = role.trim().toLowerCase()
  const known = KNOWN_COLORS[name]

  if (known) {
    return known
  }

  let sum = 0

  for (const char of name) {
    sum = (sum * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  }

  return OTHER_COLORS[sum % OTHER_COLORS.length] ?? '#7c8798'
}

// 84000 → `1:24`, 3725000 → `1:02:05`.
export const clockText = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = String(total % 60).padStart(2, '0')

  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

// A tool call in a few words: its name and, for a file tool, the file's name.
// Never a command's text, which can hold a secret.
export const toolText = (tool: string, input: unknown): string => {
  const name = tool.startsWith('mcp__') ? (tool.split('__').at(-1) ?? tool) : tool
  const fields = record(input)
  const path = fields.file_path ?? fields.notebook_path
  const file = typeof path === 'string' ? path.split(/[\\/]/).at(-1) : undefined

  return file ? `${name} ${file}` : name
}

const isStep = (value: unknown): value is StepStatus =>
  value === 'pending' || value === 'in_progress' || value === 'completed'

// The run's own task list after one finished tool call. Only steps the loop
// created itself count, so another loop's list is never shown as its own.
export const nextSteps = (
  steps: Record<string, StepStatus>,
  tool: string,
  input: unknown,
  response: unknown,
): Record<string, StepStatus> => {
  const fields = record(input)

  if (tool === 'TodoWrite' && Array.isArray(fields.todos)) {
    return Object.fromEntries(
      fields.todos.map((todo, index): [string, StepStatus] => {
        const { status } = record(todo)

        return [`todo-${index}`, isStep(status) ? status : 'pending']
      }),
    )
  }

  if (tool === 'TaskCreate') {
    const { id } = record(record(response).task)

    return typeof id === 'string' ? { ...steps, [id]: 'pending' } : steps
  }

  if (tool === 'TaskUpdate') {
    const { taskId, status } = fields

    if (typeof taskId !== 'string' || steps[taskId] === undefined) {
      return steps
    }

    if (status === 'deleted') {
      return Object.fromEntries(Object.entries(steps).filter(([id]) => id !== taskId))
    }

    return isStep(status) ? { ...steps, [taskId]: status } : steps
  }

  return steps
}

const MAX_SUMMARY = 200

// The first line of an answer that says something, without markdown marks.
export const summaryLine = (answer: string): string | null => {
  for (const line of answer.split('\n')) {
    const text = line
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+\.\s+)/, '')
      .replace(/\*\*|__|`/g, '')
      .trim()

    if (/[\p{L}\p{N}]/u.test(text)) {
      return text.length > MAX_SUMMARY ? `${text.slice(0, MAX_SUMMARY - 1)}…` : text
    }
  }

  return null
}

export const agentType = (type: string): string => type.trim().toLowerCase()

// A model id made short for a narrow column, never invented: provider
// prefixes, the `claude-` lead, a date stamp and a context tag such as
// `[1m]` are dropped; anything else is shown as given.
export const shortModel = (id: string | null | undefined): string | null => {
  if (!id) {
    return null
  }

  const short = id
    .trim()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^(?:[a-z]{2,4}\.)?anthropic\./, '')
    .replace(/^claude-/, '')
    .replace(/(?:-|@)\d{8}(?:-v\d+(?::\d+)?)?$/, '')

  return short === '' ? null : short
}

// The `model:` field of an agent definition's frontmatter; `inherit` when
// the definition has frontmatter but names no model (Claude Code's default).
export const frontmatterModel = (text: string): string | null => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)

  if (!match) {
    return null
  }

  const field = /^model:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/m.exec(match[1] ?? '')

  return field?.[1] ?? 'inherit'
}

// The `-m` / `--model` argument of a `codex exec` command; undefined when
// the command runs no codex, null when it runs one without naming a model.
export const codexModel = (command: string): string | null | undefined => {
  if (!/(?:^|[\s;&|(])codex\s+exec\b/.test(command)) {
    return undefined
  }

  const flag = /\s(?:-m|--model)(?:\s+|=)["']?([\w.:/-]+)["']?/.exec(command)

  return flag?.[1] ?? null
}

export const fromAgentStatus = (status: AgentInfo['status']): Status => {
  switch (status) {
    case 'pending':
    case 'running':
      return 'working'
    case 'waiting':
      return 'waiting'
    case 'completed':
      return 'done'
    case 'failed':
      return 'error'
    default:
      return 'idle'
  }
}

export const isLive = (status: AgentInfo['status']): boolean =>
  status === 'pending' || status === 'running' || status === 'waiting'

export const isActive = (run: Run): boolean =>
  run.status === 'working' || run.status === 'waiting' || run.isAsking

// Keeps the newest runs so the record stays small over a long session.
export const prune = (runs: Record<string, Run>): Record<string, Run> => {
  const entries = Object.entries(runs)

  if (entries.length <= MAX_RUNS) {
    return runs
  }

  return Object.fromEntries(
    entries.sort(([, a], [, b]) => b.updatedAt - a.updatedAt).slice(0, MAX_RUNS),
  )
}

export const newRun = (
  agent: string,
  description: string,
  isBackground: boolean,
  now: number,
): Run => ({
  agent,
  description,
  status: 'working',
  activeAt: now,
  endedAt: 0,
  startedAt: now,
  tookMs: null,
  model: null,
  codexModel: null,
  isBackground,
  isAsking: false,
  askingAt: null,
  calls: 0,
  lastTool: null,
  lastSeenAt: now,
  steps: {},
  summary: null,
  updatedAt: now,
})

// Brings the stored runs in line with the engine's live agent list, so a
// reload or a resumed session never shows a loop as working that is not.
export const reconcileRuns = (
  runs: Record<string, Run>,
  agents: readonly AgentInfo[],
  now: number,
): Record<string, Run> => {
  const live = new Map(agents.map(agent => [agent.id, agent]))
  const out: Record<string, Run> = {}

  for (const [id, run] of Object.entries(runs)) {
    const agent = live.get(id)

    out[id] =
      isActive(run) && !(agent && isLive(agent.status))
        ? {
            ...run,
            status: agent ? fromAgentStatus(agent.status) : 'idle',
            isAsking: false,
            askingAt: null,
            endedAt: run.endedAt || now,
          }
        : run
  }

  for (const agent of agents) {
    if (!out[agent.id] && isLive(agent.status)) {
      out[agent.id] = {
        ...newRun(agentType(agent.type), agent.description, true, now),
        status: fromAgentStatus(agent.status),
        startedAt: null,
      }
    }
  }

  return prune(out)
}

export const turnStatus = (reason: string): Status =>
  reason === 'answer' ? 'done' : reason === 'aborted' ? 'idle' : 'error'

// Whether an active model id is the configured alias or id.
const isConfigured = (active: string, configured: string): boolean => {
  const want = shortModel(configured)?.toLowerCase()
  const have = shortModel(active)?.toLowerCase()

  return !want || !have || have === want || have.startsWith(`${want}-`)
}

// The active model, the configured one beside it when they differ, the
// configured one marked `cfg` while no active one is known, or `Unknown`.
export const modelLine = (active: string | null, configured: string | null | undefined): string => {
  const shown = shortModel(active)
  const config = configured === 'inherit' ? 'inherit' : shortModel(configured)

  if (shown && config && config !== 'inherit' && !isConfigured(shown, config)) {
    return `${shown} (cfg ${config})`
  }

  if (shown) {
    return shown
  }

  return config ? `cfg ${config}` : 'Unknown'
}

const mainStatus = (main: Main, isWorking: boolean, runs: readonly Run[]): Status => {
  if (main.isAsking) {
    return 'waiting'
  }

  if (main.status === 'working' || main.status === 'waiting') {
    if (!isWorking) {
      // The band says no turn runs: never show a stale Working.
      return 'idle'
    }

    // Blocked on a foreground subagent it delegated to.
    const isDelegating = runs.some(run => !run.isBackground && run.status === 'working')

    return isDelegating ? 'waiting' : 'working'
  }

  return main.status
}

// The runs the slots show, left to right: finished ones by when they ended,
// then active ones by when they started, so the newest active is rightmost.
export const slotRuns = (runs: Record<string, Run>): [string, Run][] =>
  Object.entries(runs)
    .sort(([, a], [, b]) => {
      const byActive = Number(isActive(a)) - Number(isActive(b))

      if (byActive !== 0) {
        return byActive
      }

      const at = (run: Run) => (isActive(run) ? run.activeAt : run.endedAt || run.activeAt)

      return at(a) - at(b)
    })
    .slice(-SLOTS)

const since = (at: number | null, now: number): number | null =>
  at === null ? null : Math.max(0, now - at)

// The time beside a status: how long the person has been waited on, how long
// the turn has run, or how long the last one took.
const timeOf = (
  loop: Pick<Run, 'isAsking' | 'askingAt' | 'startedAt' | 'tookMs'>,
  status: Status,
  now: number,
): number | null => {
  if (loop.isAsking) {
    return since(loop.askingAt, now)
  }

  return status === 'working' || status === 'waiting' ? since(loop.startedAt, now) : loop.tookMs
}

export const buildBar = (
  runs: Record<string, Run>,
  main: Main,
  configured: Configured,
  roles: Roles,
  isWorking: boolean,
  now: number,
): Bar => {
  const all = Object.values(runs)
  const status = mainStatus(main, isWorking, all)
  const blank = { quietMs: null, steps: null, calls: 0, lastTool: null, summary: null }

  const orchestrator: Cell = {
    ...blank,
    key: 'orchestrator',
    role: 'Orchestrator',
    color: ORCHESTRATOR_COLOR,
    title: 'Main session',
    model: modelLine(main.apiModel ?? main.sessionModel, configured.main),
    status,
    needsYou: main.isAsking,
    timeMs: timeOf(main, status, now),
  }

  const slots = slotRuns(runs)
  const shown = slots.map(([id, run]): Cell => {
    const role = roles[run.agent] ?? run.agent
    const model = modelLine(run.model, configured.agents[run.agent])
    const steps = Object.values(run.steps)
    const quiet = now - run.lastSeenAt
    const isQuiet = run.status === 'working' && !run.isAsking && quiet >= QUIET_AFTER_MS

    return {
      key: id,
      role,
      color: roleColor(role),
      title: run.description.trim() || role,
      // Codex runs outside Claude Code: its model is only what the command
      // the run's loop ran asked for, shown once it ran one.
      model: run.codexModel ? `${model} · codex ${run.codexModel}` : model,
      status: run.isAsking ? 'waiting' : run.status,
      needsYou: run.isAsking || run.status === 'waiting',
      timeMs: timeOf(run, run.status, now),
      quietMs: isQuiet ? quiet : null,
      steps:
        steps.length > 0
          ? { done: steps.filter(step => step === 'completed').length, total: steps.length }
          : null,
      calls: run.calls,
      lastTool: run.lastTool,
      summary: run.summary,
    }
  })

  const empty = Array.from(
    { length: SLOTS - shown.length },
    (_, index): Cell => ({
      ...blank,
      key: `empty-${index}`,
      role: '',
      color: 'inactive',
      title: '—',
      model: '',
      status: 'empty',
      needsYou: false,
      timeMs: null,
    }),
  )

  return {
    cells: [orchestrator, ...empty, ...shown],
    hiddenActive: all.filter(isActive).length - slots.filter(([, run]) => isActive(run)).length,
    isQuiet: all.length === 0,
  }
}
