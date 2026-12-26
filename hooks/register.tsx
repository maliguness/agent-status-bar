import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Configured, Roles, Run } from '../types'
import {
  INITIAL_MAIN,
  agentType,
  buildCells,
  codexModel,
  frontmatterModel,
  newRun,
  prune,
  reconcileRuns,
  parseRoles,
  rolesFromClaudeMd,
  turnStatus,
} from './logic'
import type { Cell, DisplayStatus } from './logic'

// Change a tag when that value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const runs = atom({ plugin: 'agent-status-bar', key: 'runs' } as const, {}, { shape: 'runs-3' })
const main = atom({ plugin: 'agent-status-bar', key: 'main' } as const, INITIAL_MAIN, {
  shape: 'main-1',
})
const configured = atom(
  { plugin: 'agent-status-bar', key: 'configured' } as const,
  { main: null, agents: {} },
  { shape: 'configured-3' },
)
const roles = atom({ plugin: 'agent-status-bar', key: 'roles' } as const, {}, {
  shape: 'roles-2',
})
const isHidden = atom({ plugin: 'agent-status-bar', key: 'isHidden' } as const, false)

const COMMAND = 'agent-bar'

// The bar observes only: a failure of its own is swallowed so the event it
// watched goes on exactly as without the mod.
const quietly = async (work: () => Promise<unknown>): Promise<void> => {
  try {
    await work()
  } catch {
    // Nothing to do: the bar keeps its last state.
  }
}

// Role labels, the person's own: the `roles` option when set, otherwise the
// `Roles map to agents:` line of their global CLAUDE.md, otherwise none (each
// run then shows its agent type).
const readRoles = async ($: EngineInterface, option: unknown): Promise<Roles> => {
  if (typeof option === 'string' && option.trim() !== '') {
    return parseRoles(option)
  }

  const home = await $.env.get('HOME')
  const text = home ? await $.fs.read(`${home}/.claude/CLAUDE.md`).catch(() => null) : null

  return rolesFromClaudeMd(text)
}

const readMainModel = async ($: EngineInterface): Promise<string | null> => {
  const setting = await $.settings.read({ key: 'model' }).catch(() => undefined)

  return typeof setting === 'string' ? setting : null
}

// The configured model of an agent type: its definition's `model:` field,
// the project's definition first; null for a type with no definition file.
const readAgentModel = async ($: EngineInterface, name: string): Promise<string | null> => {
  const home = await $.env.get('HOME')
  const root = await $.session.root().catch(() => undefined)
  const dirs = [root && `${root}/.claude/agents`, home && `${home}/.claude/agents`].filter(
    (dir): dir is string => Boolean(dir),
  )

  for (const dir of dirs) {
    const path = `${dir}/${name}.md`

    if (await $.fs.exists(path).catch(() => false)) {
      return frontmatterModel(await $.fs.read(path))
    }
  }

  return null
}

// Reads an agent type's configured model once per session, on its first run.
const learnAgentModel = async ($: EngineInterface, name: string): Promise<void> => {
  if ((await read($, configured)).agents[name] !== undefined) {
    return
  }

  const model = await readAgentModel($, name)
  await update($, configured, current => ({
    ...current,
    agents: { ...current.agents, [name]: model },
  }))
}

// The run of `agentId`, looked up in the engine's list when the bar has not
// seen its spawn (one started before a reload, or a spawn still settling).
const knownRun = async (
  $: EngineInterface,
  agentId: string,
): Promise<Pick<Run, 'agent' | 'description' | 'isBackground'> | null> => {
  const stored = (await read($, runs))[agentId]

  if (stored) {
    return stored
  }

  const info = (await $.agent.list()).find(agent => agent.id === agentId)

  return info
    ? { agent: agentType(info.type), description: info.description, isBackground: true }
    : null
}

const patchRun = async (
  $: EngineInterface,
  agentId: string,
  patch: (run: Run, now: number) => Partial<Run>,
): Promise<void> => {
  const known = await knownRun($, agentId)

  if (!known) {
    return
  }

  const now = await $.clock.now()

  await update($, runs, current => {
    const base: Run = current[agentId] ?? {
      ...newRun(known.agent, known.description, known.isBackground, now),
      status: 'idle',
    }

    return prune({ ...current, [agentId]: { ...base, ...patch(base, now), updatedAt: now } })
  })
}

const setAsking = async (
  $: EngineInterface,
  agentId: string | undefined,
  isAsking: boolean,
): Promise<void> => {
  if (agentId === undefined) {
    await update($, main, current =>
      current.isAsking === isAsking ? current : { ...current, isAsking },
    )

    return
  }

  if ((await read($, runs))[agentId]?.isAsking === isAsking) {
    return
  }

  await patchRun($, agentId, () => ({ isAsking }))
}

