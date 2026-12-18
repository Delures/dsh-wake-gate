/**
 * dsh-wake-gate — a local host plugin for DeepSeek Harness (Cordis).
 *
 * Why: stock dsh-tool-jobs and the subagent manager already wake the parent
 * (followup/steer) when a background task finishes. This plugin intercepts
 * those method calls on root agents BEFORE the native completion notice is
 * inserted into the inbox, and decides itself:
 *
 *   - agent busy (running)            -> the compact notice goes into the
 *                                        queue (agent.inject), without
 *                                        interruption and without spending wake budget;
 *   - agent idle, task watched,       -> collected into a batch (debounced); one
 *     and wake budget remaining           agent.steer() wakes the agent;
 *   - agent idle, task not watched    -> the native wake is suppressed and the
 *     or budget exhausted                notice is deferred until the next
 *                                        real user message.
 *
 * Additionally, `agent/inbox/inserted` is a safety net for agents that cannot
 * be wrapped (a subagent parent cannot be silently woken: its watcher would
 * be released; or the methods could not be patched): the message is removed
 * from the inbox and the same decision is made.
 *
 * No changes to the DSH core or node_modules — only public methods of the
 * agent instance. The plugin is wired by one entry in the bundle's
 * cordis.patch.yml (`insert: [{ id: wake-gate, name: ... }]`). Disable it with
 * `disabled: true` in a profile patch or with the config `{ "enabled": false }`.
 *
 * The types below are minimal and structural: there are no runtime imports of
 * @deepseek-ai/* packages (the plugin lives outside node_modules); only
 * `node:crypto`.
 */
import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'

/** Services `jobs` (dsh-jobs-local) and `agents` (AgentRegistry) are available before activation. */
export const inject = ['jobs', 'agents']

export type WakeMode = 'marked' | 'all' | 'off'

/**
 * A config field of a plugin with a Cordis schema arrives either as a plain value
 * (programmatic apply / smoke tests) or as a live `Volatile<T>` reference with `.get()`.
 */
export type SettingRef<T> = T | { get(): T }

/** Config of the `wake-gate` row in cordis.patch.yml (the `config:` field). */
export interface Config {
  /** false — the plugin subscribes to nothing and does not interfere at all. */
  enabled?: boolean
  /**
   * Who gets woken while idle:
   *   'all' (default) — every completion of a background job or subagent (limit and batching apply);
   *   'marked' — only tasks tagged with the marker string (manual control);
   *   'off'    — do not interfere with waking (native DSH behaviour, as without the plugin);
   *              auto-backgrounding of long shell commands keeps working in this mode
   *              unless autoBackgroundAfterMs is false/0.
   * true === 'all', false === 'off'.
   */
  wakeOnComplete?: SettingRef<WakeMode | boolean>
  /** Marker substring (used only with wakeOnComplete: 'marked'). For a shell job it is searched in the command (which is the job label); for a subagent — in the text of its starting task. */
  marker?: SettingRef<string>
  /**
   * Auto-background threshold for shell commands (pwsh/bash), ms. Default 20000: if a
   * foreground command has not finished by then, the plugin caps the tool's wait at
   * this threshold — the stock DSH promoteOnTimeout mechanism moves the command into
   * a background job, and when it finishes wake-gate wakes the session.
   * false or 0 — do not touch shell timeouts (stock DSH behaviour).
   */
  autoBackgroundAfterMs?: SettingRef<number | false>
  /**
   * Max consecutive automatic wakes without a real user message:
   * a positive number (default 4, max 50) — the limit;
   * 0 — never wake on its own (notices wait for the user);
   * -1 (or any negative number) — unlimited.
   */
  maxConsecutiveWakes?: SettingRef<number>
  /** Debounce/batch window, ms. 0 — one timer tick. */
  batchWindowMs?: SettingRef<number>
  /** How many trailing output lines to show in the compact notice. */
  tailLines?: SettingRef<number>
  /** Upper bound of the output tail size in UTF-8 bytes. */
  maxOutputBytes?: SettingRef<number>
  /** Verbose logging of plugin activity into the DSH log. */
  verbose?: SettingRef<boolean>
}

interface ResolvedConfig {
  enabled: boolean
  mode: WakeMode
  marker: string
  /** 0 — auto-background is off. */
  autoBackgroundMs: number
  /** -1 — unlimited; 0 — never wake on its own; >0 — limit in a row. */
  maxWakes: number
  batchWindowMs: number
  tailLines: number
  maxOutputBytes: number
  verbose: boolean
}

const DEFAULT_MARKER = 'dsh:wake'
/** The "unlimited" value of maxConsecutiveWakes. */
const UNLIMITED_WAKES = -1
/** How many deferred native notices to keep per agent (older ones are evicted: they are still visible via job_list). */
const MAX_DEFERRED_PER_AGENT = 50
const CONTEXT_SUMMARY_MAX = 120

/**
 * Cordis settings schema: every field is volatile, so saving from the UI is applied
 * live (without restarting the plugin) — resolveConfig below reads them through getters.
 * Defaults must match the fallbacks in resolveConfig.
 */
export const Config = z.object({
  wakeOnComplete: z
    .union([z.const('all'), z.const('marked'), z.const('off')])
    .default('all')
    .volatile(),
  marker: z.string().default(DEFAULT_MARKER).volatile(),
  autoBackgroundAfterMs: z.number().step(1).min(0).max(600_000).default(20_000).volatile(),
  maxConsecutiveWakes: z.number().step(1).min(-1).max(50).default(4).volatile(),
  batchWindowMs: z.number().step(1).min(0).max(60_000).default(500).volatile(),
  tailLines: z.number().step(1).min(1).max(200).default(20).volatile(),
  maxOutputBytes: z.number().step(1).min(200).max(60_000).default(3000).volatile(),
  verbose: z.boolean().default(false).volatile(),
})

// ---------------------------------------------------------------------------
// Minimal structural types of real DSH objects (see dsh-llm, dsh-agent,
// dsh-agent-loop, dsh-jobs, dsh-jobs-local).
// ---------------------------------------------------------------------------

interface ContentBlock {
  type: string
  text?: string
}

interface MessageSource {
  kind: string
  form?: string
  summary?: string
  [key: string]: unknown
}

