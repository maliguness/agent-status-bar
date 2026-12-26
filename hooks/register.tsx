import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Configured, Roles, Run } from '../types'
import {
  INITIAL_MAIN,
  agentType,
  buildBar,
  clockText,
  codexModel,
  frontmatterModel,
  isActive,
  newRun,
  nextSteps,
  prune,
  reconcileRuns,
  parseRoles,
  rolesFromClaudeMd,
  summaryLine,
  toolText,
  turnStatus,
} from './logic'
import type { Cell, DisplayStatus } from './logic'

// Change a tag when that value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const runs = atom({ plugin: 'agent-status-bar', key: 'runs' } as const, {}, { shape: 'runs-4' })
const main = atom({ plugin: 'agent-status-bar', key: 'main' } as const, INITIAL_MAIN, {
  shape: 'main-2',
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
const openCard = atom({ plugin: 'agent-status-bar', key: 'openCard' } as const, null)
const tick = atom({ plugin: 'agent-status-bar', key: 'tick' } as const, 0)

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
      startedAt: null,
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
    const now = await $.clock.now()
    await update($, main, current =>
      current.isAsking === isAsking
        ? current
        : { ...current, isAsking, askingAt: isAsking ? now : null },
    )

    return
  }

  if ((await read($, runs))[agentId]?.isAsking === isAsking) {
    return
  }

  await patchRun($, agentId, (_, now) => ({ isAsking, askingAt: isAsking ? now : null }))
}

// Every tool but those that run an agent loop inside their call.
const NOT_A_LOOP = /^(?!(?:Agent|Task|Skill|Workflow)$)/

const countCall = ($: EngineInterface, agentId: string, tool: string, input: unknown) =>
  patchRun($, agentId, (run, now) => ({
    calls: run.calls + 1,
    lastTool: toolText(tool, input),
    lastSeenAt: now,
  }))

// A tool call of a subagent ended: the loop is alive and asks nothing now.
const endCall = ($: EngineInterface, agentId: string | undefined, steps?: (run: Run) => Run['steps']) =>
  agentId === undefined
    ? setAsking($, undefined, false)
    : patchRun($, agentId, (run, now) => ({
        isAsking: false,
        askingAt: null,
        lastSeenAt: now,
        steps: steps ? steps(run) : run.steps,
      }))

// Redraws the times once a second, only while a loop runs: the timer stops
// itself at the first beat that finds none.
let timer: Timer | null = null
// Counts the starts, so a beat that read the state before one never stops the
// timer that start relies on.
let starts = 0

