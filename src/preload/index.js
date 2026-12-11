import { contextBridge, ipcRenderer, webUtils } from 'electron'

// The complete, stable API surface exposed to the renderer.
// Renderer modules (fileTree, editor, git, terminals) code against this contract.
contextBridge.exposeInMainWorld('api', {
  // Exact OS platform ('darwin' | 'win32' | 'linux') — the renderers stamp it on
  // <html data-platform> so CSS can branch (traffic-light padding vs the Windows
  // caption-button overlay) without sniffing navigator.
  platform: process.platform,

  // Resolve a dropped File to its absolute filesystem path. Electron 33 removed
  // the old File.path property; webUtils.getPathForFile is the supported way, and
  // it can only run here in the preload. Returns '' for non-file drags.
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || ''
    } catch {
      return ''
    }
  },

  // App metadata — handler in src/main/index.js. version() resolves the running
  // build's version string (auto-bumped on every pack/dist build).
  app: {
    version: () => ipcRenderer.invoke('app:version')
  },

  // Update notifier — handlers in src/main/index.js + src/main/update-check.js.
  // onAvailable() fires once at launch when a newer GitHub release exists, with
  // { version, url }; open() asks the main process to open that release page in
  // the browser. Notify-only: the unsigned beta can't auto-install (Track B).
  update: {
    onAvailable: (cb) => ipcRenderer.on('update:available', (_e, info) => cb(info)),
    open: (url) => ipcRenderer.send('update:open', url)
  },

  // Windows — handlers in src/main/index.js. open() spawns another independent app
  // window (its own folder, terminals, and session) at the welcome screen;
  // openSettings() opens (or focuses) the shared Settings window.
  window: {
    open: () => ipcRenderer.send('window:open'),
    openSettings: () => ipcRenderer.send('window:openSettings'),
    // Bring THIS window to the foreground — used by the Pulse awaiting notification's
    // click handler to pull you back to the agent that needs you.
    focusSelf: () => ipcRenderer.send('window:focusSelf'),
    // Windows only (no-op elsewhere): recolour the native caption-button strip
    // (titleBarOverlay) when the theme flips, so it doesn't stay light-on-dark.
    setTitleBarOverlay: (theme) => ipcRenderer.send('window:setTitleBarOverlay', theme)
  },

  // Application-menu commands (File / View / Terminal items). The main process
  // forwards the menu click here; the renderer runs the same action as the
  // matching toolbar button or shortcut. `arg` carries an optional payload
  // (e.g. the folder path of an Open Recent entry). See src/main/menu.js.
  menu: {
    onCommand: (cb) => ipcRenderer.on('menu:command', (_e, command, arg) => cb(command, arg))
  },

  workspace: {
    get: () => ipcRenderer.invoke('workspace:get'),
    open: (opts) => ipcRenderer.invoke('workspace:open', opts),
    // Returns this window's root, or null when cancelled/missing/opened separately.
    openPath: (dir, opts) => ipcRenderer.invoke('workspace:openPath', dir, opts),
    // Recently-opened folders, most-recent first: [{ path, name }].
    recents: () => ipcRenderer.invoke('workspace:recents')
  },

  // Filesystem — handlers implemented in src/main/ipc-fs.js
  fs: {
    readDir: (p) => ipcRenderer.invoke('fs:readDir', p),
    readFile: (p) => ipcRenderer.invoke('fs:readFile', p),
    // Lightweight on-disk metadata ({ mtimeMs, size } or null if missing). The
    // editor snapshots mtime on open/save so a Cmd+S can detect that the file
    // changed underneath it (e.g. an agent wrote to it) instead of clobbering.
    stat: (p) => ipcRenderer.invoke('fs:stat', p),
    writeFile: (p, content) => ipcRenderer.invoke('fs:writeFile', p, content),
    createFile: (p) => ipcRenderer.invoke('fs:createFile', p),
    createDir: (p) => ipcRenderer.invoke('fs:createDir', p),
    rename: (oldPath, newPath) => ipcRenderer.invoke('fs:rename', oldPath, newPath),
    move: (srcPath, destDir) => ipcRenderer.invoke('fs:move', srcPath, destDir),
    chooseDestination: (startPath) => ipcRenderer.invoke('fs:chooseDestination', startPath),
    delete: (p) => ipcRenderer.invoke('fs:delete', p),
    // Write the bytes of a dropped, pathless item (e.g. an image dragged from a
    // web page) to a temp file and return its absolute path. See ipc-fs.js.
    saveDrop: (name, type, bytes) => ipcRenderer.invoke('fs:saveDrop', name, type, bytes),
    // Copy a dropped external file/folder (by its real path) into the workspace,
    // under `destDir`. Returns the clash-resolved absolute path created.
    importDrop: (destDir, srcPath) => ipcRenderer.invoke('fs:importDrop', destDir, srcPath),
    // Copy a dropped pathless item (web-page image bytes) into the workspace.
    importBytes: (destDir, name, type, bytes) =>
      ipcRenderer.invoke('fs:importBytes', destDir, name, type, bytes),
    // The workspace watcher fired — something changed on disk outside the app.
    // The renderer responds by refreshing the file tree. See src/main/watcher.js.
    onChanged: (cb) => ipcRenderer.on('fs:changed', () => cb()),
    // Watcher health ('watching' | 'degraded') so the UI can flag a stalled watcher.
    onWatchStatus: (cb) => ipcRenderer.on('fs:watch-status', (_e, status) => cb(status))
  },

  // Git — handlers implemented in src/main/ipc-git.js (uses simple-git over the workspace root)
  git: {
    status: () => ipcRenderer.invoke('git:status'),
    // Returns { original, modified } file contents for a Monaco diff. staged=true diffs index vs HEAD.
    diff: (path, staged = false) => ipcRenderer.invoke('git:diff', path, staged),
    stage: (paths) => ipcRenderer.invoke('git:stage', paths),
    unstage: (paths) => ipcRenderer.invoke('git:unstage', paths),
    discard: (paths) => ipcRenderer.invoke('git:discard', paths),
    commit: (message) => ipcRenderer.invoke('git:commit', message),
    init: () => ipcRenderer.invoke('git:init')
  },

  // Session restore — handlers in src/main/ipc-session.js (per-workspace state + last root)
  session: {
    lastRoot: () => ipcRenderer.invoke('session:lastRoot'),
    load: (root) => ipcRenderer.invoke('session:load', root),
    save: (root, blob) => ipcRenderer.invoke('session:save', root, blob),
    // Synchronous save for the beforeunload path: an async invoke can't be relied
    // on to complete during unload, so this stages the blob for `root` in the main
    // process (drained by the before-quit flush). Returns synchronously.
    saveSync: (root, blob) => ipcRenderer.sendSync('session:saveSync', { root, blob })
  },

  // Text search — handler implemented in src/main/ipc-search.js (walks the workspace root)
  search: {
    find: (query, opts = {}) => ipcRenderer.invoke('search:find', query, opts)
  },

  // Terminals — handlers implemented in src/main/ipc-pty.js
  term: {
    create: (id, cwd, opts = {}) => ipcRenderer.send('term:create', { id, cwd, ...opts }),
    input: (id, data) => ipcRenderer.send('term:input', { id, data }),
    acknowledge: (id, length) => ipcRenderer.send('term:acknowledge', { id, length }),
    resize: (id, cols, rows) => ipcRenderer.send('term:resize', { id, cols, rows }),
    kill: (id) => ipcRenderer.send('term:kill', { id }),
    linkChat: (id) => ipcRenderer.invoke('term:link-chat', { id }),
    unlinkChat: (id) => ipcRenderer.send('term:unlink-chat', { id }),
    pauseTitle: (id, paused) => ipcRenderer.send('term:title-paused', { id, paused }),
    onChatTitle: (cb) => {
      const listener = (_e, payload) => cb(payload)
      ipcRenderer.on('term:chat-title', listener)
      return () => ipcRenderer.removeListener('term:chat-title', listener)
    },
    onAgentActive: (cb) => {
      const listener = (_e, payload) => cb(payload)
      ipcRenderer.on('term:agent-active', listener)
      return () => ipcRenderer.removeListener('term:agent-active', listener)
    },
    onData: (cb) => ipcRenderer.on('term:data', (_e, payload) => cb(payload)),
    onExit: (cb) => ipcRenderer.on('term:exit', (_e, payload) => cb(payload)),
    onReady: (cb) => ipcRenderer.on('term:ready', (_e, payload) => cb(payload)),
    // Cwd is explicit shell-integration metadata used only for session placement.
    // Terminal input and executed command text are never captured or exposed.
    onCwd: (cb) => ipcRenderer.on('term:cwd', (_e, payload) => cb(payload)),
    // Fixed process identities only; no command arguments or terminal text.
    onContext: (cb) => {
      const listener = (_e, payload) => cb(payload)
      ipcRenderer.on('term:context', listener)
      return () => ipcRenderer.removeListener('term:context', listener)
    }
  },

  // OS shell — handlers in src/main/ipc-shell.js (Reveal in Finder / open path)
  shell: {
    openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
    resolveTerminalPath: (text, cwd) =>
      ipcRenderer.invoke('shell:resolveTerminalPath', { text, cwd }),
    showItemInFolder: (p) => ipcRenderer.invoke('shell:showItemInFolder', p),
    openPath: (p) => ipcRenderer.invoke('shell:openPath', p)
  },

  // System clipboard — handler in src/main/ipc-shell.js (Copy Path items).
  clipboard: {
    writeText: (text) => ipcRenderer.invoke('clipboard:writeText', text)
  },

  // Local model provisioning — the one-click "run the Local LLM" flow, handlers in
  // src/main/ipc-model.js. status() says whether the built-in model is already on
  // disk; provision() starts a local runtime and downloads the model, streaming
  // progress via onProgress(); cancel() aborts an in-flight download.
  model: {
    status: () => ipcRenderer.invoke('model:status'),
    provision: (opts) => ipcRenderer.invoke('model:provision', opts),
    cancel: () => ipcRenderer.invoke('model:cancel'),
    onProgress: (cb) => ipcRenderer.on('model:progress', (_e, p) => cb(p))
  },

  // Settings — central user preferences, handlers in src/main/ipc-settings.js.
  // schema() returns the grouped registry that drives the Settings UI; getAll()
  // returns current values with secrets redacted (plus a secretsSet map); set()
  // writes one key; reset() resets one key (or all when called with no key).
  // onChanged() fires (in every window) whenever any setting changes, carrying the
  // redacted snapshot so the workbench can re-theme / re-font itself live.
  settings: {
    schema: () => ipcRenderer.invoke('settings:schema'),
    getAll: () => ipcRenderer.invoke('settings:getAll'),
    set: (key, value) => ipcRenderer.invoke('settings:set', key, value),
    reset: (key) => ipcRenderer.invoke('settings:reset', key),
    onChanged: (cb) => ipcRenderer.on('settings:changed', (_e, payload) => cb(payload))
  },

  // Command palette sources — handlers in src/main/ipc-commands.js. All scoped to
  // the window's open folder: list() returns { favorites, project, history };
  // favorite() pins a command to the open project; unfavorite() removes one;
  // onChanged() fires in every window when favorites change.
  commands: {
    list: () => ipcRenderer.invoke('commands:list'),
    suggest: () => ipcRenderer.invoke('commands:suggest'),
    favorite: (cmd, label) => ipcRenderer.invoke('commands:favorite', { cmd, label }),
    unfavorite: (id) => ipcRenderer.invoke('commands:unfavorite', id),
    onChanged: (cb) => ipcRenderer.on('commands:changed', () => cb())
  }
})
