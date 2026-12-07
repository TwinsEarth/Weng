// SPDX-License-Identifier: AGPL-3.0-or-later
// First-launch installation of the default third-party plugin set.
//
// The desktop profile is initialized without a package manager. This patch adds
// a one-time, best-effort `pnpm add <pkg>@latest` bootstrap after the bundled
// Fang fallback is copied, then reconciles dsh.profile.bundles from the
// installed package manifests. A failed run never blocks Desktop startup and
// is retried after one day.
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2] ?? 'src'
const file = path.join(root, 'apps', 'desktop', 'src', 'project-manager.ts')
let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')

function replaceOnce(from, to, label) {
  if (!text.includes(from)) throw new Error(`default plugins patch: missing ${label}`)
  text = text.replace(from, to)
}

replaceOnce("import { join } from 'node:path'", "import { spawnSync } from 'node:child_process'\nimport { dirname, join } from 'node:path'", 'path import')

replaceOnce(
  "type ProfileManifest = { dsh?: { profile?: { bundles?: string[] } } }",
  "type ProfileManifest = { dependencies?: Record<string, string>, dsh?: { profile?: { bundles?: string[] } } }",
  'profile manifest type',
)

replaceOnce(
  "const BUNDLED_FANG_ENTRY_RESOURCE = 'fang-web-entry'",
  "const BUNDLED_FANG_ENTRY_RESOURCE = 'fang-web-entry'\nconst DEFAULT_THIRD_PARTY_PLUGINS = [\n  '@twinsearth/fang-dsh-plugin',\n  '@twinsearth/w2m-dsh-plugin',\n  '@twinsearth/timemachine-dsh-plugin',\n  '@twinsearth/ai-prison-dsh-plugin',\n  '@twinsearth/dsh-2xray',\n  '@xmanrui/dsh-im',\n  'dshmarket',\n]\nconst DEFAULT_PLUGIN_STATE = '.weng-default-plugins.json'",
  'default plugin list',
)

replaceOnce(
  '    readonly runtime: { readonly dsh: string },',
  '    readonly runtime: { readonly dsh: string; readonly node?: string; readonly nodeBin?: string; readonly pnpm?: string },',
  'runtime shape',
)

replaceOnce(
  '      installBundledFangPlugin(this.paths.profile)\n      removeLinkProjections(this.paths.profile)',
  '      installBundledFangPlugin(this.paths.profile)\n      installDefaultThirdPartyPlugins(this.paths.profile, this.runtime)\n      removeLinkProjections(this.paths.profile)',
  'applyRelease call',
)

// Never replace a newer profile copy with the older bundled fallback.
replaceOnce(
  "  if (sourceVersion !== '' && sourceVersion !== targetVersion) {",
  "  if (sourceVersion !== '' && (targetVersion === '' || comparePackageVersions(sourceVersion, targetVersion) > 0)) {",
  'bundled downgrade guard',
)

const functions = String.raw`
function comparePackageVersions(left: string, right: string): number {
  const a = left.split(/[.+-]/u).map(part => Number.parseInt(part, 10))
  const b = right.split(/[.+-]/u).map(part => Number.parseInt(part, 10))
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = a[index] ?? 0
    const y = b[index] ?? 0
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

type DefaultPluginState = {
  completed?: boolean
  installed?: string[]
  failed?: string[]
  nextRetryAt?: string
}

function readDefaultPluginState(projectDir: string): DefaultPluginState {
  try {
    return JSON.parse(readFileSync(join(projectDir, DEFAULT_PLUGIN_STATE), 'utf8')) as DefaultPluginState
  } catch {
    return {}
  }
}

function defaultPluginEnv(runtime: { readonly node?: string; readonly nodeBin?: string; readonly pnpm?: string }): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const key = process.platform === 'win32' ? 'Path' : 'PATH'
  const directories = [
    runtime.node === undefined ? '' : dirname(runtime.node),
    runtime.nodeBin ?? '',
    runtime.pnpm === undefined ? '' : dirname(runtime.pnpm),
  ].filter(directory => directory !== '')
  const delimiter = process.platform === 'win32' ? ';' : ':'
  const current = env[key] ?? env.PATH ?? ''
  const value = [...directories, current].filter(part => part !== '').join(delimiter)
  env[key] = value
  if (process.platform === 'win32') env.PATH = value
  return env
}

function installedBundleNames(projectDir: string, names: readonly string[]): string[] {
  const bundles: string[] = []
  for (const name of names) {
    try {
      const manifest = JSON.parse(readFileSync(
        join(projectDir, 'node_modules', ...name.split('/'), 'package.json'),
        'utf8',
      )) as { dsh?: { bundle?: unknown } }
      if (manifest.dsh?.bundle !== undefined) bundles.push(name)
    } catch { /* not installed or unreadable */ }
  }
  return bundles
}

/**
 * Install the default third-party plugins once, at latest published versions.
 * This is deliberately best effort: a network or build failure is logged and
 * retried after a day, and Desktop still starts with whatever is installed.
 */
function installDefaultThirdPartyPlugins(
  projectDir: string,
  runtime: { readonly node?: string; readonly nodeBin?: string; readonly pnpm?: string },
): void {
  const { node, pnpm } = runtime
  if (node === undefined || pnpm === undefined || !existsSync(node) || !existsSync(pnpm)) return
  const manifestPath = join(projectDir, 'package.json')
  if (!existsSync(manifestPath)) return
  let manifest: ProfileManifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ProfileManifest
  } catch {
    return
  }
  const dependencies = manifest.dependencies ?? {}
  const state = readDefaultPluginState(projectDir)
  if (state.completed === true) return
  if (state.nextRetryAt !== undefined && Date.parse(state.nextRetryAt) > Date.now()) return
  const installed: string[] = []
  const failed: string[] = []
  const env = defaultPluginEnv(runtime)
  for (const name of DEFAULT_THIRD_PARTY_PLUGINS) {
    if (dependencies[name] !== undefined) {
      installed.push(name)
      continue
    }
    const result = spawnSync(node, [pnpm, 'add', name + '@latest', '--save-exact'], {
      cwd: projectDir,
      env,
      encoding: 'utf8',
      timeout: 180_000,
      windowsHide: true,
    })
    if (result.status === 0) {
      installed.push(name)
    } else {
      failed.push(name)
      const detail = String(result.stderr ?? result.stdout ?? result.error ?? '').trim().slice(-400)
      console.warn('desktop project: default plugin ' + name + ' install failed: ' + detail)
    }
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ProfileManifest
    const bundles = manifest.dsh?.profile?.bundles
    if (Array.isArray(bundles)) {
      for (const name of installedBundleNames(projectDir, installed)) {
        if (!bundles.includes(name)) bundles.push(name)
      }
      writeJson(manifestPath, manifest)
    }
  } catch (error) {
    console.warn('desktop project: default plugin bundle reconciliation failed', error)
  }
  const nextState: DefaultPluginState = {
    completed: failed.length === 0,
    installed,
    failed,
    ...failed.length === 0 ? {} : { nextRetryAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() },
  }
  try {
    writeJson(join(projectDir, DEFAULT_PLUGIN_STATE), nextState)
  } catch (error) {
    console.warn('desktop project: default plugin state write failed', error)
  }
}

`

replaceOnce(
  '/** Create the first external plugin profile without running a package manager. */',
  `${functions}/** Create the first external plugin profile without running a package manager. */`,
  'default plugin functions',
)

fs.writeFileSync(file, text)
console.log('default plugins patch applied:', file)
