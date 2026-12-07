import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }))
const { getRecents, addRecent, MAX_RECENTS, MAX_RECENT_AGE_MS } = await import(
  '../src/main/recents.js'
)

const tempDirs = []
afterEach(async () => {
  for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function makeTemp() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'concourse-recents-'))
  tempDirs.push(dir)
  return dir
}

describe('recent workspaces retention', () => {
  it('migrates legacy string arrays, expires entries older than 30 days, and prunes missing dirs', async () => {
    const root = await makeTemp()
    const storeFile = path.join(root, 'recents.json')
    const kept = path.join(root, 'kept')
    const stale = path.join(root, 'stale')
    const gone = path.join(root, 'gone')
    await mkdir(kept)
    await mkdir(stale)

    const now = 1_700_000_000_000
    await writeFile(
      storeFile,
      JSON.stringify([
        { path: kept, lastOpened: now - 1000 },
        { path: stale, lastOpened: now - MAX_RECENT_AGE_MS - 1 },
        gone
      ])
    )

    const list = await getRecents({ storeFile, now })
    expect(list).toEqual([{ path: kept, name: 'kept', lastOpened: now - 1000 }])

    const saved = JSON.parse(await readFile(storeFile, 'utf8'))
    expect(saved).toEqual([{ path: kept, lastOpened: now - 1000 }])
  })

  it('caps retained projects at MAX_RECENTS and refreshes timestamps on reopen', async () => {
    const root = await makeTemp()
    const storeFile = path.join(root, 'recents.json')
    const base = 1_700_000_000_000

    const dirs = []
    for (let i = 0; i < MAX_RECENTS + 5; i++) {
      const d = path.join(root, `proj-${i}`)
      await mkdir(d)
      dirs.push(d)
      await addRecent(d, { storeFile, now: base + i * 1000 })
    }

    const list = await getRecents({ storeFile, now: base + 100_000 })
    expect(list).toHaveLength(MAX_RECENTS)
    expect(list[0].path).toBe(dirs[dirs.length - 1])

    const reopened = dirs[dirs.length - 3]
    await addRecent(reopened, { storeFile, now: base + 200_000 })
    const after = await getRecents({ storeFile, now: base + 200_000 })
    expect(after[0]).toEqual({
      path: reopened,
      name: path.basename(reopened),
      lastOpened: base + 200_000
    })
  })
})
