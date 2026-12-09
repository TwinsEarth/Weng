/** Signed-out client installer discovery and one-click download from public GitHub Releases. */

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { app, dialog, net, shell } from 'electron'
import { installerProcessName, WINDOWS_HANDOFF_SCRIPT, windowsHandoffArgs } from './install-handoff.ts'

const RELEASES_URL = 'https://api.github.com/repos/TwinsEarth/Weng/releases?per_page=30'
const RELEASE_HOST = 'github.com'
const RELEASE_PATH = '/TwinsEarth/Weng/releases/download/'
const RELAY_BASE_URL = 'https://fleet.geefish.cn/weng-relay'
const RELAY_PATH = '/weng-relay/'
const CACHE_TTL_MS = 5 * 60 * 1000
const BLOCKED_AFTER_MS = 60 * 1000
const SLOW_AFTER_MS = 10 * 60 * 1000
const FAILURE_WINDOW_MS = 10 * 60 * 1000
const MAX_ATTEMPTS = 3
const RELAY_POLL_MS = 2000
const DAILY_LIMIT = 3

/** One installer attached to a public release and usable on this host. */
export interface ClientReleaseAsset {
  readonly name: string
  readonly url: string
  readonly size: number
  readonly digest?: string
}

/** One public release with the installer selected for this platform and architecture. */
export interface ClientReleaseView {
  readonly version: string
  readonly publishedAt: string
  readonly prerelease: boolean
  readonly asset: ClientReleaseAsset
}

/** Everything the settings row needs for one render without further IPC. */
export interface ClientUpdateSnapshot {
  readonly currentVersion: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly latest?: ClientReleaseView
  readonly releases: readonly ClientReleaseView[]
}

/** Download progress emitted to every product window. */
export interface ClientUpdateProgress {
  readonly phase: 'downloading' | 'queued' | 'opening' | 'error'
  readonly version: string
  readonly percent?: number
  readonly message?: string
  readonly source?: 'github' | 'relay'
  readonly queuePosition?: number
  readonly queueTotal?: number
}

interface GithubAsset {
  readonly name?: unknown
  readonly size?: unknown
  readonly digest?: unknown
  readonly browser_download_url?: unknown
}

interface GithubRelease {
  readonly tag_name?: unknown
  readonly draft?: unknown
  readonly prerelease?: unknown
  readonly published_at?: unknown
  readonly created_at?: unknown
  readonly assets?: unknown
}

type RelayPayload = Record<string, unknown>

interface DownloadJob {
  readonly github: AbortController
  cancelled: boolean
  relay?: AbortController
  relayTicket?: string
  relayPromise?: Promise<void>
  relayStarted: boolean
}

let cache: { readonly at: number; readonly value: ClientUpdateSnapshot } | undefined
let activeJob: DownloadJob | undefined

function semverParts(version: string): readonly number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(version)
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** @returns Positive when `left` is newer than `right`, zero when equal, negative when older. */
export function compareVersions(left: string, right: string): number {
  const a = semverParts(left)
  const b = semverParts(right)
  if (a === undefined || b === undefined) return 0
  for (let index = 0; index < 3; index++) {
    const leftPart = a[index] ?? 0
    const rightPart = b[index] ?? 0
    if (leftPart !== rightPart) return leftPart - rightPart
  }
  return 0
}

function isAllowedAssetUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === RELEASE_HOST && url.pathname.startsWith(RELEASE_PATH)
  } catch {
    return false
  }
}

function isAllowedRelayUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'fleet.geefish.cn' && url.pathname.startsWith(RELAY_PATH)
  } catch {
    return false
  }
}

function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/iu.test(value)
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return `sha256:${hash.digest('hex')}`
}

function selectAsset(release: GithubRelease, platform: NodeJS.Platform, arch: string): ClientReleaseAsset | undefined {
  const pattern = platform === 'win32'
    ? /-win-x64-unsigned\.exe$/iu
    : platform === 'darwin' && arch === 'arm64'
      ? /-mac-arm64-unsigned\.dmg$/iu
      : undefined
  if (pattern === undefined || !Array.isArray(release.assets)) return undefined
  for (const candidate of release.assets as GithubAsset[]) {
    if (typeof candidate.name !== 'string' || !pattern.test(candidate.name)) continue
    if (typeof candidate.browser_download_url !== 'string' || !isAllowedAssetUrl(candidate.browser_download_url)) continue
    const size = typeof candidate.size === 'number' && Number.isSafeInteger(candidate.size) ? candidate.size : 0
    const digest = isSha256Digest(candidate.digest) ? candidate.digest : undefined
    return { name: candidate.name, url: candidate.browser_download_url, size, ...(digest === undefined ? {} : { digest }) }
  }
  return undefined
}

