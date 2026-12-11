import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, open, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { summarizeNativeTitle } from '../shared/chat-title.js'

const execFileAsync = promisify(execFile)
const INDEX_TAIL_LIMIT = 256 * 1024

export function opencodeDbPath() {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  return path.join(base, 'opencode', 'opencode.db')
}

export function agySummariesDbPath() {
  const base = process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini', 'antigravity-cli')
  return path.join(base, 'conversation_summaries.db')
}

const AGY_CONV_RE = /\/(?:presence\/([a-f0-9-]{36})\.lock|conversations\/([a-f0-9-]{36})\.db)$/i

export function extractAgyConversationId(lsofOutput) {
  if (typeof lsofOutput !== 'string') return null
  const ids = new Set()
  for (const line of lsofOutput.split('\n')) {
    if (!line.startsWith('n')) continue
    const match = AGY_CONV_RE.exec(line.slice(1).replace(/\\/g, '/'))
    const id = match?.[1] || match?.[2]
    if (id) ids.add(id.toLowerCase())
  }
  return ids.size === 1 ? [...ids][0] : null
}

export async function readProcessCwd(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null
  try {
    const { stdout } = await execFileAsync(
      process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof',
      ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
      { timeout: 1500, maxBuffer: 64 * 1024 }
    )
    const cwd = stdout
      .split('\n')
      .find((line) => line.startsWith('n'))
      ?.slice(1)
    return cwd || null
  } catch {
    return null
  }
}

async function readCodexSessionId(transcriptPath) {
  let handle
  try {
    handle = await open(transcriptPath, constants.O_RDONLY | constants.O_NOFOLLOW)
    const buffer = Buffer.alloc(64 * 1024)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const firstLine = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0]
    const record = JSON.parse(firstLine)
    return record?.type === 'session_meta' && typeof record.payload?.id === 'string'
      ? record.payload.id
      : null
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

// Look up the latest native thread_name for a Codex rollout transcript.
export async function readCodexNativeTitle(
  transcriptPath,
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
) {
  const sessionId = await readCodexSessionId(transcriptPath)
  if (!sessionId) return ''
  const indexPath = path.join(codexHome, 'session_index.jsonl')
  let handle
  try {
    if ((await lstat(indexPath)).isSymbolicLink()) return ''
    handle = await open(indexPath, constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size === 0) return ''
    const length = Math.min(stat.size, INDEX_TAIL_LIMIT)
    const offset = stat.size - length
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (!line) continue
      try {
        const entry = JSON.parse(line)
        if (entry?.id === sessionId && typeof entry.thread_name === 'string') {
          const title = summarizeNativeTitle(entry.thread_name)
          if (title) return title
        }
      } catch {
        // ignore partial leading line or malformed entry
      }
    }
  } catch {
    return ''
  } finally {
    await handle?.close().catch(() => {})
  }
  return ''
}

// Read the most recent native session title for an OpenCode working directory.
export async function readOpenCodeNativeTitle(directory, dbFile = opencodeDbPath()) {
  if (typeof directory !== 'string' || !directory) return ''
  let db
  try {
    if ((await lstat(dbFile)).isSymbolicLink()) return ''
    const resolvedDb = await realpath(dbFile)
    const resolvedDir = await realpath(directory).catch(() => directory)
    db = new DatabaseSync(resolvedDb, { readOnly: true })
    const stmt = db.prepare(
      "SELECT title FROM session WHERE (directory = ? OR directory = ?) AND title IS NOT NULL AND title != '' ORDER BY time_updated DESC LIMIT 5"
    )
    const rows = stmt.all(directory, resolvedDir)
    for (const row of rows) {
      const title = summarizeNativeTitle(row?.title)
      if (title) return title
    }
  } catch {
    return ''
  } finally {
    try {
      db?.close()
    } catch {}
  }
  return ''
}

// Read native title and live run status for an Antigravity (agy) conversation.
export async function readAgyConversationInfo(conversationId, dbFile = agySummariesDbPath()) {
  if (typeof conversationId !== 'string' || !/^[a-f0-9-]{36}$/i.test(conversationId))
    return { title: '', active: false }
  let db
  try {
    if ((await lstat(dbFile)).isSymbolicLink()) return { title: '', active: false }
    const resolvedDb = await realpath(dbFile)
    db = new DatabaseSync(resolvedDb, { readOnly: true })
    const row = db
      .prepare(
        'SELECT title, status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'
      )
      .get(conversationId)
    if (!row) return { title: '', active: false }
    const title = summarizeNativeTitle(row.title)
    const active = row.status === 'CASCADE_RUN_STATUS_RUNNING' || row.not_fully_idle === 1
    return { title, active }
  } catch {
    return { title: '', active: false }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}
