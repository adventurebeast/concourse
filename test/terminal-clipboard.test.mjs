import { createRequire } from 'node:module'
import { describe, it, expect } from 'vitest'
import { attachTerminalClipboard } from '../src/renderer/terminal-clipboard.js'

const { Terminal } = createRequire(import.meta.url)('@xterm/xterm')
const write = (term, text) => new Promise((resolve) => term.write(text, resolve))

describe('terminal clipboard protocol through xterm', () => {
  it('copies Unicode and multiline output with either OSC terminator', async () => {
    const term = new Terminal({ allowProposedApi: true })
    const copies = []
    attachTerminalClipboard(term, async (text) => copies.push(text))
    const text = 'Codex selection\nHello — 世界'
    const encoded = Buffer.from(text).toString('base64')
    await write(term, `\x1b]52;c;${encoded}\x07`)
    await write(term, `\x1b]52;;${encoded}\x1b\\`)
    expect(copies).toEqual([text, text])
    term.dispose()
  })

  it('ignores clipboard reads, malformed writes, and unsupported targets', async () => {
    const term = new Terminal({ allowProposedApi: true })
    const copies = []
    const replies = []
    attachTerminalClipboard(term, (text) => copies.push(text))
    term.onData((data) => replies.push(data))
    for (const payload of ['c;?', 'c;', 'c;%%%bad', 'p;aGk=', 'c;/w==', 'missing']) {
      await write(term, `\x1b]52;${payload}\x07`)
    }
    expect(copies).toEqual([])
    expect(replies).toEqual([])
    term.dispose()
  })

  it('continues parsing after a clipboard write fails', async () => {
    const term = new Terminal({ allowProposedApi: true })
    attachTerminalClipboard(term, () => Promise.reject(new Error('unavailable')))
    await write(term, '\x1b]52;c;aGk=\x07Still running')
    expect(term.buffer.active.getLine(0).translateToString(true)).toBe('Still running')
    term.dispose()
  })
})
