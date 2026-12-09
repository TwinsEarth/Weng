// SPDX-License-Identifier: AGPL-3.0-or-later
// Add the shell-installer updater to Settings > General > Version & updates.
//
// The upstream `electron-updater` pipeline needs a signed build with
// `app-update.yml`; release installers here are unsigned and use GitHub Release
// assets instead. This overlay copies a small main-process downloader and a
// settings row, then wires them through IPC and preload. It never disables the
// existing update coordinator.
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2] ?? 'src'
const appDir = path.join(root, 'apps', 'desktop')
const settingsDir = path.join(root, 'packages', 'client', 'ui-settings-general', 'src')
const sourceDir = path.join(process.cwd(), 'ci', 'client-update')

function read(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
}
function write(file, text) {
  fs.writeFileSync(file, text)
}
function replaceOnce(text, from, to, label) {
  if (!text.includes(from)) throw new Error(`client update: missing ${label}`)
  return text.replace(from, to)
}

// Main-process downloader and the settings row stay byte-identical to the
// reviewed local implementation.
fs.mkdirSync(path.join(appDir, 'src'), { recursive: true })
fs.copyFileSync(path.join(sourceDir, 'client-update.ts'), path.join(appDir, 'src', 'client-update.ts'))
fs.copyFileSync(path.join(sourceDir, 'install-handoff.ts'), path.join(appDir, 'src', 'install-handoff.ts'))
fs.copyFileSync(path.join(sourceDir, 'ClientUpdateRow.tsx'), path.join(settingsDir, 'client', 'ClientUpdateRow.tsx'))
fs.copyFileSync(path.join(sourceDir, 'ClientUpdateRow.module.css'), path.join(settingsDir, 'client', 'ClientUpdateRow.module.css'))

// IPC channel names.
const ipcPath = path.join(appDir, 'src', 'ipc.ts')
let ipc = read(ipcPath)
if (!ipc.includes('clientUpdatesList')) {
  ipc = replaceOnce(
    ipc,
    "  updatesPresentation: 'dsh-desktop:updates-presentation',\n",
    "  updatesPresentation: 'dsh-desktop:updates-presentation',\n  clientUpdatesList: 'dsh-desktop:client-updates-list',\n  clientUpdatesDownload: 'dsh-desktop:client-updates-download',\n  clientUpdatesCancel: 'dsh-desktop:client-updates-cancel',\n  clientUpdatesProgress: 'dsh-desktop:client-updates-progress',\n",
    'IPC channel names',
  )
}
if (!ipc.includes('export interface ClientReleaseAsset')) {
  ipc = replaceOnce(
    ipc,
    '/** Product documents cannot supply update versions, package URLs, or installation authorization. */\nexport interface DshDesktopProductApi {',
    `/** One public installer the settings row can offer for this host. */
export interface ClientReleaseAsset {
  readonly name: string
  readonly url: string
  readonly size: number
}

/** One public client release selected for this host. */
export interface ClientReleaseView {
  readonly version: string
  readonly publishedAt: string
  readonly prerelease: boolean
  readonly asset: ClientReleaseAsset
}

/** Installed shell version and the public installers newer than it. */
export interface ClientUpdateSnapshot {
  readonly currentVersion: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly latest?: ClientReleaseView
  readonly releases: readonly ClientReleaseView[]
}

/** One-click installer download feedback. */
export interface ClientUpdateProgress {
  readonly phase: 'downloading' | 'queued' | 'opening' | 'error'
  readonly version: string
  readonly percent?: number
  readonly message?: string
  readonly source?: 'github' | 'relay'
  readonly queuePosition?: number
  readonly queueTotal?: number
}

/** Product documents cannot supply update versions, package URLs, or installation authorization. */
export interface DshDesktopProductApi {`,
    'IPC update types',
  )
}
if (!ipc.includes('readonly clientUpdates:')) {
  ipc = replaceOnce(
    ipc,
    '    subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void\n  }\n}',
    `    subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
  }
  /** Public client installers; main selects and downloads them, the renderer never supplies a URL. */
  readonly clientUpdates: {
    list(): Promise<ClientUpdateSnapshot>
    download(version: string): Promise<void>
    cancel(): Promise<void>
    subscribe(listener: (state: ClientUpdateProgress) => void): () => void
  }
}`,
    'IPC product API',
  )
}
write(ipcPath, ipc)

