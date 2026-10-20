import './git.css'

const api = window.api

// Status letter -> CSS color variable.
const STATUS_COLOR = {
  M: 'var(--orange)',
  A: 'var(--green)',
  U: 'var(--green)',
  D: 'var(--red)',
  R: 'var(--orange)'
}

// Human-readable tooltip for each status letter.
const STATUS_TITLE = {
  M: 'Modified',
  A: 'Added',
  U: 'Untracked',
  D: 'Deleted',
  R: 'Renamed'
}

// Split a repo-relative path into { name, dir } for the two-tone row label.
function splitPath(p) {
  const norm = p.replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/')
  if (idx === -1) return { name: norm, dir: '' }
  return { name: norm.slice(idx + 1), dir: norm.slice(0, idx) }
}

export function createGit({ onOpenDiff, onStatus } = {}) {
  const body = document.getElementById('scm-body')
  // Track which groups are collapsed across refreshes.
  const collapsed = { staged: false, changes: false }
  const pages = { staged: 0, changes: 0 }
  const pageSize = 200
  let lastStatus = { isRepo: false }
  let refreshing = null
  let refreshAgain = false

  // ---- Persistent commit UI (built once, re-parented on every render) -------
  const commitBox = document.createElement('div')
  commitBox.className = 'scm-commit-box'

  const textarea = document.createElement('textarea')
  textarea.className = 'scm-commit-input'
  textarea.placeholder = 'Message (⌘Enter to commit)'
  textarea.rows = 1
  textarea.spellcheck = false

  const commitBtn = document.createElement('button')
  commitBtn.className = 'btn scm-commit-btn'
  commitBtn.textContent = 'Commit'

  commitBox.appendChild(textarea)
  commitBox.appendChild(commitBtn)

  // Inline error surface for SCM failures (commit / stage / unstage / discard).
  // Lives in the persistent commitBox so it survives re-renders; cleared on the
  // next action. (PR-C will promote this to the app-wide toast surface.)
  const errorEl = document.createElement('div')
  errorEl.className = 'scm-error'
  errorEl.style.cssText =
    'color: var(--red); font-size: 11px; padding: 6px 2px 0; white-space: pre-wrap; word-break: break-word;'
  errorEl.hidden = true
  commitBox.appendChild(errorEl)
  function showError(msg) {
    errorEl.textContent = msg
    errorEl.hidden = false
  }
  function clearError() {
    errorEl.textContent = ''
    errorEl.hidden = true
  }

  let discardOverlay = null
  function confirmDiscard(item) {
    if (discardOverlay) return Promise.resolve(false)
    return new Promise((resolve) => {
      const opener = document.activeElement
      const overlay = document.createElement('div')
      overlay.className = 'term-confirm-overlay'
      const box = document.createElement('div')
      box.className = 'term-confirm'
      box.setAttribute('role', 'alertdialog')
      box.setAttribute('aria-modal', 'true')
      box.setAttribute('aria-label', 'Discard changes')
      const title = document.createElement('div')
      title.className = 'tc-title'
      title.textContent = `Discard changes to “${splitPath(item.path).name}”?`
      const message = document.createElement('div')
      message.className = 'tc-msg'
      message.textContent =
        'Your uncommitted changes will be permanently discarded. This cannot be undone.'
      const actions = document.createElement('div')
      actions.className = 'tc-actions'
      const cancel = document.createElement('button')
      cancel.className = 'btn tc-cancel'
      cancel.textContent = 'Cancel'
      const discard = document.createElement('button')
      discard.className = 'btn tc-danger'
      discard.textContent = 'Discard Changes'
      actions.append(cancel, discard)
      box.append(title, message, actions)
      overlay.appendChild(box)
      document.body.appendChild(overlay)
      discardOverlay = overlay
      const finish = (proceed) => {
        if (discardOverlay !== overlay) return
        discardOverlay = null
        overlay.remove()
        document.removeEventListener('keydown', onKey, true)
        if (opener?.isConnected) opener.focus()
        resolve(proceed)
      }
      const onKey = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          finish(false)
        } else if (event.key === 'Tab') {
          event.preventDefault()
          ;(document.activeElement === cancel ? discard : cancel).focus()
        }
      }
      document.addEventListener('keydown', onKey, true)
      cancel.addEventListener('click', () => finish(false))
      discard.addEventListener('click', () => finish(true))
      overlay.addEventListener('mousedown', (event) => {
        if (event.target === overlay) finish(false)
      })
      cancel.focus()
    })
  }

  async function discardChanges(item) {
    // Untracked files go to the OS Trash and remain recoverable. Tracked files
    // are replaced by Git, so require an explicit confirmation for that action.
    if (item.status !== 'U' && !(await confirmDiscard(item))) return
    return api.git.discard([item.path])
  }

  function stagedCount() {
    return lastStatus.isRepo && lastStatus.staged ? lastStatus.staged.length : 0
  }

  function updateCommitEnabled() {
    const hasMsg = textarea.value.trim().length > 0
    commitBtn.disabled = !hasMsg || stagedCount() === 0
  }

  async function commit() {
    const message = textarea.value.trim()
    if (!message || stagedCount() === 0) return
    commitBtn.disabled = true
    clearError()
    try {
      const res = await api.git.commit(message)
      if (res && res.error) {
        // Keep the typed message — the commit didn't happen, don't make the user
        // retype it — and tell them why instead of failing silently.
        showError('Commit failed: ' + res.error)
      } else {
        textarea.value = ''
        autoGrow()
      }
    } finally {
      await refresh()
    }
  }

  function autoGrow() {
    textarea.style.height = 'auto'
    textarea.style.height = Math.min(textarea.scrollHeight, 160) + 'px'
  }

  textarea.addEventListener('input', () => {
    autoGrow()
    updateCommitEnabled()
  })
  textarea.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      commit()
    }
  })
  commitBtn.addEventListener('click', commit)

  // ---- Header buttons (in #scm-panel pane-header) ---------------------------
  const headerRefresh = document.getElementById('scm-refresh')
  const headerCommit = document.getElementById('scm-commit')
  if (headerRefresh) headerRefresh.addEventListener('click', () => refresh())
  if (headerCommit) headerCommit.addEventListener('click', () => commit())

  // ---- Row + group rendering ------------------------------------------------
  function makeRow(item, isStaged) {
    const { name, dir } = splitPath(item.path)

    const row = document.createElement('div')
    row.className = 'scm-row'
    row.title = item.path

    const letter = document.createElement('span')
    letter.className = 'scm-status'
    letter.textContent = item.status
    letter.style.color = STATUS_COLOR[item.status] || 'var(--text-dim)'
    letter.title = STATUS_TITLE[item.status] || item.status

    const label = document.createElement('span')
    label.className = 'scm-label'
    const nameEl = document.createElement('span')
    nameEl.className = 'scm-name'
    nameEl.textContent = name
    label.appendChild(nameEl)
    if (dir) {
      const dirEl = document.createElement('span')
      dirEl.className = 'scm-dir'
      dirEl.textContent = dir
      label.appendChild(dirEl)
    }

    const actions = document.createElement('div')
    actions.className = 'scm-actions'

    const addAction = (glyph, title, handler) => {
      const b = document.createElement('button')
      b.className = 'scm-action'
      b.textContent = glyph
      b.title = title
      b.addEventListener('click', async (e) => {
        e.stopPropagation()
        clearError()
        try {
          // stage/unstage/discard resolve to `false` on failure (they never throw),
          // so surface that instead of silently re-rendering as if it worked.
          const res = await handler()
          if (res === false) showError(title + ' failed.')
        } finally {
          await refresh()
        }
      })
      actions.appendChild(b)
    }

    if (isStaged) {
      addAction('−', 'Unstage Changes', () => api.git.unstage([item.path]))
    } else {
      addAction('↩', 'Discard Changes', () => discardChanges(item))
      addAction('+', 'Stage Changes', () => api.git.stage([item.path]))
    }

    row.appendChild(letter)
    row.appendChild(label)
    row.appendChild(actions)

    row.addEventListener('click', async () => {
      try {
        const { original, modified } = await api.git.diff(item.path, isStaged)
        if (typeof onOpenDiff === 'function') {
          onOpenDiff({ path: item.path, original, modified, title: name, staged: isStaged })
        }
      } catch {
        // ignore diff failures (e.g. binary / missing blobs)
      }
    })

    return row
  }

  function makeGroup(key, title, items, isStaged) {
    const group = document.createElement('div')
    group.className = 'scm-group'

    const header = document.createElement('div')
    header.className = 'scm-group-header'
    if (collapsed[key]) header.classList.add('collapsed')

    const chevron = document.createElement('span')
    chevron.className = 'scm-chevron'
    chevron.textContent = '›' // ›

    const titleEl = document.createElement('span')
    titleEl.className = 'scm-group-title'
    titleEl.textContent = title

    const badge = document.createElement('span')
    badge.className = 'scm-count'
    badge.textContent = String(items.length)

    header.appendChild(chevron)
    header.appendChild(titleEl)
    header.appendChild(badge)

    const list = document.createElement('div')
    list.className = 'scm-list'
    if (collapsed[key]) list.hidden = true

    // Generated datasets can contain tens of thousands of changed files. Keep
    // the DOM bounded even when Source Control is hidden or refreshed repeatedly.
    const pageCount = Math.max(1, Math.ceil(items.length / pageSize))
    pages[key] = Math.min(pages[key], pageCount - 1)
    const start = pages[key] * pageSize
    for (const item of items.slice(start, start + pageSize)) {
      list.appendChild(makeRow(item, isStaged))
    }
    if (pageCount > 1) {
      const pager = document.createElement('div')
      pager.className = 'scm-pagination'
      const previous = document.createElement('button')
      previous.className = 'btn'
      previous.textContent = 'Previous'
      previous.disabled = pages[key] === 0
      const next = document.createElement('button')
      next.className = 'btn'
      next.textContent = 'Next'
      next.disabled = pages[key] === pageCount - 1
      const label = document.createElement('span')
      label.textContent = `${start + 1}–${Math.min(start + pageSize, items.length)} of ${items.length}`
      previous.addEventListener('click', () => {
        pages[key]--
        render(lastStatus)
      })
      next.addEventListener('click', () => {
        pages[key]++
        render(lastStatus)
      })
      pager.append(previous, label, next)
      list.appendChild(pager)
    }

    header.addEventListener('click', () => {
      collapsed[key] = !collapsed[key]
      header.classList.toggle('collapsed', collapsed[key])
      list.hidden = collapsed[key]
    })

    group.appendChild(header)
    group.appendChild(list)
    return group
  }

  // ---- Status bar -----------------------------------------------------------
  function setBranch(branch) {
    const el = document.getElementById('status-branch')
    if (!el) return
    el.textContent = branch ? '⚎ ' + branch : ''
  }

  // ---- Render ---------------------------------------------------------------
  function render(status) {
    body.innerHTML = ''

    // No folder open — nothing to initialize; prompt to open one.
    if (!status || status.noFolder) {
      setBranch(null)
      const hint = document.createElement('div')
      hint.className = 'empty-hint'
      const msg = document.createElement('div')
      msg.textContent = 'Open a folder to use Source Control.'
      const openBtn = document.createElement('button')
      openBtn.className = 'btn'
      openBtn.textContent = 'Open Folder'
      openBtn.style.marginTop = '10px'
      openBtn.addEventListener('click', () => document.getElementById('open-folder').click())
      hint.appendChild(msg)
      hint.appendChild(openBtn)
      body.appendChild(hint)
      return
    }

    if (!status.isRepo) {
      setBranch(null)
      const hint = document.createElement('div')
      hint.className = 'empty-hint'
      const msg = document.createElement('div')
      msg.textContent =
        'The current folder is not a Git repository. Initialize one to start tracking changes.'
      const initBtn = document.createElement('button')
      initBtn.className = 'btn'
      initBtn.textContent = 'Initialize Repository'
      initBtn.style.marginTop = '10px'
      initBtn.addEventListener('click', async () => {
        initBtn.disabled = true
        let res
        try {
          res = await api.git.init()
        } catch {
          res = false
        }
        if (res === false) {
          // Surface the failure in place; don't refresh (that would rebuild this
          // hint and wipe the message), and let the user try again.
          initBtn.disabled = false
          const err = document.createElement('div')
          err.style.cssText = 'color: var(--red); font-size: 11px; margin-top: 8px;'
          err.textContent = 'Could not initialize a repository here.'
          hint.appendChild(err)
          return
        }
        await refresh()
      })
      hint.appendChild(msg)
      hint.appendChild(initBtn)
      body.appendChild(hint)
      return
    }

    setBranch(status.branch)

    body.appendChild(commitBox)
    updateCommitEnabled()

    const staged = status.staged || []
    const changes = status.changes || []

    if (staged.length === 0 && changes.length === 0) {
      const clean = document.createElement('div')
      clean.className = 'empty-hint scm-clean'
      clean.textContent = 'No changes detected.'
      body.appendChild(clean)
      return
    }

    if (staged.length > 0) {
      body.appendChild(makeGroup('staged', 'Staged Changes', staged, true))
    }
    body.appendChild(makeGroup('changes', 'Changes', changes, false))
  }

  // ---- Public refresh -------------------------------------------------------
  function refresh() {
    refreshAgain = true
    if (refreshing) return refreshing
    refreshing = (async () => {
      do {
        refreshAgain = false
        let status
        try {
          status = await api.git.status()
        } catch {
          status = { isRepo: false }
        }
        lastStatus = status || { isRepo: false }
        render(lastStatus)
        if (onStatus) onStatus(lastStatus)
      } while (refreshAgain)
    })().finally(() => {
      refreshing = null
    })
    return refreshing
  }

  return { refresh }
}