const STATUS_LOOK: Record<DisplayStatus, { glyph: string; color: string; text: string }> = {
  working: { glyph: '●', color: 'success', text: 'Working' },
  waiting: { glyph: '●', color: 'warning', text: 'Waiting' },
  done: { glyph: '✓', color: 'success', text: 'Done' },
  error: { glyph: '●', color: 'error', text: 'Error' },
  idle: { glyph: '●', color: 'inactive', text: 'Idle' },
  empty: { glyph: '○', color: 'inactive', text: '' },
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await quietly(() =>
      $.command.register({
        name: COMMAND,
        description: 'Show or hide the agent status bar (show | hide)',
        argumentHint: '[show|hide]',
      }),
    )
    await quietly(async () => {
      const mapped = await readRoles($, options.roles)
      await update($, roles, () => mapped)
    })
    await quietly(async () => {
      const found: Configured = { main: await readMainModel($), agents: {} }
      await update($, configured, () => found)
    })
    // A reload or a resumed session must not carry a stale Working.
    await quietly(async () => {
      const [agents, now, sessionModel] = await Promise.all([
        $.agent.list(),
        $.clock.now(),
        $.session.model(),
      ])
      await update($, runs, current => reconcileRuns(current, agents, now))
      await update($, main, current => ({
        ...current,
        status: current.status === 'working' || current.status === 'waiting' ? 'idle' : current.status,
        isAsking: false,
        sessionModel,
        apiModel: sessionModel === current.sessionModel ? current.apiModel : null,
      }))
    })

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await quietly(async () => {
        await update($, runs, () => ({}))
        await update($, main, current => ({ ...current, status: 'idle', isAsking: false }))
      })
    }

    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const hidden = await update($, isHidden, current =>
      arg === 'show' ? false : arg === 'hide' ? true : !current,
    )

    return { text: hidden ? 'Agent status bar hidden.' : 'Agent status bar shown.' }
  })

  // A subagent starts: its resolved model and id come back from core.
  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)

    await quietly(async () => {
      const agent = agentType(e.subagentType)
      const { agentId } = result

      if (!agentId || result.deny !== undefined) {
        return
      }

      const now = await $.clock.now()
      await update($, runs, current => {
        const seen = current[agentId]
        // Its end may already be recorded: keep that status.
        const run: Run = seen
          ? {
              ...seen,
              description: e.description,
              model: seen.model ?? result.model,
              isBackground: e.background,
            }
          : { ...newRun(agent, e.description, e.background, now), model: result.model }

        return prune({ ...current, [agentId]: run })
      })
      await learnAgentModel($, agent)
    })

    return result
  })

  on('turn.start', async ($, e, next) => {
    await quietly(async () => {
      if (e.agentId !== undefined) {
        await patchRun($, e.agentId, (_, now) => ({
          status: 'working',
          isAsking: false,
          activeAt: now,
        }))

        return
      }

      const [sessionModel, now] = await Promise.all([$.session.model(), $.clock.now()])
      await update($, main, current => ({
        ...current,
        status: 'working',
        isAsking: false,
        sessionModel,
        // A /model switch: the last turn's API model is no longer current.
        apiModel: sessionModel === current.sessionModel ? current.apiModel : null,
        updatedAt: now,
      }))
    })

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    await quietly(async () => {
      const status = turnStatus(e.reason)
      const apiModel = e.usage?.model ?? null

      if (e.agentId !== undefined) {
        await patchRun($, e.agentId, (run, now) => ({
          status,
          isAsking: false,
          model: apiModel ?? run.model,
          endedAt: now,
        }))

        return
      }

      const now = await $.clock.now()
      await update($, main, current => ({
        ...current,
        status,
        isAsking: false,
        apiModel: apiModel ?? current.apiModel,
        updatedAt: now,
      }))
    })

    return next(e)
  })

  // Waiting: a permission prompt is open, until the tool runs or is denied.
  on('classic.PermissionRequest', async ($, e, next) => {
    await quietly(() => setAsking($, e.agent_id, true))

    return next(e)
  })

  on('classic.PostToolUse', async ($, e, next) => {
    await quietly(() => setAsking($, e.agent_id, false))

    return next(e)
  })

  on('classic.PostToolUseFailure', async ($, e, next) => {
    await quietly(() => setAsking($, e.agent_id, false))

    return next(e)
  })

  on('classic.PermissionDenied', async ($, e, next) => {
    await quietly(() => setAsking($, e.agent_id, false))

    return next(e)
  })

  // Waiting: the main loop asks the person a question.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    await quietly(() => setAsking($, e.agentId, true))

    try {
      return await next(e)
    } finally {
      await quietly(() => setAsking($, e.agentId, false))
    }
  })

  // A Codex model: the `-m` a subagent's loop actually passed to `codex exec`.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const { agentId } = e

    if (agentId !== undefined) {
      const model = codexModel(e.command)

      if (model !== undefined) {
        await quietly(() => patchRun($, agentId, () => ({ codexModel: model })))
      }
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isHidden))) {
      return next(e)
    }

    const [stored, mainState, models, mapped] = await Promise.all([
      read($, runs),
      read($, main),
      read($, configured),
      read($, roles),
    ])
    const cells = buildCells(stored, mainState, models, mapped, e.props.isWorking)
    const { Box, Text } = $.ui.resolve(e)
    const isNarrow = e.props.bodyColumns < 60

    const column = (cell: Cell) => {
      const look = STATUS_LOOK[cell.status]
      const isOff = cell.status === 'empty'

      return (
        <Box key={cell.key} flexDirection="column" flexGrow={1} flexShrink={1} width={0} minWidth={0}>
          <Text weight="semibold" dimColor={isOff} wrap="truncate-end">
            {cell.label}
          </Text>
          <Text size="caption" dimColor wrap="truncate-end">
            {cell.model || ' '}
          </Text>
          <Text size="caption" dimColor={isOff} wrap="truncate-end">
            <Text color={look.color}>{look.glyph}</Text>
            {isNarrow ? '' : ` ${look.text}`}
          </Text>
        </Box>
      )
    }

    const bar = (
      <Box flexDirection="row" columnGap={1} paddingX={1}>
        {cells.flatMap((cell, index) =>
          index === 0
            ? [column(cell)]
            : [
                <Box key={`sep-${cell.key}`} flexDirection="column" flexShrink={0}>
                  <Text dimColor>│</Text>
                  <Text dimColor>│</Text>
                  <Text dimColor>│</Text>
                </Box>,
                column(cell),
              ],
        )}
      </Box>
    )

    return bar
  })
}
