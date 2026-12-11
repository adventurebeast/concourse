import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, appendFile, symlink, rm, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ChatTranscript,
  transcriptMessage,
  transcriptNativeTitle,
  validateTranscript
} from '../src/main/chat-transcript.js'
import {
  extractAgyConversationId,
  readAgyConversationInfo,
  readCodexNativeTitle,
  readOpenCodeNativeTitle
} from '../src/main/chat-native-title.js'
import { generateChatTitle, localTitleEndpoint } from '../src/main/chat-title-model.js'
import { cleanChatTitle, parseTitleResult, summarizeNativeTitle } from '../src/shared/chat-title.js'
import { DatabaseSync } from 'node:sqlite'
import { foregroundAgentPid, parseProcessSnapshot } from '../src/main/terminal-process.js'
import { terminalPresentation } from '../src/renderer/terminal-context-policy.js'
import { sanitizeSessionBlob } from '../src/main/terminal-session-policy.js'

vi.mock('../src/main/settings.js', () => ({ getRaw: () => true }))
vi.mock('../src/main/local-llm.js', () => ({
  BUILTIN_LOCAL_MODEL: 'qwen2.5:0.5b',
  getLocalRuntime: () => ({}),
  ensureLocalRuntimeStarted: async () => {}
}))
const { createChatTitles } = await import('../src/main/chat-title-service.js')
const folders = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true })
})
const record = (text, role = 'user') =>
  JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }]
    }
  }) + '\n'
async function fixture(text = 'Build checkout discounts.') {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'concourse-title-')))
  folders.push(root)
  const sessions = path.join(root, 'sessions')
  await mkdir(sessions)
  const file = path.join(sessions, 'rollout-test.jsonl')
  await writeFile(file, record(text))
  return {
    file,
    root,
    roots: [{ provider: 'codex', path: sessions }],
    binding: { path: file, provider: 'codex' }
  }
}
function entry(id = 'term-1') {
  return { id, term: { pid: 1 }, wc: { isDestroyed: () => false, send: vi.fn() } }
}
const rows = parseProcessSnapshot('1 0 1 2 s001 bash\n2 1 2 2 s001 codex\n')

