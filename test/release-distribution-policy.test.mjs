import { describe, expect, it, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  bundleHash,
  requireReleaseSource,
  requireStopped,
  verifyCandidate
} from '../scripts/release-state.mjs'
import { installCandidate } from '../scripts/install-local.mjs'
import { queuePublication, requiredSecrets } from '../scripts/release.mjs'
import { checkPublication, finalizeRelease } from '../scripts/finalize-release.mjs'

const read = (relative) => fs.readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8')
const version = JSON.parse(read('package.json')).version
const commit = 'a'.repeat(40)
const tag = `v${version}`
const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'concourse-release-test-'))
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value))
afterEach(() => vi.restoreAllMocks())

function sourceFixture() {
  const directory = temporary()
  writeJson(path.join(directory, 'package.json'), { version })
  writeJson(path.join(directory, 'package-lock.json'), { version })
  const git = (args) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  git(['init', '--quiet'])
  git(['add', 'package.json', 'package-lock.json'])
  git([
    '-c',
    'user.name=Release Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '-m',
    'fixture'
  ])
  return { directory, commit: git(['rev-parse', 'HEAD']) }
}

function candidateFixture() {
  const directory = temporary()
  const appPath = path.join(directory, 'candidate', 'Concourse.app')
  const installedApp = path.join(directory, 'Applications', 'Concourse.app')
  function makeApp(app, value) {
    fs.mkdirSync(path.join(app, 'Contents'), { recursive: true })
    fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), value)
    fs.writeFileSync(path.join(app, 'Contents', 'binary'), `app ${value}`)
  }
  makeApp(appPath, version)
  makeApp(installedApp, '0.0.1')
  const manifest = path.join(directory, 'candidate.json')
  const candidate = {
    schema: 1,
    version,
    commit,
    appPath: path.relative(directory, appPath),
    sha256: bundleHash(appPath),
    checks: ['preflight', 'terminal-smoke', 'build', 'codesign']
  }
  writeJson(manifest, candidate)
  const calls = []
  const execute = (command, args) => {
    calls.push([command, args])
    if (command === '/bin/ps') return '/System/Finder'
    if (command === '/usr/libexec/PlistBuddy') return fs.readFileSync(args[2], 'utf8')
    if (command === 'ditto')
      fs.cpSync(args[0], args[1], { recursive: true, verbatimSymlinks: true })
    else if (!['codesign', 'xattr', 'open'].includes(command))
      throw new Error(`Unexpected command ${command}`)
    return ''
  }
  return {
    appPath,
    candidate,
    calls,
    manifest,
    installedApp,
    execute,
    backupRoot: path.join(directory, 'backups'),
    receipt: path.join(directory, 'installed.json')
  }
}

function publicationFixture(source, overrides = {}) {
  const calls = []
  const execute = (command, args) => {
    calls.push([command, args])
    if (command !== 'gh') throw new Error(`Unexpected command ${command}`)
    if (args[0] === 'repo')
      return JSON.stringify({ nameWithOwner: 'owner/repo', defaultBranchRef: { name: 'main' } })
    if (args[0] === 'secret')
      return JSON.stringify(overrides.secrets ?? requiredSecrets.map((name) => ({ name })))
    if (args[0] === 'release' && args[1] === 'list') return JSON.stringify(overrides.releases ?? [])
    if (args[0] === 'api' && args[1].includes('matching-refs'))
      return JSON.stringify(overrides.refs ?? [])
    if (args[0] === 'api' && args[1].endsWith('/commits/main'))
      return overrides.remote ?? source.commit
    if (args[0] === 'api' && args[1].endsWith(`/commits/${tag}`))
      return overrides.tagged ?? source.commit
    return ''
  }
  return { calls, execute }
}

const mutatesGitHub = (calls) =>
  calls.some(
    ([, args]) =>
      (args[0] === 'api' && args[1].endsWith('/git/refs')) ||
      (args[0] === 'release' && ['create', 'edit', 'upload'].includes(args[1])) ||
      (args[0] === 'workflow' && args[1] === 'run')
  )

