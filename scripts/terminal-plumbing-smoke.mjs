import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import electron from 'electron'

const repo = path.resolve(import.meta.dirname, '..')
const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'concourse-plumbing-')))
const profileBase = path.join(fixture, 'profile')
const profile = profileBase + '-dev'
const workspace = path.join(fixture, 'workspace')
for (const dir of [profileBase, profile, workspace, path.join(fixture, 'logs')]) fs.mkdirSync(dir)
fs.mkdirSync(path.join(workspace, 'src'))
fs.writeFileSync(path.join(workspace, 'src', 'example.js'), 'const one = 1\nconst two = 2\n')
const fixtureShell = path.join(fixture, 'fixture-shell')
fs.writeFileSync(
  fixtureShell,
  '#!/bin/sh\nprintf "BOOT_SIZE %s\\r\\n" "$(stty size)"\nexec /bin/bash --noprofile --norc -i\n',
  { mode: 0o700 }
)
fs.writeFileSync(
  path.join(profile, 'settings.json'),
  JSON.stringify({
    version: 1,
    values: {
      'appearance.startup': 'last-project',
      'general.confirmQuit': false,
      'terminal.confirmClose': false,
      'pulse.provider': 'off',
      'pulse.localAutostart': false,
      'terminal.shell': 'custom',
      'terminal.shellPath': fixtureShell,
      'notifications.enabled': false,
      'terminal.autoTitles': false
    }
  })
)
fs.writeFileSync(
  path.join(profile, 'session-meta.json'),
  JSON.stringify({ version: 1, lastRoot: workspace })
)

