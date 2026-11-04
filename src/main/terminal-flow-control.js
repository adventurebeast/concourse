export function createTerminalFlowControl(term) {
  let pending = 0
  let paused = false
  return {
    sent(length) {
      pending += length
      if (!paused && pending >= 256 * 1024) {
        paused = true
        term.pause()
      }
    },
    acknowledge(length) {
      if (!Number.isSafeInteger(length) || length <= 0 || length > pending) return
      pending -= length
      if (paused && pending <= 64 * 1024) {
        paused = false
        term.resume()
      }
    }
  }
}
