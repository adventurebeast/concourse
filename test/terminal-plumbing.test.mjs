import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseTerminalLink } from '../src/shared/terminal-links.js'
import { resolveTerminalPath } from '../src/main/terminal-link-path.js'
import { createTerminalFlowControl } from '../src/main/terminal-flow-control.js'

const external = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ shell: { openExternal: external } }))
import { openExternalSafely, protectNavigation } from '../src/main/external-links.js'

describe('terminal link routing', () => {
  it.each(['https://example.com/a?q=1#part', 'http://localhost:3000', 'mailto:dev@example.com'])(
    'opens %s directly through the operating system',
    async (url) => {
      external.mockResolvedValue(undefined)
      expect(await openExternalSafely(url)).toEqual({ ok: true })
      expect(external).toHaveBeenLastCalledWith(new URL(url).href)
    }
  )
  it.each([
    'javascript:alert(1)',
    'file:///etc/passwd',
    'vscode://file/a',
    'data:text/html,hello',
    'https://a\n.b',
    '',
    null
  ])('rejects unsafe external target %s', async (value) => {
    external.mockClear()
    expect((await openExternalSafely(value)).ok).toBe(false)
    expect(external).not.toHaveBeenCalled()
  })
  it('returns browser failures to the caller', async () => {
    external.mockRejectedValueOnce(new Error('launch failed'))
    expect((await openExternalSafely('https://example.com')).error).toContain('Could not open')
  })
  it('blocks navigation and child windows', () => {
    const events = new Map()
    let popup
    protectNavigation({
      on: (name, handler) => events.set(name, handler),
      setWindowOpenHandler: (fn) => {
        popup = fn
      }
    })
    for (const name of ['will-navigate', 'will-frame-navigate', 'will-attach-webview']) {
      const preventDefault = vi.fn()
      events.get(name)({ preventDefault })
      expect(preventDefault).toHaveBeenCalledOnce()
    }
    expect(popup({ url: 'javascript:alert(1)' })).toEqual({ action: 'deny' })
  })
  it.each(['src/app.ts:42:7', 'src/app.ts#L42C7', 'src/app.ts(42,7)'])(
    'parses file positions in %s',
    (text) => {
      expect(parseTerminalLink(text)).toEqual({
        kind: 'file',
        path: 'src/app.ts',
        line: 42,
        column: 7
      })
    }
  )
  it('resolves cwd-relative and file URI links without escaping the workspace', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'concourse-link-path-')))
    const workspace = path.join(root, 'workspace')
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true })
    const file = path.join(workspace, 'src', 'app file.js')
    fs.writeFileSync(file, 'one\ntwo\n')
    fs.writeFileSync(path.join(root, 'outside.txt'), 'outside')
    fs.symlinkSync(path.join(root, 'outside.txt'), path.join(workspace, 'escape.txt'))
    expect(await resolveTerminalPath(workspace, './app file.js:2:3', path.dirname(file))).toEqual({
      path: file,
      line: 2,
      column: 3
    })
    expect(await resolveTerminalPath(workspace, pathToFileURL(file).href + '#L2')).toEqual({
      path: file,
      line: 2,
      column: 1
    })
    for (const text of [
      '../outside.txt',
      'escape.txt',
      'file://remote/share/file.txt',
      'missing.js'
    ]) {
      expect(await resolveTerminalPath(workspace, text)).toBeNull()
    }
  })
})

it('applies output backpressure until the renderer consumes the buffered data', () => {
  const pty = { pause: vi.fn(), resume: vi.fn() }
  const flow = createTerminalFlowControl(pty)
  flow.sent(128 * 1024)
  expect(pty.pause).not.toHaveBeenCalled()
  flow.sent(128 * 1024)
  flow.sent(4096)
  expect(pty.pause).toHaveBeenCalledOnce()
  for (const amount of [-1, NaN, Infinity, 1000000]) flow.acknowledge(amount)
  expect(pty.resume).not.toHaveBeenCalled()
  flow.acknowledge(200 * 1024)
  expect(pty.resume).toHaveBeenCalledOnce()
})