async function run(config) {
  const { app, BrowserWindow, shell, clipboard } = await import('electron')
  const fs = await import('node:fs')
  const { pathToFileURL } = await import('node:url')
  const assert = (await import('node:assert/strict')).default
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  BrowserWindow.prototype.show = function () {}
  BrowserWindow.prototype.focus = function () {}
  app.focus = () => {}
  app.on('ready', () => app.dock?.hide())
  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (details) => {
      if (details.level === 'error') console.error('Renderer:', details.message)
    })
    contents.on('preload-error', (_event, _file, error) => console.error(error))
  })
  app.setPath('userData', config.profileBase)
  app.setPath('sessionData', config.profile)
  app.setAppLogsPath(config.logs)
  const opened = []
  const copied = []
  shell.openExternal = async (url) => {
    opened.push(url)
  }
  clipboard.writeText = (text) => {
    copied.push(text)
  }
  await import(pathToFileURL(config.repo + '/out/main/index.js').href)
  let win
  for (let i = 0; i < 200; i++) {
    win = BrowserWindow.getAllWindows()[0]
    if (win && !win.webContents.isLoading()) break
    await sleep(50)
  }
  assert.ok(win)
  assert.equal(win.isVisible(), false)
  const wc = win.webContents
  wc.setBackgroundThrottling(false)
  wc.debugger.attach('1.3')
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  const evaluate = async (code) => {
    try {
      return await wc.executeJavaScript(code, true)
    } catch (error) {
      throw new Error(code + '\n' + error.message)
    }
  }
  const until = async (code) => {
    for (let i = 0; i < 200; i++) {
      if (await evaluate(code)) return
      await sleep(25)
    }
    throw new Error('Timed out: ' + code)
  }
  const s = `document.querySelector('.term-cell.active .cell-body').__session`
  await until(
    `document.querySelector('.term-cell.active .cell-body')?.__session?.term.options.disableStdin === false`
  )
  await sleep(250)
  const checks = []
  const check = async (name, fn) => {
    await fn()
    checks.push(name)
    console.log('PASS ' + name)
  }
  const write = async (text) => {
    await evaluate(
      `new Promise(resolve => { const t=${s}.term; t.reset(); t.write(${JSON.stringify(text)}, () => {
        const rendered=t.onRender(()=>{rendered.dispose();resolve()});t.refresh(0,t.rows-1)
      }) })`
    )
  }
  const point = (x, y) =>
    evaluate(
      `(() => { const t=${s}.term, r=t.element.querySelector('.xterm-screen').getBoundingClientRect(); return {x:r.left+(${x}+0.5)*r.width/t.cols, y:r.top+(${y}+0.5)*r.height/t.rows} })()`
    )
  const mouse = (type, p, extra = {}) =>
    wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...p, ...extra })
  const click = async (x, y, modifiers = 4, button = 'left') => {
    const p = await point(x, y)
    await mouse('mouseMoved', await point(0, 3), { modifiers })
    await mouse('mouseMoved', p, { modifiers })
    await until(`${s}.term.element.title.length > 0`)
    await mouse('mousePressed', p, { button, clickCount: 1, modifiers })
    await mouse('mouseReleased', p, { button, clickCount: 1, modifiers })
    await sleep(100)
  }
  await check('sandboxed preload and initial PTY dimensions', async () => {
    assert.equal(wc.getLastWebPreferences().sandbox, true)
    const boot = await evaluate(
      `(() => { const t=${s}.term,b=t.buffer.active;return {cols:t.cols,rows:t.rows,lines:Array.from({length:b.length},(_,i)=>b.getLine(i).translateToString(true)).join(String.fromCharCode(10))} })()`
    )
    assert.ok(boot.lines.includes('BOOT_SIZE ' + boot.rows + ' ' + boot.cols), boot.lines)
    assert.equal(await evaluate('typeof window.require'), 'undefined')
  })
  await check('plain links open only on Command-click by default', async () => {
    await write('https://example.com/plain')
    await click(5, 0, 0)
    assert.equal(opened.length, 0)
    await click(5, 0)
    assert.equal(opened.at(-1), 'https://example.com/plain')
  })
  await check('OSC 8 labels open through the same browser IPC', async () => {
    await write('\x1b]8;;https://example.com/labeled\x07Open documentation\x1b]8;;\x07')
    await click(3, 0)
    assert.equal(opened.at(-1), 'https://example.com/labeled')
  })
  await check('wrapped URLs preserve the complete target', async () => {
    const cols = await evaluate(`${s}.term.cols`)
    const url = 'https://example.com/' + 'a'.repeat(cols + 12)
    await write(url)
    await click(3, 1)
    assert.equal(opened.at(-1), url)
  })
  await check('alternate screen mouse tracking still permits link activation', async () => {
    await write('\x1b[?1049h\x1b[?1000h\x1b[?1006hhttps://example.com/alternate')
    await click(4, 0)
    assert.equal(opened.at(-1), 'https://example.com/alternate')
  })
  await check('unsafe OSC 8 schemes cannot launch applications', async () => {
    const count = opened.length
    await write('\x1b]8;;vscode://file/etc/passwd\x07Unsafe link\x1b]8;;\x07')
    await click(3, 0)
    assert.equal(opened.length, count)
    await evaluate(`document.querySelectorAll('.toast-close').forEach(e=>e.click())`)
  })
  await check('right-click copies the underlying labeled link', async () => {
    await write('\x1b]8;;https://example.com/copy\x07Copy this\x1b]8;;\x07')
    await click(3, 0, 0, 'right')
    await until(`document.querySelector('.terminal-link-menu') !== null`)
    await evaluate(`document.querySelectorAll('.terminal-link-menu button')[1].click()`)
    assert.equal(copied.at(-1), 'https://example.com/copy')
  })
  await check('file references open in the editor', async () => {
    await write('src/example.js:2:3')
    await click(5, 0)
    await until(
      `Array.from(document.querySelectorAll('.etab')).some(t=>t.title.endsWith('/src/example.js'))`
    )
  })
  await check('single-click preference opens localhost URLs', async () => {
    await evaluate(`window.api.settings.set('terminal.linkActivation','click')`)
    await sleep(80)
    await write('http://localhost:3000/test')
    await click(4, 0, 0)
    assert.equal(opened.at(-1), 'http://localhost:3000/test')
  })
  await check('macOS Control keys reach the terminal without app shortcuts', async () => {
    await evaluate(
      `window.__keys=[]; ${s}.term.onData(data=>window.__keys.push(data)); ${s}.term.focus()`
    )
    for (const key of ['u', 'p', 'i', 'w', 'b', 'r']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key,
        code: 'Key' + key.toUpperCase(),
        windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
        modifiers: 2
      })
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code: 'Key' + key.toUpperCase(),
        modifiers: 2
      })
    }
    const input = (await evaluate('window.__keys')).join('')
    for (const ch of ['\x15', '\x10', '\t', '\x17', '\x02', '\x12'])
      assert.ok(input.includes(ch), JSON.stringify(input))
  })
  await check('selection does not accidentally open a browser', async () => {
    await write('https://example.com/selection')
    const count = opened.length
    await evaluate(`${s}.term.select(0,0,10)`)
    await evaluate(
      `${s}.term.options.linkHandler.activate({button:0,metaKey:true},'https://example.com/selection')`
    )
    assert.equal(opened.length, count)
  })
  await check('clipboard writes and bracketed paste preserve terminal semantics', async () => {
    await write('\x1b]52;c;Y2xpcGJvYXJkIGZpeHR1cmU=\x07')
    assert.equal(copied.at(-1), 'clipboard fixture')
    await evaluate(
      `window.__paste=[]; ${s}.term.onData(data=>window.__paste.push(data)); undefined`
    )
    await write('\x1b[?2004h')
    await evaluate(`${s}.term.paste(${JSON.stringify('line one\nline two')})`)
    assert.equal(
      (await evaluate('window.__paste')).join(''),
      '\x1b[200~line one\rline two\x1b[201~'
    )
    const count = copied.length
    await write('\x1b]52;c;?\x07')
    assert.equal(copied.length, count)
  })
  await check('emoji width and scroll position survive new output', async () => {
    await write('🙂x')
    assert.equal(await evaluate(`${s}.term.buffer.active.cursorX`), 3)
    await write(Array.from({ length: 300 }, (_, i) => 'scroll ' + i).join('\r\n'))
    const p = await point(10, 3)
    await mouse('mouseWheel', p, { deltaX: 0, deltaY: -250 })
    await sleep(100)
    const before = await evaluate(`${s}.term.buffer.active.viewportY`)
    assert.ok(await evaluate(`${s}.term.buffer.active.viewportY < ${s}.term.buffer.active.baseY`))
    await evaluate(`new Promise(resolve=>${s}.term.write('\\r\\nnew output',resolve))`)
    assert.equal(await evaluate(`${s}.term.buffer.active.viewportY`), before)
  })
  await check('background tabs retain their configured scrollback', async () => {
    await write(Array.from({ length: 2500 }, (_, i) => 'history ' + i).join('\r\n'))
    await evaluate(`window.__first=${s}; document.querySelector('.term-tab-add').click()`)
    await until(`document.querySelectorAll('.term-cell').length === 2`)
    assert.equal(await evaluate('window.__first.term.options.scrollback'), 10000)
    assert.ok(await evaluate('window.__first.term.buffer.active.length > 2000'))
  })
  await check('large PTY output drains completely with backpressure', async () => {
    await until(`${s}.term.options.disableStdin === false`)
    const command =
      'for ((i=0;i<12000;i++)); do printf "flood %060d\\n" "$i"; done; printf "DRAIN_COMPLETE\\n"\r'
    await evaluate(`window.api.term.input(${s}.id, ${JSON.stringify(command)})`)
    await until(
      `(() => {const b=${s}.term.buffer.active;return Array.from({length:Math.min(5,b.length)},(_,i)=>b.getLine(b.length-1-i).translateToString(true)).some(l=>l==='DRAIN_COMPLETE')})()`
    )
  })
  assert.equal(
    BrowserWindow.getAllWindows().some((w) => w.isVisible()),
    false
  )
  fs.writeFileSync(
    config.fixture + '/results.json',
    JSON.stringify({ ok: true, electron: process.versions.electron, checks }, null, 2)
  )
  app.quit()
}

const harness = path.join(fixture, 'harness.mjs')
fs.writeFileSync(
  harness,
  `(${run.toString()})(${JSON.stringify({ repo, fixture, profileBase, profile, workspace, logs: path.join(fixture, 'logs') })}).catch(async e=>{console.error(e.stack);const {app}=await import('electron');app.exit(1)})`
)
const env = { ...process.env, SHELL: fixtureShell, HISTFILE: '/dev/null' }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
const log = fs.openSync(path.join(fixture, 'electron.log'), 'w')
const child = spawn(electron, [harness], { env, stdio: ['ignore', log, log] })
const timer = setTimeout(() => child.kill('SIGTERM'), 90000)
const status = await new Promise((resolve) => child.once('exit', resolve))
clearTimeout(timer)
fs.closeSync(log)
console.log(fs.readFileSync(path.join(fixture, 'electron.log'), 'utf8'))
console.log('Artifacts: ' + fixture)
process.exitCode = status === 0 ? 0 : 1
