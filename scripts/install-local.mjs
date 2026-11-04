#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  root,
  candidateFile,
  run,
  verifyCandidate,
  requireStopped,
  bundleHash,
  bundleVersion,
  writeJson
} from './release-state.mjs'

export function installCandidate({
  manifest = candidateFile,
  installedApp = '/Applications/Concourse.app',
  backupRoot = path.join(os.homedir(), '.Trash'),
  receipt = path.join(root, 'release', 'installed.json'),
  execute = run,
  launch = false
} = {}) {
  requireStopped(execute)
  const candidate = verifyCandidate(manifest, execute)
  const stagingApp = path.join(
    path.dirname(installedApp),
    `.Concourse-installing-${process.pid}.app`
  )
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let backup = null
  let replaced = false
  if (fs.existsSync(stagingApp)) throw new Error(`A staged copy already exists: ${stagingApp}`)
  try {
    execute('ditto', [candidate.appPath, stagingApp])
    execute('xattr', ['-dr', 'com.apple.quarantine', stagingApp])
    execute('codesign', ['--verify', '--deep', '--strict', stagingApp])
    if (bundleHash(stagingApp) !== candidate.sha256)
      throw new Error('Staged copy does not match the verified candidate.')
    requireStopped(execute)
    if (fs.existsSync(installedApp)) {
      const previous = bundleVersion(installedApp, execute)
      const directory = path.join(
        backupRoot,
        `Concourse-v${previous}-replaced-${stamp}-${process.pid}`
      )
      fs.mkdirSync(directory, { recursive: true })
      backup = path.join(directory, 'Concourse.app')
      fs.renameSync(installedApp, backup)
    }
    fs.renameSync(stagingApp, installedApp)
    replaced = true
    execute('codesign', ['--verify', '--deep', '--strict', installedApp])
    if (
      bundleVersion(installedApp, execute) !== candidate.version ||
      bundleHash(installedApp) !== candidate.sha256
    )
      throw new Error('Installed app does not match the verified candidate.')
    writeJson(receipt, {
      version: candidate.version,
      commit: candidate.commit,
      sha256: candidate.sha256,
      installedAt: new Date().toISOString(),
      installedApp,
      backup
    })
  } catch (error) {
    fs.mkdirSync(backupRoot, { recursive: true })
    if (replaced && fs.existsSync(installedApp))
      fs.renameSync(
        installedApp,
        path.join(backupRoot, `Concourse-failed-${stamp}-${process.pid}.app`)
      )
    if (backup && fs.existsSync(backup) && !fs.existsSync(installedApp))
      fs.renameSync(backup, installedApp)
    if (fs.existsSync(stagingApp))
      fs.renameSync(
        stagingApp,
        path.join(backupRoot, `Concourse-staging-${stamp}-${process.pid}.app`)
      )
    throw error
  }
  console.log(
    `INSTALLED: ${candidate.version} @ ${candidate.commit.slice(0, 12)}\nChecks: exact candidate verified\nPublished: unchanged\nRollback: ${backup || 'no previous installation'}`
  )
  if (launch) {
    try {
      execute('open', [installedApp])
    } catch (error) {
      console.error(`Installed successfully; automatic launch failed: ${error.message}`)
      process.exitCode = 1
    }
  } else console.log('Launch: skipped; open Concourse when ready.')
  return { candidate, backup }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.platform !== 'darwin')
      throw new Error('Local installation currently supports macOS.')
    const args = process.argv.slice(2)
    if (args.some((arg) => !['--launch', '--no-launch'].includes(arg)))
      throw new Error('Use --launch to open the installed app, or omit it to leave the app closed.')
    if (args.includes('--launch') && args.includes('--no-launch'))
      throw new Error('Choose either --launch or --no-launch.')
    installCandidate({ launch: args.includes('--launch') })
  } catch (error) {
    console.error(`Installation stopped: ${error.message}`)
    process.exitCode = 1
  }
}
