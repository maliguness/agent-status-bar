# agent-status-bar

A Claude Code mod that draws one compact horizontal bar above the prompt
(the `AbovePrompt` band) in the desktop app's Code tab and the terminal:

```
Orchestrator          │ Build API          │ Review change        │ Plan auth flow     │ Explore codebase
opus-5-5 (cfg sonnet) │ Backend · opus-5-5 │ Reviewer · haiku-5-5 │ Planner · opus-5-5 │ Explore · haiku-5-5
● Waiting             │ ✓ Done             │ ✓ Done               │ ● Working          │ ● Working
```

Always five slots. The first is the Orchestrator (the main loop). The other
four show this session's subagent runs:

- **Line 1** is the task the run was given: the few-word `description` the
  Agent call itself writes, so names follow the work and change per task.
  No model call is made to name anything.
- **Line 2** is the run's role label and its real model. Labels are yours
  (see Configure); a subagent type you gave no label shows its own type name
  (`Explore`, `general-purpose`, your own agent's name).
- **Line 3** is the status.

Order is updated on every event: finished runs sit on the left by when they
ended, working runs on the right by when they started, so the rightmost slot
is the newest working agent. Past four runs the oldest finished one drops
off; unused slots show `—`.

It only observes. It defines no agent, spawns nothing, changes no setting,
permission or hook, and makes no model call.

## Where each value comes from

| Shown | Source |
| --- | --- |
| Slot name | `agent.spawn`'s `description` (or `$.agent.list()`'s for a run found after a reload) |
| Orchestrator status | the main loop's `turn.start` / `turn.complete`; shown Working only while the band's `isWorking` is true |
| Subagent status | `agent.spawn` result (Working), `turn.start` (Working), `turn.complete` (`answer` → Done, `aborted` → Idle, `error`/`refusal` → Error) |
| Waiting | `classic.PermissionRequest` until `classic.PostToolUse` / `PostToolUseFailure` / `PermissionDenied`; an open `AskUserQuestion`; the Orchestrator while a foreground subagent it spawned is working |
| Active model | `agent.spawn`'s resolved model, then `turn.complete`'s API-reported `usage.model`; Orchestrator: `$.session.model()`, then `usage.model` |
| Configured model (`cfg`) | `model:` in `.claude/agents/<type>.md` (project, then `~/.claude`), read once per type on its first run; Orchestrator: the `model` setting |
| Codex model | the `-m` / `--model` argument of a `codex exec` command the run's loop actually ran. Codex runs outside Claude Code, so this is the model requested, not one Codex confirmed; shown only once the run has run Codex |

When an active model differs from the configured one, both are shown
(`opus-5-5 (cfg sonnet)`). With neither known the line says `Unknown`.

On a reload or a resumed session the stored states are reconciled once
against `$.agent.list()`, so nothing shows Working that the engine does not
run. `/clear` resets the bar. There is no polling.

## Configure

Role labels are optional and nothing is assumed. They are read at every
session start, from the first of:

1. The plugin's **Role labels** option (`roles`), set in the config menu or in
   settings under `pluginConfigs`: pairs of `Label = agent-type`, e.g.
   `Planner = planner-agent, Backend = api-agent, Reviewer = review-agent`.
2. A `Roles map to agents:` line in your `~/.claude/CLAUDE.md`, same pairs,
   e.g. ``Roles map to agents: Planner = `planner-agent`, Backend = `api-agent` ``.
3. Neither: each run shows its subagent type.

## Commands

`/agent-bar` toggles the bar; `/agent-bar show` and `/agent-bar hide` set it.
The bar is visible by default in every session.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install agent-status-bar --marketplace maliguness/agent-status-bar
```

Answer `y` to add the marketplace, then pick a scope (user is first). Or from
a shell:

```bash
claude plugin install agent-status-bar --marketplace maliguness/agent-status-bar
```

In the desktop app, where `/plugin` does not run: click + next to the prompt
box, then Plugins, Add marketplace with `maliguness/agent-status-bar`, then
Add plugin.

The bar expects Claude Code with the function-hooks (mods) API, which is early
access and may change between releases.

## Install from a local clone

The repository is its own marketplace (`.claude-plugin/marketplace.json`).
Installed from a local folder, sessions read the plugin straight from it, so
an edit reaches a running session with `/reload-plugins`.

```bash
claude plugin marketplace add <path to this folder>
```

```bash
claude plugin install agent-status-bar@agent-status-bar-local --scope user
```

## Develop

```bash
claude plugin validate .
```

```bash
claude plugin test .
```

## Limits

- Five slots: more than four parallel working runs show the newest four.
- The role mapping is read at session start; an edit to the global
  CLAUDE.md mid-session shows in the next session.
- Waiting from permission prompts relies on the `PermissionRequest` event,
  which does not fire in bypass-permissions mode.
- The Claude Code plugin API is early access and may change between releases.
