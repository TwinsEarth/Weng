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

const root = process.argv[2] ?? 'src'
const appDir = path.join(root, 'apps', 'desktop')
const pluginDir = path.join(appDir, 'fang-plugin')
const clientPath = path.join(pluginDir, 'client.js')
const packagePath = path.join(pluginDir, 'package.json')
const preloadPath = path.join(appDir, 'src', 'preload-app.ts')
const pillSource = path.join(process.cwd(), 'ci', 'preload-mode-pill.ts')
const pillTarget = path.join(appDir, 'src', 'preload-mode-pill.ts')

function read(file) {
  return fs.readFileSync(file, 'utf8')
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

// The installer check requires the bundled Fang package to report 1.3.5.
let manifest = read(packagePath)
if (manifest.includes('"version": "1.3.3"')) {
  manifest = replaceOnce(manifest, '"version": "1.3.3"', '"version": "1.3.5"', 'Fang package version')
  write(packagePath, manifest)
}
if (!manifest.includes('"version": "1.3.5"')) throw new Error('client mode pill: Fang package version is not 1.3.5')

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

console.log('client mode pill applied:', clientPath, packagePath, preloadPath, pillTarget)
