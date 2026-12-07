import './welcome.css'
import { icon } from './icons.js'

const api = window.api

// Shorten /Users/<name> and /home/<name> to ~ for compact display.
function prettyDir(p) {
  const norm = p.replace(/\\/g, '/')
  return norm.replace(/^\/(Users|home)\/[^/]+/, '~')
}

function relativeAge(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const days = Math.floor((Date.now() - ts) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return '1d ago'
  if (days < 7) return `${days}d ago`
  const weeks = Math.floor(days / 7)
  return `${weeks}w ago`
}

function matchesQuery(recent, query) {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return true
  const haystack = `${recent.name} ${prettyDir(recent.path)}`.toLowerCase()
  return tokens.every((t) => haystack.includes(t))
}

export function createWelcome({ onOpenDialog, onOpenPath, onEmptyWindow } = {}) {
  const overlay = document.getElementById('welcome-overlay')
  const recentsEl = document.getElementById('welcome-recents')
  const openBtn = document.getElementById('welcome-open')
  const emptyBtn = document.getElementById('welcome-empty')
  const searchInput = document.getElementById('welcome-search')
  const clearBtn = document.getElementById('welcome-search-clear')

  let allRecents = []
  let filteredRecents = []
  let selectedIndex = 0

  emptyBtn?.addEventListener('click', () => {
    if (typeof onEmptyWindow === 'function') onEmptyWindow()
  })

  openBtn.addEventListener('click', async () => {
    if (typeof onOpenDialog === 'function') await onOpenDialog()
  })

  function syncSelection() {
    const rows = recentsEl.querySelectorAll('.welcome-recent')
    rows.forEach((row, i) => {
      const on = i === selectedIndex
      row.classList.toggle('selected', on)
      if (on) row.scrollIntoView({ block: 'nearest' })
    })
  }

  function renderList() {
    recentsEl.innerHTML = ''
    const query = searchInput?.value || ''
    if (clearBtn) clearBtn.hidden = !query

    if (!allRecents.length) {
      filteredRecents = []
      const empty = document.createElement('div')
      empty.className = 'welcome-empty'
      empty.textContent = 'No recent projects yet.'
      recentsEl.appendChild(empty)
      return
    }

    filteredRecents = allRecents.filter((r) => matchesQuery(r, query))
    if (!filteredRecents.length) {
      const empty = document.createElement('div')
      empty.className = 'welcome-empty'
      empty.textContent = 'No matching projects.'
      recentsEl.appendChild(empty)
      return
    }

    selectedIndex = Math.max(0, Math.min(selectedIndex, filteredRecents.length - 1))
    filteredRecents.forEach((r, idx) => {
      const row = document.createElement('button')
      row.className = 'welcome-recent' + (query && idx === selectedIndex ? ' selected' : '')
      row.title = r.path

      const ic = document.createElement('span')
      ic.className = 'welcome-recent-icon'
      ic.innerHTML = icon('folderOpen', 15)

      const name = document.createElement('span')
      name.className = 'welcome-recent-name'
      name.textContent = r.name

      const dir = document.createElement('span')
      dir.className = 'welcome-recent-dir'
      dir.textContent = prettyDir(r.path)

      row.append(ic, name, dir)
      const ageText = relativeAge(r.lastOpened)
      if (ageText) {
        const age = document.createElement('span')
        age.className = 'welcome-recent-age'
        age.textContent = ageText
        row.appendChild(age)
      }
      row.addEventListener('click', async () => {
        if (typeof onOpenPath === 'function') await onOpenPath(r.path)
      })
      recentsEl.appendChild(row)
    })
  }

  async function renderRecents() {
    try {
      const list = await api.workspace.recents()
      allRecents = Array.isArray(list) ? list : []
    } catch {
      allRecents = []
    }
    selectedIndex = 0
    renderList()
  }

  searchInput?.addEventListener('input', () => {
    selectedIndex = 0
    renderList()
  })

  searchInput?.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') {
      if (searchInput.value) {
        e.preventDefault()
        searchInput.value = ''
        selectedIndex = 0
        renderList()
      }
      return
    }
    if (!filteredRecents.length) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      selectedIndex = (selectedIndex + 1) % filteredRecents.length
      syncSelection()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      selectedIndex = (selectedIndex - 1 + filteredRecents.length) % filteredRecents.length
      syncSelection()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const target = filteredRecents[selectedIndex]
      if (target && typeof onOpenPath === 'function') await onOpenPath(target.path)
    }
  })

  clearBtn?.addEventListener('click', () => {
    if (!searchInput) return
    searchInput.value = ''
    selectedIndex = 0
    renderList()
    searchInput.focus()
  })

  function show() {
    overlay.hidden = false
    if (searchInput) searchInput.value = ''
    renderRecents()
    requestAnimationFrame(() => searchInput?.focus())
  }

  function hide() {
    overlay.hidden = true
  }

  return { show, hide }
}
