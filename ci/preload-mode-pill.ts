/**
 * Client-owned DSH mode pill.
 *
 * The control and its backend live in the Electron client. It calls the
 * desktop main process over IPC and never depends on the Fang plugin's HTTP
 * route, profile files, or native helper, so Fang plugin upgrades cannot
 * remove the mode button or its native helper.
 */

import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'

type DshMode = 'standard' | 'performance' | 'hibernate'

interface ModeState {
  ok?: boolean
  mode?: string
  phase?: string
  supported?: boolean
  platform?: string
  administrator?: boolean
  progress?: { done?: number; total?: number }
  error?: string
  detail?: string
}

const MODE_ORDER: DshMode[] = ['standard', 'performance', 'hibernate']
const MODE_UI: Record<DshMode, { label: string; color: string; soft: string; line: string }> = {
  standard: { label: '标准', color: '#1D4ED8', soft: '#EFF6FF', line: '#93C5FD' },
  performance: { label: '性能', color: '#C2410C', soft: '#FFF7ED', line: '#FDBA74' },
  hibernate: { label: '休眠', color: '#15803D', soft: '#F0FDF4', line: '#86EFAC' },
}
const MODE_ICONS: Record<DshMode, string> = {
  standard: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="4.6"/><path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8"/></svg>',
  performance: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M9.4 1.4 3.6 9h3.2l-.8 5.6L12.4 7H9.1z"/></svg>',
  hibernate: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M13.4 10.2A5.8 5.8 0 0 1 5.8 2.6 5.6 5.6 0 1 0 13.4 10.2Z"/></svg>',
}

function normalizeMode(value: unknown): DshMode {
  return MODE_ORDER.includes(String(value) as DshMode) ? String(value) as DshMode : 'standard'
}

