import { TITLE_SYSTEM, parseTitleResult } from '../shared/chat-title.js'

export function localTitleEndpoint(baseUrl) {
  try {
    const url = new URL(baseUrl)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) return null
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
    return url.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

export async function generateChatTitle({
  baseUrl,
  model,
  ollama,
  title,
  summary,
  messages,
  signal,
  fetchImpl = fetch
}) {
  const base = localTitleEndpoint(baseUrl)
  if (!base) return null
  const chat = [
    { role: 'system', content: TITLE_SYSTEM },
    { role: 'user', content: 'User: Fix automatic terminal tab renaming using the local model.' },
    {
      role: 'assistant',
      content: '{"title":"Tab Naming","summary":"Fix automatic terminal tab naming."}'
    },
    {
      role: 'user',
      content: [
        title ? `Current title: ${title}` : '',
        summary ? `Earlier conversation: ${summary}` : '',
        ...messages.map(
          (message) => `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.text}`
        )
      ]
        .filter(Boolean)
        .join('\n')
    }
  ]
  const body = ollama
    ? {
        model,
        stream: false,
        format: 'json',
        keep_alive: '30s',
        options: { temperature: 0, num_ctx: 2048, num_predict: 180 },
        messages: chat
      }
    : {
        model,
        stream: false,
        temperature: 0,
        max_tokens: 180,
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'chat_title',
            strict: true,
            schema: {
              type: 'object',
              properties: {
                title: {
                  type: 'string',
                  pattern: '^[A-Za-z]{1,12}( [A-Za-z]{1,12}){0,2}$',
                  maxLength: 40
                },
                summary: { type: 'string', maxLength: 600 }
              },
              required: ['title', 'summary'],
              additionalProperties: false
            }
          }
        },
        messages: chat
      }
  try {
    const response = await fetchImpl(
      ollama ? base.replace(/\/v1$/, '') + '/api/chat' : base + '/chat/completions',
      {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      }
    )
    if (!response.ok) return null
    const data = await response.json().catch(() => null)
    return (
      parseTitleResult(
        ollama ? data?.message?.content : data?.choices?.[0]?.message?.content,
        title
      ) || { invalid: true }
    )
  } catch {
    return null
  }
}
