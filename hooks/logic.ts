import type { AgentInfo } from 'claude-code'

import type { Configured, Main, Roles, Run, Status } from '../types'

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
  updatedAt: 0,
}

const MAX_RUNS = 50

export type DisplayStatus = Status | 'empty'

export type Cell = {
  key: string
  // Line 1: the orchestrator, or the task the run was given.
  label: string
  // Line 2: role (or agent type) and model.
  model: string
  status: DisplayStatus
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

const isActive = (run: Run): boolean =>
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
  model: null,
  codexModel: null,
  isBackground,
  isAsking: false,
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
            endedAt: run.endedAt || now,
          }
        : run
  }

  for (const agent of agents) {
    if (!out[agent.id] && isLive(agent.status)) {
      out[agent.id] = {
        ...newRun(agentType(agent.type), agent.description, true, now),
        status: fromAgentStatus(agent.status),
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

export const buildCells = (
  runs: Record<string, Run>,
  main: Main,
  configured: Configured,
  roles: Roles,
  isWorking: boolean,
): Cell[] => {
  const orchestrator: Cell = {
    key: 'orchestrator',
    label: 'Orchestrator',
    model: modelLine(main.apiModel ?? main.sessionModel, configured.main),
    status: mainStatus(main, isWorking, Object.values(runs)),
  }

  const shown = slotRuns(runs).map(([id, run]): Cell => {
    const who = roles[run.agent] ?? run.agent
    let model = `${who} · ${modelLine(run.model, configured.agents[run.agent])}`

    // Codex runs outside Claude Code: its model is only what the command
    // the run's loop ran asked for, shown once it ran one.
    if (run.codexModel) {
      model = `${model} · codex ${run.codexModel}`
    }

    return {
      key: id,
      label: run.description.trim() || who,
      model,
      status: run.isAsking ? 'waiting' : run.status,
    }
  })

  const empty = Array.from(
    { length: SLOTS - shown.length },
    (_, index): Cell => ({ key: `empty-${index}`, label: '—', model: '', status: 'empty' }),
  )

  return [orchestrator, ...empty, ...shown]
}
