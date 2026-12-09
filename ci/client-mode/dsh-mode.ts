// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// Weng v1.3.2: Windows and macOS DSH process-priority and suspension modes.
// Windows suspend stops CPU scheduling; macOS uses SIGSTOP/SIGCONT for the
// same-user DSH workers only. Working-set trimming is best-effort and never
// represented as a guarantee that physical memory or commit reaches zero.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'

const execFileAsync = promisify(execFile)

export const DSH_MODES = Object.freeze(['standard', 'performance', 'hibernate'])
export const DSH_MODE_LABELS = Object.freeze({ standard: '标准', performance: '性能', hibernate: '休眠' })

export const HARD_PROTECTED_IMAGES = new Set([
  'system', 'registry', 'memory compression', 'secure system', 'idle',
  'wininit.exe', 'services.exe', 'lsass.exe', 'lsaiso.exe', 'lsm.exe', 'smss.exe',
  'csrss.exe', 'winlogon.exe', 'dwm.exe', 'explorer.exe', 'sihost.exe',
  'runtimebroker.exe', 'svchost.exe', 'msmpeng.exe', 'securityhealthservice.exe',
  'securityhealthsystray.exe', 'spoolsv.exe', 'audiodg.exe', 'ctfmon.exe',
  'textinputhost.exe', 'weng.exe', 'weng launcher.exe', '脚手架+.exe', '脚手架+ launcher.exe',
  'fang+.exe', 'fang+ launcher.exe', 'fangplus.exe', 'deepseek harness.exe',
  'weng-mode-helper.exe', 'conhost.exe', 'fontdrvhost.exe', 'dllhost.exe',
].map((name) => name.toLowerCase()))

// macOS suspend defense-in-depth. The UI already excludes the main window and
// only selects Fang worker processes, but a malformed row must never take down
// the session, Finder, WindowServer or the launcher itself.
export const HARD_PROTECTED_IMAGES_DARWIN = new Set([
  'launchd', 'kernel_task', 'windowserver', 'finder', 'dock', 'systemuiserver',
  'controlcenter', 'notificationcenter', 'loginwindow', 'sshd', 'securityd',
  'opendirectoryd', 'configd', 'coreaudiod', 'mds', 'mdworker', 'mds_stores',
  'weng-mode-helper', '性能模式—启动器', '脚手架+', 'deepseek harness',
].map((name) => name.toLowerCase()))

// Conservative default. These are optional user/search/gaming experiences, not
// kernel, session, storage, audio, input or security services. System-directory
// processes outside this exact list are never selected by performance mode.
export const DEFAULT_PERFORMANCE_SYSTEM_ALLOWLIST = Object.freeze([
  'searchindexer.exe', 'onedrive.exe', 'gamebar.exe', 'gamebar.ft.server.exe',
  'phoneexperiencehost.exe',
])

// Default session exemptions: browser/IDE/voice apps own file locks, audio
// devices or DRM sessions that do not survive a freeze well. They are skipped
// by default but an explicit `include` entry can still opt one in, so the
// product can freeze games and other heavy apps without silently killing a call.
export const DEFAULT_SESSION_EXEMPT_IMAGES = Object.freeze([
  'msedge.exe', 'devenv.exe', 'discord.exe', 'skype.exe', 'steamwebhelper.exe',
])

const EVENT_LOOP_LAG_LIMIT_MS = 1500

function nowIso() { return new Date().toISOString() }
function normalizeImage(value) { return String(value ?? '').trim().toLowerCase() }
function validPid(value) { return Number.isInteger(Number(value)) && Number(value) > 4 }
function suspendedCount(journal) { return (journal?.entries ?? []).filter((entry) => entry.action !== 'priority').length }

export function nextDshMode(mode) {
  const index = DSH_MODES.indexOf(String(mode))
  return DSH_MODES[(index < 0 ? 0 : index + 1) % DSH_MODES.length]
}

// Heap math lives in heap-plan.ts (Host input 1..16 GiB; Fang fork budgets are
// a separate child-Host contract). Each runtime's measured heap_size_limit
// remains authoritative. Re-export existing callers.
export { normalizeHeapGB, heapMiB, buildHeapNodeOptions, rendererHeapFlags } from './heap-plan.ts'

export function isHardProtectedProcess(row, platform = 'win32') {
  const pid = Number(row?.pid)
  const image = normalizeImage(row?.name ?? row?.image)
  if (!validPid(pid) || !image) return true
  if (platform === 'darwin') return HARD_PROTECTED_IMAGES_DARWIN.has(image) || row?.protectedImage === true
  return HARD_PROTECTED_IMAGES.has(image) || row?.protectedImage === true
}

