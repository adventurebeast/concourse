import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { confine } from './paths.js'
import { parseTerminalLink } from '../shared/terminal-links.js'

export async function resolveTerminalPath(root, value, cwd) {
  const target = parseTerminalLink(value)
  if (!root || target?.kind !== 'file') return null
  try {
    let file = target.path
    if (/^file:/i.test(file)) {
      const url = new URL(file)
      if (url.hostname && url.hostname !== 'localhost') return null
      file = fileURLToPath(url)
    } else if (file.startsWith('~/')) {
      file = path.join(os.homedir(), file.slice(2))
    }
    const base = cwd ? confine(root, cwd) : root
    const resolved = confine(root, path.resolve(base, file))
    if (!(await fs.stat(resolved)).isFile()) return null
    return { path: resolved, line: target.line, column: target.column }
  } catch {
    return null
  }
}
