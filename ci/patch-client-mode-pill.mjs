// SPDX-License-Identifier: AGPL-3.0-or-later
// Move the DSH mode control into the desktop preload.
//
// This runs after `ci/fang-plugin.tgz` is extracted into src/apps/desktop.
// The prebuilt Fang plugin is immutable here: this patch never writes
// client.js or package.json. The client implementation is copied from
// ci/preload-mode-pill.ts and wired into the upstream preload entry.
import fs from 'node:fs'
import path from 'node:path'
import { loadRelease } from './release-config.mjs'

const root = process.argv[2] ?? 'src'
const release = loadRelease(process.cwd())
const appDir = path.join(root, 'apps', 'desktop')
const pluginDir = path.join(appDir, 'fang-plugin')
const packagePath = path.join(pluginDir, 'package.json')
const preloadPath = path.join(appDir, 'src', 'preload-app.ts')
const ipcPath = path.join(appDir, 'src', 'ipc.ts')
const mainPath = path.join(appDir, 'src', 'main.ts')
const pillSource = path.join(process.cwd(), 'ci', 'preload-mode-pill.ts')
const pillTarget = path.join(appDir, 'src', 'preload-mode-pill.ts')
const clientModeSource = path.join(process.cwd(), 'ci', 'client-mode')
const clientModeTarget = path.join(appDir, 'src', 'client-mode')
const asarSource = path.join(process.cwd(), 'ci', 'windows-asar-unpack.mjs')
const asarTarget = path.join(appDir, 'scripts', 'windows-asar-unpack.mjs')

function read(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
}
function write(file, text) {
  fs.writeFileSync(file, text)
}
function replaceOnce(text, from, to, label) {
  if (!text.includes(from)) throw new Error(`client mode pill: missing ${label}`)
  return text.replace(from, to)
}

// The release label lives in ci/release.json. The extracted tgz is normalized
// before this patch, so a mismatch is a build input error, not something to
// silently rewrite here.
const manifest = read(packagePath)
if (!manifest.includes(`"version": "${release.fangPackageVersion}"`)) {
  throw new Error(`client mode pill: Fang package version is not ${release.fangPackageVersion}`)
}

// Copy the client-owned implementation next to the upstream preload entry.
fs.copyFileSync(pillSource, pillTarget)

let preload = read(preloadPath)
const importAnchor = "import { installMandatoryUpdateOverlay } from './preload-mandatory-overlay.ts'"
if (!preload.includes("from './preload-mode-pill.ts'")) {
  preload = replaceOnce(
    preload,
    importAnchor,
    `${importAnchor}\nimport { installClientModePill } from './preload-mode-pill.ts'`,
    'preload import',
  )
}
const callAnchor = "  if (process.platform === 'win32') installMandatoryUpdateOverlay()"
if (!preload.includes('installClientModePill()')) {
  const call = "  if (location.protocol === `${SCHEME}:` && location.hostname === 'app' && process.isMainFrame) installClientModePill()"
  preload = replaceOnce(preload, callAnchor, `${callAnchor}\n${call}`, 'preload call')
}
write(preloadPath, preload)

// The mode backend and its native helper are client-owned. Copy the controller
// and helper next to main.ts, then wire IPC and main-process startup. Replacing
// the Fang plugin in a DSH profile can no longer remove the mode backend, and
// the plugin package itself is never used as the helper's home.
fs.cpSync(clientModeSource, clientModeTarget, { recursive: true })
for (const helper of [
  path.join(clientModeTarget, 'native', 'win32', 'weng-mode-helper.exe'),
  path.join(clientModeTarget, 'native', 'darwin', 'weng-mode-helper'),
]) {
  if (!fs.existsSync(helper)) throw new Error(`client mode helper missing: ${helper}`)
}
if (process.platform === 'darwin') {
  fs.chmodSync(path.join(clientModeTarget, 'native', 'darwin', 'weng-mode-helper'), 0o755)
}
fs.copyFileSync(asarSource, asarTarget)

// Electron Builder must copy the client-owned helper into Resources. Keeping
// this separate from the Fang resource tree is the release-level guarantee
// that the bundled plugin can be upgraded or removed independently.
const builderConfigPath = path.join(appDir, 'scripts', 'electron-builder-config.mjs')
let builderConfig = read(builderConfigPath)
if (!builderConfig.includes("to: 'client-mode/native'")) {
  builderConfig = replaceOnce(
    builderConfig,
    '    extraResources: [\n',
    "    extraResources: [\n      { from: fileURLToPath(new URL('../src/client-mode/native', import.meta.url)), to: 'client-mode/native' },\n",
    'client-mode native resource',
  )
  write(builderConfigPath, builderConfig)
}

let ipc = read(ipcPath)
if (!ipc.includes('dsh-desktop:dsh-mode-launch-launcher')) {
  if (!ipc.includes('dsh-desktop:dsh-mode-status')) {
    ipc = replaceOnce(
      ipc,
      "  boot: 'dsh-desktop:boot',\n",
      "  boot: 'dsh-desktop:boot',\n  dshModeStatus: 'dsh-desktop:dsh-mode-status',\n  dshModeSet: 'dsh-desktop:dsh-mode-set',\n  dshModeCancel: 'dsh-desktop:dsh-mode-cancel',\n  dshModeLaunchLauncher: 'dsh-desktop:dsh-mode-launch-launcher',\n",
      'ipc mode channels',
    )
  } else {
    ipc = replaceOnce(
      ipc,
      "  dshModeCancel: 'dsh-desktop:dsh-mode-cancel',\n",
      "  dshModeCancel: 'dsh-desktop:dsh-mode-cancel',\n  dshModeLaunchLauncher: 'dsh-desktop:dsh-mode-launch-launcher',\n",
      'ipc launcher channel',
    )
  }
}
write(ipcPath, ipc)

