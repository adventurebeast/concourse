import fs from 'node:fs'
import path from 'node:path'
import {
  root,
  candidateFile,
  requireReleaseSource,
  run,
  readJson,
  writeJson,
  bundleHash,
  bundleVersion
} from './release-state.mjs'

try {
  if (process.platform !== 'darwin')
    throw new Error('Local release preparation currently supports macOS.')
  const source = requireReleaseSource()
  const candidates = path.join(root, 'release', 'candidates')
  fs.mkdirSync(candidates, { recursive: true })
  const output = fs.mkdtempSync(
    path.join(candidates, `v${source.version}-${source.commit.slice(0, 12)}-`)
  )
  for (const script of ['preflight', 'fetch:llama', 'build'])
    run('npm', ['run', script], { capture: false })
  run(process.execPath, ['scripts/terminal-plumbing-smoke.mjs'], { capture: false })
  run(
    'npx',
    [
      '--no-install',
      'electron-builder',
      '--mac',
      `--${process.arch}`,
      '--dir',
      '--publish',
      'never',
      '--config.mac.identity=-',
      '--config.mac.notarize=false',
      `--config.directories.output=${output}`
    ],
    { capture: false }
  )
  const appPath = path.join(
    output,
    `mac${process.arch === 'arm64' ? '-arm64' : ''}`,
    'Concourse.app'
  )
  run('codesign', ['--verify', '--deep', '--strict', appPath])
  if (bundleVersion(appPath) !== source.version)
    throw new Error('Packaged version does not match source.')
  const after = requireReleaseSource()
  if (after.commit !== source.commit || after.version !== source.version)
    throw new Error('Source changed during preparation. Candidate was not promoted.')
  const manifest = {
    schema: 1,
    ...source,
    preparedAt: new Date().toISOString(),
    appPath: path.relative(path.dirname(candidateFile), appPath),
    sha256: bundleHash(appPath),
    electron: readJson(path.join(root, 'package.json')).devDependencies.electron,
    checks: ['preflight', 'terminal-smoke', 'build', 'codesign']
  }
  writeJson(path.join(output, 'verification.json'), manifest)
  writeJson(candidateFile, manifest)
  console.log(
    `\nPREPARED: ${source.version} @ ${source.commit.slice(0, 12)}\nChecks: passed\nInstalled: unchanged\nPublished: unchanged\nNext: quit Concourse, then npm run release:install`
  )
} catch (error) {
  console.error(`Preparation stopped: ${error.message}`)
  process.exitCode = 1
}
