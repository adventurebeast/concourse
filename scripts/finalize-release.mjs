import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { run, readJson } from './release-state.mjs'

export function checkPublication({ tag, commit, version, actualCommit, taggedCommit, release }) {
  if (
    !/^v\d+\.\d+\.\d+$/.test(tag) ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    tag !== `v${version}` ||
    commit !== actualCommit ||
    commit !== taggedCommit
  )
    throw new Error('Release tag, source commit, and package version must match.')
  if (!release.draft || release.tag_name !== tag)
    throw new Error('Only the matching private draft may be published.')
}

export function finalizeRelease({ tag, commit, directory, execute = run } = {}) {
  const endpoint = 'repos/{owner}/{repo}'
  const release = JSON.parse(execute('gh', ['api', `${endpoint}/releases/tags/${tag}`]))
  checkPublication({
    tag,
    commit,
    version: readJson('package.json').version,
    actualCommit: execute('git', ['rev-parse', 'HEAD']),
    taggedCommit: execute('gh', ['api', `${endpoint}/commits/${tag}`, '--jq', '.sha']),
    release
  })
  const version = tag.slice(1)
  const names = [`Concourse-${version}-arm64.dmg`, `Concourse-${version}-x64.exe`]
  if (!directory) return
  const files = names.map((name) => path.join(directory, name))
  for (const file of files)
    if (!fs.statSync(file).isFile() || fs.statSync(file).size === 0)
      throw new Error(`Missing installer: ${file}`)
  execute('gh', ['release', 'upload', tag, ...files, '--clobber'])
  const uploaded = JSON.parse(execute('gh', ['api', `${endpoint}/releases/tags/${tag}`]))
  if (
    !uploaded.draft ||
    names.some((name) => !uploaded.assets.some((asset) => asset.name === name && asset.size > 0))
  )
    throw new Error('Draft does not contain both installers. Publication stopped.')
  execute('gh', ['release', 'edit', tag, '--draft=false', '--latest'])
  const published = JSON.parse(execute('gh', ['api', `${endpoint}/releases/tags/${tag}`]))
  if (published.draft) throw new Error('GitHub did not confirm publication.')
  console.log(
    `PUBLISHED: ${tag} @ ${commit}\nInstallers: macOS arm64 + Windows x64\n${published.html_url}`
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    finalizeRelease({
      tag: process.env.RELEASE_TAG,
      commit: process.env.RELEASE_COMMIT,
      directory: process.argv[2]
    })
  } catch (error) {
    console.error(`Publication stopped: ${error.message}`)
    process.exitCode = 1
  }
}
