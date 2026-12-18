# dsh-wake-gate — details

## Integration points found in DSH 0.3.0-rc.4

- `dsh-tool-jobs`: on job completion `deliverSettlement()` creates a `createUserMessage` with `source: {kind:'tool-jobs', form:'notice', summary}` and calls `owner.followup(message)` for an `idle` owner (with `completionDelivery: 'wakeup'`), or `owner.inject(message)` when busy. Notice text starts with `background job <id>`; for small jobs `jobs.read()` moves output into the pending `held` slot so `job_output` still returns it. `spentWakes` is reset on `agent/inbox/claimed` when `message.source.kind === 'user'`.
- `dsh-subagent` manager: `notifySettlement()` creates a settlement message `source: {kind:'subagent-settled', form:'notice', summary, stopReason, senderSessionId}` and calls `parent.followup(message)` for an `idle` parent (or `deliver(..., 'queue')` + wake), and `parent.steer(message)` when busy. Then `subagent/end` is emitted.
- `Agent`: `status: 'idle' | 'running'`, `followup()`, `steer()` (nearest step; an idle driver starts a turn), `inject()` (queue for the next pre-step **without** waking), `inbox.remove(id)` / `replace(id, msg)`.
- `ReactLoopAgent`: `send()` synchronously calls `inbox.splice()` (emitting `agent/inbox/inserted`), then `wakeDriver()` when `wakeup: true`. If `phase.kind === 'idle'`, the driver synchronously moves the agent to `running`; otherwise (not aborted) it only sets `wakeRequested`, which fires after the current turn. A zero-step turn with no messages completes without a model call. Removing a notice inside the `inserted` handler leaves a durable splice and does not cancel the already scheduled wake.
- `dsh-scope`: a listener registered in the root context receives events dispatched in descendant scopes, so one root plugin sees `agent/inbox/inserted`, `agent/created`, `agent/disposed` for all agents.
- `jobs` (`dsh-jobs-local`): `get(id, caller?)`, `readAt(id, from, caller?)` (does not consume the cursor); `JobView.output = {total, earliest, spillPaths?}`; channels `stdout | stderr | log`. A shell job's `label` equals `args.command`.
- `dsh-tool-pwsh` / `dsh-tool-bash`: a foreground command asks the shell service for its timeout (`ctx.shell.resolve({ ...request, onExpiry: 'none' })`) and waits `spec.timeoutMs` via `registry.wait(attached.id, timeoutMs, owner, exec.signal)`. When the executor has not finished in time, the tool returns `kind: 'promoted'` with the text `[still running after ${promoted.timeoutMs}ms; moved to background job ${promoted.jobId}]` — the command keeps running as a background job. An explicit `run_in_background: true` goes through the same `shell.resolve` with `onExpiry: 'none'` and returns immediately. Requests without `onExpiry: 'none'` (kill deadlines) are resolved unchanged.
- `dsh-tool-jobs` / `dsh-plugin-manager`: `tools/execute` arguments are deeply frozen (`Object.freeze`), so `run_in_background`/timeout arguments cannot be rewritten — `shell.resolve` is the hook. The `tools/execute`/`tools/result` waterfall is also unsuitable: it only sees the finished tool result, after the job has started.

## Why call interception, not only `agent/inbox/inserted`

Removing a native notice in an `inserted` handler does not cancel the wake: `inserted` is emitted from `inbox.splice()` before `send()` returns, and `send()` still calls `wakeDriver()` (or sets `wakeRequested` when busy). That turn can be empty (no model call), but the session still wakes, and a pending `wakeRequested` can start an extra turn after the current one.

The primary path is therefore wrapping `followup`, `steer` and `inject` on root agents:

