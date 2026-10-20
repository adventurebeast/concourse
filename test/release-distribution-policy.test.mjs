import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8')

describe('macOS release trust boundary', () => {
  it('refuses public releases from dirty or unreadable working trees and targets the reviewed commit', () => {
    const release = read('scripts/release.mjs')
    const start = release.indexOf('function requireReleaseCommit()')
    const end = release.indexOf('const releaseCommit =', start)
    const guard = release.slice(start, end) + '\nrequireReleaseCommit()'
    const die = (message) => {
      throw new Error(message)
    }
    for (const status of [null, ' M src/main/index.js', '?? new-file.js']) {
      expect(() => runInNewContext(guard, { run: () => status, die })).toThrow()
    }
    expect(
      runInNewContext(guard, {
        run: (_command, args) => (args[0] === 'status' ? '' : 'reviewed-sha'),
        die
      })
    ).toBe('reviewed-sha')
    expect(() =>
      runInNewContext(guard, {
        run: (_command, args) => (args[0] === 'status' ? '' : null),
        die
      })
    ).toThrow(/release commit/)
    expect(release).toMatch(/'--target',\s*releaseCommit/)
    expect(release).toContain('prev && !dryRun')
  })

  it('requires Developer ID signing, hardened runtime, and notarization', () => {
    const config = read('electron-builder.yml')

    expect(config).toMatch(/hardenedRuntime:\s*true/)
    expect(config).toMatch(/notarize:\s*true/)
    expect(config).toMatch(/entitlements:\s*build\/entitlements\.mac\.plist/)
    expect(config).not.toMatch(/^\s*identity:\s*(?:null|["']?-["']?)\s*$/m)
  })

  it('uploads macOS artifacts only after all trust checks pass', () => {
    const workflow = read('.github/workflows/build-mac.yml')
    const checks = [
      'codesign --verify --deep --strict',
      "grep -q '^Authority=Developer ID Application:'",
      'xcrun stapler validate',
      'spctl --assess --type execute',
      'hdiutil verify',
      'spctl --assess --type open'
    ]
    for (const check of checks) expect(workflow).toContain(check)

    const upload = workflow.indexOf('gh release upload')
    expect(upload).toBeGreaterThan(-1)
    for (const check of checks) expect(workflow.indexOf(check)).toBeLessThan(upload)
  })

  it('never uploads a workstation-built DMG and skips publishing without CI secrets', () => {
    const release = read('scripts/release.mjs')

    expect(release).toContain("run('gh', ['secret', 'list'")
    expect(release).toContain('REQUIRED_RELEASE_SECRETS')
    expect(release).toContain('skipPublicRelease')
    expect(release).not.toMatch(/release', 'upload|release\/.*\.dmg/)
  })

  it('installs and verifies a local app before checking public-release credentials', () => {
    const release = read('scripts/release.mjs')
    const installer = read('scripts/install-local.mjs')

    const install = release.indexOf('execFileSync(process.execPath, installerArgs')
    expect(install).toBeGreaterThan(-1)
    expect(install).toBeLessThan(release.indexOf("run('gh', ['auth', 'status'])"))
    expect(installer).toContain("'--config.mac.identity=-'")
    expect(installer).toContain("'--config.mac.notarize=false'")
    expect(installer).toContain("'/Applications/Concourse.app'")
    expect(installer).toContain("'codesign', ['--verify', '--deep', '--strict'")
    expect(installer.indexOf("run('ditto', [builtApp, stagingApp])")).toBeLessThan(
      installer.indexOf('renameSync(installedApp, backup)')
    )
    expect(installer).not.toMatch(/\brm(?:Sync)?\b/)
  })

  it('blocks installation for active canonical and renamed apps and unreadable process state', () => {
    const installer = read('scripts/install-local.mjs')
    const start = installer.indexOf('function requireStopped()')
    const end = installer.indexOf('if (process.platform', start)
    const guard = installer.slice(start, end) + '\nrequireStopped()'
    for (const command of [
      '/Applications/Concourse.app/Contents/MacOS/Concourse',
      '/Users/test/.Trash/Concourse-v0.0.42-replaced-date.app/Contents/MacOS/Concourse'
    ]) {
      expect(() => runInNewContext(guard, { run: () => command })).toThrow(/Quit all Concourse/)
    }
    expect(() =>
      runInNewContext(guard, {
        run: () => {
          throw new Error('denied')
        }
      })
    ).toThrow(/Cannot verify/)
    expect(() => runInNewContext(guard, { run: () => '/System/Finder' })).not.toThrow()
    expect(installer.indexOf('  requireStopped()')).toBeLessThan(installer.indexOf('▶ Building'))
    expect(installer.lastIndexOf('  requireStopped()')).toBeLessThan(
      installer.indexOf('renameSync(installedApp, backup)')
    )
    expect(installer.lastIndexOf('  requireStopped()')).toBeGreaterThan(
      installer.indexOf("run('ditto'")
    )
  })

  it('never opens the app with --no-launch, whether an existing instance is running or not', () => {
    const release = read('scripts/release.mjs')
    const installer = read('scripts/install-local.mjs')
    expect(release).toContain("noLaunch ? [localInstaller, '--no-launch'] : [localInstaller]")
    const start = installer.indexOf('if (noLaunch) {')
    expect(start).toBeGreaterThan(-1)
    for (const runningPid of ['', '123']) {
      const calls = []
      runInNewContext(installer.slice(start), {
        noLaunch: true,
        version: 'test',
        installedApp: '/fixture/Concourse.app',
        console: { log() {} },
        run(command, args) {
          calls.push([command, args])
          return runningPid
        }
      })
      expect(calls.some(([command]) => command === 'open')).toBe(false)
    }
  })
})
