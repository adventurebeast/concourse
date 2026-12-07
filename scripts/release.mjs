#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { root, run, requireReleaseSource } from './release-state.mjs'

export const requiredSecrets = [
  'MAC_CSC_LINK',
  'MAC_CSC_KEY_PASSWORD',
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER'
]

export function queuePublication({
  directory = root,
  execute = run,
  notesFile,
  dryRun = false
} = {}) {
  const source = requireReleaseSource(directory)
  const tag = `v${source.version}`
  if (notesFile && !fs.statSync(notesFile).isFile()) throw new Error('--notes must name a file.')
  if (dryRun) {
    console.log(
      `PUBLICATION PLAN: ${tag} @ ${source.commit}\nCreate private draft → build and verify macOS + Windows → attach installers → publish.\nLocal installation: unchanged. No GitHub changes made.`
    )
    return source
  }
  execute('gh', ['auth', 'status'])
  const repo = JSON.parse(
    execute('gh', ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'])
  )
  const endpoint = `repos/${repo.nameWithOwner}`
  const remote = execute('gh', [
    'api',
    `${endpoint}/commits/${repo.defaultBranchRef.name}`,
    '--jq',
    '.sha'
  ])
  if (remote !== source.commit)
    throw new Error('Push the reviewed commit to the default branch before publishing.')
  execute('gh', ['workflow', 'view', 'release-public.yml', '--yaml', '--ref', source.commit])
  const secrets = JSON.parse(execute('gh', ['secret', 'list', '--json', 'name']))
  const missing = requiredSecrets.filter((name) => !secrets.some((secret) => secret.name === name))
  if (missing.length)
    throw new Error(
      `Public signing credentials are missing: ${missing.join(', ')}. Nothing was published.`
    )
  const releases = JSON.parse(
    execute('gh', ['release', 'list', '--limit', '100', '--json', 'tagName,isDraft'])
  )
  const existing = releases.find((release) => release.tagName === tag)
  if (existing && !existing.isDraft)
    throw new Error(
      `${tag} is already public. Published releases are immutable; choose a new version.`
    )
  const refs = JSON.parse(execute('gh', ['api', `${endpoint}/git/matching-refs/tags/${tag}`]))
  if (refs.some((ref) => ref.ref === `refs/tags/${tag}`)) {
    const tagged = execute('gh', ['api', `${endpoint}/commits/${tag}`, '--jq', '.sha'])
    if (tagged !== source.commit)
      throw new Error(`${tag} already points to another commit. Choose a new version.`)
  } else {
    execute('gh', [
      'api',
      `${endpoint}/git/refs`,
      '-f',
      `ref=refs/tags/${tag}`,
      '-f',
      `sha=${source.commit}`
    ])
  }
  if (!existing) {
    const args = [
      'release',
      'create',
      tag,
      '--verify-tag',
      '--draft',
      '--title',
      `Concourse ${source.version}`
    ]
    args.push(...(notesFile ? ['--notes-file', notesFile] : ['--generate-notes']))
    execute('gh', args)
  } else if (notesFile) {
    execute('gh', ['release', 'edit', tag, '--notes-file', notesFile])
  }
  execute('gh', [
    'workflow',
    'run',
    'release-public.yml',
    '--ref',
    tag,
    '-f',
    `tag=${tag}`,
    '-f',
    `commit=${source.commit}`
  ])
  console.log(
    `PUBLICATION QUEUED: ${tag} @ ${source.commit.slice(0, 12)}\nThe draft stays private until both installers pass their release checks.\nInstalled: unchanged\nTrack progress: npm run release:status\nhttps://github.com/${repo.nameWithOwner}/actions/workflows/release-public.yml`
  )
  return source
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2)
    let notesFile
    let dryRun = false
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--dry-run') dryRun = true
      else if (args[i] === '--notes' && args[i + 1] && !args[i + 1].startsWith('--'))
        notesFile = path.resolve(args[++i])
      else throw new Error('Usage: npm run release:publish -- [--notes FILE] [--dry-run]')
    }
    queuePublication({ notesFile, dryRun })
  } catch (error) {
    console.error(`Publication stopped: ${error.message}`)
    process.exitCode = 1
  }
}