describe('local chat titles', () => {
  it('reads only user/assistant prose, excluding tool results, reasoning, and injected environment instructions', () => {
    for (const value of [
      { type: 'event_msg', payload: { type: 'user_message', message: 'duplicate' } },
      { type: 'response_item', payload: { type: 'function_call_output', output: 'TOOL_SECRET' } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: 'SECRET' } }
    ])
      expect(transcriptMessage(value, 'codex')).toBeNull()
    expect(
      transcriptMessage(JSON.parse(record('# AGENTS.md instructions\nSECRET')), 'codex')
    ).toBeNull()
    expect(
      transcriptMessage(
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'THINKING_SECRET' },
              { type: 'tool_use', input: 'TOOL_SECRET' },
              { type: 'text', text: 'Fix checkout. token=supersecret' }
            ]
          }
        },
        'claude'
      )
    ).toEqual({ role: 'assistant', text: 'Fix checkout. [credential]' })
    expect(
      transcriptMessage(
        { type: 'user', isSidechain: true, message: { role: 'user', content: 'helper' } },
        'claude'
      )
    ).toBeNull()
  })

  it('confines transcripts to approved roots, rejects symlinks, and reads appended complete records once', async () => {
    const f = await fixture()
    expect(await validateTranscript(f.file, f.roots)).toEqual(f.binding)
    const outside = path.join(f.root, 'rollout-outside.jsonl')
    await writeFile(outside, record('Outside'))
    expect(await validateTranscript(outside, f.roots)).toBeNull()
    const link = path.join(path.dirname(f.file), 'rollout-link.jsonl')
    await symlink(outside, link)
    expect(await validateTranscript(link, f.roots)).toBeNull()
    const reader = new ChatTranscript(f.binding)
    expect((await reader.read()).messages).toHaveLength(1)
    expect((await reader.read()).messages).toHaveLength(0)
    const line = record('Test mobile checkout.')
    await appendFile(f.file, line.slice(0, 30))
    expect((await reader.read()).messages).toHaveLength(0)
    await appendFile(f.file, line.slice(30))
    expect((await reader.read()).messages).toEqual([
      { role: 'user', text: 'Test mobile checkout.' }
    ])
    await writeFile(f.file, '')
    await expect(reader.read()).rejects.toThrow('Transcript changed')
  })

  it('rejects remote endpoints and redirects and accepts only short plain titles', async () => {
    for (const value of [
      'https://example.com/v1',
      'http://localhost.evil/v1',
      'file:///tmp/model',
      'http://user:secret@localhost/v1'
    ])
      expect(localTitleEndpoint(value)).toBeNull()
    expect(localTitleEndpoint('http://localhost:11434/v1')).toBe('http://127.0.0.1:11434/v1')
    for (const value of [
      'One Two Three Four',
      '<script>x</script>',
      'sk-secret-12345',
      '/private/secret',
      ''
    ])
      expect(cleanChatTitle(value)).toBe('')
    expect(cleanChatTitle('Tab Naming')).toBe('Tab Naming')
    expect(parseTitleResult('{"title":"Tab Naming"}')).toBeNull()
    expect(
      parseTitleResult(
        '{"title":"Repair Shopify checkout discounts now","summary":"Repair checkout."}',
        'Checkout Fix'
      )
    ).toEqual({ title: 'Checkout Fix', summary: 'Repair checkout.' })
    const fetchImpl = vi.fn(async (_url, options) => {
      expect(options.redirect).toBe('error')
      expect(options.headers.authorization).toBeUndefined()
      return {
        ok: true,
        json: async () => ({
          message: { content: '{"title":"Tab Naming","summary":"Build automatic titles."}' }
        })
      }
    })
    expect(
      await generateChatTitle({ baseUrl: 'https://remote.example/v1', messages: [], fetchImpl })
    ).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(
      (
        await generateChatTitle({
          baseUrl: 'http://localhost:11434/v1',
          model: 'qwen2.5:0.5b',
          ollama: true,
          messages: [],
          fetchImpl
        })
      ).title
    ).toBe('Tab Naming')
  })

  it('keeps PID binding on the foreground owner and rejects ambiguous same-provider branches', () => {
    const owned = parseProcessSnapshot(
      '1 0 1 2 s001 bash\n2 1 2 2 s001 codex\n3 2 2 2 s001 claude\n4 1 4 2 s001 codex\n'
    )
    expect(foregroundAgentPid(owned, 1)?.pid).toBe(2)
    expect(
      foregroundAgentPid(
        parseProcessSnapshot(
          '1 0 1 2 s001 bash\n2 1 2 2 s001 node\n3 2 2 2 s001 codex\n4 2 2 2 s001 codex\n'
        ),
        1
      )
    ).toBeNull()
  })

  it('updates from new transcript messages every three minutes and retains earlier summary', async () => {
    const f = await fixture()
    const tab = entry()
    let clock = 1000
    const generate = vi.fn(async (input) => {
      expect(input.model).toBe('qwen2.5:0.5b')
      return { title: 'Checkout Fix', summary: 'Repair bundle checkout discounts.' }
    })
    const service = createChatTitles({
      now: () => clock,
      enabled: () => true,
      discover: async () => f.binding,
      runtime: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', kind: 'ollama' }),
      generate
    })
    await service.poll([tab], rows)
    expect(tab.wc.send).toHaveBeenLastCalledWith('term:chat-title', {
      id: tab.id,
      title: 'Checkout Fix'
    })
    await appendFile(f.file, record('Test Safari.'))
    clock += 179999
    await service.poll([tab], rows)
    expect(generate).toHaveBeenCalledTimes(1)
    clock++
    await service.poll([tab], rows)
    expect(generate).toHaveBeenCalledTimes(2)
    expect(generate.mock.calls[1][0].summary).toBe('Repair bundle checkout discounts.')
    expect(generate.mock.calls[1][0].messages).toEqual([{ role: 'user', text: 'Test Safari.' }])
    clock += 180000
    await service.poll([tab], rows)
    expect(generate).toHaveBeenCalledTimes(2)
    expect(
      terminalPresentation({ ordinal: 1, chatTitle: 'Checkout Fix', customLabel: 'My Task' }).name
    ).toBe('My Task')
    const saved = sanitizeSessionBlob({
      version: 3,
      terminals: {
        tabs: [{ chatTitle: 'Checkout Fix', summary: 'secret', customLabel: 'My Task' }]
      }
    })
    expect(saved.terminals.tabs).toEqual([{ customLabel: 'My Task' }])
  })

  it('isolates windows, drops late results after close, and pauses manually named tabs', async () => {
    const f = await fixture()
    const first = entry(),
      second = entry()
    let finish
    const generate = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const service = createChatTitles({
      enabled: () => true,
      runtime: () => ({ baseUrl: 'http://127.0.0.1:11434/v1' }),
      generate
    })
    service.bind(first, f.binding, true)
    service.bind(second, f.binding, true)
    service.pause(second, true)
    const pending = service.poll([first, second], rows)
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
    service.close(first)
    finish({ title: 'Late Title', summary: 'Late result.' })
    await pending
    expect(first.wc.send.mock.calls.flatMap((call) => call[1].title)).not.toContain('Late Title')
    expect(second.wc.send.mock.calls.flatMap((call) => call[1].title)).not.toContain('Late Title')
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('rebinds when the same agent PID switches chats and never carries the previous summary', async () => {
    const first = await fixture('Repair checkout.')
    const second = await fixture('Build weather dashboard.')
    const tab = entry()
    let clock = 1000
    let binding = first.binding
    const generate = vi.fn(async (input) => ({
      title: input.messages[0].text.includes('weather') ? 'Weather Dashboard' : 'Checkout Fix',
      summary: input.messages[0].text
    }))
    const service = createChatTitles({
      enabled: () => true,
      now: () => clock,
      discover: async () => binding,
      runtime: () => ({ baseUrl: 'http://127.0.0.1:11434/v1' }),
      generate
    })
    await service.poll([tab], rows)
    binding = second.binding
    clock += 180000
    await service.poll([tab], rows)
    expect(generate.mock.calls[1][0].summary).toBe('')
    expect(tab.wc.send).toHaveBeenLastCalledWith('term:chat-title', {
      id: tab.id,
      title: 'Weather Dashboard'
    })
  })

  it('backs off failed model calls without discarding unread conversation messages', async () => {
    const f = await fixture()
    const tab = entry()
    let clock = 1000
    const generate = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ title: 'Checkout Fix', summary: 'Repair checkout.' })
    const service = createChatTitles({
      enabled: () => true,
      now: () => clock,
      discover: async () => f.binding,
      runtime: () => ({ baseUrl: 'http://127.0.0.1:11434/v1' }),
      generate
    })
    await service.poll([tab], rows)
    clock += 15000
    await service.poll([tab], rows)
    expect(generate).toHaveBeenCalledTimes(1)
    clock += 165000
    await service.poll([tab], rows)
    expect(generate).toHaveBeenCalledTimes(2)
    expect(generate.mock.calls[1][0].messages).toEqual(generate.mock.calls[0][0].messages)
  })

  it('advances past invalid model output and uses new messages on the next refresh', async () => {
    const f = await fixture('Repair checkout discounts.')
    const tab = entry()
    let clock = 1000
    const generate = vi
      .fn()
      .mockResolvedValueOnce({ invalid: true })
      .mockResolvedValue({
        title: 'Checkout Fix',
        summary: 'Repair checkout discounts and Safari support.'
      })
    const service = createChatTitles({
      enabled: () => true,
      now: () => clock,
      discover: async () => f.binding,
      runtime: () => ({ baseUrl: 'http://127.0.0.1:11434/v1' }),
      generate
    })
    await service.poll([tab], rows)
    clock += 180000
    await service.poll([tab], rows)
    expect(generate).toHaveBeenCalledTimes(1)
    await appendFile(f.file, record('Fix mobile Safari next.'))
    clock += 180000
    await service.poll([tab], rows)
    expect(generate.mock.calls[1][0].messages).toEqual([
      { role: 'user', text: 'Fix mobile Safari next.' }
    ])
    expect(generate.mock.calls[1][0].summary).toContain('Repair checkout discounts.')
    expect(tab.wc.send).toHaveBeenLastCalledWith('term:chat-title', {
      id: tab.id,
      title: 'Checkout Fix'
    })
  })

  it('distinguishes invalid successful responses from transport failures', async () => {
    const input = {
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:0.5b',
      ollama: true,
      messages: []
    }
    expect(await generateChatTitle({ ...input, fetchImpl: async () => ({ ok: false }) })).toBeNull()
    expect(
      await generateChatTitle({
        ...input,
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ message: { content: 'not JSON' } })
        })
      })
    ).toEqual({ invalid: true })
  })

  it('sanitizes native CLI titles while stripping secrets, paths, URLs, and placeholders', () => {
    expect(summarizeNativeTitle('Fix checkout discounts for bundles')).toBe(
      'Fix Checkout Discounts'
    )
    expect(summarizeNativeTitle('Please help me refactor API routing')).toBe('Refactor API Routing')
    expect(summarizeNativeTitle('New session - 2026-12-07T11:30:00Z')).toBe('')
    expect(
      summarizeNativeTitle('https://example.com token=supersecret /Users/Admin/private.txt')
    ).toBe('')
  })

  it('reads native titles from Claude transcripts, Codex session_index, OpenCode SQLite, and supports agy transcripts', async () => {
    expect(
      transcriptNativeTitle({ type: 'custom-title', customTitle: 'Checkout flow fix' }, 'claude')
    ).toBe('Checkout Flow Fix')
    expect(
      transcriptNativeTitle({ type: 'summary', summary: 'Repair auth middleware tests' }, 'claude')
    ).toBe('Repair Auth Middleware')
    expect(transcriptMessage({ type: 'USER_INPUT', content: 'Fix terminal scroll' }, 'agy')).toEqual(
      { role: 'user', text: 'Fix terminal scroll' }
    )

    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'concourse-native-')))
    folders.push(root)

    // Codex native title via session_index.jsonl
    const codexHome = path.join(root, 'codex')
    const codexSessions = path.join(codexHome, 'sessions')
    await mkdir(codexSessions, { recursive: true })
    const rollout = path.join(codexSessions, 'rollout-1.jsonl')
    await writeFile(
      rollout,
      JSON.stringify({ type: 'session_meta', payload: { id: 'thread-abc' } }) + '\n'
    )
    await writeFile(
      path.join(codexHome, 'session_index.jsonl'),
      JSON.stringify({ id: 'thread-abc', thread_name: 'refactor auth logic' }) + '\n'
    )
    expect(await readCodexNativeTitle(rollout, codexHome)).toBe('Refactor Auth Logic')

    // OpenCode native title via SQLite
    const dbPath = path.join(root, 'opencode.db')
    const projectDir = path.join(root, 'project')
    await mkdir(projectDir)
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE session (id TEXT, title TEXT, directory TEXT, time_updated INTEGER)')
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run(
      's1',
      'New session - 2026-12-07',
      projectDir,
      2000
    )
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run(
      's2',
      'Optimize welcome screen layout',
      projectDir,
      1000
    )
    db.close()
    expect(await readOpenCodeNativeTitle(projectDir, dbPath)).toBe('Optimize Welcome Screen')

    // Antigravity transcript path validation
    const brainRoot = path.join(root, 'brain')
    const agyLogDir = path.join(
      brainRoot,
      'b1590cc2-7b2a-4620-9ea0-314957d54016',
      '.system_generated',
      'logs'
    )
    await mkdir(agyLogDir, { recursive: true })
    const agyFile = path.join(agyLogDir, 'transcript.jsonl')
    await writeFile(agyFile, JSON.stringify({ type: 'USER_INPUT', content: 'Hello' }) + '\n')
    expect(await validateTranscript(agyFile, [{ provider: 'agy', path: brainRoot }])).toEqual({
      path: agyFile,
      provider: 'agy'
    })
  })

  it('applies native CLI titles immediately without invoking the local LLM', async () => {
    const tab = entry()
    const generate = vi.fn()
    const opencodeRows = parseProcessSnapshot('1 0 1 2 s001 zsh\n2 1 2 2 s001 opencode\n')
    const service = createChatTitles({
      enabled: () => true,
      now: () => 5000,
      discover: async () => ({ provider: 'opencode', cwd: '/proj', path: 'opencode:/proj' }),
      readOpenCodeTitle: async () => 'Welcome Search',
      generate
    })
    await service.poll([tab], opencodeRows)
    expect(tab.wc.send).toHaveBeenLastCalledWith('term:chat-title', {
      id: tab.id,
      title: 'Welcome Search'
    })
    expect(generate).not.toHaveBeenCalled()
  })

  it('discovers agy conversation IDs from presence/db locks and reads live title + run status', async () => {
    const id = 'b1590cc2-7b2a-4620-9ea0-314957d54016'
    expect(
      extractAgyConversationId(
        `p18882\nn/Users/Admin/.gemini/antigravity-cli/presence/${id}.lock\nn/Users/Admin/.gemini/antigravity-cli/conversations/${id}.db\n`
      )
    ).toBe(id)

    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'concourse-agy-')))
    folders.push(root)
    const dbPath = path.join(root, 'conversation_summaries.db')
    const db = new DatabaseSync(dbPath)
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, not_fully_idle NUMERIC)'
    )
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(
      id,
      'Concourse App Updates and Improvements',
      'CASCADE_RUN_STATUS_RUNNING',
      1
    )
    db.close()

    expect(await readAgyConversationInfo(id, dbPath)).toEqual({
      title: 'Concourse App Updates',
      active: true
    })

    const tab = entry()
    const agyRows = parseProcessSnapshot('1 0 1 2 s001 bash\n2 1 2 2 s001 agy\n')
    const service = createChatTitles({
      enabled: () => true,
      now: () => 5000,
      discover: async () => ({ provider: 'agy', conversationId: id, path: `agy:${id}` }),
      readAgyInfo: () => readAgyConversationInfo(id, dbPath),
      generate: vi.fn()
    })
    await service.poll([tab], agyRows)
    expect(tab.wc.send).toHaveBeenCalledWith('term:agent-active', { id: tab.id, active: true })
    expect(tab.wc.send).toHaveBeenCalledWith('term:chat-title', {
      id: tab.id,
      title: 'Concourse App Updates'
    })
  })
})