function parseReleases(payload: unknown, platform: NodeJS.Platform, arch: string): ClientReleaseView[] {
  if (!Array.isArray(payload)) throw new Error('client update: release list is not an array')
  const releases: ClientReleaseView[] = []
  for (const raw of payload as GithubRelease[]) {
    if (raw.draft === true || typeof raw.tag_name !== 'string') continue
    const version = raw.tag_name.replace(/^v/u, '')
    if (semverParts(version) === undefined) continue
    const asset = selectAsset(raw, platform, arch)
    if (asset === undefined) continue
    const published = typeof raw.published_at === 'string' ? raw.published_at : raw.created_at
    releases.push({
      version,
      publishedAt: typeof published === 'string' ? published : new Date(0).toISOString(),
      prerelease: raw.prerelease === true,
      asset,
    })
  }
  return releases.sort((left, right) => compareVersions(right.version, left.version))
}

/**
 * Read public releases without credentials; the result is cached briefly so opening
 * Settings repeatedly does not exhaust the unauthenticated GitHub quota.
 */
export async function listClientUpdates(): Promise<ClientUpdateSnapshot> {
  const now = Date.now()
  if (cache !== undefined && now - cache.at < CACHE_TTL_MS) return cache.value
  const response = await net.fetch(RELEASES_URL, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'jiaoshoujia-plus-client-update' },
  })
  if (!response.ok) throw new Error(`client update: release request failed with HTTP ${String(response.status)}`)
  const releases = parseReleases(await response.json(), process.platform, process.arch)
  const value: ClientUpdateSnapshot = {
    currentVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    ...(releases.length === 0 ? {} : { latest: releases[0] }),
    releases,
  }
  cache = { at: now, value }
  return value
}

