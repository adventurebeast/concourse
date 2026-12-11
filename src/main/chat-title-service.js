import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { ChatTranscript, validateTranscript } from './chat-transcript.js'
import { discoverDaemonTranscript } from './chat-title-discovery.js'
import {
  extractAgyConversationId,
  readAgyConversationInfo,
  readCodexNativeTitle,
  readOpenCodeNativeTitle,
  readProcessCwd
} from './chat-native-title.js'
import { foregroundAgentPid } from './terminal-process.js'
import { generateChatTitle, localTitleEndpoint } from './chat-title-model.js'
import { BUILTIN_LOCAL_MODEL, ensureLocalRuntimeStarted, getLocalRuntime } from './local-llm.js'
import { getRaw } from './settings.js'

const execFileAsync = promisify(execFile)
const REFRESH_MS = 180000
const NATIVE_REFRESH_MS = 3000

export function transcriptRoots() {
  return [
    {
      provider: 'codex',
      path: path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')
    },
    {
      provider: 'claude',
      path: path.join(
        process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
        'projects'
      )
    },
    {
      provider: 'agy',
      path: path.join(
        process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini', 'antigravity-cli'),
        'brain'
      )
    }
  ]
}

export async function discoverTranscript(agent, roots = transcriptRoots()) {
  if (!agent || !Number.isSafeInteger(agent.pid) || agent.pid < 1) return null
  const provider = agent.process === 'antigravity' ? 'agy' : agent.process
  if (provider === 'opencode') {
    const cwd = (await readProcessCwd(agent.pid)) || agent.cwd || null
    return cwd ? { provider: 'opencode', cwd, path: `opencode:${cwd}` } : null
  }
  try {
    const { stdout } = await execFileAsync(
      process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof',
      ['-a', '-p', String(agent.pid), '-Fn'],
      { timeout: 1500, maxBuffer: 256 * 1024 }
    )
    if (provider === 'agy') {
      const conversationId = extractAgyConversationId(stdout)
      if (conversationId) {
        return { provider: 'agy', conversationId, path: `agy:${conversationId}` }
      }
    }
    const files = [
      ...new Set(
        stdout
          .split('\n')
          .filter((line) => line.startsWith('n') && line.endsWith('.jsonl'))
          .map((line) => line.slice(1))
      )
    ]
    const matches = []
    for (const file of files) {
      const binding = await validateTranscript(
        file,
        roots.filter((root) => root.provider === provider)
      )
      if (binding) matches.push(binding)
    }
    return matches.length === 1
      ? matches[0]
      : matches.length === 0
        ? await discoverDaemonTranscript(agent, roots)
        : null
  } catch {
    return null
  }
}