function normalizeList(value) {
  if (Array.isArray(value)) return value.map(normalizeImage).filter(Boolean)
  return String(value ?? '').split(/[;,]/).map(normalizeImage).filter(Boolean)
}

function isInsideWindows(executablePath, windowsRoot = process.env.SystemRoot || 'C:\\Windows') {
  if (!executablePath) return true // fail closed: unknown image location is not a candidate
  const root = path.resolve(String(windowsRoot)).toLowerCase().replace(/[\\/]+$/, '')
  const target = path.resolve(String(executablePath)).toLowerCase()
  return target === root || target.startsWith(root + path.sep)
}

function protectedAncestors(rows, currentPid = process.pid) {
  const byPid = new Map(rows.map((row) => [Number(row.pid), row]))
  const protectedPids = new Set([Number(currentPid)])
  let row = byPid.get(Number(currentPid))
  const seen = new Set()
  while (row && validPid(row.ppid) && !seen.has(Number(row.ppid))) {
    const parent = Number(row.ppid)
    seen.add(parent)
    protectedPids.add(parent)
    row = byPid.get(parent)
  }
  return protectedPids
}

function looksLikeFangProcess(row, managedProfiles = []) {
  const image = normalizeImage(row?.name)
  const command = String(row?.commandLine ?? '').toLowerCase()
  const imageRelevant = /^(node|dsh|dsh-x64|dsh-arm64|fang-job-host|deepseek harness)(\.exe)?$/.test(image)
  if (!imageRelevant) return false
  if (/\bfang-|fangplus|[\\/]\.fang-data[\\/]|dsh_fang_task_id/.test(command)) return true
  return normalizeList(managedProfiles).some((profile) => profile && command.includes(profile))
}

/** Pure candidate policy; no process is touched here. */
export function selectPerformanceCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const thresholdMB = Math.max(128, Number(options.thresholdMB) || 512)
  const include = new Set(normalizeList(options.include))
  const exclude = new Set(normalizeList(options.exclude))
  const sessionExempt = options.sessionExempt === false ? new Set() : new Set(normalizeList(options.sessionExempt ?? DEFAULT_SESSION_EXEMPT_IMAGES))
  const allowSystem = new Set(normalizeList(options.systemAllowlist ?? DEFAULT_PERFORMANCE_SYSTEM_ALLOWLIST))
  const protectedPids = protectedAncestors(list, options.currentPid)
  return list.filter((row) => {
    const pid = Number(row?.pid)
    const image = normalizeImage(row?.name)
    if (protectedPids.has(pid) || isHardProtectedProcess(row) || exclude.has(image)) return false
    if (sessionExempt.has(image) && !include.has(image)) return false
    if (!row?.createdAt || !Number(row?.workingSetMB)) return false
    if (isInsideWindows(row?.executablePath, options.windowsRoot) && !allowSystem.has(image)) return false
    if (/^(weng|deepseek harness|node|pwsh|powershell|cmd|git)(\.exe)?$/.test(image) && !include.has(image)) return false
    if (/\bfang-dsh-plugin|fangplus|[\\/]\.fang-data[\\/]|deepseek-harness/.test(String(row?.commandLine ?? '').toLowerCase())) return false
    if (include.has(image)) return true
    return row?.mainWindow === true && Number(row.workingSetMB) >= thresholdMB
  }).map((row) => ({ ...row, reason: include.has(normalizeImage(row.name)) ? 'included' : 'large-interactive-app' }))
}

export function selectHibernateCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const protectedPids = protectedAncestors(list, options.currentPid)
  const workers = list.filter((row) => {
    const pid = Number(row?.pid)
    if (protectedPids.has(pid) || isHardProtectedProcess(row) || !row?.createdAt) return false
    return looksLikeFangProcess(row, options.managedProfiles)
  }).map((row) => ({ ...row, reason: 'remaining-fang-worker' }))
  const selected = new Map(workers.map((row) => [Number(row.pid), row]))
  // Hibernate freezes the same conservative large interactive-app set as
  // performance, but never opts non-essential system processes into suspension.
  for (const row of selectPerformanceCandidates(list, { ...options, systemAllowlist: [] })) {
    if (!selected.has(Number(row.pid))) selected.set(Number(row.pid), { ...row, reason: 'hibernate-background-app' })
  }
  return [...selected.values()]
}