function abortError(): Error {
  const error = new Error('client update: aborted')
  error.name = 'AbortError'
  return error
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function readRelayPayload(response: Response): Promise<RelayPayload> {
  try {
    const value: unknown = await response.json()
    return value !== null && typeof value === 'object' ? value as RelayPayload : {}
  } catch {
    return {}
  }
}

async function getClientId(): Promise<string> {
  const file = join(app.getPath('userData'), 'weng-client-id')
  try {
    const value = (await readFile(file, 'utf8')).trim()
    if (/^[A-Za-z0-9-]{8,64}$/u.test(value)) return value
  } catch {
    // First run, or the file was removed.
  }
  const value = randomUUID()
  await writeFile(file, value, { mode: 0o600 })
  return value
}

function platformKey(): 'win-x64' | 'mac-arm64' {
  if (process.platform === 'win32') return 'win-x64'
  if (process.platform === 'darwin' && process.arch === 'arm64') return 'mac-arm64'
  throw new Error('client update: unsupported platform')
}

async function showFallbackDialog(reason: 'blocked' | 'slow' | 'failures'): Promise<boolean> {
  const message = reason === 'blocked'
    ? '目前网络被墙，是否切换腾讯云备用服务器下载更新。'
    : '目前网络不佳，是否切换腾讯云备用服务器下载更新。'
  const result = await dialog.showMessageBox({
    type: 'warning',
    title: '脚手架+ 自动更新',
    message,
    buttons: ['确认', '取消'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  return result.response === 0
}

/** Persistent installer directory; unlike %TEMP%, it survives until the user installs. */
function updateDirectory(): string {
  return join(app.getPath('userData'), 'updates')
}

/** A previously verified download can be reused after the user chooses "稍后". */
async function installerReady(target: string, size: number): Promise<boolean> {
  try {
    const info = await stat(target)
    return info.isFile() && info.size > 0 && (size <= 0 || info.size === size)
  } catch {
    return false
  }
}

/** Wait until the detached helper confirms it has started. */
async function waitForFile(target: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const info = await stat(target)
      if (info.isFile()) return
    } catch {
      // The helper has not written the marker yet.
    }
    await new Promise((resolve) => { setTimeout(resolve, 100) })
  }
  throw new Error('安装交接脚本未能在超时前启动')
}

/**
 * Download the exact installer attached to a listed version and hand it to the OS.
 * The caller cannot supply a URL; every byte comes from the validated release cache.
 * GitHub is tried first; a small relay is offered if the connection is blocked,
 * slow, or fails three times within ten minutes.
 * @param version - Version the user saw in the settings row.
 * @param report - Progress sink for the renderer.
 */
export async function downloadClientUpdate(
  version: string,
  report: (progress: ClientUpdateProgress) => void,
): Promise<void> {
  if (activeJob !== undefined) throw new Error('client update: another download is already running')
  const snapshot = await listClientUpdates()
  const release = snapshot.releases.find(candidate => candidate.version === version)
  if (release === undefined) throw new Error('client update: the requested version is no longer listed')
  if (compareVersions(version, snapshot.currentVersion) <= 0) throw new Error('client update: the requested version is not newer')
  const directory = updateDirectory()
  await mkdir(directory, { recursive: true })
  const target = join(directory, release.asset.name)
  if (await installerReady(target, release.asset.size)) {
    await promptInstaller(target, version, report)
    return
  }
  await rm(target, { force: true })
  const job: DownloadJob = { github: new AbortController(), cancelled: false, relayStarted: false }
  activeJob = job
  const progress = { received: 0, total: release.asset.size }
  let blockedAsked = false
  let slowAsked = false
  let promptOpen = false
  let firstFailureAt = 0
  let keepTarget = false

  const startRelay = (): Promise<void> => {
    if (job.relayPromise !== undefined) return job.relayPromise
    if (job.cancelled) return Promise.reject(abortError())
    job.relayStarted = true
    job.github.abort()
    report({ phase: 'queued', version, source: 'relay', message: '正在连接腾讯云备用服务器…' })
    const promise = downloadFromRelay(release, version, job, report)
    job.relayPromise = promise
    return promise
  }

  const askFallback = async (reason: 'blocked' | 'slow' | 'failures'): Promise<void> => {
    if (promptOpen || job.relayStarted || job.cancelled) return
    promptOpen = true
    try {
      const accepted = await showFallbackDialog(reason)
      if (accepted) await startRelay()
    } finally {
      promptOpen = false
    }
  }

  const blockedTimer = setTimeout(() => {
    if (progress.received === 0 && !blockedAsked && !job.cancelled) {
      blockedAsked = true
      void askFallback('blocked').catch(() => {})
    }
  }, BLOCKED_AFTER_MS)
  const slowTimer = setTimeout(() => {
    const ratio = progress.total > 0 ? progress.received / progress.total : (progress.received === 0 ? 0 : 1)
    if (ratio < 0.1 && !slowAsked && !job.cancelled) {
      slowAsked = true
      void askFallback('slow').catch(() => {})
    }
  }, SLOW_AFTER_MS)

  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (job.relayPromise !== undefined) {
        await job.relayPromise
        keepTarget = true
        return
      }
      progress.received = 0
      progress.total = release.asset.size
      try {
        await downloadFromGithub(release, version, target, job.github.signal, report, (received, total) => {
          progress.received = received
          progress.total = total > 0 ? total : release.asset.size
        })
        keepTarget = true
        await promptInstaller(target, version, report)
        return
      } catch (error) {
        if (job.relayPromise !== undefined) {
          await job.relayPromise
          keepTarget = true
          return
        }
        if (job.cancelled || isAbortError(error)) throw error
        if (firstFailureAt === 0) firstFailureAt = Date.now()
        if (attempt < MAX_ATTEMPTS) {
          await delay(1500, job.github.signal)
          continue
        }
        if (Date.now() - firstFailureAt <= FAILURE_WINDOW_MS) {
          await askFallback('failures')
          if (job.relayPromise !== undefined) {
            await job.relayPromise
            keepTarget = true
            return
          }
        }
        throw error
      }
    }
  } catch (error) {
    if (job.relayPromise !== undefined && !job.cancelled) {
      await job.relayPromise
      keepTarget = true
      return
    }
    throw error
  } finally {
    clearTimeout(blockedTimer)
    clearTimeout(slowTimer)
    if (!keepTarget) await rm(target, { force: true })
    if (activeJob === job) activeJob = undefined
  }
}

