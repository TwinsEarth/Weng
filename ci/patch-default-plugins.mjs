// SPDX-License-Identifier: AGPL-3.0-or-later
// First-launch installation of the default third-party plugin set.
//
// The desktop profile is initialized without a package manager. This patch adds
// a best-effort `pnpm add <pkg>@latest --save-exact` bootstrap after the
// bundled Fang fallback is copied, then reconciles dsh.profile.bundles from the
// installed package manifests. The runner is launched through Electron's Node
// mode, so a packaged client does not relaunch itself instead of running pnpm.
// A failed run never blocks Desktop startup and is retried after 30 minutes.
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2] ?? 'src'
const file = path.join(root, 'apps', 'desktop', 'src', 'project-manager.ts')
let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')

function replaceOnce(from, to, label) {
  if (!text.includes(from)) throw new Error(`default plugins patch: missing ${label}`)
  text = text.replace(from, to)
}
replaceOnce(
  "  if (resourcesPath === undefined || resourcesPath === '') return\n  if (!installResourceBundle(resourcesPath, projectDir, BUNDLED_FANG_RESOURCE, BUNDLED_FANG_PLUGIN)) return",
  "  if (resourcesPath === undefined || resourcesPath === '') return\n  const bundledFangMarker = join(projectDir, '.weng-bundled-fang.json')\n  if (existsSync(bundledFangMarker)) return\n  if (!installResourceBundle(resourcesPath, projectDir, BUNDLED_FANG_RESOURCE, BUNDLED_FANG_PLUGIN)) return",
  'bundled Fang one-time marker',
)

replaceOnce("import { join } from 'node:path'", "import { spawn } from 'node:child_process'\nimport { dirname, join } from 'node:path'", 'path import')

replaceOnce(
  '  rmSync,\n',
  '  renameSync,\n  rmSync,\n',
  'fs rename import',
)

replaceOnce(
  "type ProfileManifest = { dsh?: { profile?: { bundles?: string[] } } }",
  "type ProfileManifest = { dependencies?: Record<string, string>, dsh?: { profile?: { bundles?: string[] } } }",
  'profile manifest type',
)

