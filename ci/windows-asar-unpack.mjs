/** Keep prepared Windows PE files outside ASAR without changing their sealed bytes. */
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readAsar } from 'app-builder-lib/out/asar/asar.js'
import { windowsRuntimeCode } from './windows-runtime-signature.mjs'

function inside(root, file) {
  const suffix = relative(root, file)
  return suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
}

function unpackPattern(path) {
  // Builder removes backslash escapes; brace expansion also ignores character classes.
  // A brace matches one character, so similarly named neighbors may also be unpacked.
  return path.split(sep).join('/').replace(/[\[\]{}()*?+@#]/gu,
    character => character === '{' || character === '}' ? '?' : `[${character}]`).replace(/^!/u, '@(!)')
}

/**
 * Install source-relative PE patterns in the configuration consumed by electron-builder.
 * @param {import('app-builder-lib').BeforePackContext} context Active builder configuration and cleanup owner.
 * @param {string} sourceRoot Verified prepared dsh directory; its files remain unchanged.
 * @returns {Promise<string[]>} PE paths relative to the original prepared directory.
 */
export async function prepareWindowsAsarUnpack(context, sourceRoot) {
  const files = (await windowsRuntimeCode(sourceRoot)).map(file => relative(sourceRoot, file))
  const { config, info } = context.packager
  const { appDir } = info
  let copyRoot = sourceRoot
  if (!inside(appDir, sourceRoot)) {
    // Builder's source matcher slices the appDir prefix even for external FileSets.
    const parent = join(appDir, '.desktop-build')
    await mkdir(parent, { recursive: true })
    const stage = await mkdtemp(join(parent, 'asar-source-'))
    copyRoot = join(stage, 'dsh')
    info.disposeOnBuildFinish(() => rm(stage, { recursive: true, force: true }))
    await cp(sourceRoot, copyRoot, { recursive: true, force: false, errorOnExist: true })
    config.files = config.files.map(file => {
      if (typeof file === 'string' || file.from === undefined) return file
      const from = resolve(appDir, file.from)
      return inside(sourceRoot, from) ? { ...file, from: join(copyRoot, relative(sourceRoot, from)) } : file
    })
  }
  const existing = config.asarUnpack ?? []
  config.asarUnpack = [...(typeof existing === 'string' ? [existing] : existing),
    ...files.map(file => unpackPattern(relative(appDir, join(copyRoot, file))))]
  return files
}

/**
 * Complete partially unpacked Node packages.
 *
 * electron-builder unpacks only the PE paths, which leaves a physical package
 * directory containing `native/` but no `package.json` or `lib/`. Node resolves
 * that physical directory first and then reports "Cannot find package" for a
 * package that exists in the ASAR. Mirror any missing top-level entries from
 * the prepared package so the physical copy is a complete, loadable package.
 * @param {string} sourceRoot Prepared dsh directory.
 * @param {string} resourcesDir Assembled application resources directory.
 */
export async function completeUnpackedNodePackages(sourceRoot, resourcesDir) {
  const modulesRoot = join(resourcesDir, 'app.asar.unpacked', 'dsh', 'node_modules')
  if (!existsSync(modulesRoot)) return
  const packages = []
  for (const entry of await readdir(modulesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('@')) {
      const scopeRoot = join(modulesRoot, entry.name)
      for (const child of await readdir(scopeRoot, { withFileTypes: true })) {
        if (child.isDirectory()) packages.push(join(entry.name, child.name))
      }
    } else {
      packages.push(entry.name)
    }
  }
  for (const name of packages) {
    const installed = join(modulesRoot, name)
    if (!existsSync(join(installed, 'package.json'))) {
      const prepared = join(sourceRoot, 'node_modules', name)
      if (!existsSync(join(prepared, 'package.json'))) continue
      for (const entry of await readdir(prepared, { withFileTypes: true })) {
        if (existsSync(join(installed, entry.name))) continue
        await cp(join(prepared, entry.name), join(installed, entry.name), { recursive: true, force: false })
      }
    }
  }
}

/**
 * Reject inline, absent, linked, or changed PE files in the assembled application.
 * @param {string} sourceRoot Original signed and sealed dsh directory.
 * @param {string} resourcesDir Assembled application resources directory.
 * @param {string[]} files PE paths returned by prepareWindowsAsarUnpack.
 * @returns {Promise<void>} Resolves after every PE has an unpacked ASAR entry and identical bytes.
 */
export async function verifyWindowsAsarUnpack(sourceRoot, resourcesDir, files) {
  const archive = await readAsar(join(resourcesDir, 'app.asar'))
  for (const file of files) {
    const entry = archive.getFile(join('dsh', file), false)
    if (entry.unpacked !== true || entry.link !== undefined) {
      throw new Error(`Windows ASAR: PE must be unpacked: ${file}`)
    }
    const copied = join(resourcesDir, 'app.asar.unpacked', 'dsh', file)
    const stat = await lstat(copied)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Windows ASAR: expected a real PE file: ${file}`)
    const [prepared, packaged] = await Promise.all([readFile(join(sourceRoot, file)), readFile(copied)])
    if (!prepared.equals(packaged)) throw new Error(`Windows ASAR: PE bytes changed: ${file}`)
  }
}
