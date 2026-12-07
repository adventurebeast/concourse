import { app } from 'electron'
import fs from 'fs/promises'
import path from 'path'
import { writeJsonAtomic, readJson, enqueue, trackPending } from './store-io.js'

// Persisted list of recently-opened workspace folders in userData (most-recent first).
// Entries age out after MAX_RECENT_AGE_MS and the list is capped at MAX_RECENTS.
export const MAX_RECENTS = 20
export const MAX_RECENT_AGE_MS = 30 * 24 * 60 * 60 * 1000

function storePath() {
  return path.join(app.getPath('userData'), 'recents.json')
}

function normalizeEntries(raw, now) {
  if (!Array.isArray(raw)) return { entries: [], migrated: false }
  const entries = []
  const seen = new Set()
  let migrated = false
  for (const item of raw) {
    let dir = null
    let lastOpened = now
    if (typeof item === 'string') {
      dir = item
      migrated = true
    } else if (item && typeof item === 'object' && typeof item.path === 'string') {
      dir = item.path
      if (Number.isFinite(item.lastOpened) && item.lastOpened > 0) {
        lastOpened = item.lastOpened
      } else {
        migrated = true
      }
    } else {
      migrated = true
      continue
    }
    if (!dir || seen.has(dir)) {
      migrated = true
      continue
    }
    seen.add(dir)
    entries.push({ path: dir, lastOpened })
  }
  return { entries, migrated }
}

function isFresh(entry, now) {
  return now - entry.lastOpened <= MAX_RECENT_AGE_MS
}

async function read(file, now) {
  const raw = await readJson(file, [])
  return normalizeEntries(raw, now)
}

// Return recent existing directories that haven't aged out, most-recent first.
export async function getRecents({ storeFile, now = Date.now() } = {}) {
  const file = storeFile || storePath()
  return enqueue(async () => {
    const { entries, migrated } = await read(file, now)
    const fresh = entries.filter((e) => isFresh(e, now)).slice(0, MAX_RECENTS)
    const checked = await Promise.all(
      fresh.map(async (entry) => {
        try {
          const stat = await fs.stat(entry.path)
          if (stat.isDirectory()) {
            return {
              path: entry.path,
              name: path.basename(entry.path) || entry.path,
              lastOpened: entry.lastOpened
            }
          }
        } catch {
          // missing — drop it
        }
        return null
      })
    )
    const out = checked.filter(Boolean)
    if (migrated || out.length !== entries.length) {
      const pruned = out.map(({ path: p, lastOpened }) => ({ path: p, lastOpened }))
      trackPending(file, pruned)
      await writeJsonAtomic(file, pruned)
    }
    return out
  })
}

// Move `dir` to the front of the recents list with a fresh timestamp.
export async function addRecent(dir, { storeFile, now = Date.now() } = {}) {
  if (!dir) return
  const file = storeFile || storePath()
  return enqueue(async () => {
    const { entries } = await read(file, now)
    const next = [
      { path: dir, lastOpened: now },
      ...entries.filter((e) => e.path !== dir && isFresh(e, now))
    ].slice(0, MAX_RECENTS)
    trackPending(file, next)
    await writeJsonAtomic(file, next)
  })
}
