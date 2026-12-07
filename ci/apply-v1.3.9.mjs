// SPDX-License-Identifier: AGPL-3.0-or-later
// Release overlay for 脚手架+ v1.3.9.
//
// The upstream desktop config keeps its own kernel version; the Weng naming
// patch pins the release label to v1.2.3 and only ships the Fang bundle on
// Windows. This overlay moves the label to v1.3.9 and ships the same bundle
// (plus the native macOS launcher) in both installers. It runs after
// 0002-v1.2.3-naming.patch and fails loudly if the expected lines move.
import fs from 'node:fs'
import path from 'node:path'
import { loadRelease } from './release-config.mjs'

const root = process.argv[2] ?? 'src'
const release = loadRelease(process.cwd())
const file = path.join(root, 'apps', 'desktop', 'scripts', 'electron-builder-config.mjs')
let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')

function replaceOnce(from, to, label) {
  if (!text.includes(from)) throw new Error(`v1.3.9 overlay: missing ${label}`)
  text = text.replace(from, to)
}

replaceOnce("version: '1.2.3'", `version: '${release.desktopVersion}'`, 'release version')
replaceOnce('脚手架Plus-1.2.3-', `脚手架Plus-${release.desktopVersion}-`, 'artifact name')

const windowsOnlyResources = `      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../fang-plugin', import.meta.url)), to: 'fang-plugin' }] : []),
      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../fang-web-entry', import.meta.url)), to: 'fang-web-entry' }] : []),`

const bothPlatformResources = `      { from: fileURLToPath(new URL('../fang-plugin', import.meta.url)), to: 'fang-plugin' },
      { from: fileURLToPath(new URL('../fang-web-entry', import.meta.url)), to: 'fang-web-entry' },
      ...(packagesWindows ? [] : [{ from: fileURLToPath(new URL('../launcher/性能模式—启动器.app', import.meta.url)), to: 'launcher/性能模式—启动器.app' }]),`

replaceOnce(windowsOnlyResources, bothPlatformResources, 'Windows-only Fang resources')

// P0-05: ship the archive engine beside the launcher so the UI can invoke a
// real tar/manifest pipeline instead of exposing an inert ArchiveGB field.
replaceOnce(
  "    extraFiles: packagesWindows\n      ? [{ from: fileURLToPath(new URL('../launcher/性能模式—启动器.exe', import.meta.url)), to: '性能模式—启动器.exe' }]\n      : [],",
  "    extraFiles: packagesWindows\n      ? [\n          { from: fileURLToPath(new URL('../launcher/性能模式—启动器.exe', import.meta.url)), to: '性能模式—启动器.exe' },\n          { from: fileURLToPath(new URL('../launcher/archive', import.meta.url)), to: 'archive' },\n        ]\n      : [],",
  'launcher extraFiles archive',
)

// Unpack the complete Windows CUA package, not only native/bin. Electron's
// resolver otherwise sees the physical package directory without package.json
// and fails with "Cannot find package '@deepseek-ai/dsh-cua-windows'".
replaceOnce(
  "    '**/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/**/*']",
  "    '**/node_modules/@deepseek-ai/dsh-cua-windows/**/*']",
  'CUA package unpack glob',
)

// Re-run the generic package-completion pass before verification. The CUA glob
// above fixes one package; this pass prevents the same missing package.json/lib
// failure for any other partially unpacked native package.
const asarImport = "import { prepareWindowsAsarUnpack, verifyWindowsAsarUnpack } from './windows-asar-unpack.mjs'"
if (text.includes(asarImport)) {
  replaceOnce(
    asarImport,
    "import { completeUnpackedNodePackages, prepareWindowsAsarUnpack, verifyWindowsAsarUnpack } from './windows-asar-unpack.mjs'",
    'ASAR completion import',
  )
}
const asarVerify = "      if (packagesWindows && unsigned) await verifyWindowsAsarUnpack(buildPaths.dsh, resourcesDir, windowsCode)"
if (text.includes(asarVerify) && !text.includes('completeUnpackedNodePackages(buildPaths.dsh, resourcesDir)')) {
  replaceOnce(
    asarVerify,
    "      if (packagesWindows) await completeUnpackedNodePackages(buildPaths.dsh, resourcesDir)\n" + asarVerify,
    'ASAR completion call',
  )
}

fs.writeFileSync(file, text)

