export function parseTerminalLink(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value))
    return null
  if (/^(https?:|mailto:)/i.test(value)) {
    try {
      const url = new URL(value)
      if (url.protocol !== 'mailto:' && !url.hostname) return null
      return { kind: 'url', url: url.href }
    } catch {
      return null
    }
  }
  const match = value.match(
    /^(.*?)(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?|\((\d+)(?:,\s*(\d+))?\))$/
  )
  const file = match ? match[1] : value
  if (/^[a-z][a-z\d+.-]*:/i.test(file) && !/^(file:|[a-z]:[\\/])/i.test(file)) return null
  if (!file || /^[/\\]{2}/.test(file)) return null
  if (!/[\\/]/.test(file) && !/^[\w.@+-]+\.[\w.-]+$/.test(file)) return null
  return {
    kind: 'file',
    path: file,
    line: Math.min(2147483647, Math.max(1, Number(match?.[2] || match?.[4] || match?.[6] || 1))),
    column: Math.min(2147483647, Math.max(1, Number(match?.[3] || match?.[5] || match?.[7] || 1)))
  }
}
