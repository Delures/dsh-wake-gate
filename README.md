# dsh-wake-gate

[![npm version](https://img.shields.io/npm/v/dsh-wake-gate.svg)](https://www.npmjs.com/package/dsh-wake-gate)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-%5E0.3.0--rc.2-6f42c1.svg)

**Stop polling. Let the session sleep until there is something to report.**

`dsh-wake-gate` is a local [Cordis](https://github.com/cordiverse/cordis) host plugin for **DeepSeek Harness (DSH)**. It moves long-running shell commands to the background automatically and wakes an **idle** session when a background job or a background subagent finishes — with batching, wake limits and compact notices that do not flood the context. While the agent is busy, results wait in a queue instead of interrupting it.

It is a policy layer on top of DSH's own completion notifications: no core files and no `node_modules` are patched, and the plugin can be switched off from the Plugins page or with one line of config.

## What it does

| Problem | What Wake Gate does |
| --- | --- |
| The agent sits in a foreground command for minutes, blocking the chat. | After `autoBackgroundAfterMs` (default **20 s**) the command is handed to the background by DSH's stock promote mechanism and the turn returns to you. |
| Background jobs end, but nothing wakes the idle session (or it wakes on everything). | An idle session is woken via `agent.steer()` when a tracked job/subagent finishes. `wakeOnComplete: 'all'` (default) tracks everything; `'marked'` tracks only tagged tasks. |
| Several tasks finish at once and produce several turns and several huge messages. | Completions are debounced (`batchWindowMs`) into **one** compact message; the wake header shows the counter, e.g. `auto-wake 2/4`. |
| A long autonomous chain keeps waking itself without the user. | `maxConsecutiveWakes` caps consecutive auto-wakes (default **4**, `-1` = unlimited, `0` = never). A real user message resets the counter. |
| The agent is still working when a task finishes. | The notice is queued with `agent.inject()` — no `steer`, no interruption, no wake budget spent. |
| Outputs are large; dumping them into the context is wasteful. | Only the job id, status/exit code and the last `tailLines` lines (default **20**) of stdout/stderr are sent. The full output is one `job_output` call away. |
| The model does not know it should not busy-wait. | The plugin adds its own operating rules to the system prompt as a section — adaptive to the live settings. No `AGENTS.md` baseline is needed. |

## Install

**Requirements:** DeepSeek Harness `^0.3.0-rc.2` (developed and tested on DSH 0.3.0-rc.4 Desktop, Windows). Stock DSH services used by the plugin: `jobs`, `agents`, `shell`, `systemPrompt`.

### From npm (recommended)

```sh
dsh plugin --profile <profile> add dsh-wake-gate
```

`<profile>` is the profile that should use the plugin (`desktop` for DSH Desktop). If your DSH CLI is not on `PATH`, use the CLI shipped with your DSH installation.

Then open **Plugins → Wake Gate** in DSH: the settings form is right there on the plugin's page.

### From GitHub source

```sh
dsh plugin --profile <profile> add github:Delures/dsh-wake-gate
# pin a commit for reproducible installs:
dsh plugin --profile <profile> add github:Delures/dsh-wake-gate#<commit-sha>
```

### From a tarball

```sh
npm pack dsh-wake-gate
dsh plugin --profile <profile> add ./dsh-wake-gate-1.0.0.tgz
```

The plugin ships prebuilt `index.js` and `client.js`; installing needs no build step. Changes (enable/disable, settings) are applied live by the DSH plugin manager; a DSH restart is normally not required.

To remove it: `dsh plugin --profile <profile> remove dsh-wake-gate`, or disable the bundle on its Plugins page.

## Settings

All settings live on the plugin's own page in DSH: **Plugins → Wake Gate**. Saving writes to the profile's `cordis.patch.yml` and takes effect **without a restart** (the fields are volatile in the Cordis `Config` schema).

| Setting | Default | Meaning |
| --- | --- | --- |
| `wakeOnComplete` | `'all'` | `'all'` — wake on every finished background job or subagent; `'marked'` — only for tasks containing `marker`; `'off'` — never interfere with waking (native DSH behaviour). |
| `marker` | `'dsh:wake'` | Substring used in `'marked'` mode (case-sensitive). For a shell job it is searched in the command (which is the job's label); for a subagent in the text of its starting task. |
| `autoBackgroundAfterMs` | `20000` | Threshold (100–600000 ms) after which an unfinished foreground shell command (pwsh/bash) moves to the background. `0` disables auto-background. |
| `maxConsecutiveWakes` | `4` | Max consecutive auto-wakes without a real user message: `1–50`, `-1` = unlimited (header `auto-wake n/∞`), `0` = never wake on its own. |
| `batchWindowMs` | `500` | Debounce/batch window (0–60000 ms): completions inside it become one notice. |
| `tailLines` | `20` | How many trailing stdout/stderr lines (1–200) to include in the notice. |
| `maxOutputBytes` | `3000` | Upper bound (200–60000 bytes) for the output tail in the notice. |
| `verbose` | `false` | Write plugin activity to the DSH log. |

The schema also accepts `enabled: false` to disable the plugin entirely; for the `'marked'` mode put `# dsh:wake` into a shell command or into the prompt of a subagent.

Raw defaults live in [`cordis.patch.yml`](cordis.patch.yml); you should not need to edit it — use the page.

### What a wake-up looks like

```
[dsh-wake-gate] auto-wake 1/4 — 1 background task(s) finished:
- job pwsh-7835c890a7124851 (pwsh): status=completed, exitCode=0, detail=exit code: 0
  stdout/stderr (last <=20 lines):
  wake_auto_ok
(automatic notification; use job_output / subagent tools for full output)
```

A queued notice (busy session, or after the user writes first) has no `auto-wake` header. With `maxConsecutiveWakes: -1` the header reads `auto-wake 7/∞`.

## How it works

1. **Auto-background.** DSH shell tools resolve foreground commands with `onExpiry: 'none'` and wait for the job. The plugin wraps `shell.resolve` and caps that wait at `autoBackgroundAfterMs` when it is larger. Stock `promoteOnTimeout` then returns `[still running after 20000ms; moved to background job <id>]`, and the command keeps running as a normal background job. Explicit `run_in_background: true`, smaller timeouts and kill-deadline requests are left alone.
2. **Wake policy.** DSH's `dsh-tool-jobs` and the subagent manager deliver completion notices through `agent.followup/steer/inject`. Wake Gate wraps those methods on root agents **before** the native notice is inserted and decides itself: batch + `steer` for an idle tracked task with budget, `inject` for a busy agent, or defer the notice until the next real user message when the task is not tracked or the budget is exhausted. A fallback on `agent/inbox/inserted` handles notices that bypass the wrapper.
3. **Compact notice.** Jobs contribute id, kind, status, exit code, short detail and the tail of stdout/stderr; subagents contribute id, stop reason and the tail of their closing message. Nothing else is dumped.
4. **Self-contained rules.** The plugin registers a system prompt section `wake-gate:instructions` through `ctx.systemPrompt.section()`, so every agent it applies to learns the workflow: launch normally, end the turn once a task is handed to the background, do not busy-wait or poll, and treat the wake notice as the signal to report. The text adapts to the current settings and is delivered with normal system-prompt updates (including compaction, resume and subagents). No `AGENTS.md` entry is required.
5. **Safety.** Own messages are tagged `source.kind: 'wake-gate'` and never re-intercepted. A real user message resets the wake counter and flushes deferred notices into the same step. Every handler is fail-open: on any unexpected condition the native DSH behaviour stays in place. On unload, listeners and timers are cleaned up and the wrapped methods are restored.

For the full technical walkthrough, including the DSH 0.3.0-rc.4 integration points, see [docs/DETAIL.md](docs/DETAIL.md).

## Permissions and security

- Runs inside your DSH host process with your user's privileges, like every DSH plugin.
- Uses only public Cordis services of the running DSH (`jobs`, `agents`, `shell`, `systemPrompt`) and the browser slots for its settings page.
- No network access, no telemetry, no external services.
- Does not modify DSH core files or `node_modules`; when disabled, it installs no wrappers and changes nothing.

## Compatibility and limitations

- Built for DSH **0.3.x** (tested with 0.3.0-rc.4). The plugin integrates with internal-but-public service contracts (`followup/steer/inject`, `shell.resolve`, `systemPrompt.section`, `agent/inbox/*` events); a future DSH release may change them. If something stops matching, handlers fail open to native behaviour.
- `wakeOnComplete: 'off'` turns the wake policy off but keeps auto-background active; set `autoBackgroundAfterMs: 0` to disable auto-background too.
- A parent that is itself a subagent cannot be wrapped; for it the `agent/inbox/inserted` fallback is used (the native wake has already started there, so there is no debounce and a rare empty turn without a model call is possible).
- At most 50 deferred notices are kept per agent; older ones are dropped (the job itself stays visible in `job_list`).

## Development

Node 24+ is needed to rebuild (`module.stripTypeScriptTypes`) and to run the tests.

```sh
npm install
npm run build   # src/index.ts -> index.js (also transpiled into the published package)
npm test        # scripts/smoke-test.mjs: 32 scenarios on a fake Cordis context
```

Repository layout:

- [`src/index.ts`](src/index.ts) — host plugin (TypeScript, erasable syntax only)
- [`index.js`](index.js) — built host bundle entry (generated)
- [`client.js`](client.js) — browser half: settings form on the plugin's page
- [`cordis.patch.yml`](cordis.patch.yml) — bundle patch that inserts the `wake-gate` row
- [`scripts/smoke-test.mjs`](scripts/smoke-test.mjs) — dependency-free behaviour tests
- [`docs/DETAIL.md`](docs/DETAIL.md) — implementation deep dive

## License

[MIT](LICENSE) © Delures

---

*This project authorizes DSH Plugin (https://dsh-plugin.org/) to list this repository and display its plugin information.*