interface InboxMessage {
  id: string
  role: string
  content: readonly ContentBlock[]
  source: MessageSource
}

interface InboxView {
  readonly nextTurn: readonly InboxMessage[]
  readonly nextStep: readonly InboxMessage[]
  remove(messageId: string): boolean
  replace(messageId: string, message: InboxMessage): boolean
}

interface AgentLike {
  readonly id: string
  readonly status: 'idle' | 'running' | string
  readonly inbox: InboxView
  readonly session?: { readonly header?: { readonly origin?: string } }
  followup?(message: InboxMessage): void
  inject(message: InboxMessage): void
  steer(message: InboxMessage): void
}

interface JobChunk {
  at: number
  text: string
  channel?: string
  gapBefore?: true
}

interface JobOutputRead {
  chunks: readonly JobChunk[]
  next: number
  lossy: boolean
}

interface JobOutputView {
  total: number
  earliest?: number
  spillPaths?: readonly string[]
}

interface JobView {
  id: string
  kind: string
  label: string
  owner?: string
  status: string
  detail?: string
  exitCode?: number
  output: JobOutputView
}

interface JobsLike {
  get(id: string, caller?: string): JobView
  readAt(id: string, from: number, caller?: string): JobOutputRead
}

interface LoggerLike {
  info?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
}

interface PromptSectionInput {
  name: string
  order: number
  text: string | (() => string)
  interpolate?: boolean
  replacement?: string
  retirement?: string
}

interface SystemPromptLike {
  section(section: PromptSectionInput): () => void
}

interface ContextLike {
  jobs?: JobsLike
  shell?: unknown
  systemPrompt?: SystemPromptLike
  logger?: LoggerLike
  get?(name: string): unknown
  inject?(deps: string[], callback: (scoped: ContextLike) => void): unknown
  on(event: string, listener: (...args: any[]) => void): () => void
  effect(callback: () => void | (() => void), label?: string): unknown
}

// ---------------------------------------------------------------------------
// Internal state types
// ---------------------------------------------------------------------------

interface NoticeInfo {
  watched: boolean
  compact: string
  summary: string
}

interface BatchItem {
  native: InboxMessage
  compact: string
  watched: boolean
}

interface PendingBatch {
  agent: AgentLike
  /** Arrived while idle, watched and budget remains: on flush — steer if the agent is still idle. */
  wake: BatchItem[]
  /** Arrived while the agent was busy: on flush — inject only, never wake. */
  queued: BatchItem[]
  timer: ReturnType<typeof setTimeout> | undefined
}

interface WrappedAgent {
  restore(): void
}

// ---------------------------------------------------------------------------
// Utilities (no dependencies)
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** -1 (any negative) — unlimited automatic wakes. */
function isUnlimitedWakes(maxWakes: number): boolean {
  return maxWakes < 0
}

/** Is there any wake budget left: with unlimited — always. */
function hasWakeBudget(spent: number, maxWakes: number): boolean {
  return isUnlimitedWakes(maxWakes) || spent < maxWakes
}

/** Limit label for the notice header and logs: a number or ∞. */
function wakeBudgetLabel(maxWakes: number): string {
  return isUnlimitedWakes(maxWakes) ? '∞' : String(maxWakes)
}

function normalizeMode(value: unknown): WakeMode {
  if (value === true) return 'all'
  if (value === false) return 'off'
  if (value === 'all' || value === 'off' || value === 'marked') return value
  return 'all'
}

