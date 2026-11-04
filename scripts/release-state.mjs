import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

export const root = path.resolve(import.meta.dirname, '..')
export const candidateFile = path.join(root, 'release', 'candidate.json')

export function run(command, args, { cwd = root, capture = true } = {}) {
  return (
    execFileSync(command, args, {
      cwd,
      encoding: 'utf8',
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
    })?.trim() || ''
  )
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const staged = `${file}.${process.pid}.tmp`
  fs.writeFileSync(staged, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
  fs.renameSync(staged, file)
}

export function requireReleaseSource(directory = root) {
  const pkg = readJson(path.join(directory, 'package.json'))
  const lock = readJson(path.join(directory, 'package-lock.json'))
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || lock.version !== pkg.version)
    throw new Error('package.json and package-lock.json must have the same release version.')
  if (run('git', ['status', '--porcelain'], { cwd: directory }))
    throw new Error('Commit the reviewed changes before preparing or publishing a release.')
  const commit = run('git', ['rev-parse', 'HEAD'], { cwd: directory })
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Cannot verify the source commit.')
  return { version: pkg.version, commit }
}

export function bundleHash(directory) {
  const hash = crypto.createHash('sha256')
  const visit = (relative) => {
    const file = path.join(directory, relative)
    const stat = fs.lstatSync(file)
    const kind = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'directory' : 'file'
    hash.update(JSON.stringify([relative, kind, stat.mode & 0o777]) + '\n')
    if (kind === 'link') hash.update(JSON.stringify(fs.readlinkSync(file)) + '\n')
    else if (kind === 'directory') {
      for (const entry of fs.readdirSync(file).sort()) visit(path.join(relative, entry))
    } else
      hash.update(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') + '\n')
  }
  visit('')
  return hash.digest('hex')
}

export function bundleVersion(appPath, execute = run) {
  return execute('/usr/libexec/PlistBuddy', [
    '-c',
    'Print :CFBundleShortVersionString',
    path.join(appPath, 'Contents', 'Info.plist')
  ])
}

export function verifyCandidate(manifestPath = candidateFile, execute = run) {
  const candidate = readJson(manifestPath)
  if (
    candidate.schema !== 1 ||
    !/^\d+\.\d+\.\d+$/.test(candidate.version) ||
    !/^[a-f0-9]{40}$/.test(candidate.commit) ||
    !/^[a-f0-9]{64}$/.test(candidate.sha256) ||
    !Array.isArray(candidate.checks) ||
    !['preflight', 'terminal-smoke', 'build', 'codesign'].every((check) =>
      candidate.checks.includes(check)
    )
  )
    throw new Error('Invalid release candidate. Run npm run release:prepare.')
  const base = fs.realpathSync(path.dirname(manifestPath))
  const appPath = fs.realpathSync(path.resolve(base, candidate.appPath))
  if (!appPath.startsWith(base + path.sep) || path.basename(appPath) !== 'Concourse.app')
    throw new Error('Candidate bundle must remain inside its release directory.')
  if (
    bundleVersion(appPath, execute) !== candidate.version ||
    bundleHash(appPath) !== candidate.sha256
  )
    throw new Error('The prepared app changed. Run npm run release:prepare again.')
  execute('codesign', ['--verify', '--deep', '--strict', appPath])
  return { ...candidate, appPath }
}

export function requireStopped(execute = run) {
  let processes
  try {
    processes = execute('/bin/ps', ['-axo', 'comm='])
  } catch {
    throw new Error('Cannot verify that Concourse has exited; installation stopped.')
  }
  if (
    processes
      .split('\n')
      .some((command) => /\.app\/Contents\/MacOS\/Concourse$/.test(command.trim()))
  )
    throw new Error(
      'Quit all Concourse instances, then run npm run release:install. Your candidate is ready.'
    )
}