// Xcode 16.4 / Swift 6 rejects capturing the actor-isolated `enclosing`
// wrapper inside the WindowGeometry.resolve closure. Read its bounds first and
// capture the Sendable CGRect instead.
const axWorkerFile = path.join(root, 'packages', 'experimental', 'cua-macos', 'native', 'Sources', 'CuaNative', 'AXWorker.swift')
let axWorker = fs.readFileSync(axWorkerFile, 'utf8').replace(/\r\n/g, '\n')
const captureEnclosing = 'window = try WindowGeometry.resolve(owner: identity, windowID: enclosing.id) { try ax().bounds(enclosing.element) }'
const captureBounds = 'let enclosingBounds = try ax().bounds(enclosing.element)\n                window = try WindowGeometry.resolve(owner: identity, windowID: enclosing.id) { enclosingBounds }'
if (!axWorker.includes(captureEnclosing)) throw new Error('v1.3.9 overlay: missing AXWorker enclosing capture')
axWorker = axWorker.replace(captureEnclosing, captureBounds)
fs.writeFileSync(axWorkerFile, axWorker)

function replaceText(source, from, to, label) {
  if (!source.includes(from)) throw new Error(`v1.3.9 overlay: missing ${label}`)
  return source.replace(from, to)
}

// Move the TimeMachine caption button into the Windows 应用 menu, next to
// 开发者工具. The plugin keeps its caption fallback for other hosts.
const mainFile = path.join(root, 'apps', 'desktop', 'src', 'main.ts')
let main = fs.readFileSync(mainFile, 'utf8').replace(/\r\n/g, '\n')
main = replaceText(
  main,
  'const applicationItems = (): MenuItemConstructorOptions[] => [',
  'const applicationItems = (timeMachine = false): MenuItemConstructorOptions[] => [',
  'application menu signature',
)
const devToolsLine = "    { role: 'toggleDevTools', label: currentDesktopLocale().messages.toggleDevToolsMenu },"
const restoreItem = `${devToolsLine}
    ...(timeMachine ? [{
      label: currentDesktopLocale().messages.restorePointMenu,
      click: () => {
        if (mainWindow === undefined) return
        void mainWindow.webContents.executeJavaScript('window.__DSH_TIMEMACHINE_OPEN__?.()', true)
          .catch((error: unknown) => { console.error('desktop restore point:', error) })
      },
    }] : []),`
main = replaceText(main, devToolsLine, restoreItem, 'Developer tools menu item')
main = replaceText(
  main,
  "name === 'application' ? applicationItems() : [",
  "name === 'application' ? applicationItems(process.platform === 'win32') : [",
  'Windows application menu call',
)
fs.writeFileSync(mainFile, main)

const preloadMenuFile = path.join(root, 'apps', 'desktop', 'src', 'preload-menu.ts')
let preloadMenu = fs.readFileSync(preloadMenuFile, 'utf8').replace(/\r\n/g, '\n')
const captionAnchor = "    :host-context(html[data-input-modality='pointer']) button:focus-visible { outline-color: transparent; }"
preloadMenu = replaceText(
  preloadMenu,
  captionAnchor,
  `${captionAnchor}
    /* The host 应用 menu owns this entry; keep the plugin's caption fallback out of the title bar. */
    [data-timemachine-caption] { display: none !important; }`,
  'caption menu style',
)
fs.writeFileSync(preloadMenuFile, preloadMenu)

const localeFile = path.join(root, 'apps', 'desktop', 'src', 'locale.ts')
let locale = fs.readFileSync(localeFile, 'utf8').replace(/\r\n/g, '\n')
for (const [current, added] of [
  ['Developer tools', 'Restore Point'],
  ['开发者工具', '还原点'],
  ['開発者ツール', '復元ポイント'],
  ['Herramientas de desarrollo', 'Punto de restauración'],
  ['Outils de développement', 'Point de restauration'],
  ['Entwicklertools', 'Wiederherstellungspunkt'],
  ['Инструменты разработчика', 'Точка восстановления'],
  ['Ferramentas do desenvolvedor', 'Ponto de restauração'],
]) {
  const line = `  toggleDevToolsMenu: '${current}',`
  locale = replaceText(locale, line, `${line}\n  restorePointMenu: '${added}',`, `locale ${current}`)
}
fs.writeFileSync(localeFile, locale)

console.log('release overlay applied:', release.desktopVersion, file, axWorkerFile, mainFile, preloadMenuFile, localeFile)
