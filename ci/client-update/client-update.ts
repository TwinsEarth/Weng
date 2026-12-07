/** Signed-out client installer discovery and one-click download from public GitHub Releases. */

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { app, net, shell } from 'electron'

const RELEASES_URL = 'https://api.github.com/repos/TwinsEarth/Weng/releases?per_page=30'
const RELEASE_HOST = 'github.com'
const RELEASE_PATH = '/TwinsEarth/Weng/releases/download/'
const CACHE_TTL_MS = 5 * 60 * 1000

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
  readonly phase: 'downloading' | 'opening' | 'error'
  readonly version: string
  readonly percent?: number
  readonly message?: string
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

let cache: { readonly at: number; readonly value: ClientUpdateSnapshot } | undefined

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

function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/iu.test(value)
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

/**
 * Download the exact installer attached to a listed version and hand it to the OS.
 * The caller cannot supply a URL; every byte comes from the validated release cache.
 * @param version - Version the user saw in the settings row.
 * @param report - Progress sink for the renderer.
 */
export async function downloadClientUpdate(
  version: string,
  report: (progress: ClientUpdateProgress) => void,
): Promise<void> {
  const snapshot = await listClientUpdates()
  const release = snapshot.releases.find(candidate => candidate.version === version)
  if (release === undefined) throw new Error('client update: the requested version is no longer listed')
  if (compareVersions(version, snapshot.currentVersion) <= 0) throw new Error('client update: the requested version is not newer')
  const directory = join(app.getPath('temp'), 'weng-client-updates')
  await mkdir(directory, { recursive: true })
  const target = join(directory, release.asset.name)
  await rm(target, { force: true })
  report({ phase: 'downloading', version, percent: 0 })
  const response = await net.fetch(release.asset.url, {
    headers: { 'User-Agent': 'jiaoshoujia-plus-client-update' },
    redirect: 'follow',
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
    if (total <= 0) return
    const percent = Math.min(100, Math.floor(received * 100 / total))
    if (percent !== lastPercent) {
      lastPercent = percent
      report({ phase: 'downloading', version, percent })
    }
  })
  await pipeline(body, createWriteStream(target, { mode: 0o600 }))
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
  report({ phase: 'opening', version, percent: 100 })
  const failure = await shell.openPath(target)
  if (failure !== '') throw new Error(`client update: could not open the installer: ${failure}`)
  // The Windows installer waits for the running application to exit; the DMG stays mounted for a manual copy.
  if (process.platform === 'win32') setTimeout(() => { app.quit() }, 1200)
}
