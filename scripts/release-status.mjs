import fs from 'node:fs'
import path from 'node:path'
import {
  root,
  candidateFile,
  run,
  readJson,
  verifyCandidate,
  bundleVersion,
  bundleHash
} from './release-state.mjs'

const pkg = readJson(path.join(root, 'package.json'))
const dirty = run('git', ['status', '--porcelain'])
console.log(
  `Source: ${pkg.version} @ ${run('git', ['rev-parse', '--short=12', 'HEAD'])}${dirty ? ' — uncommitted changes' : ' — clean'}`
)
if (fs.existsSync(candidateFile)) {
  try {
    const candidate = verifyCandidate()
    console.log(
      `Prepared: ${candidate.version} @ ${candidate.commit.slice(0, 12)} — checksum and signature verified`
    )
    console.log(`Checks: ${candidate.checks.join(', ')}`)
  } catch (error) {
    console.log(`Prepared: invalid — ${error.message}`)
  }
} else console.log('Prepared: none recorded by release:prepare')
const installedApp = '/Applications/Concourse.app'
if (process.platform === 'darwin' && fs.existsSync(installedApp)) {
  const version = bundleVersion(installedApp)
  console.log(`Installed: ${version}`)
  const receiptFile = path.join(root, 'release', 'installed.json')
  if (fs.existsSync(receiptFile)) {
    const receipt = readJson(receiptFile)
    if (receipt.version === version && bundleHash(installedApp) === receipt.sha256) {
      console.log(`Installed source: ${receipt.commit.slice(0, 12)} — exact candidate verified`)
      console.log(
        `Rollback: ${receipt.backup && fs.existsSync(receipt.backup) ? receipt.backup : 'unavailable'}`
      )
    } else console.log('Installed source: does not match the last installation receipt')
  } else console.log('Rollback: no installation receipt recorded')
} else console.log('Installed: not found or not a macOS host')
if (process.argv.includes('--offline')) console.log('GitHub: not checked (--offline)')
else {
  try {
    const release = JSON.parse(
      run('gh', ['release', 'view', '--json', 'tagName,assets,isDraft,url'])
    )
    const names = release.assets.map((asset) => asset.name)
    const version = release.tagName.replace(/^v/, '')
    const complete =
      names.includes(`Concourse-${version}-arm64.dmg`) &&
      names.includes(`Concourse-${version}-x64.exe`)
    console.log(
      `GitHub latest: ${release.tagName} — ${complete ? 'both installers available' : 'incomplete; missing installers'}\n${release.url}`
    )
    const drafts = JSON.parse(
      run('gh', ['release', 'list', '--limit', '20', '--json', 'tagName,isDraft'])
    )
    console.log(
      `Drafts: ${
        drafts
          .filter((item) => item.isDraft)
          .map((item) => item.tagName)
          .join(', ') || 'none'
      }`
    )
  } catch {
    console.log('GitHub: unable to verify; check gh authentication or network access')
  }
}