// Preload bridge.
const preloadPath = path.join(appDir, 'src', 'preload-app.ts')
let preload = read(preloadPath)
if (!preload.includes('clientUpdates:')) {
  preload = replaceOnce(
    preload,
    `        ipcRenderer.on(DESKTOP_IPC.updatesPresentation, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.updatesPresentation, handle) }
      },
    },`,
    `        ipcRenderer.on(DESKTOP_IPC.updatesPresentation, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.updatesPresentation, handle) }
      },
    },
    clientUpdates: {
      list: () => ipcRenderer.invoke(DESKTOP_IPC.clientUpdatesList) as Promise<import('./ipc.ts').ClientUpdateSnapshot>,
      download: version => ipcRenderer.invoke(DESKTOP_IPC.clientUpdatesDownload, version) as Promise<void>,
      cancel: () => ipcRenderer.invoke(DESKTOP_IPC.clientUpdatesCancel) as Promise<void>,
      subscribe(listener) {
        const handle = (_event: Electron.IpcRendererEvent, state: import('./ipc.ts').ClientUpdateProgress): void => { listener(state) }
        ipcRenderer.on(DESKTOP_IPC.clientUpdatesProgress, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.clientUpdatesProgress, handle) }
      },
    },`,
    'preload bridge',
  )
}
write(preloadPath, preload)

// Main-process handlers.
const mainPath = path.join(appDir, 'src', 'main.ts')
let mainSource = read(mainPath)
if (!mainSource.includes("from './client-update.ts'")) {
  mainSource = replaceOnce(
    mainSource,
    "import { DesktopBackgroundNotice } from './background-notice.ts'",
    "import { DesktopBackgroundNotice } from './background-notice.ts'\nimport { cancelClientUpdate, downloadClientUpdate, listClientUpdates } from './client-update.ts'",
    'main import',
  )
}
if (!mainSource.includes('DESKTOP_IPC.clientUpdatesList')) {
  const handlers = `  ipcMain.handle(DESKTOP_IPC.clientUpdatesList, async (event) => {
    assertProductSender(event)
    return listClientUpdates()
  })
  ipcMain.handle(DESKTOP_IPC.clientUpdatesDownload, async (event, version: unknown) => {
    assertProductSender(event)
    if (typeof version !== 'string' || !/^\\d+\\.\\d+\\.\\d+(?:[-+].*)?$/u.test(version)) {
      throw new Error('client update: invalid version')
    }
    const report = (progress: import('./ipc.ts').ClientUpdateProgress): void => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send(DESKTOP_IPC.clientUpdatesProgress, progress)
      }
    }
    try {
      await downloadClientUpdate(version, report)
    } catch (error) {
      report({ phase: 'error', version, message: error instanceof Error ? error.message : String(error) })
      throw error
    }
  })
  ipcMain.handle(DESKTOP_IPC.clientUpdatesCancel, async (event) => {
    assertProductSender(event)
    await cancelClientUpdate()
  })
`
  mainSource = replaceOnce(
    mainSource,
    `  ipcMain.handle(DESKTOP_IPC.updatesOpen, async (event) => {
    assertProductSender(event)
    await openUpdatePrompt()
  })
`,
    `  ipcMain.handle(DESKTOP_IPC.updatesOpen, async (event) => {
    assertProductSender(event)
    await openUpdatePrompt()
  })
${handlers}`,
    'main handlers',
  )
}
write(mainPath, mainSource)

// Settings row registration.
const settingsIndexPath = path.join(settingsDir, 'client', 'index.ts')
let settingsIndex = read(settingsIndexPath)
if (!settingsIndex.includes("from './ClientUpdateRow.tsx'")) {
  settingsIndex = replaceOnce(
    settingsIndex,
    "import { CurrentVersionRow, type CurrentVersionRowInjected } from './CurrentVersionRow.tsx'",
    "import { CurrentVersionRow, type CurrentVersionRowInjected } from './CurrentVersionRow.tsx'\nimport { ClientUpdateRow } from './ClientUpdateRow.tsx'",
    'settings import',
  )
}
if (!settingsIndex.includes("id: 'client-installer-update'")) {
  settingsIndex = replaceOnce(
    settingsIndex,
    "  ctx.slots.inject('settings.general.group.updates.item', () => ctx.slots.register({\n    name: 'settings.general.group.updates.item',\n    id: 'current-version',",
    `  ctx.slots.inject('settings.general.group.updates.item', () => ctx.slots.register({
    name: 'settings.general.group.updates.item',
    id: 'client-installer-update',
    order: 99,
    locale: NS,
  }, ClientUpdateRow))
  ctx.slots.inject('settings.general.group.updates.item', () => ctx.slots.register({
    name: 'settings.general.group.updates.item',
    id: 'current-version',`,
    'settings registration',
  )
}
write(settingsIndexPath, settingsIndex)

