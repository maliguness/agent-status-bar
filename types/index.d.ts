// Agent type (lowercased) → the role label shown for it, e.g.
// { "api-agent": "Backend" }. Empty when the person mapped nothing.
export type Roles = Record<string, string>

// What a loop is doing, as its own events last said. `idle` is a loop that
// is not running and finished no task (before its first turn, interrupted).
export type Status = 'working' | 'waiting' | 'done' | 'error' | 'idle'

// One subagent run, keyed by its agentId.
export type Run = {
  // The subagent type it was spawned as, lowercased.
  agent: string
  // The Agent call's own few-word description of the task: the slot's name.
  description: string
  status: Status
  // When it last started working, and when its last turn ended (0: never).
  activeAt: number
  endedAt: number
  // The model the run actually used: agent.spawn's resolved id, then the
  // API-reported model of its last turn. null until one of them is known.
  model: string | null
  // The `-m` argument of a `codex exec` command its loop ran.
  codexModel: string | null
  isBackground: boolean
  // A permission prompt or question of this loop is open.
  isAsking: boolean
  updatedAt: number
}

// The main loop (the orchestrator).
export type Main = {
  status: Status
  // `$.session.model()` when last read, and the API-reported model of the
  // last completed turn on that session model.
  sessionModel: string | null
  apiModel: string | null
  isAsking: boolean
  updatedAt: number
}

// Configured models: the main loop's from settings `model`, each subagent's
// from the `model:` field of its definition. null when nothing was found.
export type Configured = {
  main: string | null
  agents: Record<string, string | null>
}

declare module 'claude-code' {
  interface PluginState {
    'agent-status-bar': {
      runs: Shaped<Record<string, Run>>
      main: Shaped<Main>
      configured: Shaped<Configured>
      roles: Shaped<Roles>
      isHidden: boolean
    }
  }
}