/** Reads a value from a Cordis volatile reference; plain values are returned as is. */
function unref(value: unknown): unknown {
  if (isObject(value) && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

function resolveConfig(raw: Config | undefined): ResolvedConfig {
  const input: Record<string, unknown> = isObject(raw) ? raw : {}
  return {
    // Getters: every access reads the current value (saving from the UI is live).
    enabled: input.enabled !== false,
    get mode() {
      return normalizeMode(unref(input.wakeOnComplete))
    },
    get marker() {
      const current = unref(input.marker)
      return typeof current === 'string' ? current : DEFAULT_MARKER
    },
    get autoBackgroundMs() {
      const current = unref(input.autoBackgroundAfterMs)
      return current === false || current === 0
        ? 0
        : clampInt(current, 20_000, 100, 600_000)
    },
    get maxWakes() {
      const current = unref(input.maxConsecutiveWakes)
      return typeof current === 'number' && Number.isFinite(current) && current < 0
        ? UNLIMITED_WAKES
        : clampInt(current, 4, 0, 50)
    },
    get batchWindowMs() {
      return clampInt(unref(input.batchWindowMs), 500, 0, 60_000)
    },
    get tailLines() {
      return clampInt(unref(input.tailLines), 20, 1, 200)
    },
    get maxOutputBytes() {
      return clampInt(unref(input.maxOutputBytes), 3000, 200, 60_000)
    },
    get verbose() {
      return unref(input.verbose) === true
    },
  }
}

// ---------------------------------------------------------------------------
// Model instructions: a system prompt section (ctx.systemPrompt.section)
// ---------------------------------------------------------------------------
//
// DSH assembles the system prompt from named sections (dsh-system-prompt;
// cookbook contributing-system-messages.md). The section lives while the plugin
// is registered: the first accepted step of an agent already gets its text, text
// changes arrive as a regular delta, and unloading the plugin emits a retirement
// notice. The text becomes part of every agent's system prompt (including after
// compaction, resume, fork and in subagents), so AGENTS.md is not needed.
// The callback reads the CURRENT settings (volatile), so the text adapts to the
// wake mode, the limit and the auto-background threshold.

/** Stable section name in the system prompt. */
export const INSTRUCTION_SECTION_NAME = 'wake-gate:instructions'
/** Position: right after the stock jobs tool guidance (TOOL_JOBS = 1600). */
export const INSTRUCTION_SECTION_ORDER = 1650

export interface InstructionState {
  mode: WakeMode
  marker: string
  autoBackgroundMs: number
  maxWakes: number
}

/**
 * Instruction text for the current settings. An empty string means the plugin
 * currently does nothing (wake mode off and auto-background disabled): the section adds no text.
 */
export function buildOperatingInstructions(state: InstructionState): string {
  const autoBackground = state.autoBackgroundMs > 0
  const wakeManaged = state.mode !== 'off'
  if (!autoBackground && !wakeManaged) return ''

  const out: string[] = []
  out.push('## Background tasks: dsh-wake-gate')
  if (autoBackground) {
    const seconds = Math.round((state.autoBackgroundMs / 1000) * 10) / 10
    out.push(
      `The dsh-wake-gate plugin is active. It automatically moves a foreground shell command (pwsh/bash) that runs longer than the user's background timer (currently ${seconds}s) into a background job. Launch shell commands normally: do not estimate how long they will take and do not select background mode yourself just because a command might be slow — the plugin handles it.`,
    )
  } else {
    out.push(
      'The dsh-wake-gate plugin is active, but its automatic backgrounding of long shell commands is currently disabled in settings. For a command that would outlast your turn, use the shell tool\'s own background option; anything the tool reports as moved to the background is a background job.',
    )
  }

  out.push('Rules:')
  // Numbering is dynamic: rules 4+ depend on the mode, and numbers must not have gaps.
  let ruleNumber = 0
  const addRule = (text: string): void => {
    ruleNumber += 1
    out.push(`${ruleNumber}. ${text}`)
  }
  addRule(
    'When a tool result says a command was moved to the background or is still running as a background job (an id is given), do not wait for it and do not poll it: write a brief status to the user and end your turn. The session becomes idle and the plugin wakes it when the job completes. Background subagents (subagent, subagent_fork) work the same way: start one, note its id or name if useful, and end your turn — the result arrives automatically.',
  )
  addRule(
    'Never block the turn on a background task: no waiting for job output, no polling loops, no shell sleep, no cyclic wait_agent. If the user explicitly asked you to wait for the result right now, do at most one wait with a reasonable timeout (never busy-poll).',
  )
  addRule(
    'Do not start the same task again just because your turn ended before its result arrived; it will be delivered.',
  )

  if (wakeManaged) {
    addRule(
      'A completion notice from this plugin starts with [dsh-wake-gate]. It carries the task id, status/exit code and only the last lines of output. Use that; call job_output(id) (without waiting) only if you need more output; then report or continue. If other background tasks are still running, end your turn again.',
    )
    addRule(
      'Auto-wake: when a background task completes while this chat is idle, the plugin wakes it with a [dsh-wake-gate] auto-wake n/limit notice; completions that arrive close together are batched into one notice. While the chat is busy, notices are queued into the conversation without interrupting the current turn.',
    )
    if (state.mode === 'marked') {
      addRule(
        `Auto-wake is limited to explicitly marked tasks: a shell command wakes the chat only if its command text contains the marker "${state.marker}" (for example as a trailing shell comment), and a subagent only if its task prompt contains it. If a task's completion should wake this chat, include that marker. Unmarked completions do not wake an idle chat: their notices are queued and arrive with the user's next message.`,
      )
    }
    if (isUnlimitedWakes(state.maxWakes)) {
      addRule(
        'Consecutive automatic wakes are currently unlimited (-1 in settings). The counter resets when the user sends a real message.',
      )
    } else if (state.maxWakes <= 0) {
      addRule(
        'The automatic-wake limit is currently 0, so completions never wake an idle chat by themselves: their notices are queued and delivered with the user\'s next message.',
      )
    } else {
      addRule(
        `Consecutive automatic wakes are limited to ${state.maxWakes} in a row without a new user message; the counter resets when the user sends a real message. Once the limit is exhausted, further completions do not wake the idle chat — their notices are queued and delivered with the user's next message. That is not a reason to wait synchronously.`,
      )
    }
  } else {
    addRule(
      'A completion notice follows the standard DSH format (for example "background job ..."); it still carries the task id and status. Use job_output(id) if you need more output, then report or continue. If other background tasks are still running, end your turn again.',
    )
    addRule(
      'The plugin\'s wake management is currently off (wakeOnComplete: off), so DSH\'s standard wake behavior applies. The earlier rules still hold: return control to the user instead of waiting synchronously.',
    )
  }
  out.push(
    'The user controls all plugin settings on the plugin page in DSH. Do not change them or ask the user about them; just follow this workflow.',
  )
  return out.join('\n')
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message
  try {
    return String(err)
  } catch {
    return 'unknown error'
  }
}

function safeLog(logger: LoggerLike | undefined, level: 'info' | 'warn', message: string): void {
  try {
    const fn = logger?.[level]
    if (typeof fn === 'function') fn.call(logger, message)
  } catch {
      /* logging must never break the plugin */
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function boundSummary(summary: string): string {
  const clean = oneLine(summary)
  if (clean.length <= CONTEXT_SUMMARY_MAX) return clean
  return clean.slice(0, CONTEXT_SUMMARY_MAX - 1) + '…'
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** Normalizes line endings and keeps only the tail: at most maxLines lines and maxBytes bytes. */
function tailText(text: string, maxLines: number, maxBytes: number): string {
  let normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  normalized = normalized.replace(/\n+$/, '')
  if (normalized.length === 0) return ''
  let lines = normalized.split('\n')
  if (lines.length > maxLines) lines = lines.slice(lines.length - maxLines)
  let result = lines.join('\n')
  if (byteLength(result) <= maxBytes) return result
  const buf = Buffer.from(result, 'utf8')
  let start = buf.length - maxBytes
  // do not split a multi-byte UTF-8 character
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1
  result = buf.subarray(start).toString('utf8')
  return '…' + result
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let count = 1
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) count += 1
  return count
}

function textBlocks(message: InboxMessage): string[] {
  const content = Array.isArray(message.content) ? message.content : []
  const out: string[] = []
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      out.push(block.text)
    }
  }
  return out
}

function textOf(message: InboxMessage): string {
  return textBlocks(message).join('\n')
}

function isJobsLike(value: unknown): value is JobsLike {
  return isObject(value) && typeof value.get === 'function' && typeof value.readAt === 'function'
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export function apply(ctx: ContextLike, rawConfig?: Config): void {
  const cfg = resolveConfig(rawConfig)
  const logger = ctx?.logger
  const info = (message: string): void => {
    if (cfg.verbose) safeLog(logger, 'info', `[dsh-wake-gate] ${message}`)
  }
  const warn = (message: string, err?: unknown): void => {
    safeLog(logger, 'warn', `[dsh-wake-gate] ${message}${err === undefined ? '' : `: ${describeError(err)}`}`)
  }

  if (!cfg.enabled) {
    info('disabled by config (enabled: false)')
    return
  }
  if (!isObject(ctx) || typeof ctx.on !== 'function' || typeof ctx.effect !== 'function') {
    warn('Cordis context has no on()/effect(); plugin not activated')
    return
  }

  let disposed = false
  /** agentId -> how many consecutive automatic wakes have already been spent. */
  const budgets = new Map<string, number>()
  /** agentId -> compact notices deferred until the next real user message. */
  const deferred = new Map<string, BatchItem[]>()
  /** agentId -> accumulated batch (wake — candidates for steer, queued — inject only). */
  const pending = new Map<string, PendingBatch>()
  /** childAgentId -> whether its starting task (agent-message) contained the marker word. */
  const initialPrompt = new Map<string, boolean>()
  const promptSeen = new Set<string>()
  /** Agents whose followup/steer/inject have been replaced by us. */
  const wrapped = new Map<AgentLike, WrappedAgent>()

  const runGuarded = (label: string, fn: () => void): void => {
    if (disposed) return
    try {
      fn()
    } catch (err) {
      warn(`${label} failed`, err)
    }
  }

  const getJobs = (): JobsLike | undefined => {
    if (isJobsLike(ctx.jobs)) return ctx.jobs
    try {
      const resolved = typeof ctx.get === 'function' ? ctx.get('jobs') : undefined
      if (isJobsLike(resolved)) return resolved
    } catch {
      /* service is not ready yet */
    }
    return undefined
  }

  // ------------------- auto-background for long shell commands -------------------
  //
  // Stock mechanism: tool-pwsh/tool-bash call shell.resolve({ ..., onExpiry: 'none' })
  // for foreground commands and wait for the job through registry.wait.
  // Replacing timeoutMs with a smaller threshold makes the executor create a Job with
  // onExpiry: 'promote'; registry.wait exhausts its wait and returns
  // { kind: 'promoted', jobId, timeoutMs }, after which the tool replies
  // "[still running after Nms; moved to background job …]" while the job keeps
  // running in the background and wakes the session on completion as a regular job.
  // An explicit run_in_background: true and kill-deadline calls (without onExpiry: 'none')
  // are not touched.

  let restoreShell: (() => void) | undefined

  const wrapShellExecutor = (candidate: unknown): (() => void) | undefined => {
    if (!isObject(candidate)) return undefined
    const shell = candidate as Record<string, unknown>
    if (typeof shell.resolve !== 'function') return undefined
    const original = shell.resolve as (request: unknown) => unknown
    const ownDescriptor = Object.getOwnPropertyDescriptor(shell, 'resolve')
    const cap = cfg.autoBackgroundMs

    const foregroundTimeout = (request: Record<string, unknown>): number | undefined => {
      if (typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs)) return request.timeoutMs
      const config = shell.config
      if (!isObject(config)) return undefined
      const volatile = (config as Record<string, unknown>).timeoutMs
      if (!isObject(volatile) || typeof volatile.get !== 'function') return undefined
      try {
        const value = Number((volatile.get as () => unknown).call(volatile))
        return Number.isFinite(value) ? value : undefined
      } catch {
        return undefined
      }
    }

    const wrapper = function (this: unknown, request: unknown): unknown {
      let next = request
      try {
        if (!disposed && cap > 0 && isObject(request) && request.onExpiry === 'none') {
          const desired = foregroundTimeout(request)
          if (desired === undefined || desired > cap) next = { ...request, timeoutMs: cap }
        }
      } catch (err) {
        warn('auto-background: could not inspect shell request; passing through', err)
      }
      return original.call(this, next)
    }

    try {
      Object.defineProperty(shell, 'resolve', { value: wrapper, configurable: true, writable: true, enumerable: false })
    } catch (err) {
      warn('auto-background: could not wrap shell.resolve', err)
      return undefined
    }
    info(`auto-background: foreground shell wait capped at ${cap}ms`)
    return () => {
      try {
        const current = Object.getOwnPropertyDescriptor(shell, 'resolve')
        if (current && current.value === wrapper) {
          if (ownDescriptor) Object.defineProperty(shell, 'resolve', ownDescriptor)
          else delete shell.resolve
        }
      } catch (err) {
        warn('auto-background: could not restore shell.resolve', err)
      }
    }
  }

  const trackRestore = (restore: () => void): () => void => {
    const tracked = (): void => {
      restore()
      if (restoreShell === tracked) restoreShell = undefined
    }
    restoreShell = tracked
    return tracked
  }

  const installAutoBackground = (): void => {
    if (disposed || cfg.autoBackgroundMs <= 0) return
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['shell'], (scoped: ContextLike) => {
          if (disposed) return
          const run = (): (() => void) | undefined => {
            if (disposed) return undefined
            let candidate: unknown
            try {
              candidate = scoped.shell ?? (typeof scoped.get === 'function' ? scoped.get('shell') : undefined)
            } catch {
              candidate = undefined
            }
            const restore = wrapShellExecutor(candidate)
            return restore ? trackRestore(restore) : undefined
          }
          if (typeof scoped.effect === 'function') scoped.effect(run, 'wake-gate:auto-background')
          else run()
        })
      } catch (err) {
        warn('auto-background: ctx.inject([shell]) failed; shell timeouts untouched', err)
      }
      return
    }
    // Fallback: the shell service is already available (e.g. a test context without inject).
    try {
      const candidate = ctx.shell ?? (typeof ctx.get === 'function' ? ctx.get('shell') : undefined)
      const restore = wrapShellExecutor(candidate)
      if (restore) trackRestore(restore)
    } catch (err) {
      warn('auto-background: shell service unavailable; shell timeouts untouched', err)
    }
  }

  // ------------------- model instructions (system prompt) -------------------
  //
  // Register a named section via ctx.systemPrompt.section(). The service is
  // attached optionally through ctx.inject(['systemPrompt']): if it is missing, the
  // plugin keeps working, just without text in the system prompt.

  const isSystemPromptService = (value: unknown): value is SystemPromptLike =>
    isObject(value) && typeof value.section === 'function'

  const registerInstructions = (service: unknown): (() => void) | undefined => {
    if (!isSystemPromptService(service)) {
      info('instructions: systemPrompt service unavailable; operating instructions not injected')
      return undefined
    }
    try {
      const disposeSection = service.section({
        name: INSTRUCTION_SECTION_NAME,
        order: INSTRUCTION_SECTION_ORDER,
        // The callback reads live settings on every system prompt assembly.
        text: () =>
          buildOperatingInstructions({
            mode: cfg.mode,
            marker: cfg.marker,
            autoBackgroundMs: cfg.autoBackgroundMs,
            maxWakes: cfg.maxWakes,
          }),
        interpolate: false,
        replacement:
          '[dsh-wake-gate] The wake-gate operating instructions were updated to match its current settings.',
        retirement:
          '[dsh-wake-gate] The wake-gate plugin was unloaded: its operating instructions no longer apply, and standard DSH background-task behavior is in effect again.',
      })
      info(`instructions: system prompt section "${INSTRUCTION_SECTION_NAME}" registered (order ${INSTRUCTION_SECTION_ORDER})`)
      return typeof disposeSection === 'function' ? disposeSection : undefined
    } catch (err) {
      warn('instructions: could not register system prompt section; model guidance not injected', err)
      return undefined
    }
  }

  const installInstructions = (): void => {
    if (disposed) return
    const run = (scoped: ContextLike): (() => void) | undefined => {
      if (disposed) return undefined
      let candidate: unknown
      try {
        candidate = scoped.systemPrompt ?? (typeof scoped.get === 'function' ? scoped.get('systemPrompt') : undefined)
      } catch {
        candidate = undefined
      }
      return registerInstructions(candidate)
    }
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['systemPrompt'], (scoped: ContextLike) => {
          if (disposed) return
          if (typeof scoped.effect === 'function') scoped.effect(() => run(scoped), 'wake-gate:instructions')
          else run(scoped)
        })
        return
      } catch (err) {
        warn('instructions: ctx.inject([systemPrompt]) failed; trying direct access', err)
      }
    }
    try {
      const candidate = ctx.systemPrompt ?? (typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined)
      if (candidate === undefined || candidate === null) {
        info('instructions: systemPrompt service unavailable; operating instructions not injected')
        return
      }
      ctx.effect(() => registerInstructions(candidate), 'wake-gate:instructions')
    } catch (err) {
      warn('instructions: systemPrompt service unavailable; model guidance not injected', err)
    }
  }

  // ---------------------------- messages ---------------------------------

  const makeNotice = (text: string, summary: string): InboxMessage => ({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'wake-gate', form: 'notice', summary: boundSummary(summary) },
  })

  const buildBatchNotice = (items: readonly BatchItem[], counter?: number): InboxMessage => {
    const parts: string[] = []
    if (counter !== undefined) {
      const shown = isUnlimitedWakes(cfg.maxWakes) ? counter : Math.min(counter, cfg.maxWakes)
      parts.push(`[dsh-wake-gate] auto-wake ${shown}/${wakeBudgetLabel(cfg.maxWakes)} — ${items.length} background task(s) finished:`)
    } else {
      parts.push(`[dsh-wake-gate] ${items.length} background task(s) finished:`)
    }
    for (const item of items) parts.push(item.compact)
    parts.push('(automatic notification; use job_output / subagent tools for full output)')
    return makeNotice(parts.join('\n'), `auto-wake: ${items.length} task(s) finished`)
  }

  // ----------------------- reading a job's output tail -----------------------

  const compactJob = (jobs: JobsLike, agent: AgentLike, job: JobView): string => {
    const lines: string[] = []
    let head = `- job ${job.id} (${typeof job.kind === 'string' ? job.kind : 'job'}): status=${String(job.status)}`
    if (typeof job.exitCode === 'number') head += `, exitCode=${job.exitCode}`
    if (typeof job.detail === 'string' && job.detail.length > 0) head += `, detail=${oneLine(job.detail)}`
    lines.push(head)

    const output = isObject(job.output) ? job.output : { total: 0 }
    const total = typeof output.total === 'number' ? output.total : 0
    if (total <= 0) {
      lines.push('  stdout/stderr: (empty)')
      return lines.join('\n')
    }
    const earliest = typeof output.earliest === 'number' ? output.earliest : 0
    // Read only a window with some slack before the end, not the whole output; then cut to tailLines/maxOutputBytes.
    const windowBytes = Math.max(cfg.maxOutputBytes * 4, cfg.tailLines * 400, 4096)
    const from = Math.max(earliest, total - windowBytes)
    let read: JobOutputRead | undefined
    try {
      read = jobs.readAt(job.id, from, agent.id)
    } catch {
      try {
        read = jobs.readAt(job.id, from)
      } catch {
        read = undefined
      }
    }
    if (!read || !Array.isArray(read.chunks)) {
      lines.push('  stdout/stderr: (unavailable via readAt; use job_output)')
      return lines.join('\n')
    }
    let text = ''
    for (const chunk of read.chunks) {
      if (!isObject(chunk) || typeof chunk.text !== 'string') continue
      const channel = chunk.channel
      // 'log' — service records not shown to the model; stdout/stderr (+ no channel) — process output.
      if (channel !== undefined && channel !== 'stdout' && channel !== 'stderr') continue
      text += chunk.text
    }
    const tail = tailText(text, cfg.tailLines, cfg.maxOutputBytes)
    if (tail.length === 0) {
      lines.push(read.lossy || from > earliest ? '  stdout/stderr: (tail unavailable; use job_output)' : '  stdout/stderr: (no output)')
      return lines.join('\n')
    }
    const truncated = read.lossy === true || from > earliest || countLines(text) > cfg.tailLines || byteLength(text) > cfg.maxOutputBytes
    lines.push(`  stdout/stderr (last <=${cfg.tailLines} lines${truncated ? ', truncated' : ''}):`)
    for (const line of tail.split('\n')) lines.push('  ' + line)
    return lines.join('\n')
  }

  // ------------------ parsing native completion notices ------------------

  const inspectJobNotice = (agent: AgentLike, message: InboxMessage): NoticeInfo | undefined => {
    // First line of a native notice: "background job <id> (<kind>: <label>) finished ..."
    // (dsh-tool-jobs inlineCompletionNotice / fitCompletionNotice). If the id is not
    // recognised, return undefined and leave the native behaviour untouched (fail-open).
    const text = textOf(message).trimStart()
    const match = /^background job ([^\s()]+)/.exec(text)
    if (!match) return undefined
    const jobId = match[1]
    const jobs = getJobs()
    if (!jobs) return undefined
    let job: JobView
    try {
      job = jobs.get(jobId, agent.id)
    } catch {
      return undefined
    }
    if (!isObject(job) || job.id !== jobId) return undefined
    if (typeof job.owner === 'string' && job.owner !== agent.id) return undefined
    const label = typeof job.label === 'string' ? job.label : ''
    const watched = cfg.marker.length > 0 && label.includes(cfg.marker)
    return {
      watched,
      compact: compactJob(jobs, agent, job),
      summary: `job ${job.id} ${String(job.status)}`,
    }
  }

  const inspectSubagentNotice = (message: InboxMessage): NoticeInfo => {
    const source = message.source
    const childId = typeof source.senderSessionId === 'string' ? source.senderSessionId : undefined
    const stopReason = typeof source.stopReason === 'string' ? source.stopReason : 'unknown'
    const watched = childId !== undefined && initialPrompt.get(childId) === true
    const blocks = textBlocks(message)
    // The first block of a settlement message is the service summary; then comes the
    // subagent's closing message (or a note that there is none). Only its tail goes into the notice.
    const body = blocks.length > 1 ? blocks.slice(1).join('\n') : (blocks[0] ?? '')
    const tail = tailText(body, cfg.tailLines, cfg.maxOutputBytes)
    const lines: string[] = [`- subagent ${childId ?? '(unknown id)'}: stopReason=${stopReason}`]
    if (tail.length > 0) {
      lines.push(`  last message (last <=${cfg.tailLines} lines):`)
      for (const line of tail.split('\n')) lines.push('  ' + line)
    } else {
      lines.push('  (no closing message captured)')
    }
    return {
      watched,
      compact: lines.join('\n'),
      summary: `subagent ${childId ?? 'unknown'} ${stopReason}`,
    }
  }

  // ---------------------- intercepting native notices ----------------------

  const isNativeCompletionNotice = (message: unknown): message is InboxMessage => {
    if (!isObject(message) || !isObject(message.source)) return false
    if (message.role !== 'user') return false
    const source = message.source as MessageSource
    return (
      source.form === 'notice' && (source.kind === 'tool-jobs' || source.kind === 'subagent-settled')
    )
  }

  const isSubagentAgent = (agent: AgentLike): boolean => {
    try {
      return agent.session?.header?.origin === 'subagent'
    } catch {
      return false
    }
  }

  // ----------------------------- queues and batches -----------------------------

  const pushDeferred = (agentId: string, item: BatchItem): void => {
    const queue = deferred.get(agentId) ?? []
    queue.push({ native: item.native, compact: item.compact, watched: item.watched })
    if (queue.length > MAX_DEFERRED_PER_AGENT) queue.shift()
    deferred.set(agentId, queue)
  }

  const forget = (agentId: string): void => {
    const batch = pending.get(agentId)
    if (batch?.timer !== undefined) clearTimeout(batch.timer)
    pending.delete(agentId)
    deferred.delete(agentId)
    budgets.delete(agentId)
    initialPrompt.delete(agentId)
    promptSeen.delete(agentId)
  }

  /** Immediate steer (fallback when the native wake has already started, or a flush). */
  const deliverWakeNow = (agent: AgentLike, items: readonly BatchItem[], spent: number): boolean => {
    budgets.set(agent.id, spent + 1)
    try {
      agent.steer(buildBatchNotice(items, spent + 1))
      // If the wake did not happen (lifetime aborted etc.), do not burn the budget.
      if (agent.status === 'idle') {
        budgets.set(agent.id, spent)
        for (const item of items) pushDeferred(agent.id, item)
        info(`agent ${agent.id} stayed idle after steer; auto-wake budget restored`)
        return false
      }
      info(`auto-wake ${spent + 1}/${wakeBudgetLabel(cfg.maxWakes)} -> idle agent ${agent.id} (${items.length} task(s))`)
      return true
    } catch (err) {
      budgets.set(agent.id, spent)
      warn(`steer to idle agent ${agent.id} failed; deferring notices`, err)
      for (const item of items) pushDeferred(agent.id, item)
      return false
    }
  }

  /** Queue only: no steer/wakeup and no wake budget spent. */
  const injectQueued = (agent: AgentLike, items: readonly BatchItem[], why: string): void => {
    if (items.length === 0) return
    try {
      agent.inject(buildBatchNotice(items))
      info(`${why}; queued ${items.length} compact completion notice(s) for ${agent.id} without waking`)
    } catch (err) {
      warn(`inject into ${agent.id} failed; deferring notices`, err)
      for (const item of items) pushDeferred(agent.id, item)
    }
  }

  const flushBatch = (agentId: string): void => {
    const batch = pending.get(agentId)
    if (!batch) return
    pending.delete(agentId)
    if (batch.timer !== undefined) clearTimeout(batch.timer)
    if (disposed) return
    const { agent } = batch

    // Arrived while the session was busy: queue only, no matter whether the
    // agent managed to become idle during the batch window (no forced wake).
    if (batch.queued.length > 0) injectQueued(agent, batch.queued, 'completions arrived while agent was busy')
    if (batch.wake.length === 0) return

    let status: string
    try {
      status = agent.status
    } catch (err) {
      warn(`cannot read status of ${agentId}; deferring notices`, err)
      for (const item of batch.wake) pushDeferred(agentId, item)
      return
    }
    if (status === 'running') {
      // During the batch window the agent became busy (e.g. the user wrote first).
      injectQueued(agent, batch.wake, 'agent became busy while batching')
      return
    }
    if (status !== 'idle') {
      for (const item of batch.wake) pushDeferred(agentId, item)
      return
    }
    const spent = budgets.get(agentId) ?? 0
    const wakeable: BatchItem[] = []
    for (const item of batch.wake) {
      if (item.watched && hasWakeBudget(spent + wakeable.length, cfg.maxWakes)) wakeable.push(item)
      else pushDeferred(agentId, item)
    }
    if (wakeable.length === 0) {
      info(`auto-wake budget exhausted for ${agentId} (${spent}/${wakeBudgetLabel(cfg.maxWakes)}); deferred until the next user message`)
      return
    }
    deliverWakeNow(agent, wakeable, spent)
  }

  const ensurePending = (agent: AgentLike): PendingBatch => {
    let batch = pending.get(agent.id)
    if (!batch) {
      batch = { agent, wake: [], queued: [], timer: undefined }
      pending.set(agent.id, batch)
    }
    return batch
  }

  const armBatchTimer = (agent: AgentLike, batch: PendingBatch): void => {
    if (batch.timer !== undefined) return
    const timer = setTimeout(() => {
      batch.timer = undefined
      runGuarded('flushBatch', () => flushBatch(agent.id))
    }, cfg.batchWindowMs)
    // Do not keep the process alive just because of the batch window.
    if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
      ;(timer as unknown as { unref: () => void }).unref()
    }
    batch.timer = timer
  }

  const enqueueWake = (agent: AgentLike, item: BatchItem): void => {
    const batch = ensurePending(agent)
    batch.wake.push(item)
    armBatchTimer(agent, batch)
    info(`collected auto-wake item for idle agent ${agent.id}; batch wake=${batch.wake.length} queued=${batch.queued.length}`)
  }

  const enqueueQueued = (agent: AgentLike, item: BatchItem): void => {
    const batch = ensurePending(agent)
    batch.queued.push(item)
    armBatchTimer(agent, batch)
    info(`agent ${agent.id} is busy; queued compact notice; batch wake=${batch.wake.length} queued=${batch.queued.length}`)
  }

  /**
   * Decide on a native completion notice.
   * viaInsert=false — the call was intercepted BEFORE inserting into the inbox (no native wake will happen).
   * viaInsert=true  — the message is already inserted (fallback): remove it from the inbox and decide ourselves.
   * true — the notice was handled by the plugin; false — keep native behaviour (fail-open).
   */
  const receiveNative = (agent: AgentLike, message: InboxMessage, viaInsert: boolean): boolean => {
    if (disposed) return false
    if (!isObject(message) || !isObject(message.source)) return false
    const source = message.source
    const kind = source.kind
    if (kind !== 'tool-jobs' && kind !== 'subagent-settled') return false
    if (source.form !== 'notice' || message.role !== 'user') return false
    if (cfg.mode === 'off') return false
    let status: string
    try {
      status = agent.status
    } catch {
      return false
    }
    if (status !== 'idle' && status !== 'running') return false

    let notice: NoticeInfo | undefined
    if (kind === 'tool-jobs') {
      notice = inspectJobNotice(agent, message)
      if (!notice) {
        info('job completion notice not recognized (no matching job id); keeping native behaviour')
        return false
      }
    } else {
      notice = inspectSubagentNotice(message)
    }
    const item: BatchItem = {
      native: message,
      compact: notice.compact,
      watched: cfg.mode === 'all' ? true : notice.watched,
    }

    // The message is already in the inbox: without removal the native wake (or inject) would happen.
    if (viaInsert && !agent.inbox.remove(message.id)) return false

    if (status === 'running') {
      enqueueQueued(agent, item)
      return true
    }
    const spent = budgets.get(agent.id) ?? 0
    if (item.watched && hasWakeBudget(spent, cfg.maxWakes)) {
      if (viaInsert) {
        // The native wake has already started (the agent cannot be wrapped): wake now, without the batch window.
        deliverWakeNow(agent, [item], spent)
      } else {
        enqueueWake(agent, item)
      }
      return true
    }
    pushDeferred(agent.id, item)
    info(
      `withheld idle wake for ${agent.id} (${!item.watched ? 'task not marked for auto-wake' : `auto-wake budget exhausted ${spent}/${wakeBudgetLabel(cfg.maxWakes)}`}); deferred until the next user message`,
    )
    return true
  }

  // ------------------- replacing agent instance methods -------------------

  type WrappedMethodName = 'followup' | 'steer' | 'inject'

  interface SavedMethod {
    name: WrappedMethodName
    wrapper: (...args: any[]) => any
    hadOwn: boolean
    own: PropertyDescriptor | undefined
  }

  const restoreOwnMethod = (agent: AgentLike, saved: SavedMethod): void => {
    try {
      const current = Object.getOwnPropertyDescriptor(agent, saved.name)
      if (!current || current.value !== saved.wrapper) return // someone wrapped on top — leave it alone
      if (saved.hadOwn && saved.own) Object.defineProperty(agent, saved.name, saved.own)
      else delete (agent as any)[saved.name]
    } catch {
      /* not critical */
    }
  }

  const unwrapAgent = (agent: AgentLike): void => {
    const entry = wrapped.get(agent)
    if (!entry) return
    wrapped.delete(agent)
    try {
      entry.restore()
    } catch {
      /* not critical */
    }
  }

  const ensureIntercepted = (agent: AgentLike): void => {
    if (disposed) return
    if (!isObject(agent) || typeof agent.id !== 'string') return
    if (wrapped.has(agent)) return
    // A subagent parent cannot be woken "silently": the manager would still poke its watcher
    // (sendWaking → finally wake). For it the inserted fallback is used.
    if (isSubagentAgent(agent)) return

    const names: readonly WrappedMethodName[] = ['followup', 'steer', 'inject']
    const planned: Array<{ name: WrappedMethodName; original: (...args: any[]) => any; hadOwn: boolean; own: PropertyDescriptor | undefined }> = []
    for (const name of names) {
      const original = (agent as any)[name]
      if (typeof original !== 'function') continue
      planned.push({
        name,
        original: original as (...args: any[]) => any,
        hadOwn: Object.prototype.hasOwnProperty.call(agent, name),
        own: Object.getOwnPropertyDescriptor(agent, name),
      })
    }
    if (planned.length === 0) return

    const installed: SavedMethod[] = []
    try {
      for (const method of planned) {
        const wrapper = function (this: any, ...args: any[]): unknown {
          if (!disposed && args.length > 0) {
            try {
              const message = args[0]
              if (isNativeCompletionNotice(message)) {
                const handled = receiveNative(agent, message, false)
                if (handled) return undefined
              }
            } catch (err) {
              // Any unexpected error must not break the agent's turn; the native call remains.
              warn('completion intercept failed; native call kept', err)
            }
          }
          return method.original.apply(this, args)
        }
        Object.defineProperty(agent, method.name, {
          value: wrapper,
          configurable: true,
          writable: true,
          enumerable: false,
        })
        installed.push({ name: method.name, wrapper, hadOwn: method.hadOwn, own: method.own })
      }
    } catch (err) {
      warn(`could not intercept methods of agent ${agent.id}; restoring`, err)
      for (const saved of installed) restoreOwnMethod(agent, saved)
      return
    }
    wrapped.set(agent, {
      restore: () => {
        for (const saved of installed) restoreOwnMethod(agent, saved)
      },
    })
    info(`intercepted followup/steer/inject of agent ${agent.id}`)
  }

  // ------------------------------ handlers ------------------------------

  const onUserMessage = (agent: AgentLike): void => {
    // A real user message resets the consecutive auto-wake counter.
    budgets.set(agent.id, 0)

    const items: BatchItem[] = []
    const batch = pending.get(agent.id)
    if (batch) {
      if (batch.timer !== undefined) clearTimeout(batch.timer)
      pending.delete(agent.id)
      items.push(...batch.wake, ...batch.queued)
    }
    const queue = deferred.get(agent.id)
    if (queue && queue.length > 0) {
      deferred.delete(agent.id)
      items.push(...queue)
    }
    if (items.length === 0) return
    try {
      // inject (not steer): the message lands in the same step as the user's message.
      agent.inject(buildBatchNotice(items))
      info(`delivered ${items.length} pending completion notice(s) to ${agent.id} after a real user message`)
    } catch (err) {
      warn(`could not queue pending completions for ${agent.id}`, err)
      for (const item of items) pushDeferred(agent.id, item)
    }
  }

  const handleInserted = (payload: unknown): void => {
    if (!isObject(payload)) return
    const agent = payload.agent as AgentLike | undefined
    const message = payload.message as InboxMessage | undefined
    if (!isObject(agent) || typeof agent.id !== 'string' || !isObject(agent.inbox)) return
    if (!isObject(message) || typeof message.id !== 'string' || !isObject(message.source)) return
    const source = message.source
    const kind = source.kind
    if (typeof kind !== 'string') return

    // Agents that exist since apply or are created later: wrap lazily.
    try {
      ensureIntercepted(agent)
    } catch (err) {
      warn(`could not intercept agent ${agent.id} on insertion`, err)
    }
    if (kind === 'wake-gate') return

    // Real user participation: reset the limit and release deferred notices.
    if (kind === 'user') {
      onUserMessage(agent)
      return
    }

    // The subagent's starting task arrives as the first agent-message; remember the marker.
    if (kind === 'agent-message') {
      if (!promptSeen.has(agent.id)) {
        promptSeen.add(agent.id)
        initialPrompt.set(agent.id, cfg.marker.length > 0 && textOf(message).includes(cfg.marker))
        info(`captured initial prompt marker for agent ${agent.id}: ${initialPrompt.get(agent.id) === true}`)
      }
      return
    }

    if (cfg.mode === 'off') return
    if (kind !== 'tool-jobs' && kind !== 'subagent-settled') return
    // Interfere only with completion notices; other forms of native messages are left alone.
    if (source.form !== 'notice') return
    // Fallback: the message is already inserted (the native call bypassed the wrapper).
    receiveNative(agent, message, true)
  }

  const onInserted = (payload: unknown): void => {
    if (disposed) return
    try {
      handleInserted(payload)
    } catch (err) {
      // Any unexpected error must not break the agent's turn; native behaviour remains.
      warn('inserted handler failed; native behaviour kept', err)
    }
  }

  const onAgentCreated = (payload: unknown): void => {
    if (disposed || !isObject(payload)) return
    const agent = payload.agent as AgentLike | undefined
    if (!isObject(agent) || typeof agent.id !== 'string') return
    try {
      ensureIntercepted(agent)
    } catch (err) {
      warn(`could not intercept created agent ${agent.id}`, err)
    }
  }

  const onAgentDisposed = (payload: unknown): void => {
    if (!isObject(payload)) return
    const agent = payload.agent
    if (!isObject(agent) || typeof agent.id !== 'string') return
    unwrapAgent(agent as AgentLike)
    forget(agent.id)
  }

  // ---------------------------- subscription and cleanup ----------------------------

  const offs: Array<() => void> = []
  ctx.effect(
    () => {
      offs.push(ctx.on('agent/inbox/inserted', onInserted))
      offs.push(ctx.on('agent/created', (payload: unknown) => runGuarded('agent/created', () => onAgentCreated(payload))))
      offs.push(ctx.on('agent/disposed', onAgentDisposed))
      try {
        installAutoBackground()
      } catch (err) {
        warn('auto-background setup failed; shell timeouts untouched', err)
      }
      try {
        installInstructions()
      } catch (err) {
        warn('instructions setup failed; model guidance not injected', err)
      }

      // Agents already existing when the plugin is applied (including the current session).
      try {
        const registry = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
        const list = isObject(registry) && typeof registry.list === 'function' ? registry.list() : undefined
        if (Array.isArray(list)) {
          for (const existing of list) {
            try {
              ensureIntercepted(existing as AgentLike)
            } catch (err) {
              warn('could not intercept an existing agent', err)
            }
          }
        }
      } catch (err) {
        warn('agents registry unavailable at activation; will intercept lazily', err)
      }

      info(
        `active (mode=${cfg.mode}, marker=${JSON.stringify(cfg.marker)}, maxConsecutiveWakes=${isUnlimitedWakes(cfg.maxWakes) ? 'unlimited' : cfg.maxWakes}, batchWindowMs=${cfg.batchWindowMs}, tailLines=${cfg.tailLines})`,
      )
      return () => {
        disposed = true
        try {
          restoreShell?.()
        } catch {
          /* already restored */
        }
        restoreShell = undefined
        for (const batch of pending.values()) {
          if (batch.timer !== undefined) clearTimeout(batch.timer)
        }
        pending.clear()
        deferred.clear()
        budgets.clear()
        initialPrompt.clear()
        promptSeen.clear()
        for (const agent of [...wrapped.keys()]) unwrapAgent(agent)
        wrapped.clear()
        for (const off of offs.splice(0)) {
          try {
            off()
          } catch {
            /* already removed */
          }
        }
      }
    },
    'wake-gate',
  )
}
