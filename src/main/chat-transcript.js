import { open, realpath, lstat } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { redactChatText, summarizeNativeTitle } from '../shared/chat-title.js'

const READ_LIMIT = 1024 * 1024
const LINE_LIMIT = 256 * 1024

export async function validateTranscript(file, roots) {
  if (typeof file !== 'string' || !file.endsWith('.jsonl')) return null
  try {
    const resolved = await realpath(file)
    if ((await lstat(file)).isSymbolicLink()) return null
    for (const root of roots) {
      const base = await realpath(root.path).catch(() => null)
      if (!base || !resolved.startsWith(base + path.sep)) continue
      if (root.provider === 'codex' && !/^rollout-.*\.jsonl$/.test(path.basename(resolved)))
        continue
      if (root.provider === 'claude' && !/^[a-f0-9-]{36}\.jsonl$/i.test(path.basename(resolved)))
        continue
      if (
        root.provider === 'agy' &&
        !/\/[a-f0-9-]{36}\/\.system_generated\/logs\/transcript\.jsonl$/i.test(
          resolved.replace(/\\/g, '/')
        )
      )
        continue
      return { path: resolved, provider: root.provider }
    }
  } catch {}
  return null
}

export function transcriptNativeTitle(record, provider) {
  if (!record || typeof record !== 'object') return ''
  if (provider === 'claude') {
    if (record.type === 'custom-title' && typeof record.customTitle === 'string')
      return summarizeNativeTitle(record.customTitle)
    if (record.type === 'ai-title')
      return summarizeNativeTitle(record.aiTitle || record.title || '')
    if (record.type === 'summary' && typeof record.summary === 'string')
      return summarizeNativeTitle(record.summary)
  }
  return ''
}

export function transcriptMessage(record, provider) {
  let message
  if (provider === 'codex') {
    if (record.type !== 'response_item' || record.payload?.type !== 'message') return null
    message = record.payload
  } else if (provider === 'claude') {
    if (!['user', 'assistant'].includes(record.type) || record.isMeta || record.isSidechain)
      return null
    message = record.message
  } else if (provider === 'agy') {
    if (record.type === 'USER_INPUT' && typeof record.content === 'string') {
      message = { role: 'user', content: record.content }
    } else if (
      record.type === 'PLANNER_RESPONSE' &&
      typeof (record.response || record.content) === 'string'
    ) {
      message = { role: 'assistant', content: record.response || record.content }
    } else return null
  } else return null
  if (
    !message ||
    !['user', 'assistant'].includes(message.role) ||
    (message.role === 'assistant' &&
      message.channel &&
      !['commentary', 'final'].includes(message.channel)) ||
    (message.recipient && message.recipient !== 'all')
  )
    return null
  const content =
    typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content
            .filter((part) => ['text', 'input_text', 'output_text'].includes(part.type))
            .map((part) => (typeof part.text === 'string' ? part.text : ''))
            .join('\n')
        : ''
  if (!content.trim()) return null
  if (
    message.role === 'user' &&
    /^\s*(?:# AGENTS\.md instructions|<environment_context>|<INSTRUCTIONS>|<local-command|<command-name>)/.test(
      content
    )
  )
    return null
  const clean = redactChatText(content)
  const text = clean.length > 1800 ? clean.slice(0, 1200) + ' … ' + clean.slice(-600) : clean
  return { role: message.role, text }
}

export class ChatTranscript {
  constructor(binding) {
    this.binding = binding
    this.offset = 0
    this.identity = null
    this.tail = Buffer.alloc(0)
    this.skipping = false
  }

  async read() {
    const file = await open(this.binding.path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = await file.stat()
      if (!stat.isFile()) throw new Error('Invalid transcript')
      const identity = `${stat.dev}:${stat.ino}`
      if (this.identity && (identity !== this.identity || stat.size < this.offset))
        throw new Error('Transcript changed')
      this.identity = identity
      const size = Math.min(READ_LIMIT, stat.size - this.offset)
      if (!size) return { messages: [], more: false }
      const buffer = Buffer.alloc(size)
      const { bytesRead } = await file.read(buffer, 0, size, this.offset)
      this.offset += bytesRead
      const input = Buffer.concat([this.tail, buffer.subarray(0, bytesRead)])
      const messages = []
      let nativeTitle = ''
      let start = 0
      for (let end = input.indexOf(10); end !== -1; end = input.indexOf(10, start)) {
        if (!this.skipping && end - start <= LINE_LIMIT) {
          try {
            const parsed = JSON.parse(input.subarray(start, end).toString('utf8'))
            const foundTitle = transcriptNativeTitle(parsed, this.binding.provider)
            if (foundTitle) nativeTitle = foundTitle
            const message = transcriptMessage(parsed, this.binding.provider)
            if (message) messages.push(message)
          } catch {}
        }
        this.skipping = false
        start = end + 1
      }
      this.tail = Buffer.from(input.subarray(start))
      if (this.tail.length > LINE_LIMIT) {
        this.tail = Buffer.alloc(0)
        this.skipping = true
      }
      return { messages, nativeTitle, more: stat.size > this.offset }
    } finally {
      await file.close()
    }
  }
}