async function downloadFromGithub(
  release: ClientReleaseView,
  version: string,
  target: string,
  signal: AbortSignal,
  report: (progress: ClientUpdateProgress) => void,
  onProgress: (received: number, total: number) => void,
): Promise<void> {
  report({ phase: 'downloading', version, percent: 0, source: 'github' })
  const response = await net.fetch(release.asset.url, {
    headers: { 'User-Agent': 'jiaoshoujia-plus-client-update' },
    redirect: 'follow',
    signal,
  })
  if (!response.ok || response.body === null) {
    throw new Error(`client update: download failed with HTTP ${String(response.status)}`)
  }
  const total = release.asset.size > 0 ? release.asset.size : Number(response.headers.get('content-length') ?? 0)
  let received = 0
  let lastPercent = -1
  const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
  body.on('data', (chunk: Buffer) => {
    received += chunk.length
    onProgress(received, total)
    if (total <= 0) return
    const percent = Math.min(100, Math.floor(received * 100 / total))
    if (percent !== lastPercent) {
      lastPercent = percent
      report({ phase: 'downloading', version, percent, source: 'github' })
    }
  })
  try {
    await pipeline(body, createWriteStream(target, { mode: 0o600 }))
  } catch (error) {
    await rm(target, { force: true })
    throw error
  }
  const written = await stat(target)
  if (release.asset.size > 0 && written.size !== release.asset.size) {
    await rm(target, { force: true })
    throw new Error('client update: downloaded installer size does not match the release asset')
  }
  if (release.asset.digest !== undefined) {
    const actualDigest = await sha256File(target)
    if (actualDigest !== release.asset.digest) {
      await rm(target, { force: true })
      throw new Error('client update: downloaded installer SHA-256 does not match the GitHub asset digest')
    }
  }
}

