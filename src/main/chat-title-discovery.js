import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, open } from 'node:fs/promises'
import path from 'node:path'
import { validateTranscript } from './chat-transcript.js'

const exec = promisify(execFile)

export async function discoverDaemonTranscript(agent, roots) {
  if (process.platform !== 'darwin' || agent.process !== 'codex') return null
  try {
    const { stdout: cwdOutput } = await exec(
      '/usr/sbin/lsof',
      ['-a', '-p', String(agent.pid), '-d', 'cwd', '-Fn'],
      { timeout: 1500 }
    )
    const cwd = cwdOutput
      .split('\n')
      .find((line) => line.startsWith('n'))
      ?.slice(1)
    if (!cwd) return null
    const matches = new Map()
    for (const root of roots.filter((root) => root.provider === 'codex')) {
      const metadata = JSON.parse(
        await readFile(path.join(root.path, '..', 'app-server-daemon', 'app-server.pid'), 'utf8')
      )
      if (!Number.isSafeInteger(metadata.pid) || metadata.pid < 1) continue
      const { stdout } = await exec('/usr/sbin/lsof', ['-a', '-p', String(metadata.pid), '-Fn'], {
        timeout: 1500,
        maxBuffer: 1024 * 1024
      })
      const files = new Set(
        stdout
          .split('\n')
          .filter((line) => line.startsWith('n') && line.endsWith('.jsonl'))
          .map((line) => line.slice(1))
      )
      for (const file of files) {
        const binding = await validateTranscript(file, [root])
        if (!binding) continue
        const handle = await open(binding.path, 'r')
        let record
        try {
          const buffer = Buffer.alloc(256 * 1024)
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
          record = JSON.parse(buffer.subarray(0, bytesRead).toString().split('\n')[0])
        } finally {
          await handle.close()
        }
        if (
          record.type === 'session_meta' &&
          record.payload?.cwd === cwd &&
          record.payload?.thread_source === 'user'
        )
          matches.set(binding.path, binding)
      }
    }
    return matches.size === 1 ? [...matches.values()][0] : null
  } catch {
    return null
  }
}
