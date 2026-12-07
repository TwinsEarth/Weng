/**
 * Client-owned DSH mode pill.
 *
 * The launcher used to be reachable only through the Fang plugin's injected
 * panel. This module lives in the desktop preload instead, so the control
 * belongs to the client shell and survives Fang plugin upgrades. It still
 * talks to the host's stable `/fang/api/dsh-mode` route; when that route is
 * absent the pill hides itself rather than showing a dead control.
 */

type DshMode = 'standard' | 'performance' | 'hibernate'

interface ModeState {
  mode?: string
  phase?: string
  supported?: boolean
  platform?: string
  progress?: { done?: number; total?: number }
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

  let authToken = ''
  let state: ModeState | null = null
  let pending: DshMode | '' = ''
  let busy = false
  let localTimer: number | null = null
  let pollTimer: number | null = null
  let noteTimer: number | null = null
  let alive = true
  let loading = false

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

  async function ensureToken(): Promise<string> {
    if (authToken) return authToken
    try {
      const res = await fetch('/fang/api/auth-token', { headers: { accept: 'application/json' } })
      if (res.ok) {
        const body = await res.json() as { token?: unknown }
        if (typeof body?.token === 'string') authToken = body.token
      }
    } catch { /* older hosts have no bootstrap route */ }
    return authToken
  }

  async function request(path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const headers = new Headers(init?.headers ?? {})
    headers.set('accept', 'application/json')
    if (init?.body !== undefined) headers.set('content-type', 'application/json')
    const token = await ensureToken()
    if (token) headers.set('x-fang-auth', token)
    let res = await fetch(path, { ...init, headers })
    if (res.status === 401) {
      authToken = ''
      const fresh = await ensureToken()
      if (fresh) {
        headers.set('x-fang-auth', fresh)
        res = await fetch(path, { ...init, headers })
      }
    }
    let body: Record<string, unknown> | null = null
    try { body = await res.json() as Record<string, unknown> } catch { /* empty body */ }
    return { status: res.status, body }
  }

  function stopPoll(): void {
    if (pollTimer !== null) window.clearInterval(pollTimer)
    pollTimer = null
  }

  function startPoll(): void {
    stopPoll()
    pollTimer = window.setInterval(() => {
      if (!alive || !busy) { stopPoll(); return }
      void request('/fang/api/dsh-mode').then((out) => {
        if (!alive || !busy) return
        if (out.status === 200 && out.body) { state = out.body; paint() }
      }).catch(() => { /* transient poll failure */ })
    }, 500)
  }

  async function load(): Promise<void> {
    if (!alive || loading || busy) return
    loading = true
    try {
      const out = await request('/fang/api/dsh-mode')
      if (!alive) return
      if (out.status === 200 && out.body && out.body.supported === true
        && ['win32', 'darwin'].includes(String(out.body.platform))) {
        state = out.body
        dock.hidden = false
        paint()
      } else {
        state = null
        dock.hidden = true
      }
    } catch {
      if (alive) dock.hidden = true
    } finally {
      loading = false
    }
  }

  async function cancel(): Promise<void> {
    try {
      const out = await request('/fang/api/dsh-mode/cancel', { method: 'POST', body: '{}' })
      if (out.status === 202) showNote('正在取消并回滚模式…', 'info')
      else showNote(String(out.body?.detail || out.body?.error || '取消失败'), 'bad')
    } catch (error) {
      showNote(String((error as Error)?.message ?? error), 'bad')
    }
  }

  async function commit(target: DshMode): Promise<void> {
    startPoll()
    try {
      const out = await request('/fang/api/dsh-mode', { method: 'POST', body: JSON.stringify({ mode: target }) })
      if (out.status === 200 && out.body?.ok === true) {
        state = out.body
        showNote(`已切换到「${MODE_UI[target].label}」模式`, 'ok')
      } else if (out.body?.error === 'cancelled') {
        showNote('已取消切换，模式未改变', 'info')
      } else if (String(out.body?.error ?? '').startsWith('auto-rollback:')) {
        showNote('切换失败，已自动回滚', 'bad')
      } else {
        showNote(String(out.body?.detail || out.body?.error || `切换失败（${out.status}）`), 'bad')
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
    if (!state || state.supported !== true) return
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
