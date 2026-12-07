import { ipcMain, app, dialog, BrowserWindow } from 'electron'
import os from 'os'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import pty from 'node-pty'
import { confine } from './paths.js'
import { extractCwds, validateTerminalCwd } from './terminal-metadata.js'
import { contextForTerminal, readProcessSnapshot } from './terminal-process.js'
import { classifyProcessName, processContext } from '../shared/terminal-process.js'
import { getRaw } from './settings.js'
import { createChatTitles, transcriptRoots } from './chat-title-service.js'
import { validateTranscript } from './chat-transcript.js'
import { createTerminalFlowControl } from './terminal-flow-control.js'

// Private, per-app directory for the generated shell rc/init files. We write them
// under userData (not the world-readable os.tmpdir()) with 0o700 so another local
// user can't read or pre-create our init files, and we use randomUUID filenames
// so the paths aren't predictable/guessable.
let rcCleaned = false
function rcDir() {
  const dir = path.join(app.getPath('userData'), 'pty-rc')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // One-time purge of rc/init files left by previous app runs. The memo map that
  // tracks "already generated this run" (promptSetupByShell) is process-scoped and
  // empty at startup, so nothing in THIS process needs the old files yet — this
  // runs before the first rc file is written. Without it pty-rc grows by a file/dir
  // per launch forever.
  if (!rcCleaned) {
    rcCleaned = true
    try {
      for (const name of fs.readdirSync(dir)) {
        try {
          fs.rmSync(path.join(dir, name), { recursive: true, force: true })
        } catch {
          // ignore an entry we can't remove
        }
      }
    } catch {
      // ignore — dir just created / unreadable
    }
  }
  return dir
}

// The user's real login shell. process.env.SHELL is the right answer when present,
// but a packaged app launched from Finder/Dock/`open` inherits the bare launchd
// env where SHELL is UNSET — and falling straight back to /bin/zsh forced a
// bash user into zsh (wrong prompt) AND skipped their bash profile, so PATH
// additions like ~/.local/bin (where `claude` lives) vanished. os.userInfo()
// reads the shell from the system password DB (getpwuid), so it recovers the true
// login shell even with no SHELL var; /bin/zsh stays only as a last resort.
function loginShell() {
  if (process.env.SHELL) return process.env.SHELL
  try {
    const s = os.userInfo().shell
    if (s && s !== '/dev/null') return s
  } catch {
    // No passwd entry (rare/sandboxed) — fall through to the OS default.
  }
  return '/bin/zsh'
}

// Named shells → the first install path that actually exists, so the friendly
// "Bash"/"Zsh" Settings choices map to a real binary wherever it lives (system,
// Homebrew, …) without the user typing a path.
const SHELL_PATHS = {
  bash: ['/bin/bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash', '/usr/bin/bash'],
  zsh: ['/bin/zsh', '/opt/homebrew/bin/zsh', '/usr/local/bin/zsh', '/usr/bin/zsh']
}
function firstExisting(paths) {
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return p
    } catch {
      // unreadable path — keep looking
    }
  }
  return null
}

// The shell binary a new pane should launch, honoring the `terminal.shell`
// setting and ALWAYS degrading to the auto-detected login shell when a choice is
// unusable (a Custom path that doesn't exist, a named shell that isn't installed)
// — a bad setting must never leave the user unable to open a terminal.
function resolveShell() {
  if (os.platform() === 'win32') return resolveWinShell()
  const choice = getRaw('terminal.shell') || 'auto'
  if (choice === 'custom') {
    const p = (getRaw('terminal.shellPath') || '').trim()
    return p && firstExisting([p]) ? p : loginShell()
  }
  if (SHELL_PATHS[choice]) return firstExisting(SHELL_PATHS[choice]) || loginShell()
  return loginShell() // 'auto' (default) or anything unrecognized
}