export function installClientModePill(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById('dsh-client-mode-pill')) return

  let state: ModeState | null = null
  let pending: DshMode | '' = ''
  let busy = false
  let localTimer: number | null = null
  let pollTimer: number | null = null
  let noteTimer: number | null = null
  let alive = true
  let loading = false
  let unsupported = false
  let retryTimer: number | null = null

  const dock = document.createElement('div')
  dock.id = 'dsh-client-mode-dock'
  Object.assign(dock.style, {
    position: 'fixed', right: '18px', bottom: '18px', zIndex: '2147483000',
    display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '8px',
    pointerEvents: 'none',
  })

  const note = document.createElement('div')
  note.id = 'dsh-client-mode-note'
  note.hidden = true
  Object.assign(note.style, {
    maxWidth: '300px', padding: '7px 10px', borderRadius: '8px',
    background: 'rgba(17,24,39,.92)', color: '#F9FAFB',
    font: '600 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif',
    boxShadow: '0 6px 20px rgba(0,0,0,.22)', pointerEvents: 'none',
    whiteSpace: 'normal',
  })

  const button = document.createElement('button')
  button.id = 'dsh-client-mode-pill'
  button.type = 'button'
  button.setAttribute('data-mode', 'standard')
  button.setAttribute('data-busy', '0')
  Object.assign(button.style, {
    height: '36px', padding: '0 12px 0 10px', borderRadius: '12px',
    display: 'inline-flex', alignItems: 'center', gap: '7px',
    border: '1px solid #93C5FD', background: '#EFF6FF', color: '#1D4ED8',
    font: '700 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif',
    cursor: 'pointer', boxShadow: '0 6px 20px rgba(0,0,0,.16)',
    backdropFilter: 'blur(8px)', pointerEvents: 'auto',
    transition: 'background .15s ease, border-color .15s ease, color .15s ease',
    whiteSpace: 'nowrap',
  })
  const icon = document.createElement('span')
  icon.setAttribute('data-mode-icon', '1')
  icon.style.cssText = 'display:inline-flex;width:16px;height:16px;flex:0 0 16px'
  const label = document.createElement('span')
  label.setAttribute('data-mode-label', '1')
  button.append(icon, label)
  dock.append(note, button)

  function paint(): void {
    if (!alive) return
    const mode = normalizeMode(pending || state?.mode)
    const ui = MODE_UI[mode]
    button.setAttribute('data-mode', mode)
    button.setAttribute('data-busy', busy ? '1' : '0')
    button.style.borderColor = ui.line
    button.style.background = ui.soft
    button.style.color = ui.color
    button.style.opacity = busy ? '0.82' : '1'
    icon.innerHTML = MODE_ICONS[mode]
    const progress = state?.progress
    const progressText = busy && Number(progress?.total) > 0
      ? ` ${Number(progress?.done) || 0}/${Number(progress?.total) || 0}`
      : ''
    label.textContent = busy ? `${ui.label}${progressText}` : ui.label
    const hint = busy
      ? '切换中；再次点击可取消'
      : '点击轮换：标准 → 性能 → 休眠（1 秒后生效）'
    button.title = hint
    button.setAttribute('aria-label', `DSH 模式：${ui.label}。${hint}`)
  }

  function showNote(text: string, tone: 'info' | 'ok' | 'bad' = 'info'): void {
    note.hidden = false
    note.textContent = text
    note.style.background = tone === 'bad' ? 'rgba(127,29,29,.94)' : tone === 'ok' ? 'rgba(20,83,45,.94)' : 'rgba(17,24,39,.92)'
    if (noteTimer !== null) window.clearTimeout(noteTimer)
    noteTimer = window.setTimeout(() => { note.hidden = true; noteTimer = null }, 3500)
  }

  function stopPoll(): void {
    if (pollTimer !== null) window.clearInterval(pollTimer)
    pollTimer = null
  }

  function scheduleRetry(): void {
    if (!alive || unsupported || retryTimer !== null) return
    retryTimer = window.setTimeout(() => {
      retryTimer = null
      void load()
    }, 2000)
  }

  function startPoll(): void {
    stopPoll()
    pollTimer = window.setInterval(() => {
      if (!alive || !busy) { stopPoll(); return }
      void ipcRenderer.invoke(DESKTOP_IPC.dshModeStatus).then((next: ModeState) => {
        if (!alive || !busy) return
        state = next
        paint()
      }).catch(() => { /* the final setMode result carries the error */ })
    }, 500)
  }

  async function load(): Promise<void> {
    if (!alive || loading || busy || unsupported) return
    loading = true
    try {
      const next = await ipcRenderer.invoke(DESKTOP_IPC.dshModeStatus) as ModeState
      if (!alive) return
      if (next.supported !== true || !['win32', 'darwin'].includes(String(next.platform))) {
        unsupported = true
        state = null
        dock.hidden = true
        stopPoll()
        return
      }
      state = next
      dock.hidden = false
      paint()
    } catch {
      /* The main-process handler is installed before the window loads; a
         rejected invoke here is transient, so retry instead of hiding. */
      if (!alive) return
      if (!state) dock.hidden = true
      scheduleRetry()
    } finally {
      loading = false
    }
  }

  async function cancel(): Promise<void> {
    try {
      const next = await ipcRenderer.invoke(DESKTOP_IPC.dshModeCancel) as ModeState
      state = next
      if (next.error === 'cancelled' || next.phase === 'idle') showNote('正在取消并回滚模式…', 'info')
      else showNote(String(next.detail || next.error || '取消失败'), 'bad')
    } catch (error) {
      showNote(String((error as Error)?.message ?? error), 'bad')
    }
  }

  async function launchLauncher(target: DshMode): Promise<boolean> {
    try {
      const result = await ipcRenderer.invoke(DESKTOP_IPC.dshModeLaunchLauncher, target) as { ok?: boolean; error?: string }
      if (result?.ok === true) {
        showNote('需要管理员权限，已打开「性能模式—启动器」，请在启动器中确认切换。', 'info')
        return true
      }
      showNote(`无法打开启动器：${result?.error || '未知错误'}`, 'bad')
      return false
    } catch (error) {
      showNote(String((error as Error)?.message ?? error), 'bad')
      return false
    }
  }

  async function commit(target: DshMode): Promise<void> {
    if (state?.platform === 'win32' && target !== 'standard' && state.administrator !== true) {
      busy = false
      pending = ''
      paint()
      void launchLauncher(target)
      return
    }
    startPoll()
    try {
      const next = await ipcRenderer.invoke(DESKTOP_IPC.dshModeSet, target) as ModeState
      state = next
      if (next.ok === true) {
        showNote(`已切换到「${MODE_UI[target].label}」模式`, 'ok')
      } else if (next.error === 'cancelled') {
        showNote('已取消切换，模式未改变', 'info')
      } else if (next.error === 'administrator-required') {
        await launchLauncher(target)
      } else if (String(next.error ?? '').startsWith('auto-rollback:')) {
        showNote('切换失败，已自动回滚', 'bad')
      } else {
        showNote(String(next.detail || next.error || '切换失败'), 'bad')
      }
    } catch (error) {
      showNote(String((error as Error)?.message ?? error), 'bad')
    } finally {
      busy = false
      pending = ''
      stopPoll()
      paint()
      void load()
    }
  }

  async function click(): Promise<void> {
    if (busy) {
      if (localTimer !== null) {
        window.clearTimeout(localTimer)
        localTimer = null
        busy = false
        pending = ''
        paint()
        showNote('已取消，模式未改变', 'ok')
        return
      }
      await cancel()
      return
    }
    if (!state || state.supported !== true) {
      showNote('模式服务尚未就绪，正在重试…', 'info')
      void load()
      return
    }
    const current = normalizeMode(state.mode)
    const target: DshMode = state.phase === 'degraded'
      ? 'standard'
      : MODE_ORDER[(MODE_ORDER.indexOf(current) + 1) % MODE_ORDER.length] ?? 'standard'
    busy = true
    pending = target
    paint()
    showNote(`即将切换到「${MODE_UI[target].label}」…`, 'info')
    localTimer = window.setTimeout(() => {
      localTimer = null
      if (!alive) return
      void commit(target)
    }, 1000)
  }

  button.addEventListener('click', () => { void click() })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void load()
  })
  window.setInterval(() => { if (!document.hidden) void load() }, 5000)

  const mount = (): void => {
    if (!alive || document.getElementById('dsh-client-mode-pill')) return
    document.documentElement.append(dock)
    dock.hidden = true
    paint()
    void load()
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true })
  else mount()
}
