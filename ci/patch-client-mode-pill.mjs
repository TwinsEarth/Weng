// SPDX-License-Identifier: AGPL-3.0-or-later
// Move the DSH mode control out of the Fang panel and into the desktop preload.
//
// This runs after `ci/fang-plugin.tgz` is extracted into src/apps/desktop. It
// keeps the prebuilt plugin bundle intact except for removing the injected
// panel button / bottom pill and lifting the remaining diagnostics dock above
// the client-owned pill. The client implementation is copied from
// ci/preload-mode-pill.ts and wired into the upstream preload entry.
import fs from 'node:fs'
import path from 'node:path'
import { loadRelease } from './release-config.mjs'

const root = process.argv[2] ?? 'src'
const release = loadRelease(process.cwd())
const appDir = path.join(root, 'apps', 'desktop')
const pluginDir = path.join(appDir, 'fang-plugin')
const clientPath = path.join(pluginDir, 'client.js')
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

let client = read(clientPath)

// Remove the panel-header mode button entirely. The supported-mode guard is
// the only occurrence of this block; keep the following safe-mode button.
if (client.includes("dataBtnId: 'M-10'")) {
  const withoutHeader = client.replace(
    /\n\s*dshMode\?\.supported === true[\s\S]*?\n\s*: null,\n(\s*S\.safeMode\?\.data\?\.safeMode)/,
    '\n$1',
  )
  if (withoutHeader === client) throw new Error('client mode pill: could not remove panel header button')
  client = withoutHeader
}
if (client.includes("dataBtnId: 'M-10'")) throw new Error('client mode pill: panel header button still present')

// Remove the plugin-owned bottom pill mount and its cleanup.
if (client.includes('const unmountModePill = mountModeLauncherPill(app, dock, doc)')) {
  client = replaceOnce(
    client,
    "      const unmountModePill = mountModeLauncherPill(app, dock, doc)\n",
    '',
    'bottom pill mount',
  )
}
if (client.includes('        unmountModePill()\n')) {
  client = replaceOnce(client, '        unmountModePill()\n', '', 'bottom pill cleanup')
}

// Keep the remaining diagnostics dock above the client-owned pill.
const dockBefore = `      dock.id = 'fang-bottom-dock'
      dock.setAttribute('data-zone', 'bottom-dock')
      Object.assign(dock.style, {
        position: 'fixed', right: '16px', bottom: '16px', zIndex: '9999',`
const dockAfter = `      dock.id = 'fang-bottom-dock'
      dock.setAttribute('data-zone', 'bottom-dock')
      Object.assign(dock.style, {
        position: 'fixed', right: '16px', bottom: '64px', zIndex: '9999',`
if (client.includes(dockBefore)) client = replaceOnce(client, dockBefore, dockAfter, 'diagnostics dock position')

const overlayBefore = `      overlay.id = 'fang-diag-panel'
      overlay.hidden = true
      Object.assign(overlay.style, {
        position: 'absolute', right: '16px', bottom: '62px', zIndex: '9999',`
const overlayAfter = `      overlay.id = 'fang-diag-panel'
      overlay.hidden = true
      Object.assign(overlay.style, {
        position: 'absolute', right: '16px', bottom: '112px', zIndex: '9999',`
if (client.includes(overlayBefore)) client = replaceOnce(client, overlayBefore, overlayAfter, 'diagnostics panel position')

write(clientPath, client)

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
// next to main.ts, then wire IPC and main-process startup. Replacing the Fang
// plugin in a DSH profile can no longer remove the mode backend.
fs.cpSync(clientModeSource, clientModeTarget, { recursive: true })
fs.copyFileSync(asarSource, asarTarget)

let ipc = read(ipcPath)
if (!ipc.includes('dsh-desktop:dsh-mode-status')) {
  ipc = replaceOnce(
    ipc,
    "  boot: 'dsh-desktop:boot',\n",
    "  boot: 'dsh-desktop:boot',\n  dshModeStatus: 'dsh-desktop:dsh-mode-status',\n  dshModeSet: 'dsh-desktop:dsh-mode-set',\n  dshModeCancel: 'dsh-desktop:dsh-mode-cancel',\n",
    'ipc mode channels',
  )
}
write(ipcPath, ipc)

let mainSource = read(mainPath)
if (!mainSource.includes("from './client-mode/index.ts'")) {
  mainSource = replaceOnce(
    mainSource,
    "import { DesktopBackgroundNotice } from './background-notice.ts'",
    "import { DesktopBackgroundNotice } from './background-notice.ts'\nimport { createClientModeRuntime, unsupportedClientModeStatus } from './client-mode/index.ts'",
    'main client mode import',
  )
}
if (!mainSource.includes('createClientModeRuntime(paths.profile)')) {
  mainSource = replaceOnce(
    mainSource,
    '  const manager = new DesktopProjectManager(paths, resources)\n',
    `  const manager = new DesktopProjectManager(paths, resources)
  const clientMode = createClientModeRuntime(paths.profile)
  void clientMode.controller.initialize().catch((error: unknown) => {
    console.warn('Client mode initialization failed:', error)
  })
`,
    'main client mode controller',
  )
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
write(mainPath, mainSource)

console.log('client mode pill applied:', clientPath, packagePath, preloadPath, pillTarget, clientModeTarget, mainPath)