replaceOnce(
  "const BUNDLED_FANG_ENTRY_RESOURCE = 'fang-web-entry'",
  "const BUNDLED_FANG_ENTRY_RESOURCE = 'fang-web-entry'\nconst DEFAULT_THIRD_PARTY_PLUGINS = [\n  '@twinsearth/fang-dsh-plugin',\n  '@twinsearth/w2m-dsh-plugin',\n  '@twinsearth/timemachine-dsh-plugin',\n  '@twinsearth/ai-prison-dsh-plugin',\n  '@twinsearth/dsh-2xray',\n  '@xmanrui/dsh-im',\n  'dshmarket',\n]\nconst BUNDLED_PLUGIN = '@twinsearth/fang-dsh-plugin'\nconst DEFAULT_PLUGIN_STATE = '.weng-default-plugins.json'\nconst DEFAULT_PLUGIN_STATE_SCHEMA = 2",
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

// Never replace a newer profile copy with the older bundled fallback. Stage
// the copy first so a failed cpSync cannot leave a half-installed helper.
replaceOnce(
  "  if (sourceVersion !== '' && sourceVersion !== targetVersion) {\n    rmSync(target, { recursive: true, force: true })\n    mkdirSync(join(projectDir, 'node_modules', ...packageName.split('/').slice(0, -1)), { recursive: true })\n    cpSync(source, target, { recursive: true })\n  }",
  "  if (sourceVersion !== '' && (targetVersion === '' || comparePackageVersions(sourceVersion, targetVersion) > 0)) {\n    const parent = join(projectDir, 'node_modules', ...packageName.split('/').slice(0, -1))\n    mkdirSync(parent, { recursive: true })\n    const staging = join(parent, `.weng-install-${process.pid}-${Date.now()}-${packageName.split('/').at(-1) ?? 'bundle'}`)\n    const backup = join(parent, `.weng-backup-${process.pid}-${Date.now()}-${packageName.split('/').at(-1) ?? 'bundle'}`)\n    rmSync(staging, { recursive: true, force: true })\n    rmSync(backup, { recursive: true, force: true })\n    cpSync(source, staging, { recursive: true, preserveTimestamps: true })\n    try { renameSync(target, backup) } catch { /* target may not exist */ }\n    try {\n      renameSync(staging, target)\n    } catch (error) {\n      try { renameSync(backup, target) } catch { /* keep the original error */ }\n      throw error\n    }\n    try { rmSync(backup, { recursive: true, force: true }) } catch { /* a locked old copy must not fail the install */ }\n  }",
  'bundled downgrade guard and atomic install',
)

replaceOnce(
  "  installResourceBundle(resourcesPath, projectDir, BUNDLED_FANG_ENTRY_RESOURCE, BUNDLED_FANG_ENTRY)\n  const manifestPath = join(projectDir, 'package.json')",
  "  installResourceBundle(resourcesPath, projectDir, BUNDLED_FANG_ENTRY_RESOURCE, BUNDLED_FANG_ENTRY)\n  let bundledVersion = ''\n  try {\n    bundledVersion = String((JSON.parse(readFileSync(join(projectDir, 'node_modules', ...BUNDLED_FANG_PLUGIN.split('/'), 'package.json'), 'utf8')) as { version?: unknown }).version ?? '')\n  } catch { /* the copied bundle is best effort */ }\n  const manifestPath = join(projectDir, 'package.json')",
  'bundled version read',
)

replaceOnce(
  "  const bundles = manifest.dsh?.profile?.bundles\n  if (!Array.isArray(bundles) || bundles.includes(BUNDLED_FANG_PLUGIN)) return\n  bundles.push(BUNDLED_FANG_PLUGIN)\n  writeJson(manifestPath, manifest)",
  "  // EB-06: a bundle declaration without a dependency is a half-install. The\n  // default-plugin bootstrap must see the dependency and skip the online add.\n  if (bundledVersion !== '') {\n    manifest.dependencies = manifest.dependencies ?? {}\n    manifest.dependencies[BUNDLED_FANG_PLUGIN] = bundledVersion\n  }\n  const bundles = manifest.dsh?.profile?.bundles\n  if (!Array.isArray(bundles)) {\n    manifest.dsh = manifest.dsh ?? {}\n    manifest.dsh.profile = manifest.dsh.profile ?? {}\n    manifest.dsh.profile.bundles = [BUNDLED_FANG_PLUGIN]\n  } else if (!bundles.includes(BUNDLED_FANG_PLUGIN)) {\n    bundles.push(BUNDLED_FANG_PLUGIN)\n  }\n  writeJson(manifestPath, manifest)\n  if (bundledVersion !== '') {\n    try {\n      writeJson(join(projectDir, 'bundle-provenance.json'), {\n        [BUNDLED_FANG_PLUGIN]: { version: bundledVersion, source: 'bundled', installedAt: new Date().toISOString() },\n      })\n    } catch { /* provenance is diagnostic; never block first window */ }\n  }\n  if (bundledVersion !== '') {\n    try { writeJson(join(projectDir, '.weng-bundled-fang.json'), { version: bundledVersion, installedAt: new Date().toISOString() }) } catch { /* marker is best effort */ }\n  }",
  'bundled dependency write',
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
  schema?: number
  completed?: boolean
  startedAt?: string
  installed?: string[]
  failed?: string[]
  pending?: string[]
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
  // Packaged desktop points node at the Electron executable. Without this
  // switch the detached runner starts a second client window instead of Node,
  // leaving only the bundled Fang plugin installed. The runner's pnpm child
  // inherits this variable, so it also executes pnpm.mjs with Node semantics.
  env.ELECTRON_RUN_AS_NODE = '1'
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

function readInstalledPluginVersion(projectDir: string, name: string): string {
  try {
    const manifest = JSON.parse(readFileSync(
      join(projectDir, 'node_modules', ...name.split('/'), 'package.json'),
      'utf8',
    )) as { version?: unknown }
    return String(manifest.version ?? '')
  } catch {
    return ''
  }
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

function reconcileDefaultBundles(projectDir: string, names: readonly string[]): void {
  try {
    const manifest = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8')) as ProfileManifest
    const bundles = manifest.dsh?.profile?.bundles
    if (!Array.isArray(bundles)) return
    for (const name of installedBundleNames(projectDir, names)) {
      if (!bundles.includes(name)) bundles.push(name)
    }
    writeJson(join(projectDir, 'package.json'), manifest)
  } catch (error) {
    console.warn('desktop project: default plugin bundle reconciliation failed', error)
  }
}

const DEFAULT_PLUGIN_RUNNER = [
  'const fs = require("node:fs")',
  'const path = require("node:path")',
  'const { spawnSync } = require("node:child_process")',
  'const [projectDir, node, pnpm, statePath, ...names] = process.argv.slice(2)',
  'const manifestPath = path.join(projectDir, "package.json")',
  'function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return undefined } }',
  'function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\\n") }',
  'const installed = []',
  'const failed = []',
  'for (const name of names) {',
  '  const spec = name + "@latest"',
  '  const result = spawnSync(node, [pnpm, "add", spec, "--save-exact"], { cwd: projectDir, env: process.env, encoding: "utf8", timeout: 180000, windowsHide: true })',
  '  if (result.status === 0) { installed.push(name) } else { failed.push(name); console.warn("default plugin " + name + " install failed: " + String(result.stderr || result.stdout || result.error || "").slice(-400)) }',
  '}',
  'const latest = readJson(manifestPath) || {}',
  'const bundles = latest.dsh && latest.dsh.profile && latest.dsh.profile.bundles',
  'if (Array.isArray(bundles)) {',
  '  for (const name of installed) {',
  '    const pkg = readJson(path.join(projectDir, "node_modules", ...name.split("/"), "package.json"))',
  '    if (pkg && pkg.dsh && pkg.dsh.bundle !== undefined && !bundles.includes(name)) bundles.push(name)',
  '  }',
  '  writeJson(manifestPath, latest)',
  '}',
  'const next = { schema: 2, completed: failed.length === 0, installed, failed }',
  'if (failed.length > 0) next.nextRetryAt = new Date(Date.now() + 1800000).toISOString()',
  'writeJson(statePath, next)',
].join('\n')

/**
 * Schedule the default third-party plugin bootstrap after the first window is
 * up. The runner is a detached Node process; the desktop main process never
 * blocks on pnpm. Missing plugins are retried on later launches. Bundled Fang
 * is skipped entirely: its profile copy and package.json dependency are written
 * together by installBundledFangPlugin.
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
  const pending: string[] = []
  for (const name of DEFAULT_THIRD_PARTY_PLUGINS) {
    if (name === BUNDLED_PLUGIN) continue
    const declared = dependencies[name]
    const installedVersion = readInstalledPluginVersion(projectDir, name)
    if (declared !== undefined && installedVersion !== '' && installedVersion === declared) continue
    pending.push(name)
  }
  const state = readDefaultPluginState(projectDir)
  const schemaMatches = state.schema === DEFAULT_PLUGIN_STATE_SCHEMA
  if (state.completed === true && schemaMatches && pending.length === 0) return
  // v1.5.1 wrote a state file without a schema and could leave startedAt
  // behind after a runner that never executed. A schema mismatch deliberately
  // bypasses both locks so the fixed bootstrap runs once on upgrade.
  if (schemaMatches && state.nextRetryAt !== undefined && Date.parse(state.nextRetryAt) > Date.now()) return
  if (schemaMatches && state.startedAt !== undefined && Date.now() - Date.parse(state.startedAt) < 60 * 60 * 1000) return
  if (pending.length === 0) {
    reconcileDefaultBundles(projectDir, DEFAULT_THIRD_PARTY_PLUGINS)
    try {
      writeJson(join(projectDir, DEFAULT_PLUGIN_STATE), {
        schema: DEFAULT_PLUGIN_STATE_SCHEMA,
        completed: true,
        installed: DEFAULT_THIRD_PARTY_PLUGINS,
        failed: [],
      } satisfies DefaultPluginState)
    } catch (error) {
      console.warn('desktop project: default plugin state write failed', error)
    }
    return
  }
  const runnerPath = join(projectDir, '.weng-default-plugins-runner.cjs')
  const statePath = join(projectDir, DEFAULT_PLUGIN_STATE)
  try {
    writeFileSync(runnerPath, DEFAULT_PLUGIN_RUNNER, 'utf8')
    writeJson(statePath, {
      schema: DEFAULT_PLUGIN_STATE_SCHEMA,
      completed: false,
      startedAt: new Date().toISOString(),
      pending,
    } satisfies DefaultPluginState)
  } catch (error) {
    console.warn('desktop project: default plugin runner write failed', error)
    return
  }
  let logFd = -1
  try {
    logFd = openSync(join(projectDir, '.weng-default-plugins.log'), 'a')
  } catch { /* diagnostics must not block the install */ }
  try {
    const child = spawn(node, [
      runnerPath,
      projectDir,
      node,
      pnpm,
      statePath,
      ...pending,
    ], {
      cwd: projectDir,
      env: defaultPluginEnv(runtime),
      detached: true,
      stdio: ['ignore', logFd >= 0 ? logFd : 'ignore', logFd >= 0 ? logFd : 'ignore'],
      windowsHide: true,
    })
    child.unref()
  } catch (error) {
    console.warn('desktop project: default plugin runner spawn failed', error)
    try {
      writeJson(statePath, {
        schema: DEFAULT_PLUGIN_STATE_SCHEMA,
        completed: false,
        failed: pending,
        nextRetryAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      } satisfies DefaultPluginState)
    } catch { /* the next first-window attempt can still retry */ }
  } finally {
    if (logFd >= 0) {
      try { closeSync(logFd) } catch { /* the child owns its duplicate */ }
    }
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

