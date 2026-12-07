import { WebLinksAddon } from '@xterm/addon-web-links'
import { parseTerminalLink } from '../shared/terminal-links.js'

export function terminalFileLinks(term, y) {
  const buffer = term.buffer.active
  let start = y - 1
  let end = start
  while (start > 0 && buffer.getLine(start)?.isWrapped && end - start < 16) start--
  while (end + 1 < buffer.length && buffer.getLine(end + 1)?.isWrapped && end - start < 16) end++
  let text = ''
  const positions = []
  for (let row = start; row <= end; row++) {
    const line = buffer.getLine(row)
    if (!line) continue
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x)
      if (!cell || cell.getWidth() === 0) continue
      const chars = cell.getChars() || ' '
      for (let i = 0; i < chars.length; i++) positions.push({ x: x + 1, y: row + 1 })
      text += chars
    }
  }
  const links = []
  for (const match of text.matchAll(/[^\s<>"'`]+/g)) {
    const token = match[0].replace(/^[([{]+/, '').replace(/[.,;!?\]}]+$/, '')
    const cleaned = /\(\d+(?:,\d+)?\)$/.test(token) ? token : token.replace(/\)+$/, '')
    if (parseTerminalLink(cleaned)?.kind !== 'file') continue
    const offset = match.index + match[0].indexOf(cleaned)
    const first = positions[offset]
    const last = positions[offset + cleaned.length - 1]
    if (!first || !last || y < first.y || y > last.y) continue
    links.push({ text: cleaned, range: { start: first, end: last } })
    if (links.length >= 32) break
  }
  return links
}

export function attachTerminalLinks(term, { api, getCwd, onOpenFile, onError, getActivation }) {
  let hovered = null
  let menu = null
  let disposed = false
  const clearHover = () => {
    hovered = null
    term.element?.removeAttribute('title')
  }
  const closeMenu = () => {
    menu?.remove()
    menu = null
  }
  const open = async (text) => {
    closeMenu()
    const target = parseTerminalLink(text)
    try {
      if (target?.kind === 'url') {
        const result = await api.shell.openExternal(target.url)
        if (!result?.ok) throw new Error(result?.error || 'Could not open this link.')
      } else if (target?.kind === 'file') {
        const file = await api.shell.resolveTerminalPath(text, getCwd())
        if (!file) throw new Error('This file was not found inside the current workspace.')
        if (!disposed) await onOpenFile(file.path, file)
      } else {
        throw new Error('This link type is not supported.')
      }
    } catch (error) {
      if (!disposed) onError(error.message)
    }
  }
  const activate = (event, text) => {
    if (event?.button > 0 || event?.altKey || event?.shiftKey || term.hasSelection()) return
    const modifier = api.platform === 'darwin' ? event?.metaKey : event?.ctrlKey
    if (getActivation() !== 'click' && !modifier) return
    event?.preventDefault()
    void open(text)
  }
  const hover = (_event, text) => {
    hovered = text
    const action =
      getActivation() === 'click' ? 'Click' : api.platform === 'darwin' ? '⌘-click' : 'Ctrl-click'
    term.element.title = `${text}\n${action} to open · Right-click to copy or open`
  }
  const handler = { activate, hover, leave: clearHover, allowNonHttpProtocols: true }
  term.options.linkHandler = handler
  const webLinks = new WebLinksAddon(activate, { hover, leave: clearHover })
  term.loadAddon(webLinks)
  const files = term.registerLinkProvider({
    provideLinks(y, callback) {
      callback(
        terminalFileLinks(term, y).map((link) => ({ ...link, activate, hover, leave: clearHover }))
      )
    }
  })
  const contextMenu = (event) => {
    if (!hovered) return
    event.preventDefault()
    event.stopPropagation()
    const text = hovered
    closeMenu()
    menu = document.createElement('div')
    menu.className = 'terminal-link-menu'
    menu.setAttribute('role', 'menu')
    const add = (label, action) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      button.setAttribute('role', 'menuitem')
      button.addEventListener('click', action)
      menu.appendChild(button)
    }
    add('Open Link', () => void open(text))
    add('Copy Link', async () => {
      closeMenu()
      try {
        await api.clipboard.writeText(text)
      } catch {
        onError('Could not copy the link.')
      }
    })
    document.body.appendChild(menu)
    menu.style.left = `${Math.max(0, Math.min(event.clientX, window.innerWidth - menu.offsetWidth))}px`
    menu.style.top = `${Math.max(0, Math.min(event.clientY, window.innerHeight - menu.offsetHeight))}px`
    menu.firstElementChild.focus()
  }
  const outside = (event) => {
    if (menu && !menu.contains(event.target)) closeMenu()
  }
  const escape = (event) => {
    if (event.key === 'Escape' && menu) {
      event.preventDefault()
      event.stopPropagation()
      closeMenu()
      term.focus()
    }
  }
  term.element.addEventListener('contextmenu', contextMenu, true)
  document.addEventListener('mousedown', outside, true)
  document.addEventListener('keydown', escape, true)
  const scroll = term.onScroll(() => {
    clearHover()
    closeMenu()
  })
  const parsed = term.onWriteParsed(clearHover)
  return {
    dispose() {
      disposed = true
      closeMenu()
      clearHover()
      scroll.dispose()
      parsed.dispose()
      files.dispose()
      webLinks.dispose()
      term.element?.removeEventListener('contextmenu', contextMenu, true)
      document.removeEventListener('mousedown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }
}