// Settings bridge types.
const settingsTypesPath = path.join(settingsDir, 'types.ts')
let settingsTypes = read(settingsTypesPath)
if (!settingsTypes.includes('export interface ClientUpdateBridge')) {
  settingsTypes += `
/** One public installer the settings row can offer for this host. */
export interface ClientReleaseAsset {
  readonly name: string
  readonly url: string
  readonly size: number
}

/** One public client release selected for this host. */
export interface ClientReleaseView {
  readonly version: string
  readonly publishedAt: string
  readonly prerelease: boolean
  readonly asset: ClientReleaseAsset
}

/** Installed shell version and the public installers newer than it. */
export interface ClientUpdateSnapshot {
  readonly currentVersion: string
  readonly platform: string
  readonly arch: string
  readonly latest?: ClientReleaseView
  readonly releases: readonly ClientReleaseView[]
}

/** One-click installer download feedback. */
export interface ClientUpdateProgress {
  readonly phase: 'downloading' | 'queued' | 'opening' | 'error'
  readonly version: string
  readonly percent?: number
  readonly message?: string
  readonly source?: 'github' | 'relay'
  readonly queuePosition?: number
  readonly queueTotal?: number
}

/** Public installer bridge exposed by the Electron preload. */
export interface ClientUpdateBridge {
  list(): Promise<ClientUpdateSnapshot>
  download(version: string): Promise<void>
  cancel(): Promise<void>
  subscribe(listener: (state: ClientUpdateProgress) => void): () => void
}
`
}
write(settingsTypesPath, settingsTypes)

// Locale dictionaries: the type requires every key in every language.
const localesPath = path.join(settingsDir, 'client', 'locales.ts')
let locales = read(localesPath)
const zhBlock = `  'clientUpdate.title': '客户端更新',
  'clientUpdate.loading': '正在读取可用版本…',
  'clientUpdate.loadFailed': '无法读取版本列表，请检查网络后重试。',
  'clientUpdate.current': '当前版本 {version}',
  'clientUpdate.latest': '已是最新版本',
  'clientUpdate.available': '可更新到 {version} · 发布于 {date}',
  'clientUpdate.updateTo': '更新到 {version}',
  'clientUpdate.downloading': '正在下载 {percent}%',
  'clientUpdate.queued': '排队中 {position}/{total}',
  'clientUpdate.queueNotice': '服务器带宽有限，正在排队中，队列位置 {position}/{total} 人',
  'clientUpdate.relayConnecting': '正在连接备用服务器…',
  'clientUpdate.opening': '正在打开安装包…',
  'clientUpdate.failed': '更新失败，请稍后重试。',
  'clientUpdate.urgent': '已超过 7 天未更新，且落后 3 个补丁版本',
  'clientUpdate.history': '历史版本（{count}）',
  'clientUpdate.showAll': '展开其余 {count} 个版本',
  'clientUpdate.showLess': '收起历史版本',
  'clientUpdate.latestTag': '最新',
  'clientUpdate.currentTag': '当前',`
const enBlock = `  'clientUpdate.title': 'Client update',
  'clientUpdate.loading': 'Reading available versions…',
  'clientUpdate.loadFailed': 'Could not read the version list. Check the network and retry.',
  'clientUpdate.current': 'Current version {version}',
  'clientUpdate.latest': 'Up to date',
  'clientUpdate.available': 'Version {version} available · released {date}',
  'clientUpdate.updateTo': 'Update to {version}',
  'clientUpdate.downloading': 'Downloading {percent}%',
  'clientUpdate.queued': 'Queued {position}/{total}',
  'clientUpdate.queueNotice': 'Server bandwidth is limited. You are in the queue at position {position}/{total}.',
  'clientUpdate.relayConnecting': 'Connecting to the backup server…',
  'clientUpdate.opening': 'Opening installer…',
  'clientUpdate.failed': 'Update failed. Try again later.',
  'clientUpdate.urgent': 'More than 7 days behind, with 3 patch releases pending',
  'clientUpdate.history': 'Version history ({count})',
  'clientUpdate.showAll': 'Show {count} older versions',
  'clientUpdate.showLess': 'Collapse version history',
  'clientUpdate.latestTag': 'latest',
  'clientUpdate.currentTag': 'current',`
const dictionary = [
  zhBlock,
  enBlock,
  enBlock,
  enBlock,
  enBlock,
  enBlock,
  enBlock,
  enBlock,
]
if (!locales.includes("'clientUpdate.title'")) {
  const lines = locales.split('\n')
  let index = 0
  for (let line = 0; line < lines.length; line++) {
    if (!lines[line].includes("'general.currentVersion'")) continue
    if (index >= dictionary.length) throw new Error('client update: too many locale dictionaries')
    lines[line] = `${lines[line]}\n${dictionary[index++]}`
  }
  if (index !== dictionary.length) throw new Error(`client update: found ${index} of ${dictionary.length} locale dictionaries`)
  locales = lines.join('\n')
}
if (!locales.includes("'clientUpdate.title'")) throw new Error('client update: locale block not inserted')
write(localesPath, locales)

console.log('client update overlay applied:', ipcPath, preloadPath, mainPath, settingsIndexPath, settingsTypesPath, localesPath)
