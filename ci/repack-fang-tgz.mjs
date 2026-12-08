// SPDX-License-Identifier: AGPL-3.0-or-later
// Rebuild ci/fang-plugin.tgz with deterministic modes without changing the
// plugin's own version or source. The tarball is a source artifact, so this
// script is run on a maintainer machine before committing a bundle change.
//
// Usage:
//   node ci/repack-fang-tgz.mjs --tgz ci/fang-plugin.tgz --tmp .tmp-fang \
//     --tar-module <path-to-node-tar>
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { loadRelease } from './release-config.mjs'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback
}

const require = createRequire(import.meta.url)
const tarModule = arg('tar-module', process.env.WENG_TAR_MODULE ?? 'tar')
const tar = require(tarModule)
const recipe = process.cwd()
const release = loadRelease(recipe)
const tgz = path.resolve(arg('tgz', path.join(recipe, 'ci', 'fang-plugin.tgz')))
const tmp = path.resolve(arg('tmp', path.join(recipe, 'tmp', 'fang-repack')))
const sourceName = 'fang-plugin'

fs.rmSync(tmp, { recursive: true, force: true })
fs.mkdirSync(tmp, { recursive: true })
await tar.extract({ file: tgz, cwd: tmp })
const pluginDir = path.join(tmp, sourceName)
const packageFile = path.join(pluginDir, 'package.json')
const typesFile = path.join(pluginDir, 'src', 'kernel', 'types.mjs')
if (!fs.existsSync(packageFile)) throw new Error(`repack: missing ${packageFile}`)
if (!fs.existsSync(typesFile)) throw new Error(`repack: missing ${typesFile}`)

const manifest = JSON.parse(fs.readFileSync(packageFile, 'utf8'))
if (manifest.version !== release.fangPackageVersion) {
  throw new Error(`repack: package version ${manifest.version} != release.json ${release.fangPackageVersion}`)
}
const types = fs.readFileSync(typesFile, 'utf8')
const pattern = /export const FANG_VERSION = '([^']*)'/
const kernelVersion = pattern.exec(types)?.[1]
if (kernelVersion === undefined) throw new Error('repack: FANG_VERSION declaration not found')
if (kernelVersion !== release.fangKernelVersion) {
  throw new Error(`repack: FANG_VERSION ${kernelVersion} != release.json ${release.fangKernelVersion}`)
}

const out = `${tgz}.new`
await tar.create(
  {
    cwd: tmp,
    file: out,
    gzip: true,
    portable: true,
    noMtime: true,
    onWriteEntry(entry) {
      const normalized = entry.path.replaceAll('\\', '/')
      const executable = normalized.includes('/native/')
      entry.stat.mode = executable ? 0o755 : normalized.endsWith('/') ? 0o755 : 0o644
    },
  },
  [sourceName],
)
fs.renameSync(out, tgz)
const digest = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex')
console.log(`repacked ${tgz} version=${release.fangPackageVersion} sha256=${digest}`)
