import { ipcMain, shell, clipboard } from 'electron'
import { openExternalSafely } from './external-links.js'
import { resolveTerminalPath } from './terminal-link-path.js'

// Thin bridge to the OS shell. Used for "Reveal in Finder" (and a general
// open-path helper). Both are no-ops on an empty path so the renderer can call
// them unconditionally.
export function registerShell(ctx) {
  ipcMain.handle('shell:openExternal', (_event, url) => openExternalSafely(url))
  ipcMain.handle('shell:resolveTerminalPath', (event, { text, cwd } = {}) =>
    resolveTerminalPath(ctx.getRoot(event.sender), text, cwd)
  )
  // Reveal a file or folder in the OS file manager, selected in its parent.
  ipcMain.handle('shell:showItemInFolder', (_e, p) => {
    if (p) shell.showItemInFolder(p)
    return true
  })

  // Open a path with its default handler (folders open in the file manager).
  ipcMain.handle('shell:openPath', async (_e, p) => {
    if (!p) return ''
    return shell.openPath(p) // resolves to '' on success, or an error string
  })

  // Write plain text to the system clipboard (Copy Path / Copy Relative Path).
  // The main-process clipboard module is more reliable than navigator.clipboard,
  // which Electron gates behind session permissions.
  ipcMain.handle('clipboard:writeText', (_e, text) => {
    clipboard.writeText(typeof text === 'string' ? text : '')
    return true
  })
}