describe('local release preparation and installation', () => {
  it('requires committed source and matching package versions', () => {
    const source = sourceFixture()
    expect(requireReleaseSource(source.directory)).toEqual({ version, commit: source.commit })
    fs.writeFileSync(path.join(source.directory, 'unreviewed'), 'changed')
    expect(() => requireReleaseSource(source.directory)).toThrow(/Commit/)
    writeJson(path.join(source.directory, 'package-lock.json'), { version: '0.0.1' })
    expect(() => requireReleaseSource(source.directory)).toThrow(/same release version/)
  })

  it('rejects incomplete checks and modified bundle contents', () => {
    const fixture = candidateFixture()
    expect(verifyCandidate(fixture.manifest, fixture.execute).sha256).toBe(fixture.candidate.sha256)
    writeJson(fixture.manifest, { ...fixture.candidate, checks: ['terminal-smoke'] })
    expect(() => verifyCandidate(fixture.manifest, fixture.execute)).toThrow(/Invalid/)
    writeJson(fixture.manifest, fixture.candidate)
    fs.writeFileSync(path.join(fixture.appPath, 'Contents', 'binary'), 'tampered')
    expect(() => verifyCandidate(fixture.manifest, fixture.execute)).toThrow(/changed/)
  })

  it('installs the exact candidate, records provenance, preserves rollback, and leaves the app closed', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const fixture = candidateFixture()
    const previous = bundleHash(fixture.installedApp)
    const result = installCandidate(fixture)
    expect(bundleHash(fixture.installedApp)).toBe(fixture.candidate.sha256)
    expect(bundleHash(result.backup)).toBe(previous)
    expect(path.basename(result.backup)).toBe('Concourse.app')
    expect(JSON.parse(fs.readFileSync(fixture.receipt, 'utf8'))).toMatchObject({
      commit,
      version,
      backup: result.backup,
      sha256: fixture.candidate.sha256
    })
    expect(fixture.calls.some(([command]) => ['npm', 'npx', 'gh', 'open'].includes(command))).toBe(
      false
    )
    expect(fixture.calls.filter(([command]) => command === '/bin/ps')).toHaveLength(2)
  })

  it.each([1, 2])('keeps the old app when a running instance is found at check %i', (check) => {
    const fixture = candidateFixture()
    const previous = bundleHash(fixture.installedApp)
    let scans = 0
    const execute = (command, args) =>
      command === '/bin/ps' && ++scans === check
        ? '/Applications/Renamed.app/Contents/MacOS/Concourse'
        : fixture.execute(command, args)
    expect(() => installCandidate({ ...fixture, execute })).toThrow(/Quit all/)
    expect(bundleHash(fixture.installedApp)).toBe(previous)
    expect(fs.existsSync(fixture.receipt)).toBe(false)
  })

  it('fails closed when process state cannot be checked', () => {
    expect(() =>
      requireStopped(() => {
        throw new Error('denied')
      })
    ).toThrow(/Cannot verify/)
  })

  it('restores the old app when verification after replacement fails', () => {
    const fixture = candidateFixture()
    const previous = bundleHash(fixture.installedApp)
    const execute = (command, args) => {
      if (command === 'codesign' && args.at(-1) === fixture.installedApp)
        throw new Error('signature rejected')
      return fixture.execute(command, args)
    }
    expect(() => installCandidate({ ...fixture, execute })).toThrow(/signature rejected/)
    expect(bundleHash(fixture.installedApp)).toBe(previous)
    expect(fs.existsSync(fixture.receipt)).toBe(false)
  })

  it('rejects a damaged staged copy before replacing the old app', () => {
    const fixture = candidateFixture()
    const previous = bundleHash(fixture.installedApp)
    const execute = (command, args) => {
      const result = fixture.execute(command, args)
      if (command === 'ditto') fs.writeFileSync(path.join(args[1], 'Contents', 'binary'), 'damaged')
      return result
    }
    expect(() => installCandidate({ ...fixture, execute })).toThrow(/Staged copy/)
    expect(bundleHash(fixture.installedApp)).toBe(previous)
  })
})

