import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  codexModel,
  frontmatterModel,
  modelLine,
  newRun,
  parseRoles,
  rolesFromClaudeMd,
  shortModel,
  slotRuns,
} from '../hooks/logic'

const BAND = {
  plugin: 'agent-status-bar',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  props: {
    hasSurvey: false,
    isWorking: true,
    maxRows: 10,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const AGENT_FILE = (model?: string) =>
  `---\nname: x\ndescription: y\n${model ? `model: ${model}\n` : ''}---\n\nbody\n`

const ROLES_LINE =
  'Roles map to agents: Planner = `plan-agent`, Frontend = `ui-agent`, Backend = `api-agent`, Reviewer = `review-agent`.'

type Engine = Parameters<Parameters<typeof test>[1]>[0]

// The engine beneath the plugin, answered from memory: no files, settings or
// models outside the test are read. `claudeMd` null: the file is missing.
const engine = (on: On, { claudeMd = `# Rules\n\n${ROLES_LINE}\n` as string | null } = {}) => {
  const clock = mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/t' })
  on('command.register', () => ({ value: { command: 'agent-bar' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: '/proj' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: { model: 'sonnet' } }))
  on('agent.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: e.path.startsWith('/home/t/') }))
  on('fs.read', (_, e) => {
    if (e.path === '/home/t/.claude/CLAUDE.md') {
      if (claudeMd === null) {
        throw new Error('ENOENT')
      }

      return { value: claudeMd }
    }

    return {
      value: AGENT_FILE(
        e.path.endsWith('/plan-agent.md')
          ? 'opus'
          : e.path.endsWith('/review-agent.md')
            ? 'haiku'
            : 'sonnet',
      ),
    }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('agent.spawn', (_, e) => ({
    model: e.subagentType === 'review-agent' ? 'claude-haiku-5-5' : 'claude-opus-5-5',
    agentId: `id-${e.description}`,
  }))
  on('tool.call', () => ({ result: {} }))
  on('classic.PermissionRequest', () => ({}))
  on('classic.PostToolUse', () => ({}))
  // The engine's own band: nothing of its own beyond what a plugin draws.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })

  return clock
}

const start = ($: Engine) =>
  $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })

const spawn = ($: Engine, subagentType: string, description: string, background = true) =>
  $.agent.spawn({
    tool_use_id: `tu-${description}`,
    prompt: 'task',
    description,
    subagentType,
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-opus-5-5',
    background,
    fork: false,
  } as never)

const complete = ($: Engine, description: string) =>
  $.turn.complete({
    answer: 'ok',
    durationMs: 5,
    isAborted: false,
    turnId: `t-${description}`,
    agentId: `id-${description}`,
    reason: 'answer',
  } as never)

const mountBand = ($: Engine, isWorking = true) =>
  $.ui.mount({ ...BAND, surface: 'desktop', props: { ...BAND.props, isWorking } })

// The slot names on the bar, left to right.
const names = async (ui: Awaited<ReturnType<typeof mountBand>>, known: readonly string[]) =>
  (await ui.findAll({ type: 'Text' }))
    .map(found => found.text)
    .filter(text => known.includes(text))

describe('logic', () => {
  test('model ids are shortened, never invented', async () => {
    expect(shortModel('claude-opus-5-5')).toBe('opus-5-5')
    expect(shortModel('claude-sonnet-4-5-20250929')).toBe('sonnet-4-5')
    expect(shortModel('us.anthropic.claude-haiku-5-5')).toBe('haiku-5-5')
    expect(shortModel('claude-opus-5-5[1m]')).toBe('opus-5-5')
    expect(shortModel('other-model-1')).toBe('other-model-1')
    expect(shortModel(null)).toBe(null)
  })

  test('frontmatter model, inherit when absent, null without frontmatter', async () => {
    expect(frontmatterModel(AGENT_FILE('opus'))).toBe('opus')
    expect(frontmatterModel(AGENT_FILE())).toBe('inherit')
    expect(frontmatterModel('no frontmatter')).toBe(null)
  })

  test('codex model is read from the command that ran', async () => {
    expect(codexModel('codex exec -s read-only -m model-a --ephemeral -C "/p" "x"')).toBe(
      'model-a',
    )
    expect(codexModel('codex exec --model=model-b.1 "x"')).toBe('model-b.1')
    expect(codexModel('codex exec -s read-only "x"')).toBe(null)
    expect(codexModel('git status')).toBe(undefined)
  })

  test('role labels are the person’s own pairs; nothing is assumed', async () => {
    expect(parseRoles('Planner = plan-agent, Backend = `API-Agent`')).toEqual({
      'plan-agent': 'Planner',
      'api-agent': 'Backend',
    })
    expect(parseRoles('Code Review=checker')).toEqual({ checker: 'Code Review' })
    expect(rolesFromClaudeMd(`# x\n\n${ROLES_LINE}\n`)).toEqual({
      'plan-agent': 'Planner',
      'ui-agent': 'Frontend',
      'api-agent': 'Backend',
      'review-agent': 'Reviewer',
    })
    expect(rolesFromClaudeMd('no mapping here')).toEqual({})
    expect(rolesFromClaudeMd(null)).toEqual({})
  })

  test('active and configured models are told apart', async () => {
    expect(modelLine('claude-opus-5-5', 'opus')).toBe('opus-5-5')
    expect(modelLine('claude-opus-5-5', 'sonnet')).toBe('opus-5-5 (cfg sonnet)')
    expect(modelLine(null, 'opus')).toBe('cfg opus')
    expect(modelLine(null, null)).toBe('Unknown')
  })

  test('slots: finished by end time, then active by start, newest active rightmost', async () => {
    const done = (endedAt: number) => ({
      ...newRun('x', 'x', true, 0),
      status: 'done' as const,
      endedAt,
    })
    const active = (activeAt: number) => newRun('x', 'x', true, activeAt)
    const order = slotRuns({
      a: active(1),
      b: done(5),
      c: active(3),
      d: done(2),
      e: done(4),
    }).map(([id]) => id)

    expect(order).toEqual(['e', 'b', 'a', 'c'])
  })
})

describe('bar', () => {
  test('a fresh session shows the orchestrator and four empty slots', async ($, on) => {
    engine(on)
    await start($)

    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface, props: { ...BAND.props, isWorking: false } })

      expect(await ui.find({ type: 'Text', text: 'Orchestrator' })).toBeDefined()
      expect((await ui.findAll({ type: 'Text', text: '—' })).length).toBe(4)
      expect(await ui.find({ type: 'Text', text: /Working/ })).toBeUndefined()
      // The session model active, the settings model configured.
      expect(await ui.find({ type: 'Text', text: 'opus-5-5 (cfg sonnet)' })).toBeDefined()
      await ui.unmount()
    }
  })

  test('a subagent is named by its task and goes Working, then Done', async ($, on) => {
    engine(on)
    await start($)
    await spawn($, 'plan-agent', 'Plan auth flow')

    let ui = await mountBand($)
    expect(await ui.find({ type: 'Text', text: 'Plan auth flow' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Planner · opus-5-5' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: / Working/ })).toBeDefined()
    await ui.unmount()

    await complete($, 'Plan auth flow')
    ui = await mountBand($)
    expect(await ui.find({ type: 'Text', text: / Done/ })).toBeDefined()
    await ui.unmount()
  })

  test('the rightmost slot is the newest working agent', async ($, on) => {
    const clock = engine(on)
    await start($)
    await spawn($, 'plan-agent', 'Plan')
    await clock.advance(10)
    await spawn($, 'api-agent', 'Build API')
    const known = ['Plan', 'Build API']

    let ui = await mountBand($)
    expect(await names(ui, known)).toEqual(['Plan', 'Build API'])
    await ui.unmount()

    // Build API ends: Plan, still working, moves to the right.
    await complete($, 'Build API')
    ui = await mountBand($)
    expect(await names(ui, known)).toEqual(['Build API', 'Plan'])
    await ui.unmount()
  })

  test('at most four runs are shown; the oldest finished one drops off', async ($, on) => {
    const clock = engine(on)
    await start($)
    const known = ['t1', 't2', 't3', 't4', 't5']

    for (const task of known) {
      await spawn($, 'ui-agent', task)
      await clock.advance(10)
      await complete($, task)
      await clock.advance(10)
    }

    const ui = await mountBand($)
    expect(await names(ui, known)).toEqual(['t2', 't3', 't4', 't5'])
    expect(await ui.find({ type: 'Text', text: '—' })).toBeUndefined()
    await ui.unmount()
  })

  test('the orchestrator waits on a foreground subagent and on a permission prompt', async ($, on) => {
    engine(on)
    await start($)
    await $.turn.start({ text: 'go', turnId: 't-main' })
    await spawn($, 'api-agent', 'Build API', false)

    let ui = await mountBand($)
    expect((await ui.findAll({ type: 'Text', text: / Waiting/ })).length).toBe(1)
    expect(await ui.find({ type: 'Text', text: / Working/ })).toBeDefined()
    await ui.unmount()

    await $.classic.PermissionRequest({
      tool_name: 'Bash',
      tool_input: {},
      agent_id: 'id-Build API',
    } as never)
    ui = await mountBand($)
    // The subagent waits on the person; the orchestrator still waits on it.
    expect((await ui.findAll({ type: 'Text', text: / Waiting/ })).length).toBe(2)
    await ui.unmount()

    await $.classic.PostToolUse({
      tool_name: 'Bash',
      tool_input: {},
      tool_response: {},
      tool_use_id: 'x',
      agent_id: 'id-Build API',
    } as never)
    ui = await mountBand($)
    expect(await ui.find({ type: 'Text', text: / Working/ })).toBeDefined()
    await ui.unmount()
  })

  test('a codex model shows only once the run ran codex', async ($, on) => {
    engine(on)
    await start($)
    await spawn($, 'review-agent', 'Review change')

    let ui = await mountBand($)
    expect(await ui.find({ type: 'Text', text: 'Reviewer · haiku-5-5' })).toBeDefined()
    await ui.unmount()

    await $.tool.call({
      tool: 'Bash',
      command: 'codex exec -s read-only -m model-a --ephemeral -C "/p" "review"',
      agentId: 'id-Review change',
    } as never)
    ui = await mountBand($)
    expect(await ui.find({ type: 'Text', text: 'Reviewer · haiku-5-5 · codex model-a' })).toBeDefined()
    await ui.unmount()
  })

  test(
    'the roles option wins over the CLAUDE.md line',
    { options: { roles: 'Builder = api-agent' } },
    async ($, on) => {
      engine(on)
      await start($)
      await spawn($, 'api-agent', 'Build API')
      await spawn($, 'plan-agent', 'Plan')

      const ui = await mountBand($)
      expect(await ui.find({ type: 'Text', text: 'Builder · opus-5-5 (cfg sonnet)' })).toBeDefined()
      // Unmapped by the option: shown by its own type.
      expect(await ui.find({ type: 'Text', text: 'plan-agent · opus-5-5' })).toBeDefined()
      await ui.unmount()
    },
  )

  test('with no mapping anywhere each run shows its own type', async ($, on) => {
    engine(on, { claudeMd: null })
    await start($)
    await spawn($, 'api-agent', 'Build API')

    const ui = await mountBand($)
    expect(await ui.find({ type: 'Text', text: 'api-agent · opus-5-5 (cfg sonnet)' })).toBeDefined()
    await ui.unmount()
  })

  test('a reload never keeps a stale Working', async ($, on) => {
    engine(on)
    await start($)
    await $.turn.start({ text: 'go', turnId: 't-main' })
    await spawn($, 'ui-agent', 'Style page')
    // The session starts again (reload); the engine no longer runs it.
    await start($)

    const ui = await mountBand($, false)
    expect(await ui.find({ type: 'Text', text: /Working/ })).toBeUndefined()
    await ui.unmount()
  })

  test('/agent-bar hides and shows the bar', async ($, on) => {
    engine(on)
    await start($)

    const hidden = await $.command.run({ command: 'agent-bar', args: 'hide' } as never)
    expect(hidden.text).toBe('Agent status bar hidden.')
    let ui = await mountBand($)
    expect(await ui.find({ type: 'Text', text: 'Orchestrator' })).toBeUndefined()
    await ui.unmount()

    await $.command.run({ command: 'agent-bar', args: '' } as never)
    ui = await mountBand($)
    expect(await ui.find({ type: 'Text', text: 'Orchestrator' })).toBeDefined()
    await ui.unmount()
  })
})