// Windows twin of resolveShell(): PowerShell is the safe default (always present),
// with pwsh 7 / cmd / a custom path as opt-ins (settings-schema.js swaps the enum
// options per platform). Same degradation rule: a bad choice falls back to
// powershell.exe rather than a pane that can't open.
function resolveWinShell() {
  const choice = getRaw('terminal.shell') || 'auto'
  if (choice === 'custom') {
    const p = (getRaw('terminal.shellPath') || '').trim()
    return p && firstExisting([p]) ? p : 'powershell.exe'
  }
  if (choice === 'pwsh') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    return firstExisting([path.join(pf, 'PowerShell', '7', 'pwsh.exe')]) || 'powershell.exe'
  }
  if (choice === 'cmd') return process.env.ComSpec || 'cmd.exe'
  return 'powershell.exe' // 'auto', 'powershell', or anything unrecognized
}

// Does the user customize their own shell prompt? If so we leave it alone.
// We scan the rc files a login shell sources for an explicit prompt assignment
// or a known prompt framework (starship, oh-my-zsh, powerlevel10k, pure…).
function userHasCustomPrompt(shellPath) {
  const home = os.homedir()
  const isZsh = /zsh/.test(shellPath)
  const files = isZsh
    ? ['.zshrc', '.zprofile', '.zshenv', '.zlogin']
    : ['.bashrc', '.bash_profile', '.profile']
  const promptRe =
    /^\s*(export\s+)?(PS1|PROMPT|RPROMPT|PROMPT_COMMAND|precmd)\s*[+=(]|starship|oh-my-zsh|powerlevel10k|p10k|prompt_|pure/im
  for (const f of files) {
    try {
      const txt = fs.readFileSync(path.join(home, f), 'utf8')
      // Ignore commented-out lines when checking, by stripping leading-# lines.
      if (promptRe.test(txt.replace(/^\s*#.*$/gm, ''))) return true
    } catch {
      // File doesn't exist — keep looking.
    }
  }
  return false
}

// Shell-quote a path for safe interpolation into the generated rc files.
function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

// Shell integration reports only cwd at each prompt (OSC 5152) so restored panes
// reopen in place. It deliberately has no preexec/history hook and never observes
// or serializes command text, arguments, passwords, or foreground-program input.
const ZSH_INTEGRATION =
  "_concourse_cwd() { printf '\\033]5152;%s\\007' \"$(printf '%s' \"$PWD\" | base64 | tr -d '\\n')\" }\n" +
  'autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook precmd _concourse_cwd 2>/dev/null || precmd_functions=(_concourse_cwd $precmd_functions)\n'
// PowerShell wraps the prompt function only to report cwd. The previous prompt
// function is preserved and called through, so a custom prompt (starship, oh-my-posh, a
// $PROFILE prompt) survives; the calm friendly prompt only ever replaces
// PowerShell's stock "PS C:\path>" (recognised by its $nestedPromptLevel body).
// try/catch around metadata: a marker failure must never break the prompt. The
// file gets a UTF-8 BOM so Windows PowerShell 5.1 reads the ❯ correctly.
function psInit(friendly) {
  return (
    '﻿' + // UTF-8 BOM — see comment above
    '$global:__ConcoursePrev = $function:prompt\n' +
    `$global:__ConcourseFriendly = ${friendly ? '$true' : '$false'} -and ` +
    "($global:__ConcoursePrev.ToString() -match 'nestedPromptLevel')\n" +
    'function global:prompt {\n' +
    '  try {\n' +
    '    $cwd64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path))\n' +
    '    [Console]::Write("$([char]27)]5152;$cwd64$([char]7)")\n' +
    '  } catch {}\n' +
    '  if ($global:__ConcourseFriendly) { "$(Split-Path -Leaf -Path (Get-Location)) ❯ " }\n' +
    '  elseif ($global:__ConcoursePrev) { & $global:__ConcoursePrev }\n' +
    '  else { "PS $($executionContext.SessionState.Path.CurrentLocation)> " }\n' +
    '}\n'
  )
}

// Bash prompt hook reports cwd only; it never reads shell history.
const BASH_INTEGRATION =
  '_concourse_cwd() {\n' +
  "  printf '\\033]5152;%s\\007' \"$(printf '%s' \"$PWD\" | base64 | tr -d '\\n')\"\n" +
  '}\n' +
  'PROMPT_COMMAND="_concourse_cwd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"\n'

// Seed the shell's own init files with cwd metadata and — when `friendly` is true
// (the opt-in terminal.friendlyPrompt
// setting) — the calm `folder ❯` prompt.
//
// We used to inject ` PS1=… PROMPT=… && clear\r` as shell input once the PTY
// looked idle. That raced the shell's own startup output: when several panes
// restore at once the shells stutter, the idle heuristic fires mid-startup, and
// the bytes interleave — the setup line tears apart (`%1~`→`clear1~`, `clear`
// never runs). Seeding an init file sets things up before the first prompt is
// ever drawn, so there is nothing to race.
//
// `friendly` is false when the user runs their own prompt (or asked for the raw
// prompt): we then forward/source their real rc untouched and only add cwd metadata.
//
// Returns spawn overrides ({ args?, env? }) to merge in, or null to fall back to
// a plain login shell if anything goes wrong.
//
// The rc/init files are generated ONCE per (shell, friendly) pair and reused for
// every PTY: their contents don't depend on the cwd, so writing them on each
// spawn was pure waste (and a write race when 10 panes restore at once). We
// memoize the in-flight promise so concurrent callers share a single write.
async function shellInitSetup(shellPath, friendly) {
  try {
    const home = os.homedir()
    const dir = rcDir()

    // PowerShell (Windows PowerShell or pwsh): dot-source a generated init file.
    // Profiles still load first (no -NoProfile), so the user's PATH/aliases/prompt
    // are in place before psInit wraps the prompt. -ExecutionPolicy Bypass is
    // required: the default Restricted policy refuses to dot-source ANY .ps1.
    if (/powershell|pwsh/i.test(shellPath)) {
      const ps1 = path.join(dir, `ps-${crypto.randomUUID()}.ps1`)
      await fs.promises.writeFile(ps1, psInit(friendly), { mode: 0o600 })
      return {
        args: [
          '-NoLogo',
          '-NoExit',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `. '${ps1.replace(/'/g, "''")}'`
        ]
      }
    }
    // cmd.exe has no prompt-hook mechanism — plain shell, no cwd metadata (same trade
    // as fish/nushell below).
    if (/cmd(\.exe)?$/i.test(shellPath)) return null

    if (/zsh/.test(shellPath)) {
      // zsh reads its rc files from $ZDOTDIR (default $HOME). Point it at a
      // private per-shell dir, forward each real rc file, add the cwd hook
      // and (optionally) set PROMPT after the user's .zshrc, then restore ZDOTDIR
      // so .zlogin and any child shells use the real one. randomUUID keeps the
      // path unpredictable.
      const zdir = path.join(dir, `zsh-${crypto.randomUUID()}`)
      await fs.promises.mkdir(zdir, { recursive: true, mode: 0o700 })
      const realZ = process.env.ZDOTDIR || home
      const fwd = (f) =>
        `[ -f ${shq(path.join(realZ, f))} ] && source ${shq(path.join(realZ, f))}\n`
      await fs.promises.writeFile(path.join(zdir, '.zshenv'), fwd('.zshenv'), { mode: 0o600 })
      await fs.promises.writeFile(path.join(zdir, '.zprofile'), fwd('.zprofile'), { mode: 0o600 })
      await fs.promises.writeFile(
        path.join(zdir, '.zshrc'),
        fwd('.zshrc') +
          (friendly ? "PROMPT='%1~ ❯ '\n" : '') +
          ZSH_INTEGRATION +
          `export ZDOTDIR=${shq(realZ)}\n`,
        { mode: 0o600 }
      )
      return { env: { ZDOTDIR: zdir } }
    }

    // Beyond here we generate a BASH rcfile. A custom/unknown shell (fish, nushell,
    // …) has its own rc and prompt syntax that a bash --rcfile would corrupt, so
    // bail to a plain login shell (caller keeps `-l`): no friendly prompt and no
    // cwd hook for those, which is the expected trade for "bring your own shell".
    if (!/bash/.test(shellPath)) return null

    // bash: a login shell ignores --rcfile, so spawn interactive non-login and
    // replicate login by sourcing /etc/profile + the user's profile + .bashrc,
    // then add cwd metadata and (optionally) set PS1 last. With --rcfile, bash sources
    // ONLY this file.
    const rc = path.join(dir, `bash-${crypto.randomUUID()}.bashrc`)
    await fs.promises.writeFile(
      rc,
      '[ -f /etc/profile ] && source /etc/profile\n' +
        `if [ -f ${shq(path.join(home, '.bash_profile'))} ]; then source ${shq(path.join(home, '.bash_profile'))};\n` +
        `elif [ -f ${shq(path.join(home, '.bash_login'))} ]; then source ${shq(path.join(home, '.bash_login'))};\n` +
        `elif [ -f ${shq(path.join(home, '.profile'))} ]; then source ${shq(path.join(home, '.profile'))}; fi\n` +
        `[ -f ${shq(path.join(home, '.bashrc'))} ] && source ${shq(path.join(home, '.bashrc'))}\n` +
        (friendly ? "PS1='\\W ❯ '\n" : '') +
        BASH_INTEGRATION,
      { mode: 0o600 }
    )
    return { args: ['--rcfile', rc, '-i'] }
  } catch {
    return null
  }
}

// Memoize the init setup per (shell, friendly) so the rc files are written ONCE
// (the first spawn) and every later PTY — including 10 that fire near-instantly —
// reuses the same generated files instead of racing to rewrite them.
const initSetupByKey = new Map() // "<shell>|<friendly>" -> Promise<{args?,env?}|null>
function getShellInitSetup(shellPath, friendly) {
  const key = `${shellPath}|${friendly}`
  let p = initSetupByKey.get(key)
  if (!p) {
    p = shellInitSetup(shellPath, friendly)
    initSetupByKey.set(key, p)
  }
  return p
}

export function registerPty(ctx) {
  // Live PTY sessions. The renderer numbers its terminals (term-1, term-2, …) and
  // restarts that counter in every window, so the ids collide across windows. We
  // key each session by the calling window's webContents id + the renderer id, and
  // remember which window owns it, so input/resize/kill hit the right shell, output
  // is routed back to exactly the window that created it, and a closing window only
  // tears down its own shells.
  const terminals = new Map() // "<wcId>:<id>" -> { term, wcId }
  const starting = new Map()
  const validSize = (cols, rows) =>
    Number.isInteger(cols) &&
    cols >= 2 &&
    cols <= 1000 &&
    Number.isInteger(rows) &&
    rows >= 1 &&
    rows <= 1000
  const chatTitles = createChatTitles()
  const tkey = (wcId, id) => `${wcId}:${id}`
  let contextTimer = null
  let contextPolling = false

  function sendContext(entry, context) {
    if (entry.wc.isDestroyed()) return
    const signature = JSON.stringify(context)
    if (signature === entry.lastContext) return
    entry.lastContext = signature
    entry.wc.send('term:context', { id: entry.id, ...context })
  }

  async function pollContext() {
    if (contextPolling || !terminals.size) return
    contextPolling = true
    const entries = [...terminals.values()]
    try {
      const rows = await readProcessSnapshot(entries)
      void chatTitles.poll([...terminals.values()], rows).catch(() => {})
      for (const entry of entries) {
        // Exit/kill/recreation may have happened while ps was running.
        if (terminals.get(tkey(entry.wcId, entry.id)) !== entry) continue
        sendContext(entry, rows ? contextForTerminal(rows, entry.term.pid) : processContext(null))
      }
    } finally {
      contextPolling = false
    }
  }

  function stopContextPollIfEmpty() {
    if (terminals.size || !contextTimer) return
    clearInterval(contextTimer)
    contextTimer = null
  }

  // Whether the user runs their own prompt is a property of their rc files, not
  // of any one terminal — compute it ONCE at startup instead of re-scanning the
  // rc files on every spawn (10 rapid terminals = 10 redundant disk scans).
  // Windows: no pre-scan needed — psInit preserves a custom prompt at runtime
  // (it wraps the previous prompt function and only replaces the stock one).
  const isWinHost = os.platform() === 'win32'
  const hostShell = resolveShell()
  const hasCustomPrompt = isWinHost ? false : userHasCustomPrompt(hostShell)

  ipcMain.on('term:create', async (_e, { id, cwd, titlePaused, cols, rows }) => {
    const wc = _e.sender
    const wcId = wc.id
    const key = tkey(wcId, id)
    if (terminals.has(key) || starting.has(key)) return
    const size = validSize(cols, rows) ? { cols, rows } : { cols: 80, rows: 24 }
    starting.set(key, size)
    const isWin = os.platform() === 'win32'
    const shellPath = resolveShell()
    // Login shell (-l) so it sources the user's profile (/etc/profile, ~/.bash_profile,
    // ~/.zprofile…) — gives the normal prompt (PS1), aliases, and PATH like Terminal/Cursor.
    let args = isWin ? [] : ['-l']
    const env = {
      ...process.env,
      // Silence macOS's "default shell is now zsh" deprecation nag in bash.
      BASH_SILENCE_DEPRECATION_WARNING: '1',
      // Pin the color environment so terminals render identically whether the
      // app was launched from a terminal (dev) or from Finder/Dock (packaged).
      // When launched from Finder the process inherits the bare launchd env,
      // which lacks COLORTERM — without this, CLIs like Claude Code detect no
      // truecolor support and fall back to a dimmer palette.
      TERM: 'xterm-256color',
      TERM_PROGRAM: 'Concourse',
      TERM_PROGRAM_VERSION: app.getVersion(),
      COLORTERM: 'truecolor'
    }

    // Scrub npm's script-lifecycle vars. When Concourse is launched via
    // `npm run …` (dev) the Electron process inherits INIT_CWD + the npm_*
    // family, and our `{ ...process.env }` copy leaks them into every spawned
    // shell. A real login shell (Terminal.app) has none of these. Worst
    // offender: INIT_CWD — tools that trust it as the working dir (e.g. the
    // Shopify CLI: `cwd() = INIT_CWD || process.cwd()`) then run against the
    // concourse repo instead of the user's cwd, e.g. `shopify theme dev`
    // wrongly reporting "doesn't seem like you're running this command in a
    // theme directory". Delete them so each shell starts pristine.
    for (const key of Object.keys(env)) {
      if (key === 'INIT_CWD' || key.startsWith('npm_')) delete env[key]
    }

    // Seed the shell's init files (see shellInitSetup): installs cwd-only metadata.
    // The prompt
    // is left EXACTLY as this machine has it by default — a terminal that looks
    // familiar out of the gate. The calm `folder ❯` prompt is opt-in
    // (terminal.friendlyPrompt) and even then only ever replaces a STOCK prompt
    // (a custom PS1/framework is never touched — on PowerShell the generated
    // init decides this at runtime). Seeding init files rather than injecting
    // live input means none of this races the shell's startup output.
    {
      const friendly = getRaw('terminal.friendlyPrompt') === true && !hasCustomPrompt
      // Await the once-per-(shell,friendly) rc generation so even the first spawn
      // — and any burst of spawns sharing the same in-flight promise — gets the
      // setup; the rc files are written ONCE, not per spawn.
      const setup = await getShellInitSetup(shellPath, friendly)
      if (setup) {
        if (setup.args) args = setup.args
        if (setup.env) Object.assign(env, setup.env)
      }
    }
    if (wc.isDestroyed() || starting.get(key) !== size) {
      if (starting.get(key) === size) starting.delete(key)
      return
    }

    // Confine the requested cwd to the workspace root so a malicious/buggy
    // renderer can't spawn a shell in an arbitrary directory outside the open
    // folder. The cwd must also be an existing directory; on any failure we fall
    // back to the workspace root, then home, rather than spawning somewhere
    // unexpected.
    const root = ctx.getRoot(wc)
    let safeCwd = root || os.homedir()
    if (cwd) {
      try {
        const confined = confine(root, cwd)
        if (fs.statSync(confined).isDirectory()) safeCwd = confined
      } catch {
        // Escaping, non-existent, or non-directory cwd — keep the safe default.
      }
    }

    let term
    try {
      term = pty.spawn(shellPath, args, {
        // 256-color terminfo. (The old 'xterm-color' is only 8-color.) xterm.js on
        // the renderer side handles 256-color + truecolor fine.
        name: 'xterm-256color',
        cols: size.cols,
        rows: size.rows,
        cwd: safeCwd,
        env
      })
    } catch {
      starting.delete(key)
      wc.send('term:data', {
        id,
        data: '\r\nUnable to start the terminal shell. Check Terminal settings.\r\n'
      })
      wc.send('term:exit', { id, exitCode: 1 })
      return
    }
    starting.delete(key)

    const entry = {
      term,
      wcId,
      wc,
      id,
      cwd: safeCwd,
      lastContext: null,
      titlePaused: titlePaused === true,
      flow: createTerminalFlowControl(term)
    }

    // Route output back to the window that created this shell. Guard against a
    // destroyed WebContents (the window closed while the PTY was still draining).
    // En route, pull out cwd metadata. The sequence is invisible to xterm and is
    // forwarded unchanged; parsing is best-effort and never blocks output.
    let capBuf = ''
    let lastCwd = ''
    let pendingCwd = ''
    let cwdTimer = null
    let checkingCwd = false
    const queueCwdCheck = () => {
      if (cwdTimer || checkingCwd || !pendingCwd) return
      // Coalesce prompt bursts and validate asynchronously. Terminal output must
      // never block on a slow filesystem or spawn an unbounded queue of stats.
      cwdTimer = setTimeout(async () => {
        cwdTimer = null
        checkingCwd = true
        const candidate = pendingCwd
        pendingCwd = ''
        const cwd = await validateTerminalCwd(root, candidate)
        if (!pendingCwd && terminals.get(tkey(wcId, id)) === entry && cwd && cwd !== lastCwd) {
          lastCwd = cwd
          entry.cwd = cwd
          if (!wc.isDestroyed()) wc.send('term:cwd', { id, cwd })
        }
        checkingCwd = false
        queueCwdCheck()
      }, 100)
      cwdTimer.unref?.()
    }
    entry.stopMetadata = () => {
      clearTimeout(cwdTimer)
      cwdTimer = null
      pendingCwd = ''
      capBuf = ''
    }
    term.onData((data) => {
      if (!wc.isDestroyed()) {
        entry.flow.sent(data.length)
        wc.send('term:data', { id, data })
      }
      try {
        const { cwds, rest } = extractCwds(capBuf + data)
        capBuf = rest
        // Latest cwd wins; forward only changes so a busy pane doesn't spam IPC.
        const cwd = cwds.length ? cwds[cwds.length - 1] : ''
        if (cwd && cwd !== lastCwd) {
          pendingCwd = cwd
          queueCwdCheck()
        }
      } catch {
        capBuf = '' // never let capture parsing disturb the terminal
      }
    })
    term.onExit((e) => {
      chatTitles.close(entry)
      entry.stopMetadata()
      // Forward the exit code so the renderer can tell a clean finish (0) from a
      // failure (non-zero) — Pulse maps that to its done/error state.
      if (!wc.isDestroyed()) wc.send('term:exit', { id, exitCode: e?.exitCode ?? 0 })
      if (terminals.get(tkey(wcId, id)) === entry) terminals.delete(tkey(wcId, id))
      stopContextPollIfEmpty()
    })

    terminals.set(tkey(wcId, id), entry)
    wc.send('term:ready', { id })
    const shellKey = classifyProcessName(shellPath)
    sendContext(entry, processContext(shellKey))
    // One batched, bounded name-only query per app, regardless of pane count.
    // Foreground presence identifies a program; it does not mean an agent is busy
    // or awaiting input. The renderer owns that separate activity indication.
    if (!contextTimer) {
      contextTimer = setInterval(() => void pollContext(), 1500)
      contextTimer.unref?.()
    }
    void pollContext()
  })

  ipcMain.on('term:input', (_e, { id, data }) => {
    const entry = terminals.get(tkey(_e.sender.id, id))
    if (entry && typeof data === 'string') entry.term.write(data)
  })

  ipcMain.on('term:acknowledge', (event, { id, length }) => {
    terminals.get(tkey(event.sender.id, id))?.flow.acknowledge(length)
  })

  ipcMain.handle('term:link-chat', async (event, { id }) => {
    const entry = terminals.get(tkey(event.sender.id, id))
    if (!entry) return 'unavailable'
    if (getRaw('terminal.autoTitles') !== true) return 'disabled'
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: 'Link this tab to its Codex or Claude chat transcript',
      defaultPath: transcriptRoots()[0].path,
      properties: ['openFile', 'showHiddenFiles'],
      filters: [{ name: 'Chat transcript', extensions: ['jsonl'] }]
    })
    if (result.canceled) return 'canceled'
    if (terminals.get(tkey(event.sender.id, id)) !== entry) return 'unavailable'
    const binding = await validateTranscript(result.filePaths[0], transcriptRoots())
    if (!binding) return 'unsupported'
    if (terminals.get(tkey(event.sender.id, id)) !== entry) return 'unavailable'
    chatTitles.pause(entry, false)
    chatTitles.bind(entry, binding, true)
    void pollContext()
    return 'linked'
  })

  ipcMain.on('term:title-paused', (event, { id, paused }) => {
    const entry = terminals.get(tkey(event.sender.id, id))
    if (entry) chatTitles.pause(entry, paused === true)
  })

  ipcMain.on('term:unlink-chat', (event, { id }) => {
    const entry = terminals.get(tkey(event.sender.id, id))
    if (entry) {
      chatTitles.clear(entry)
      chatTitles.pause(entry, true)
    }
  })

  ipcMain.on('term:resize', (_e, { id, cols, rows }) => {
    if (!validSize(cols, rows)) return
    const key = tkey(_e.sender.id, id)
    const size = starting.get(key)
    if (size) Object.assign(size, { cols, rows })
    const entry = terminals.get(key)
    if (entry) {
      try {
        entry.term.resize(cols, rows)
      } catch {}
    }
  })

  ipcMain.on('term:kill', (_e, { id }) => {
    const key = tkey(_e.sender.id, id)
    starting.delete(key)
    const entry = terminals.get(key)
    if (entry) {
      entry.stopMetadata()
      chatTitles.close(entry)
      entry.term.kill()
    }
    terminals.delete(key)
    stopContextPollIfEmpty()
  })

  // Kill every PTY owned by a window (called when that window closes), leaving
  // other windows' shells untouched.
  return (wcId) => {
    for (const key of starting.keys()) {
      if (key.startsWith(`${wcId}:`)) starting.delete(key)
    }
    for (const [key, entry] of terminals) {
      if (entry.wcId !== wcId) continue
      entry.stopMetadata()
      chatTitles.close(entry)
      entry.term.kill()
      terminals.delete(key)
    }
    stopContextPollIfEmpty()
  }
}