- If the argument is a native completion notice (`role === 'user'`, `source.form === 'notice'`, `source.kind` is `tool-jobs` or `subagent-settled`), the original method is not called. Nothing enters the inbox, and `wakeDriver()` is not started.
- The plugin decides: add to the wake batch (a `steer` later), queue (`inject` later), or defer until a user message. Its own messages go through the original methods and carry `source.kind === 'wake-gate'`.
- `agent/inbox/inserted` remains the fallback for notices inserted bypassing the wrapper (agent created before the plugin was applied; parent is itself a subagent, whose methods are deliberately not wrapped): the native message is removed with `inbox.remove()` and handled by the same rules, but an idle wake happens immediately (`steer`, no debounce).
- On dispose the original methods are restored (only if our wrapper is still in place).

With the plugin disabled, DSH behaviour is unchanged.

## Auto-background for long shell commands

The plugin injects the `shell` service as a Cordis dependency (`ctx.inject(['shell'], scoped => scoped.effect(...))`) and, inside its own `effect`, wraps `shell.resolve`:

- If `autoBackgroundAfterMs > 0`, `request.onExpiry === 'none'` and the requested timeout (`request.timeoutMs`, else `shell.config.timeoutMs.get()`) exceeds the threshold, the original is called with a copy of the request whose `timeoutMs = autoBackgroundAfterMs`. The threshold only shortens waiting: an explicitly smaller timeout and an explicit `run_in_background: true` (also `onExpiry: 'none'`, but non-blocking) behave as before.
- Requests with `onExpiry: 'kill' | 'promote'` or without `onExpiry` are untouched (their timeout is a hard deadline with kill/escalation and must not be shortened).
- The tool's stock `promoteOnTimeout` then fires at `spec.timeoutMs`: `kind: 'promoted'`, the turn continues, and the command remains a background job. On its completion `tool-jobs` creates the native notice that the regular plugin path intercepts (batch/`steer` when idle, `inject` when running).
- If the service has no `resolve` (e.g. a custom executor), the original object is left untouched; no errors.
- `dispose` restores the original `resolve` (only if our wrapper is still in place). `enabled: false` installs no dependency and leaves shell alone. `wakeOnComplete: 'off'` does not disable auto-background — use `autoBackgroundAfterMs: false` (or `0`) for that.

Live test: a foreground command `sleep 25 && echo "wake_auto_ok"` (no marker, no `run_in_background`) returned `[still running after 20000ms; moved to background job pwsh-7835c890a7124851]`, and about 5 seconds after the command finished the session received `auto-wake 1/4` with `wake_auto_ok`.

## Lifecycle

1. The native path calls `agent.followup(notice)` / `agent.steer(notice)` / `agent.inject(notice)` (or inserts directly into the inbox via the fallback).
2. The wrapper recognises the notice. For `tool-jobs` the id comes from the first line `background job <id>`, ownership is checked with `jobs.get(id, agent.id)`, and `watched` = `wakeOnComplete === 'all'` (the default) or `label.includes(marker)` in `'marked'` mode. For `subagent-settled`, `source.senderSessionId` is used and the marker is taken from the first `agent-message` delivered to that subagent at start.
3. `running` → item goes into the `queued` part of the batch (sent via `agent.inject` after `batchWindowMs`, budget untouched). `idle` + `watched` + budget left → into the `wake` part (timer `batchWindowMs`). Otherwise → `deferred` until a user message.
4. On the timer: if the agent is still `idle` → `agent.steer(one compact batch)` with header `auto-wake n/max`, budget increased by the number of waking items. With `maxConsecutiveWakes: -1` (any negative number) there is no limit: `hasWakeBudget()` is always true, the counter grows without a ceiling and the header reads `auto-wake n/∞`. `0` means no auto-wakes at all. If the agent became `running` → the whole batch goes through `agent.inject` without a counter. If after `steer()` the status is not `running` or `steer()` threw → budget is rolled back and items go to `deferred`.
5. On `agent/inbox/inserted` with `source.kind === 'user'`: budget = 0, pending wake/queued items and deferred notices are merged and sent with one `agent.inject` (no separate wake).

## Compact notice

```
[dsh-wake-gate] auto-wake 1/4 — 2 background task(s) finished:
- job bash-3 (bash): status=completed, exitCode=0
  stdout/stderr (last <=20 lines, truncated):
  …
- subagent c-1: stopReason=completed
  last message (last <=20 lines):
  …
(automatic notification; use job_output / subagent tools for full output)
```

