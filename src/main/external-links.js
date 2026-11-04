import { shell } from 'electron'
import { parseTerminalLink } from '../shared/terminal-links.js'

export async function openExternalSafely(value) {
  const target = parseTerminalLink(value)
  if (target?.kind !== 'url')
    return { ok: false, error: 'Only web and email links can open externally.' }
  try {
    await shell.openExternal(target.url)
    return { ok: true }
  } catch {
    return { ok: false, error: 'Could not open the default browser or mail application.' }
  }
}

export function protectNavigation(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    void openExternalSafely(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event) => event.preventDefault())
  contents.on('will-frame-navigate', (event) => event.preventDefault())
  contents.on('will-attach-webview', (event) => event.preventDefault())
}
