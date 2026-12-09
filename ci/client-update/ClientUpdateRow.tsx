/** Client installer update row: public release history and a one-click download for the latest build. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ClientReleaseView, ClientUpdateBridge, ClientUpdateProgress, ClientUpdateSnapshot,
} from '../types.ts'
import css from './ClientUpdateRow.module.css'

function parts(version: string): readonly number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(version)
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compare(left: string, right: string): number {
  const a = parts(left)
  const b = parts(right)
  if (a === undefined || b === undefined) return 0
  for (let index = 0; index < 3; index++) {
    const leftPart = a[index] ?? 0
    const rightPart = b[index] ?? 0
    if (leftPart !== rightPart) return leftPart - rightPart
  }
  return 0
}

function day(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function featuresChanged(current: string, latest: string): boolean {
  const a = parts(current)
  const b = parts(latest)
  return a === undefined || b === undefined || a[0] !== b[0] || a[1] !== b[1]
}

type Tone = 'blue' | 'green' | 'red'

function bridge(): ClientUpdateBridge | undefined {
  const carrier = (globalThis as typeof globalThis & { dshDesktop?: { protocolVersion?: number; clientUpdates?: ClientUpdateBridge } }).dshDesktop
  return carrier?.protocolVersion === 1 ? carrier.clientUpdates : undefined
}

/**
 * @param props - Settings locale plus the Electron-only installer bridge.
 * @returns The client version, available builds, and the latest-build action, or nothing in a browser.
 */
export function ClientUpdateRow({ t }: PropsLocale<'settings'>): ReactNode {
  const api = bridge()
  const [snapshot, setSnapshot] = useState<ClientUpdateSnapshot>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<ClientUpdateProgress>()
  const [expanded, setExpanded] = useState(false)
  const cancelRef = useRef(false)

  useEffect(() => {
    if (api === undefined) return undefined
    let live = true
    const unsubscribe = api.subscribe((state) => {
      if (live) setProgress(state)
      if (state.phase === 'error') setFailed(true)
    })
    void api.list().then((value) => {
      if (live) setSnapshot(value)
    }, () => {
      if (live) setFailed(true)
    })
    return () => { live = false; unsubscribe() }
  }, [api])

  if (api === undefined) return null
  if (snapshot === undefined) {
    return <div className={css.row}><div className={css.title}>{t('clientUpdate.title')}</div>
      <div className={css.description}>{failed ? t('clientUpdate.loadFailed') : t('clientUpdate.loading')}</div></div>
  }

  const current = snapshot.currentVersion
  const currentRelease = snapshot.releases.find(release => release.version === current)
  const newer = snapshot.releases.filter(release => !release.prerelease && compare(release.version, current) > 0)
  const latest = snapshot.latest
  const latestVersion = latest?.version
  const available = latestVersion !== undefined && compare(latestVersion, current) > 0
  const age = currentRelease === undefined ? 0 : (Date.now() - Date.parse(currentRelease.publishedAt)) / 86_400_000
  const urgent = available && latestVersion !== undefined && newer.length >= 3 && age >= 7
    && !featuresChanged(current, latestVersion)
  const tone: Tone = !available ? 'blue' : urgent ? 'red' : 'green'
  const buttonLabel = latestVersion === undefined || !available
    ? t('clientUpdate.latest')
    : t('clientUpdate.updateTo', { version: latestVersion })
  const status = latest === undefined || !available
    ? t('clientUpdate.latest')
    : t('clientUpdate.available', { version: latest.version, date: day(latest.publishedAt) })
  const shownReleases = expanded ? snapshot.releases : snapshot.releases.slice(0, 3)
  const hiddenReleases = snapshot.releases.length - shownReleases.length
  const queued = busy && progress?.phase === 'queued'
  const queueLabel = progress?.queuePosition === undefined
    ? t('clientUpdate.relayConnecting')
    : t('clientUpdate.queued', {
      position: String(progress.queuePosition),
      total: String(progress.queueTotal ?? 0),
    })

  const run = (): void => {
    if (queued) {
      cancelRef.current = true
      setBusy(false)
      setFailed(false)
      setProgress(undefined)
      void api.cancel().catch(() => {})
      return
    }
    if (!available || latest === undefined || busy) return
    setBusy(true)
    setFailed(false)
    void api.download(latest.version).catch(() => {
      if (!cancelRef.current) setFailed(true)
    }).finally(() => { setBusy(false); cancelRef.current = false })
  }

  return (
    <div className={css.row} data-tone={tone}>
      <div className={css.head}>
        <div className={css.text}>
          <div className={css.title}>{t('clientUpdate.title')}</div>
          <div className={css.status}>{status}</div>
          <div className={css.description}>
            {t('clientUpdate.current', { version: current })}
            {urgent ? ` · ${t('clientUpdate.urgent')}` : ''}
          </div>
          {queued ? (
            <div className={css.queue} role="status" aria-live="polite">
              {t('clientUpdate.queueNotice', {
                position: String(progress?.queuePosition ?? 0),
                total: String(progress?.queueTotal ?? 0),
              })}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className={css.action}
          data-tone={tone}
          disabled={!available || (busy && !queued)}
          onClick={run}
        >
          {queued
            ? queueLabel
            : busy && progress?.phase === 'downloading'
              ? t('clientUpdate.downloading', { percent: progress.percent ?? 0 })
              : busy && progress?.phase === 'opening'
                ? t('clientUpdate.opening')
                : buttonLabel}
        </button>
      </div>
      {progress?.phase === 'downloading' ? (
        <div className={css.progress} aria-hidden="true"><span style={{ width: `${String(progress.percent ?? 0)}%` }} /></div>
      ) : null}
      {failed ? <div className={css.error} role="alert">{progress?.message ?? t('clientUpdate.failed')}</div> : null}
      {snapshot.releases.length > 0 ? (
        <div className={css.history}>
          <div className={css.historyToggle}>{t('clientUpdate.history', { count: String(snapshot.releases.length) })}</div>
          <ul className={css.list}>
            {shownReleases.map((release: ClientReleaseView) => (
              <li key={release.version} className={css.item} data-current={release.version === current ? '' : undefined}>
                <span className={css.version}>{release.version}</span>
                {release.version === latest?.version ? <span className={css.tag}>{t('clientUpdate.latestTag')}</span> : null}
                {release.version === current ? <span className={css.currentTag}>{t('clientUpdate.currentTag')}</span> : null}
                <span className={css.date}>{day(release.publishedAt)}</span>
              </li>
            ))}
          </ul>
          {snapshot.releases.length > 3 ? (
            <button
              type="button"
              className={css.historyMore}
              aria-expanded={expanded}
              onClick={() => { setExpanded(value => !value) }}
            >
              {expanded
                ? t('clientUpdate.showLess')
                : t('clientUpdate.showAll', { count: String(hiddenReleases) })}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
