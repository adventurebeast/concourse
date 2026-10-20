// Applications with their own selection UI copy through OSC 52. Support writes
// only: terminal output must never be able to read the system clipboard.
export function attachTerminalClipboard(term, writeText) {
  return term.parser.registerOscHandler(52, (data) => {
    const separator = data.indexOf(';')
    if (separator < 0) return true
    const target = data.slice(0, separator)
    const encoded = data.slice(separator + 1)
    if (!['', 'c', 's'].includes(target) || !encoded || encoded === '?') return true
    if (encoded.length > 1024 * 1024) return true
    try {
      const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return Promise.resolve(writeText(text)).then(
        () => true,
        () => true
      )
    } catch {
      return true
    }
  })
}