A queued notice (after `inject` or after a user message) has no `auto-wake` header:

```
[dsh-wake-gate] 2 background task(s) finished:
…
```

`source = {kind:'wake-gate', form:'notice', summary}`. The tail is read with `jobs.readAt(id, from, agent.id)` starting at `max(earliest, total - windowBytes)` and cut to `tailLines` lines / `maxOutputBytes` UTF-8 bytes without splitting characters. `log` chunks are not included.

## Robustness

All handlers and wrappers are wrapped in try/catch; on error the call falls through to the original method. Unrecognised notices, foreign job owners and unknown statuses fail open. `dispose` removes listeners, clears timers/state and restores agent methods. `wakeOnComplete: 'off'` / `enabled: false` touch nothing. Own messages (`kind: 'wake-gate'`) are never re-intercepted; real user messages (`kind: 'user'`) reset the budget and release deferred notices. Batcher timers are `unref()`ed; at most 50 deferred notices are kept per agent (oldest dropped, job stays visible in `job_list`).

## Fallback limitations

If a notice is already in the inbox, the native `wakeDriver()`/`wakeRequested` cannot be cancelled. For root agents this path is rarely used; for a subagent parent with an unwatched task an empty turn without a model call is possible.

## Disabling

Profile `cordis.patch.yml`: `- id: wake-gate` + `disabled: true`; or toggle the `dsh-wake-gate` bundle off with the switch on its page in Plugins; or set `config: { enabled: false }`. Debug with `verbose: true`.

### Settings page

The browser half (`client.js`, export `./client`, `dsh.client.platform = web`) registers into the keyed slot `plugins.bundle.config` under key `dsh-wake-gate` (the bundle package name) while the Host serves the `wake-gate` namespace (`ctx.configForms.whileServed`). That slot is rendered directly on the plugin's own (bundle) page, above the component list, so the settings are visible as soon as the plugin page is opened — no Configure click on the row. It is the single registration of the form (no `row.config` or `settings.section` duplicate). The form is built on the stock `SettingsFormModel` / `SettingsForm` / `SettingsValueField`: `wakeOnComplete` (select), `marker` (text), `autoBackgroundAfterMs`, `maxConsecutiveWakes`, `batchWindowMs`, `tailLines`, `maxOutputBytes` (number) and `verbose` (checkbox, inline). Saving goes through `form.actions().save()` → `configForms` → `ConfigEditor` → the volatile fields of the Cordis `Config` schema in `src/index.ts`; `resolveConfig` reads them lazily through `.get()`, so changes apply without a restart. `@deepseek-ai/schemastery` is a regular dependency of the package.

### Self-contained instructions

The workflow rules used to live in a hand-written `AGENTS.md` baseline. Now the plugin registers them itself in the system prompt through the stock `ctx.systemPrompt.section()` service: `name: 'wake-gate:instructions'`, `order: 1650` (right after `TOOL_JOBS = 1600`), `interpolate: false`, a `text` callback returning `buildOperatingInstructions({ mode, marker, autoBackgroundMs, maxWakes })` from the live settings, plus `replacement` and `retirement` notices. `systemPrompt` is attached optionally (`ctx.inject(['systemPrompt'], scoped => scoped.effect(..., 'wake-gate:instructions'))`, with a direct `ctx.systemPrompt` / `ctx.get('systemPrompt')` fallback); if it is unavailable the notifications still work and only the instruction section is skipped. In `all`/`marked` mode the text covers auto-background with the current threshold (or its disabled note), the launch → short status → end turn → wake notice workflow, the ban on blocking waits and polling, the `[dsh-wake-gate] auto-wake n/limit` format, the consecutive-wake limit (−1 = unlimited, 0 = never), the marker for `marked` mode and the busy-session queue; in `off` mode it keeps auto-background and the standard DSH notice format; with both off the section text is empty. The section has no side effects, survives compaction (the system head is rebuilt) and reaches new agents; a registration error is logged as a warning and the plugin keeps working. No `AGENTS.md` entry is needed.