/** DSH Host candidates for AboveNormal scheduling, never suspension. */
export function selectDshPriorityCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  return list.filter((row) => {
    const pid = Number(row?.pid)
    const image = normalizeImage(row?.name)
    if (!validPid(pid) || !row?.createdAt) return false
    if (/^(脚手架\+|deepseek harness)\.exe$/.test(image)) return row?.mainWindow === true
    return looksLikeFangProcess(row, options.managedProfiles)
  }).map((row) => ({ ...row, reason: 'dsh-priority-host' }))
}

/** macOS performance never suspends other GUI apps: only DSH scheduling is raised. */
export function selectDarwinPerformanceCandidates(_rows) {
  return []
}

/** macOS hibernate freezes only Fang worker processes; the main window stays responsive. */
export function selectDarwinHibernateCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const protectedPids = protectedAncestors(list, options.currentPid)
  return list.filter((row) => {
    const pid = Number(row?.pid)
    if (protectedPids.has(pid) || isHardProtectedProcess(row, 'darwin') || !row?.createdAt) return false
    if (row?.mainWindow === true) return false
    return looksLikeFangProcess(row, options.managedProfiles)
  }).map((row) => ({ ...row, reason: 'hibernate-fang-worker' }))
}

/** macOS priority targets the main DSH app and its Fang workers. */
export function selectDarwinDshPriorityCandidates(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  return list.filter((row) => {
    const pid = Number(row?.pid)
    const image = normalizeImage(row?.name)
    if (!validPid(pid) || !row?.createdAt) return false
    if (/^(deepseek harness|脚手架\+)$/.test(image)) return true
    return looksLikeFangProcess(row, options.managedProfiles)
  }).map((row) => ({ ...row, reason: 'dsh-priority-host' }))
}

function errorFrom(code, detail = '', extra = {}) {
  const error = new Error(detail || code)
  error.code = code
  Object.assign(error, extra)
  return error
}

/**
 * execFile rejects with a numeric exit code and the helper's JSON on stdout.
 * The old code rethrew that raw error before parsing stdout, so every helper
 * failure reached recovery as `error: 2` and could not be reconciled. Return a
 * structured error whenever the child actually wrote a helper result.
 */
export function parseHelperFailure(error) {
  try {
    const parsed = JSON.parse(String(error?.stdout ?? '').trim())
    if (parsed && typeof parsed.error === 'string' && parsed.error) {
      return errorFrom(parsed.error, String(parsed.detail ?? ''), { result: parsed })
    }
  } catch { /* no JSON on stdout: a spawn/timeout error, not a helper result */ }
  return null
}

function atomicJsonWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`
  const fd = fs.openSync(temp, 'w', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', 'utf8')
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  fs.renameSync(temp, file)
}

function readState(file) {
  const fallback = { version: 1, mode: 'standard', phase: 'idle', operationId: '', pendingMode: null, lastError: null, updatedAt: nowIso() }
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      ...fallback,
      mode: DSH_MODES.includes(value?.mode) ? value.mode : 'standard',
      phase: ['idle', 'applying', 'degraded'].includes(value?.phase) ? value.phase : 'idle',
      operationId: String(value?.operationId ?? ''),
      pendingMode: DSH_MODES.includes(value?.pendingMode) ? value.pendingMode : null,
      lastError: value?.lastError ? String(value.lastError).slice(0, 500) : null,
      updatedAt: String(value?.updatedAt ?? nowIso()),
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    return { ...fallback, phase: 'degraded', lastError: 'state-unreadable' }
  }
}

export function createDshModeController(options = {}) {
  const platform = options.platform ?? process.platform
  const role = options.role ?? 'mother'
  const dataDir = path.resolve(options.dataDir ?? path.join(process.cwd(), '.weng-data'))
  const defaultHelper = platform === 'darwin'
    ? path.join(process.cwd(), 'native', 'darwin', 'weng-mode-helper')
    : path.join(process.cwd(), 'native', 'win32', 'weng-mode-helper.exe')
  const helperPath = path.resolve(options.helperPath ?? defaultHelper)
  const statePath = path.join(dataDir, 'dsh-mode.json')
  const journalPath = path.join(dataDir, 'dsh-mode-journal.json')
  const readRows = options.readRows ?? defaultReadRows
  const runHelper = options.runHelper ?? defaultRunHelper
  const execFileImpl = options.execFile ?? execFileAsync
  const stopManagedWorkloads = options.stopManagedWorkloads ?? (async () => ({ ok: true, stopped: [] }))
  const audit = options.audit ?? (() => {})
  const thresholdMB = options.thresholdMB ?? 512
  const include = options.include ?? []
  const exclude = options.exclude ?? []
  const systemAllowlist = options.systemAllowlist ?? DEFAULT_PERFORMANCE_SYSTEM_ALLOWLIST
  const supported = options.enabled !== false && (platform === 'win32' || platform === 'darwin')
    && role === 'mother' && fs.existsSync(helperPath)
  let state = readState(statePath)
  let busy = false
  let initialized = false
  let initializing = null
  let isAdministrator = false
  let lastSuspendedCount = 0
  let lastCandidates = []
  let recoveryPending = state.mode !== 'standard' || state.phase !== 'idle' || fs.existsSync(journalPath)
  let journalCache = null
  let cancelRequested = false
  let progress = { operationId: '', target: null, phase: 'idle', done: 0, total: 0, cancelled: false, rollback: null, maxLagMs: 0 }

  function resetProgress(target = null) {
    progress = { operationId: '', target, phase: 'idle', done: 0, total: 0, cancelled: false, rollback: null, maxLagMs: 0 }
  }

  function loadJournal() {
    if (journalCache) return journalCache
    try {
      const value = JSON.parse(fs.readFileSync(journalPath, 'utf8'))
      if (!Array.isArray(value?.entries)) throw errorFrom('journal-unreadable')
      journalCache = {
        version: 1,
        entries: value.entries.filter((entry) => validPid(entry?.pid) && String(entry?.startTicks ?? '') !== '' && normalizeImage(entry?.image)).map((entry) => ({
          pid: Number(entry.pid), startTicks: String(entry.startTicks), image: normalizeImage(entry.image),
          phase: String(entry.phase ?? 'suspended'), operationId: String(entry.operationId ?? ''),
          suspendedAt: String(entry.suspendedAt ?? ''), reason: String(entry.reason ?? ''),
          action: entry.action === 'priority' ? 'priority' : 'suspend',
          originalPriority: Number.isInteger(Number(entry.originalPriority)) ? Number(entry.originalPriority) : null,
        })),
      }
      return journalCache
    } catch (error) {
      if (error?.code === 'ENOENT') {
        journalCache = { version: 1, entries: [] }
        return journalCache
      }
      throw errorFrom('journal-unreadable', String(error?.message ?? error))
    }
  }

  function saveJournal(journal) {
    journalCache = { version: 1, entries: [...journal.entries] }
    atomicJsonWrite(journalPath, journalCache)
  }

  function persist() {
    state.updatedAt = nowIso()
    atomicJsonWrite(statePath, state)
  }

  function status() {
    return {
      ok: state.lastError !== 'journal-unreadable' && state.lastError !== 'state-unreadable',
      supported,
      platform,
      role,
      available: supported,
      administrator: isAdministrator,
      mode: state.mode,
      phase: busy ? 'applying' : state.phase,
      pendingMode: state.pendingMode,
      operationId: state.operationId,
      lastError: state.lastError,
      updatedAt: state.updatedAt,
      recoveryPending,
      suspendedCount: lastSuspendedCount || (() => { try { return suspendedCount(loadJournal()) } catch { return 0 } })(),
      candidates: lastCandidates.slice(0, 50),
      progress: { ...progress },
      cancelling: busy && cancelRequested,
      helperPath: supported ? helperPath : null,
      memorySemantics: platform === 'darwin'
        ? 'sigstop-sigcont-fang-workers; nice-is-best-effort; no-working-set-trim'
        : 'suspend-stops-cpu; working-set-trim-is-best-effort; commit-is-not-forced-to-zero',
    }
  }

  async function defaultRunHelper(command, args = [], runOptions = {}) {
    let stdout
    try {
      ({ stdout } = await execFileImpl(helperPath, [command, ...args.map(String)], {
        timeout: Number(runOptions.timeout) || 5000,
        windowsHide: true,
        maxBuffer: command === 'list' ? 32 * 1024 * 1024 : 1024 * 1024,
      }))
    } catch (error) {
      // Parse the helper's JSON before treating a non-zero exit code as an
      // opaque invocation failure. Windows execFile reports the helper's exit
      // code as a numeric error.code (2); without this, callers lose the real
      // `process-not-found` / `process-identity-mismatch` identity.
      const parsed = parseHelperFailure(error)
      if (parsed) throw parsed
      throw errorFrom(error?.killed ? 'helper-timeout' : 'helper-invocation-failed', String(error?.message ?? error), { ambiguous: !!error?.killed })
    }
    let result
    try {
      result = JSON.parse(String(stdout).trim())
    } catch {
      throw errorFrom('helper-invalid-json', 'The mode helper returned invalid JSON.')
    }
    if (result?.ok !== true) throw errorFrom(String(result?.error ?? 'helper-failed'), String(result?.detail ?? ''), { result })
    return result
  }

  async function defaultReadRows() {
    const result = await runHelper('list', [], { timeout: 15000 })
    return Array.isArray(result.rows) ? result.rows : []
  }

  async function refreshAdministrator() {
    if (!supported) return false
    const result = await runHelper('status')
    isAdministrator = result.isAdministrator === true
    return isAdministrator
  }

  async function resumeEntry(entry, journal) {
    const startedAt = performance.now()
    try {
      if (entry.action === 'priority') {
        const original = Number(entry.originalPriority)
        // Windows uses process priority classes; macOS uses nice values. Never
        // feed a positive Windows class (32) into the Darwin helper.
        const priorityArg = platform === 'darwin'
          ? String(Number.isFinite(original) ? original : 0)
          : String(Number.isInteger(original) && original > 0 ? original : 32)
        await runHelper('priority', [entry.pid, entry.startTicks, entry.image, priorityArg])
      } else {
        await runHelper('resume', [entry.pid, entry.startTicks, entry.image])
      }
      journal.entries = journal.entries.filter((item) => item !== entry && !(item.pid === entry.pid && item.startTicks === entry.startTicks))
      saveJournal(journal)
      return { ok: true, pid: entry.pid, action: entry.action, durationMs: Math.round((performance.now() - startedAt) * 100) / 100 }
    } catch (error) {
      if (error?.code === 'process-identity-mismatch') {
        // The PID now belongs to a different process (or the original process
        // exited and Windows reused the PID). There is nothing left to restore:
        // never touch the new process, and drop the stale journal entry so a
        // mode switch is not blocked forever by yesterday's PID.
        journal.entries = journal.entries.filter((item) => item !== entry)
        saveJournal(journal)
        return { ok: true, pid: entry.pid, action: entry.action, replaced: true }
      }
      if (error?.code === 'process-not-found' || error?.code === 'open-process-failed') {
        // open-process-failed can also mean access denied. Only reconcile it via
        // inspect: not-found is removable, every other outcome stays journaled.
        if (error.code === 'open-process-failed') {
          try { await runHelper('inspect', [entry.pid]) } catch (inspectError) {
            if (inspectError?.code !== 'process-not-found') return { ok: false, pid: entry.pid, error: error.code }
          }
        }
        journal.entries = journal.entries.filter((item) => item !== entry)
        saveJournal(journal)
        return { ok: true, pid: entry.pid, exited: true }
      }
      return { ok: false, pid: entry.pid, error: error?.code ?? 'resume-failed', detail: String(error?.message ?? error) }
    }
  }

  async function replayJournal() {
    const journal = loadJournal()
    if (!journal.entries.length) return { ok: true, resumed: [] }
    const resumed = []
    const failed = []
    // Reverse order approximates child-before-parent recovery; identity checks
    // and durable entries matter more than this ordering.
    for (const entry of [...journal.entries].reverse()) {
      entry.phase = 'resuming'
      saveJournal(journal)
      const result = await resumeEntry(entry, journal)
      if (result.ok) resumed.push(result)
      else failed.push(result)
    }
    lastSuspendedCount = suspendedCount(journal)
    return { ok: failed.length === 0, resumed, failed }
  }

  async function initialize() {
    if (!supported) { initialized = true; return status() }
    if (initialized) return status()
    if (initializing) return initializing
    initializing = (async () => {
      try {
        await refreshAdministrator()
        const wasRecoveryPending = recoveryPending
        const recovered = await replayJournal()
        recoveryPending = false
        state.mode = wasRecoveryPending ? 'standard' : state.mode
        process.env.JIAOSHOUJIA_MODE = state.mode
        if (recovered.ok && state.phase !== 'degraded') state.phase = 'idle'
        if (!recovered.ok) {
          state.mode = 'standard'
          process.env.JIAOSHOUJIA_MODE = 'standard'
          state.phase = 'degraded'
          state.lastError = 'recovery-incomplete'
        } else if (state.lastError === 'recovery-incomplete') state.lastError = null
        initialized = true
        persist()
        audit('dsh-mode-recovery', recovered)
        return status()
      } catch (error) {
        state.mode = 'standard'
        process.env.JIAOSHOUJIA_MODE = 'standard'
        state.phase = 'degraded'
        state.lastError = error?.code ?? 'recovery-failed'
        initialized = true
        persist()
        audit('dsh-mode-recovery', { ok: false, error: state.lastError })
        return status()
      } finally { initializing = null }
    })()
    return initializing
  }

  function startLagMonitor() {
    const startedAt = Date.now()
    let last = startedAt
    let maxLagMs = 0
    const timer = setInterval(() => {
      const now = Date.now()
      maxLagMs = Math.max(maxLagMs, now - last - 100)
      last = now
    }, 100)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      return { maxLagMs: Math.max(0, maxLagMs), elapsedMs: Date.now() - startedAt }
    }
  }

  async function probeShellResponsiveness() {
    if (!supported || platform !== 'win32') return null
    try {
      const rows = await readRows()
      for (const image of ['explorer.exe', 'dwm.exe']) {
        const row = rows.find((item) => normalizeImage(item?.name) === image)
        if (!row) continue
        const result = await runHelper('responsive', [row.pid], { timeout: 3000 })
        if (result.responding === false) return `auto-rollback:${image.replace('.exe', '')}-unresponsive`
      }
      return null
    } catch {
      // A failed probe must not fake a rollback; the journal already makes the
      // operation recoverable and the next status poll surfaces the error.
      return null
    }
  }

  async function rollbackToStandard(reason, operationId, extra = {}) {
    let compensation = { ok: true, resumed: [] }
    try { compensation = await replayJournal() } catch (error) { compensation = { ok: false, error: error?.code ?? 'recovery-failed' } }
    state.mode = 'standard'
    process.env.JIAOSHOUJIA_MODE = 'standard'
    state.phase = compensation.ok ? 'idle' : 'degraded'
    state.lastError = compensation.ok ? reason : `${reason}-compensation-incomplete`
    recoveryPending = !compensation.ok
    lastSuspendedCount = suspendedCount(loadJournal())
    progress.rollback = reason
    progress.phase = 'idle'
    persist()
    audit('dsh-mode-rollback', { reason, operationId, compensation, ...extra })
    return { ...status(), phase: state.phase, pendingMode: null, ok: false, error: reason, compensation, ...extra }
  }

  async function cancel() {
    if (!busy) return { ...status(), ok: false, error: 'no-operation' }
    cancelRequested = true
    progress.cancelled = true
    return { ...status(), ok: true, cancelling: true }
  }

  async function applyDshPriorities(rows, operationId) {
    const journal = loadJournal()
    const candidates = platform === 'darwin'
      ? selectDarwinDshPriorityCandidates(rows)
      : selectDshPriorityCandidates(rows)
    const prioritized = []
    for (const candidate of candidates) {
      const entry = {
        pid: Number(candidate.pid), startTicks: String(candidate.createdAt), image: normalizeImage(candidate.name),
        phase: 'planned', operationId, suspendedAt: '', reason: 'dsh-priority-host',
        action: 'priority', originalPriority: null,
      }
      journal.entries.push(entry)
      saveJournal(journal)
      try {
        // Darwin accepts a policy label; Windows keeps its priority-class value.
        const requested = platform === 'darwin' ? 'above-normal' : 32768
        const applied = await runHelper('priority', [entry.pid, entry.startTicks, entry.image, requested])
        entry.originalPriority = Number(applied.originalPriority)
        entry.phase = 'applied'
        entry.suspendedAt = nowIso()
        saveJournal(journal)
        prioritized.push({ pid: entry.pid, image: entry.image, originalPriority: entry.originalPriority, priority: applied.priority ?? requested, elevated: applied.elevated !== false })
      } catch (error) {
        return { ok: false, failed: { pid: entry.pid, error: error?.code ?? 'priority-failed' }, prioritized }
      }
    }
    return { ok: true, prioritized }
  }

  async function applyCandidates(candidates, operationId, hooks = {}) {
    const journal = loadJournal()
    const timings = []
    let done = 0
    for (const candidate of candidates) {
      if (hooks.shouldCancel?.()) {
        lastSuspendedCount = suspendedCount(journal)
        return { ok: false, cancelled: true, suspended: suspendedCount(journal), done, timings }
      }
      const entry = {
        pid: Number(candidate.pid), startTicks: String(candidate.createdAt), image: normalizeImage(candidate.name),
        phase: 'planned', operationId, suspendedAt: '', reason: String(candidate.reason ?? ''),
        action: 'suspend', originalPriority: null,
      }
      journal.entries.push(entry)
      saveJournal(journal)
      const startedAt = performance.now()
      try {
        await runHelper('suspend', [entry.pid, entry.startTicks, entry.image, 'trim'])
        timings.push({ pid: entry.pid, action: 'suspend', ok: true, durationMs: Math.round((performance.now() - startedAt) * 100) / 100 })
        entry.phase = 'suspended'
        entry.suspendedAt = nowIso()
        saveJournal(journal)
        done += 1
        hooks.onProgress?.(done, candidates.length)
        if (hooks.shouldCancel?.()) {
          lastSuspendedCount = suspendedCount(journal)
          return { ok: false, cancelled: true, suspended: suspendedCount(journal), done, timings }
        }
        const rollbackReason = await hooks.checkRollback?.()
        if (rollbackReason) {
          lastSuspendedCount = suspendedCount(journal)
          return { ok: false, rollback: rollbackReason, suspended: suspendedCount(journal), done }
        }
      } catch (error) {
        // A timeout is ambiguous: retain the planned entry so recovery performs
        // an identity-checked resume even if the native call actually landed.
        timings.push({ pid: entry.pid, action: 'suspend', ok: false, durationMs: Math.round((performance.now() - startedAt) * 100) / 100, error: error?.code ?? 'suspend-failed' })
        lastSuspendedCount = suspendedCount(journal)
        return { ok: false, failed: { pid: entry.pid, error: error?.code ?? 'suspend-failed' }, done, timings }
      }
    }
    lastSuspendedCount = suspendedCount(journal)
    return { ok: true, suspended: suspendedCount(journal), done, timings }
  }

  async function setMode(target) {
    if (!DSH_MODES.includes(target)) return { ...status(), ok: false, error: 'invalid-mode' }
    if (platform !== 'win32' && platform !== 'darwin') return { ...status(), ok: false, error: 'unsupported-platform' }
    if (role !== 'mother') return { ...status(), ok: false, error: 'mother-only' }
    if (!supported) return { ...status(), ok: false, error: 'helper-unavailable' }
    if (busy) return { ...status(), ok: false, error: 'operation-in-progress' }
    // Reject a Windows elevation-required change before mutating the state
    // machine. v1.5.1 failed inside the try block, rolled the state back to
    // standard and marked it degraded; the next click then retried standard
    // instead of reaching hibernate.
    if (platform === 'win32' && target !== 'standard') {
      try {
        if (!(await refreshAdministrator())) return { ...status(), ok: false, error: 'administrator-required' }
      } catch (error) {
        return { ...status(), ok: false, error: error?.code ?? 'administrator-check-failed' }
      }
    }
    busy = true
    cancelRequested = false
    const operationId = randomUUID()
    state.operationId = operationId
    state.pendingMode = target
    state.phase = 'applying'
    state.lastError = null
    resetProgress(target)
    progress.operationId = operationId
    progress.phase = 'applying'
    persist()
    const stopLag = startLagMonitor()
    try {
      await initialize()
      if (state.lastError === 'journal-unreadable' || state.lastError === 'state-unreadable') throw errorFrom(state.lastError)
      // Windows 的休眠/性能需要管理员；macOS 的 SIGSTOP 与 best-effort nice
      // 对同用户进程无需 root，不能因为非管理员就直接拒绝。
      // The Windows administrator preflight runs before busy/persist so a
      // non-elevated request never degrades the state machine.
      const restored = await replayJournal()
      if (!restored.ok) throw errorFrom('previous-mode-restore-failed', JSON.stringify(restored.failed), { restored })
      lastSuspendedCount = 0
      lastCandidates = []
      let stopped = null
      let prioritized = { ok: true, prioritized: [] }
      let applied = { ok: true, suspended: 0, timings: [] }
      if (target === 'hibernate' && platform === 'win32') {
        stopped = await stopManagedWorkloads()
        if (stopped?.ok !== true) throw errorFrom(stopped?.error ?? 'managed-workload-stop-failed', stopped?.detail ?? '', { stopped })
      }
      if (cancelRequested) return await rollbackToStandard('cancelled', operationId, { stopped })
      if (target !== 'standard') {
        const rows = await readRows()
        if (target === 'performance') {
          prioritized = await applyDshPriorities(rows, operationId)
          if (!prioritized.ok) throw errorFrom('dsh-priority-failed', JSON.stringify(prioritized.failed), { prioritized })
        }
        const candidates = platform === 'darwin'
          ? (target === 'performance'
              ? selectDarwinPerformanceCandidates(rows)
              : selectDarwinHibernateCandidates(rows, { managedProfiles: stopped?.managedProfiles ?? [] }))
          : (target === 'performance'
              ? selectPerformanceCandidates(rows, { thresholdMB, include, exclude, systemAllowlist })
              : selectHibernateCandidates(rows, { managedProfiles: stopped?.managedProfiles ?? [] }))
        lastCandidates = candidates.map((row) => ({ pid: row.pid, image: row.name, workingSetMB: row.workingSetMB, reason: row.reason }))
        progress.total = candidates.length
        let probes = 0
        applied = await applyCandidates(candidates, operationId, {
          shouldCancel: () => cancelRequested,
          onProgress: (done, total) => { progress.done = done; progress.total = total },
          checkRollback: async () => {
            // Explorer is the user's shell: if it stops pumping messages the
            // desktop itself is at risk, so probe it a few times rather than
            // after every single suspend.
            probes += 1
            if (probes % 3 !== 0) return null
            return await probeShellResponsiveness()
          },
        })
        const lag = stopLag()
        progress.maxLagMs = Math.round(lag.maxLagMs)
        if (applied.ok && lag.maxLagMs > EVENT_LOOP_LAG_LIMIT_MS) {
          return await rollbackToStandard('auto-rollback:event-loop-lag', operationId, { lagMs: Math.round(lag.maxLagMs), stopped })
        }
        if (applied.ok && target === 'performance') {
          const shellProblem = await probeShellResponsiveness()
          if (shellProblem) return await rollbackToStandard(shellProblem, operationId, { stopped })
        }
        if (!applied.ok && applied.rollback) {
          return await rollbackToStandard(applied.rollback, operationId, { stopped, applied })
        }
        if (!applied.ok && applied.cancelled) {
          return await rollbackToStandard('cancelled', operationId, { stopped, applied })
        }
        if (!applied.ok) {
          const compensation = await replayJournal()
          state.mode = 'standard'
          process.env.JIAOSHOUJIA_MODE = 'standard'
          state.phase = 'degraded'
          state.lastError = 'suspend-failed-compensation-' + (compensation.ok ? 'complete' : 'incomplete')
          recoveryPending = !compensation.ok
          progress.phase = 'idle'
          persist()
          audit('dsh-mode-change', { ok: false, target, operationId, applied, compensation, stopped })
          return { ...status(), phase: state.phase, pendingMode: null, ok: false, error: 'suspend-failed', applied, compensation, stopped }
        }
      }
      stopLag()
      state.mode = target
      process.env.JIAOSHOUJIA_MODE = target
      state.phase = 'idle'
      state.lastError = null
      recoveryPending = false
      progress.phase = 'idle'
      progress.done = progress.total
      persist()
      const result = { ...status(), phase: state.phase, pendingMode: null, ok: true, stopped, prioritized, applied }
      audit('dsh-mode-change', { ok: true, target, operationId, stopped, applied, progress: { ...progress } })
      return result
    } catch (error) {
      stopLag()
      if (error?.code === 'cancelled') return await rollbackToStandard('cancelled', operationId)
      let compensation = { ok: true, resumed: [] }
      try { compensation = await replayJournal() } catch (replayError) { compensation = { ok: false, error: replayError?.code ?? 'recovery-failed' } }
      state.mode = 'standard'
      process.env.JIAOSHOUJIA_MODE = 'standard'
      state.phase = 'degraded'
      state.lastError = error?.code ?? 'mode-change-failed'
      recoveryPending = !compensation.ok
      progress.phase = 'idle'
      persist()
      audit('dsh-mode-change', { ok: false, target, operationId, error: state.lastError, compensation })
      return { ...status(), phase: state.phase, pendingMode: null, ok: false, error: state.lastError, detail: String(error?.message ?? error), compensation }
    } finally {
      busy = false
      state.pendingMode = null
      try { persist() } catch { /* status already records a failed operation */ }
    }
  }

  async function dispose() {
    if (!supported) return { ok: true }
    await initialize()
    const result = await replayJournal()
    state.mode = 'standard'
    process.env.JIAOSHOUJIA_MODE = 'standard'
    state.phase = result.ok ? 'idle' : 'degraded'
    state.lastError = result.ok ? null : 'shutdown-recovery-incomplete'
    persist()
    return result
  }

  return { status, initialize, setMode, cancel, dispose, replayJournal }
}