const keepTime = ($: EngineInterface): void => {
  starts += 1

  if (timer) {
    return
  }

  const mine = $.clock.every(1000, () => {
    void quietly(async () => {
      const seen = starts
      const [stored, mainState] = await Promise.all([read($, runs), read($, main)])

      if (seen === starts && mainState.status !== 'working' && !Object.values(stored).some(isActive)) {
        mine.cancel()
        timer = timer === mine ? null : timer
      }

      await update($, tick, count => count + 1)
    })
  })
  timer = mine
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
        askingAt: null,
        sessionModel,
        apiModel: sessionModel === current.sessionModel ? current.apiModel : null,
      }))
      keepTime($)
    })

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await quietly(async () => {
        await update($, runs, () => ({}))
        await update($, openCard, () => null)
        await update($, main, current => ({
          ...current,
          status: 'idle' as const,
          isAsking: false,
          askingAt: null,
          startedAt: null,
          tookMs: null,
        }))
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
      keepTime($)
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
          askingAt: null,
          activeAt: now,
          startedAt: now,
          lastSeenAt: now,
          tookMs: null,
          summary: null,
        }))
        keepTime($)

        return
      }

      const [sessionModel, now] = await Promise.all([$.session.model(), $.clock.now()])
      await update($, main, current => ({
        ...current,
        status: 'working' as const,
        isAsking: false,
        askingAt: null,
        startedAt: now,
        tookMs: null,
        sessionModel,
        // A /model switch: the last turn's API model is no longer current.
        apiModel: sessionModel === current.sessionModel ? current.apiModel : null,
        updatedAt: now,
      }))
      keepTime($)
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
          askingAt: null,
          model: apiModel ?? run.model,
          endedAt: now,
          tookMs: e.durationMs,
          summary: summaryLine(e.answer),
        }))

        return
      }

      const now = await $.clock.now()
      await update($, main, current => ({
        ...current,
        status,
        isAsking: false,
        askingAt: null,
        tookMs: e.durationMs,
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

  // A subagent's tool calls, as they start: counted, and named by tool. The
  // tools that run a loop of their own are left out, since that loop's start
  // skips the hooks its call is nested in; they count when they end.
  on('tool.call', { tool: NOT_A_LOOP }, async ($, e, next) => {
    const { agentId } = e

    if (agentId !== undefined) {
      await quietly(() => countCall($, agentId, e.tool, e))
    }

    return next(e)
  })

  on('classic.PostToolUse', async ($, e, next) => {
    const { agent_id: agentId } = e

    if (agentId !== undefined && !NOT_A_LOOP.test(e.tool_name)) {
      await quietly(() => countCall($, agentId, e.tool_name, e.tool_input))
    }

    await quietly(() =>
      endCall($, e.agent_id, run =>
        nextSteps(run.steps, e.tool_name, e.tool_input, e.tool_response),
      ),
    )

    return next(e)
  })

  on('classic.PostToolUseFailure', async ($, e, next) => {
    await quietly(() => endCall($, e.agent_id))

    return next(e)
  })

  on('classic.PermissionDenied', async ($, e, next) => {
    await quietly(() => endCall($, e.agent_id))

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

    const [stored, mainState, models, mapped, open, now] = await Promise.all([
      read($, runs),
      read($, main),
      read($, configured),
      read($, roles),
      read($, openCard),
      $.clock.now(),
      // Read to be drawn again at each beat.
      read($, tick),
    ])
    const bar = buildBar(stored, mainState, models, mapped, e.props.isWorking, now)
    const { Box, Button, Text } = $.ui.resolve(e)
    // A terminal cell is too coarse for frames and tints: columns alone there.
    const isTerminal = e.surface === 'terminal'
    const isNarrow = e.props.bodyColumns < 60

    // `Working · 1:24`, `3/5 · 1:24`, `Quiet 2m · 4:10`, `Done · 3:07`.
    const statusText = (cell: Cell, isOpen: boolean): string => {
      const steps = cell.steps && cell.status === 'working' ? `${cell.steps.done}/${cell.steps.total}` : null
      const quiet = cell.quietMs === null ? null : `Quiet ${Math.floor(cell.quietMs / 60_000)}m`
      const word = quiet ?? (isOpen ? null : steps) ?? STATUS_LOOK[cell.status].text
      const time = cell.timeMs === null ? null : clockText(cell.timeMs)

      return (isNarrow && time ? [time] : [word, time]).filter(Boolean).join(' · ')
    }

    if (bar.isQuiet) {
      const [cell] = bar.cells

      return cell ? (
        <Box flexDirection="row" paddingX={1}>
          <Text size="caption" dimColor tabular wrap="truncate-end">
            <Text color={STATUS_LOOK[cell.status].color}>{STATUS_LOOK[cell.status].glyph}</Text>{' '}
            <Text color={cell.color}>{cell.role}</Text>
            {` · ${cell.model} · ${statusText(cell, false)}`}
          </Text>
        </Box>
      ) : (
        next(e)
      )
    }

    const card = (cell: Cell) => {
      const look = STATUS_LOOK[cell.status]
      const isEmpty = cell.status === 'empty'
      const isLit = cell.status === 'working' || cell.status === 'waiting'
      const isOpen = cell.key === open
      const edge =
        cell.needsYou
          ? 'warning'
          : cell.status === 'error'
            ? 'error'
            : isOpen
              ? cell.color
              : 'promptBorder'
      const frame = isTerminal
        ? {}
        : {
            borderStyle: 'round',
            borderColor: edge,
            paddingX: 1,
            ...(isLit ? { backgroundColor: `${cell.color}22` } : {}),
          }
      const calls = cell.calls > 0 ? `${cell.calls} ${cell.calls === 1 ? 'call' : 'calls'}` : null
      const who = [cell.model, isOpen ? calls : null].filter(Boolean).join(' · ')
      const detail = isOpen ? (isLit ? cell.lastTool : cell.summary) : null
      const share = cell.steps ? Math.round((cell.steps.done / cell.steps.total) * 100) : 0

      const face = (
        <Box flexDirection="column" width="100%" minWidth={0} {...frame}>
          <Text size="caption" wrap="truncate-end">
            <Text color={cell.color}>{cell.role || ' '}</Text>
            <Text dimColor>{who ? ` · ${who}` : ''}</Text>
          </Text>
          <Text weight="semibold" dimColor={isEmpty} wrap="truncate-end">
            {cell.title}
          </Text>
          <Box flexDirection="row" columnGap={1} alignItems="center" minWidth={0}>
            <Text size="caption" tabular wrap="truncate-end">
              <Text color={look.color}>{look.glyph}</Text>
              <Text dimColor>{isEmpty ? '' : ` ${statusText(cell, isOpen)}`}</Text>
            </Text>
            {isOpen && cell.steps ? (
              <Box width={12} flexShrink={0} height={isTerminal ? 1 : 0.3} backgroundColor="promptBorder">
                <Box width={`${share}%`} height={isTerminal ? 1 : 0.3} backgroundColor={cell.color} />
              </Box>
            ) : null}
            {isOpen && cell.steps ? (
              <Text size="caption" dimColor tabular>
                {`${cell.steps.done}/${cell.steps.total} steps`}
              </Text>
            ) : null}
            {detail ? (
              <Box flexGrow={1} flexShrink={1} width={0} minWidth={0}>
                <Text size="caption" dimColor wrap="truncate-end">
                  {detail}
                </Text>
              </Box>
            ) : null}
          </Box>
        </Box>
      )

      return (
        <Box
          key={`slot-${cell.key}`}
          flexDirection="column"
          flexGrow={isOpen ? 4 : 1}
          flexShrink={1}
          width={0}
          minWidth={0}
        >
          {isEmpty ? (
            face
          ) : (
            <Button
              key={`card-${cell.key}`}
              plain
              label={`${cell.role}: ${cell.title}, ${look.text}`}
              onPress={() => update($, openCard, key => (key === cell.key ? null : cell.key))}
            >
              {face}
            </Button>
          )}
        </Box>
      )
    }

    const [orchestrator, ...slots] = bar.cells

    return (
      <Box flexDirection="row" columnGap={1} alignItems="center" paddingX={isTerminal ? 1 : 0}>
        {orchestrator ? card(orchestrator) : null}
        {bar.hiddenActive > 0 ? (
          <Box key="hidden-active" flexShrink={0}>
            <Text size="caption" dimColor>{`+${bar.hiddenActive}`}</Text>
          </Box>
        ) : null}
        {slots.map(card)}
      </Box>
    )
  })
}