async function downloadFromRelay(
  release: ClientReleaseView,
  version: string,
  job: DownloadJob,
  report: (progress: ClientUpdateProgress) => void,
): Promise<void> {
  const relay = new AbortController()
  job.relay = relay
  const clientId = await getClientId()
  const createResponse = await net.fetch(`${RELAY_BASE_URL}/api/downloads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'jiaoshoujia-plus-client-update' },
    body: JSON.stringify({ version, platform: platformKey(), arch: process.arch, clientId }),
    signal: relay.signal,
  })
  let payload = await readRelayPayload(createResponse)
  if (createResponse.status === 429) {
    const used = integer(payload.used) ?? DAILY_LIMIT
    const limit = integer(payload.limit) ?? DAILY_LIMIT
    throw new Error(`每日下载次数已用完 ${used}/${limit} 次`)
  }
  if (!createResponse.ok) {
    throw new Error(text(payload.message) ?? `client update: relay request failed with HTTP ${String(createResponse.status)}`)
  }
  const ticketId = text(payload.id)
  if (ticketId === undefined) throw new Error('client update: relay did not return a ticket')
  job.relayTicket = ticketId

  while (true) {
    const state = text(payload.state)
    if (state === 'active' || state === 'downloading') break
    if (state === 'cancelled' || state === 'expired' || state === 'limit') {
      throw new Error(text(payload.message) ?? 'client update: relay ticket is no longer active')
    }
    const position = integer(payload.position)
    const total = integer(payload.total)
    report({
      phase: 'queued',
      version,
      source: 'relay',
      ...(position === undefined ? {} : { queuePosition: position }),
      ...(total === undefined ? {} : { queueTotal: total }),
      message: position === undefined ? '正在排队…' : `排队位置 ${String(position)}/${String(total ?? 0)} 人`,
    })
    await delay(RELAY_POLL_MS, relay.signal)
    const statusResponse = await net.fetch(`${RELAY_BASE_URL}/api/downloads/${encodeURIComponent(ticketId)}`, {
      headers: { 'User-Agent': 'jiaoshoujia-plus-client-update' },
      signal: relay.signal,
    })
    payload = await readRelayPayload(statusResponse)
    if (!statusResponse.ok) {
      throw new Error(text(payload.message) ?? `client update: relay status failed with HTTP ${String(statusResponse.status)}`)
    }
  }

  const fileUrl = text(payload.fileUrl)
  if (fileUrl === undefined || !isAllowedRelayUrl(fileUrl)) {
    throw new Error('client update: relay returned an invalid download URL')
  }
  if (text(payload.asset) !== release.asset.name) {
    throw new Error('client update: relay returned a different installer')
  }
  const expectedSize = integer(payload.size) ?? release.asset.size
  const expectedSha = text(payload.sha256)
  if (expectedSha === undefined || !/^[a-f0-9]{64}$/iu.test(expectedSha)) {
    throw new Error('client update: relay returned an invalid SHA-256')
  }

  const directory = updateDirectory()
  await mkdir(directory, { recursive: true })
  const target = join(directory, release.asset.name)
  await rm(target, { force: true })
  report({ phase: 'downloading', version, percent: 0, source: 'relay' })
  const response = await net.fetch(fileUrl, {
    headers: { 'User-Agent': 'jiaoshoujia-plus-client-update' },
    signal: relay.signal,
  })
  if (!response.ok || response.body === null) {
    throw new Error(`client update: relay download failed with HTTP ${String(response.status)}`)
  }
  const total = expectedSize > 0 ? expectedSize : Number(response.headers.get('content-length') ?? 0)
  let received = 0
  let lastPercent = -1
  const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
  body.on('data', (chunk: Buffer) => {
    received += chunk.length
    if (total <= 0) return
    const percent = Math.min(100, Math.floor(received * 100 / total))
    if (percent !== lastPercent) {
      lastPercent = percent
      report({ phase: 'downloading', version, percent, source: 'relay' })
    }
  })
  try {
    await pipeline(body, createWriteStream(target, { mode: 0o600 }))
  } catch (error) {
    await rm(target, { force: true })
    throw error
  }
  const written = await stat(target)
  if (expectedSize > 0 && written.size !== expectedSize) {
    await rm(target, { force: true })
    throw new Error('client update: relay installer size does not match')
  }
  const actualDigest = await sha256File(target)
  if (actualDigest !== `sha256:${expectedSha.toLowerCase()}`) {
    await rm(target, { force: true })
    throw new Error('client update: relay installer SHA-256 does not match')
  }
  await promptInstaller(target, version, report)
}

async function promptInstaller(target: string, version: string, report: (progress: ClientUpdateProgress) => void): Promise<void> {
  report({ phase: 'opening', version, percent: 100 })
  const result = await dialog.showMessageBox({
    type: 'info',
    title: '脚手架+ 自动更新',
    message: `${version} 安装包已下载完成。`,
    detail: `安装包位置：\n${target}\n\n“立即安装”会先完全退出客户端，再启动安装程序，避免安装器检测到客户端仍在运行而中止。`,
    buttons: ['立即安装', '打开所在文件夹', '稍后'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  })
  if (result.response === 1) {
    shell.showItemInFolder(target)
    return
  }
  if (result.response !== 0) return
  if (process.platform !== 'win32') {
    const failure = await shell.openPath(target)
    if (failure !== '') await showInstallerFailure(target, failure)
    return
  }
  try {
    await launchInstallerAfterExit(target)
  } catch (error) {
    await showInstallerFailure(target, error instanceof Error ? error.message : String(error))
    return
  }
  // Let the IPC reply leave the main process before the windows disappear.
  setTimeout(() => { app.exit(0) }, 300)
}

/** Start a detached Windows helper that waits for this client to exit, then installs. */
async function launchInstallerAfterExit(target: string): Promise<void> {
  const directory = dirname(target)
  const script = join(directory, 'install-after-exit.ps1')
  const ready = join(directory, 'install-after-exit.ready')
  await rm(ready, { force: true })
  await writeFile(script, WINDOWS_HANDOFF_SCRIPT, 'utf8')
  const child = spawn('powershell.exe', windowsHandoffArgs(script, target, installerProcessName(process.execPath), ready), {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', () => { resolve() })
  })
  try {
    await waitForFile(ready, 10_000)
  } catch (error) {
    child.kill()
    throw error
  }
  child.unref()
}

/** Automatic launch failed: keep the client alive and expose the installer folder. */
async function showInstallerFailure(target: string, reason: string): Promise<void> {
  const result = await dialog.showMessageBox({
    type: 'error',
    title: '脚手架+ 自动更新',
    message: '无法自动启动安装程序。',
    detail: `原因：${reason}\n\n安装包位置：\n${target}\n\n可以打开所在文件夹后手动安装。`,
    buttons: ['打开所在文件夹', '关闭'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  if (result.response === 0) shell.showItemInFolder(target)
}

/** Abort an in-flight GitHub or relay download and release a relay queue ticket. */
export async function cancelClientUpdate(): Promise<void> {
  const job = activeJob
  if (job === undefined) return
  job.cancelled = true
  job.github.abort()
  job.relay?.abort()
  const ticket = job.relayTicket
  if (ticket !== undefined) {
    delete job.relayTicket
    try {
      await net.fetch(`${RELAY_BASE_URL}/api/downloads/${encodeURIComponent(ticket)}/cancel`, {
        method: 'POST',
        headers: { 'User-Agent': 'jiaoshoujia-plus-client-update' },
      })
    } catch {
      // The server reaps abandoned tickets; cancellation is best effort.
    }
  }
}