let mainSource = read(mainPath)
if (!mainSource.includes("import { spawn } from 'node:child_process'")) {
  mainSource = replaceOnce(
    mainSource,
    "import { installFileActions } from './file-actions.ts'",
    "import { spawn } from 'node:child_process'\nimport { installFileActions } from './file-actions.ts'",
    'main child process import',
  )
}
if (!mainSource.includes('existsSync')) {
  mainSource = replaceOnce(
    mainSource,
    "import { mkdirSync } from 'node:fs'",
    "import { existsSync, mkdirSync } from 'node:fs'",
    'main fs import',
  )
}
if (!mainSource.includes("from './client-mode/index.ts'")) {
  mainSource = replaceOnce(
    mainSource,
    "import { DesktopBackgroundNotice } from './background-notice.ts'",
    "import { DesktopBackgroundNotice } from './background-notice.ts'\nimport { createClientModeRuntime, unsupportedClientModeStatus } from './client-mode/index.ts'",
    'main client mode import',
  )
}
if (!mainSource.includes('applyStartupMode')) {
  if (!mainSource.includes('createClientModeRuntime(paths.profile)')) {
    mainSource = replaceOnce(
      mainSource,
      '  const manager = new DesktopProjectManager(paths, resources)\n',
      `  const manager = new DesktopProjectManager(paths, resources)
  const clientMode = createClientModeRuntime(paths.profile)
  void clientMode.controller.initialize()
    .then(() => clientMode.controller.applyStartupMode())
    .catch((error: unknown) => {
      console.warn('Client mode initialization failed:', error)
    })
`,
      'main client mode controller',
    )
  } else {
    mainSource = replaceOnce(
      mainSource,
      `  void clientMode.controller.initialize().catch((error: unknown) => {
    console.warn('Client mode initialization failed:', error)
  })
`,
      `  void clientMode.controller.initialize()
    .then(() => clientMode.controller.applyStartupMode())
    .catch((error: unknown) => {
      console.warn('Client mode initialization failed:', error)
    })
`,
      'main client mode startup mode',
    )
  }
}
if (!mainSource.includes('DESKTOP_IPC.dshModeStatus')) {
  const register = `  if (clientMode.controller.status().supported) {
    ipcMain.handle(DESKTOP_IPC.dshModeStatus, (event) => {
      assertMainApplication(event)
      return clientMode.controller.status()
    })
    ipcMain.handle(DESKTOP_IPC.dshModeSet, async (event, mode: unknown) => {
      assertMainApplication(event)
      if (mode !== 'standard' && mode !== 'performance' && mode !== 'hibernate') {
        return { ...clientMode.controller.status(), ok: false, error: 'invalid-mode' }
      }
      return await clientMode.controller.setMode(mode)
    })
    ipcMain.handle(DESKTOP_IPC.dshModeCancel, async (event) => {
      assertMainApplication(event)
      return await clientMode.controller.cancel()
    })
  } else {
    ipcMain.handle(DESKTOP_IPC.dshModeStatus, (event) => {
      assertMainApplication(event)
      return unsupportedClientModeStatus()
    })
    ipcMain.handle(DESKTOP_IPC.dshModeSet, (event) => {
      assertMainApplication(event)
      return unsupportedClientModeStatus()
    })
    ipcMain.handle(DESKTOP_IPC.dshModeCancel, (event) => {
      assertMainApplication(event)
      return unsupportedClientModeStatus()
    })
  }
`
  mainSource = replaceOnce(
    mainSource,
    '  installFileActions(assertMainApplication, () => hostUrl)\n',
    `  installFileActions(assertMainApplication, () => hostUrl)\n${register}`,
    'main client mode ipc',
  )
}
if (!mainSource.includes('DESKTOP_IPC.dshModeLaunchLauncher')) {
  const launchHandler = `    ipcMain.handle(DESKTOP_IPC.dshModeLaunchLauncher, (event, mode: unknown) => {
      assertMainApplication(event)
      if (process.platform !== 'win32') return { ok: false, error: 'unsupported-platform' }
      if (mode !== 'performance' && mode !== 'hibernate') return { ok: false, error: 'invalid-mode' }
      const launcher = app.isPackaged
        ? join(process.resourcesPath, '..', '性能模式—启动器.exe')
        : join(app.getAppPath(), 'launcher', '性能模式—启动器.exe')
      if (!existsSync(launcher)) return { ok: false, error: 'launcher-missing' }
      const quote = (value: string): string => String(value).replaceAll("'", "''")
      const argumentsList = ["'--instance'", "'" + quote(process.env.JIAOSHOUJIA_INSTANCE_ID ?? '') + "'", "'--mode'", "'" + quote(String(mode)) + "'"].join(',')
      const command = "Start-Process -FilePath '" + quote(launcher) + "' -ArgumentList @(" + argumentsList + ") -Verb RunAs"
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref()
      return { ok: true }
    })
`
  mainSource = replaceOnce(
    mainSource,
    `    ipcMain.handle(DESKTOP_IPC.dshModeCancel, async (event) => {
      assertMainApplication(event)
      return await clientMode.controller.cancel()
    })
`,
    `    ipcMain.handle(DESKTOP_IPC.dshModeCancel, async (event) => {
      assertMainApplication(event)
      return await clientMode.controller.cancel()
    })
${launchHandler}`,
    'main mode launcher ipc',
  )
}
write(mainPath, mainSource)

console.log('client mode pill applied:', packagePath, preloadPath, pillTarget, clientModeTarget, mainPath)