describe('public release orchestration', () => {
  it.each([
    [{ secrets: [] }, /credentials/],
    [{ remote: 'b'.repeat(40) }, /Push/],
    [{ releases: [{ tagName: tag, isDraft: false }] }, /immutable/],
    [{ refs: [{ ref: `refs/tags/${tag}` }], tagged: 'b'.repeat(40) }, /another commit/]
  ])('makes no GitHub changes when publication prerequisites fail: %j', (overrides, message) => {
    const source = sourceFixture()
    const mock = publicationFixture(source, overrides)
    expect(() => queuePublication({ ...source, execute: mock.execute })).toThrow(message)
    expect(mutatesGitHub(mock.calls)).toBe(false)
  })

  it('does not access GitHub during a dry run', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const source = sourceFixture()
    const execute = vi.fn()
    queuePublication({ ...source, execute, dryRun: true })
    expect(execute).not.toHaveBeenCalled()
  })

  it('creates a private draft before dispatching builds pinned to the reviewed tag and commit', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const source = sourceFixture()
    const mock = publicationFixture(source)
    queuePublication({ ...source, execute: mock.execute })
    const create = mock.calls.findIndex(([, args]) => args[0] === 'release' && args[1] === 'create')
    const dispatch = mock.calls.findIndex(([, args]) => args[0] === 'workflow' && args[1] === 'run')
    expect(create).toBeGreaterThan(-1)
    expect(mock.calls[create][1]).toContain('--draft')
    expect(dispatch).toBeGreaterThan(create)
    expect(mock.calls[dispatch][1]).toEqual(
      expect.arrayContaining(['--ref', tag, `commit=${source.commit}`])
    )
    expect(mock.calls.some(([, args]) => args.includes('--draft=false'))).toBe(false)
  })

  it('rejects mismatched provenance and already published releases', () => {
    const valid = {
      tag,
      version,
      commit,
      actualCommit: commit,
      taggedCommit: commit,
      release: { draft: true, tag_name: tag }
    }
    expect(() => checkPublication(valid)).not.toThrow()
    for (const changed of [
      { actualCommit: 'b'.repeat(40) },
      { taggedCommit: 'b'.repeat(40) },
      { version: '0.0.1' },
      { release: { draft: false, tag_name: tag } }
    ])
      expect(() => checkPublication({ ...valid, ...changed })).toThrow()
  })

  it.each([false, true])(
    'publishes only after GitHub confirms both uploaded installers (complete=%s)',
    (complete) => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
      const directory = temporary()
      const names = [`Concourse-${version}-arm64.dmg`, `Concourse-${version}-x64.exe`]
      for (const name of names) fs.writeFileSync(path.join(directory, name), 'installer')
      let draft = true
      let uploaded = false
      const execute = vi.fn((command, args) => {
        if (command === 'git' || args[1]?.includes('/commits/')) return commit
        if (args[0] === 'api')
          return JSON.stringify({
            draft,
            tag_name: tag,
            html_url: 'https://example.invalid/release',
            assets: uploaded
              ? names.slice(0, complete ? 2 : 1).map((name) => ({ name, size: 9 }))
              : []
          })
        if (args[0] === 'release' && args[1] === 'upload') uploaded = true
        else if (args[0] === 'release' && args[1] === 'edit') draft = false
        else throw new Error('unexpected command')
        return ''
      })
      if (complete) expect(() => finalizeRelease({ tag, commit, directory, execute })).not.toThrow()
      else
        expect(() => finalizeRelease({ tag, commit, directory, execute })).toThrow(
          /both installers/
        )
      expect(draft).toBe(!complete)
    }
  )

  it('gates public visibility on both platform jobs and macOS trust verification', () => {
    const orchestration = read('.github/workflows/release-public.yml')
    expect(orchestration).toContain('needs: [macos, windows]')
    expect(orchestration).toContain('node scripts/finalize-release.mjs installers')
    const workflow = read('.github/workflows/build-mac.yml')
    const upload = workflow.indexOf('uses: actions/upload-artifact@v4')
    for (const check of [
      'codesign --verify --deep --strict',
      "grep -q '^Authority=Developer ID Application:'",
      'xcrun stapler validate',
      'spctl --assess --type execute',
      'hdiutil verify',
      'spctl --assess --type open',
      'node scripts/terminal-plumbing-smoke.mjs'
    ]) {
      expect(workflow.indexOf(check)).toBeGreaterThan(-1)
      expect(workflow.indexOf(check)).toBeLessThan(upload)
    }
    for (const file of ['.github/workflows/build-mac.yml', '.github/workflows/build-win.yml']) {
      expect(read(file)).toContain('workflow_call:')
      expect(read(file)).not.toContain('gh release')
    }
    const config = read('electron-builder.yml')
    expect(config).toMatch(/hardenedRuntime:\s*true/)
    expect(config).toMatch(/notarize:\s*true/)
  })
})