export function createChatTitles({
  enabled = () => getRaw('terminal.autoTitles') === true,
  runtime = getLocalRuntime,
  startRuntime = ensureLocalRuntimeStarted,
  generate = generateChatTitle,
  discover = discoverTranscript,
  readCodexTitle = readCodexNativeTitle,
  readOpenCodeTitle = readOpenCodeNativeTitle,
  readAgyInfo = readAgyConversationInfo,
  now = Date.now
} = {}) {
  const states = new Map()
  let busy = false
  const send = (entry, title) => {
    if (!entry.wc.isDestroyed()) entry.wc.send('term:chat-title', { id: entry.id, title })
  }
  const sendActive = (entry, active) => {
    if (!entry.wc.isDestroyed()) entry.wc.send('term:agent-active', { id: entry.id, active })
  }
  function clear(entry) {
    const state = states.get(entry)
    state?.controller?.abort()
    if (state?.active) sendActive(entry, false)
    states.delete(entry)
    send(entry, '')
  }
  function bind(entry, binding, manual = false) {
    clear(entry)
    const dbBacked =
      binding.provider === 'opencode' || (binding.provider === 'agy' && !!binding.conversationId)
    states.set(entry, {
      binding,
      manual,
      reader: dbBacked ? null : new ChatTranscript(binding),
      title: '',
      nativeTitle: '',
      active: false,
      summary: '',
      pending: [],
      next: 0,
      nextNative: 0
    })
  }
  function pause(entry, paused) {
    entry.titlePaused = paused
    if (paused) states.get(entry)?.controller?.abort()
  }
  async function poll(entries, rows) {
    for (const [entry, state] of states) {
      if (
        !entries.includes(entry) ||
        !enabled() ||
        (!state.manual && state.pid !== foregroundAgentPid(rows || [], entry.term.pid)?.pid)
      )
        clear(entry)
    }
    if (busy) return
    busy = true
    try {
      if (!enabled()) return
      for (const entry of entries) {
        if (entry.titlePaused || entry.titleClosed || entry.wc.isDestroyed()) continue
        const agent = foregroundAgentPid(rows || [], entry.term.pid)
        let state = states.get(entry)
        const needsVerification = !!state && !state.manual
        if (!state) {
          if (!agent || now() < (entry.nextTitleDiscovery || 0)) continue
          entry.nextTitleDiscovery = now() + 5000
          const binding = await discover({ ...agent, cwd: entry.cwd })
          if (!binding || entry.titleClosed || entry.titlePaused || !enabled()) continue
          bind(entry, binding)
          state = states.get(entry)
          state.pid = agent.pid
        }
        const dueLlm = now() >= state.next
        const dueNative = now() >= state.nextNative
        if (!dueLlm && !dueNative) continue
        if (needsVerification && dueLlm) {
          const current = await discover({ ...agent, cwd: entry.cwd })
          if (states.get(entry) !== state || entry.titleClosed) continue
          if (!current || current.path !== state.binding.path) {
            clear(entry)
            if (!current) continue
            bind(entry, current)
            state = states.get(entry)
            state.pid = agent.pid
          }
        }
        try {
          // Fast path: prefer native CLI session titles (instant, zero LLM cost).
          if (dueNative) {
            state.nextNative = now() + NATIVE_REFRESH_MS
            let nativeTitle = ''
            let nextActive = null
            if (state.binding.provider === 'opencode') {
              nativeTitle = await readOpenCodeTitle(state.binding.cwd)
            } else if (state.binding.provider === 'agy' && state.binding.conversationId) {
              const info = await readAgyInfo(state.binding.conversationId)
              nativeTitle = info?.title || ''
              nextActive = info?.active === true
            } else if (state.binding.provider === 'codex') {
              nativeTitle = await readCodexTitle(state.binding.path)
            } else if (state.binding.provider === 'claude' && state.reader) {
              const batch = await state.reader.read()
              nativeTitle = batch.nativeTitle || ''
              state.pending.push(...batch.messages)
              state.more = batch.more
            }
            if (states.get(entry) !== state || entry.titleClosed || entry.titlePaused || !enabled())
              continue
            if (nextActive !== null && nextActive !== state.active) {
              state.active = nextActive
              sendActive(entry, nextActive)
            }
            if (nativeTitle) {
              state.nativeTitle = nativeTitle
              if (nativeTitle !== state.title) {
                state.title = nativeTitle
                send(entry, state.title)
              }
              if (!state.reader) {
                state.next = now() + REFRESH_MS
                continue
              }
            }
            if (!state.reader) continue
          }
          if (!dueLlm) continue
          state.next = now() + REFRESH_MS
          if (!state.pending.length && state.reader) {
            const batch = await state.reader.read()
            if (batch.nativeTitle) {
              state.nativeTitle = batch.nativeTitle
              if (batch.nativeTitle !== state.title) {
                state.title = batch.nativeTitle
                send(entry, state.title)
              }
            }
            state.pending.push(...batch.messages)
            state.more = batch.more
          }
          if (state.nativeTitle) {
            state.pending.length = 0
            continue
          }
          if (!state.pending.length) {
            if (state.more) state.next = now() + 15000
            continue
          }
          const rt = runtime()
          if (states.get(entry) !== state || entry.titleClosed || entry.titlePaused || !enabled())
            continue
          if (!localTitleEndpoint(rt.baseUrl)) continue
          if (getRaw('pulse.localAutostart') !== false) await startRuntime()
          if (states.get(entry) !== state || entry.titleClosed || entry.titlePaused || !enabled())
            continue
          let failed = false
          for (let round = 0; round < 4 && state.pending.length; round++) {
            const batch = []
            let size = 0
            for (const message of state.pending) {
              if (size + message.text.length > 3000 && batch.length) break
              batch.push(message)
              size += message.text.length
            }
            state.controller = new AbortController()
            const timeout = setTimeout(() => state.controller.abort(), 30000)
            let result
            try {
              result = await generate({
                baseUrl: rt.baseUrl,
                model: BUILTIN_LOCAL_MODEL,
                ollama: rt.kind === 'ollama' || rt.kind === 'none',
                title: state.title,
                summary: state.summary,
                messages: batch,
                signal: state.controller.signal
              })
            } finally {
              clearTimeout(timeout)
            }
            if (states.get(entry) !== state || entry.titleClosed || entry.titlePaused || !enabled())
              break
            if (!result) {
              failed = true
              break
            }
            state.pending.splice(0, batch.length)
            if (result.invalid) {
              const recent = batch.map((message) => `${message.role}: ${message.text}`).join(' ')
              state.summary = [state.summary.slice(0, 300), recent.slice(-300)]
                .filter(Boolean)
                .join(' ')
              continue
            }
            state.title = result.title
            state.summary = result.summary
            if (!state.pending.length && !state.more) send(entry, state.title)
          }
          if (!failed && (state.pending.length || state.more)) state.next = now() + 15000
        } catch {
          clear(entry)
        }
      }
    } finally {
      busy = false
    }
  }
  return {
    poll,
    bind,
    pause,
    clear,
    close(entry) {
      entry.titleClosed = true
      clear(entry)
    }
  }
}
