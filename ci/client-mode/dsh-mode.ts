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
import { acceptedEnvelope, parseModeIntent, progressEnvelope, describeModeError } from './mode-contract.ts'
import { packJournal, unpackJournal } from './journal-v2.ts'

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
  const journalWalPath = `${journalPath}.wal`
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
  // v2.1.2: one write transaction at a time, with a small FIFO batch queue so a
  // second deliberate click is not silently dropped. The queue is deliberately
  // short: mode changes are mutually exclusive, not a workload scheduler.
  const pendingQueue = []
  const MAX_PENDING_QUEUE = 4
  const progressListeners = new Set()
  // v2.1.6: requestId idempotency ledger (bounded; oldest entries fall out).
  const requestLedger = new Map()
  const MAX_REQUEST_LEDGER = 32

  function rememberRequest(requestId, operationId, mode) {
    if (requestLedger.size >= MAX_REQUEST_LEDGER) {
      const oldest = requestLedger.keys().next().value
      if (oldest !== undefined) requestLedger.delete(oldest)
    }
    requestLedger.set(requestId, { operationId, mode })
  }
  let progress = { operationId: '', target: null, phase: 'idle', done: 0, total: 0, cancelled: false, rollback: null, maxLagMs: 0 }
  // v2.1.5: a short, explicit undo window for the last non-standard commit.
  const undoWindowMs = Math.max(0, Number(options.undoWindowMs ?? 10000))
  let lastCommitted = null
  // v2.1.7: observable stage + per-stage budgets. A slow helper must surface as
  // a timeout, not as an indefinitely "applying" UI.
  const stageTimeouts = {
    preflight: Math.max(1, Number(options.preflightTimeoutMs ?? 3000)),
    execution: Math.max(1, Number(options.executionTimeoutMs ?? 15000)),
  }
  let stage = 'idle'

  function withTimeout(promise, ms, code) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(errorFrom(code, `stage timed out after ${ms}ms`)), ms)
      Promise.resolve(promise).then(
        (value) => { clearTimeout(timer); resolve(value) },
        (error) => { clearTimeout(timer); reject(error) },
      )
    })
  }

  function resetProgress(target = null) {
    progress = { operationId: '', target, phase: 'idle', done: 0, total: 0, cancelled: false, rollback: null, maxLagMs: 0 }
  }

  /**
   * Journal-derived counters for one operation. This is the accounting source
   * of truth: the UI counter may lag, but these numbers cannot exceed what was
   * actually written down.
   */
  function journalProgress(operationId) {
    if (!operationId) return null
    try {
      const entries = loadJournal().entries.filter((entry) => entry.operationId === operationId)
      const applied = entries.filter((entry) => entry.phase === 'applied').length
      const failed = entries.filter((entry) => entry.phase === 'failed').length
      const reverted = entries.filter((entry) => entry.phase === 'reverted').length
      return { total: entries.length, applied, failed, reverted, done: applied + failed + reverted }
    } catch {
      return null
    }
  }

  function emitProgress() {
    if (progressListeners.size === 0) return
    let event
    try {
      event = Object.freeze({
        ...progressEnvelope({
          operationId: progress.operationId,
          phase: progress.phase,
          done: progress.done,
          total: progress.total,
          cancelled: progress.cancelled,
        }),
        mode: progress.target ?? state.mode,
        journal: journalProgress(progress.operationId),
      })
    } catch {
      return
    }
    for (const listener of [...progressListeners]) {
      try { listener(event) } catch { /* a slow or broken observer must not fail the mode change */ }
    }
  }

  function subscribeProgress(listener) {
    if (typeof listener !== 'function') return () => {}
    progressListeners.add(listener)
    return () => { progressListeners.delete(listener) }
  }

  function normalizeJournalEntry(entry) {
    return {
      pid: Number(entry.pid), startTicks: String(entry.startTicks), image: normalizeImage(entry.image),
      phase: String(entry.phase ?? 'suspended'), operationId: String(entry.operationId ?? ''),
      suspendedAt: String(entry.suspendedAt ?? ''), reason: String(entry.reason ?? ''),
      action: entry.action === 'priority' ? 'priority' : 'suspend',
      originalPriority: Number.isInteger(Number(entry.originalPriority)) ? Number(entry.originalPriority) : null,
    }
  }

  function loadJournal() {
    if (journalCache) return journalCache
    // v2.1.8: the WAL is the newest intent; if the main file is torn but the WAL
    // parses cleanly we resume from the WAL instead of declaring corruption.
    for (const file of [journalWalPath, journalPath]) {
      let value
      try {
        value = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        if (file === journalWalPath) continue
        throw errorFrom('journal-unreadable', String(error?.message ?? error))
      }
      const unpacked = unpackJournal(value)
      if (!unpacked.ok) {
        if (file === journalWalPath) continue
        throw errorFrom(unpacked.code, `dropped=${unpacked.dropped ?? 0}`)
      }
      journalCache = {
        version: 2,
        entries: unpacked.entries
          .filter((entry) => validPid(entry?.pid) && String(entry?.startTicks ?? '') !== '' && normalizeImage(entry?.image))
          .map(normalizeJournalEntry),
        migrated: unpacked.migrated,
      }
      return journalCache
    }
    journalCache = { version: 2, entries: [] }
    return journalCache
  }

  function saveJournal(journal) {
    // v2.1.8: publish the WAL first (intent), then atomically replace the main
    // file, then clear the WAL. A crash leaves at worst a WAL that load() adopts.
    journalCache = packJournal(journal.entries)
    atomicJsonWrite(journalWalPath, journalCache)
    atomicJsonWrite(journalPath, journalCache)
    try { fs.unlinkSync(journalWalPath) } catch { /* already cleared or never written */ }
  }

  function persist() {
    state.updatedAt = nowIso()
    atomicJsonWrite(statePath, state)
  }

  function describeUndo() {
    if (!lastCommitted) return { available: false, remainingMs: 0, operationId: null, mode: null }
    const remainingMs = Math.max(0, undoWindowMs - (Date.now() - lastCommitted.at))
    return {
      available: remainingMs > 0 && !busy,
      remainingMs,
      operationId: lastCommitted.operationId,
      mode: lastCommitted.mode,
    }
  }

  function recordCommit(target, operationId) {
    lastCommitted = target === 'standard' ? null : { operationId, mode: target, at: Date.now() }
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
      progress: { ...progress, journal: journalProgress(progress.operationId) },
      cancelling: busy && cancelRequested,
      queueDepth: pendingQueue.length,
      undo: describeUndo(),
      stage,
      degraded: state.phase === 'degraded'
        ? {
            active: true,
            items: [{
              code: state.lastError ?? 'internal-error',
              message: describeModeError(String(state.lastError))?.message ?? '状态异常',
              retryable: describeModeError(String(state.lastError))?.retryable ?? false,
            }],
          }
        : { active: false, items: [] },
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

  /**
   * Undo the last committed non-standard mode inside the 10 second window.
   * It is a normal operation (queued behind any in-flight one), not a magic
   * rollback: the same preflight, journal and compensation rules apply.
   */
  async function undoLast() {
    if (busy) return { ...status(), ok: false, error: 'operation-in-progress' }
    if (!lastCommitted) return { ...status(), ok: false, error: 'nothing-to-undo' }
    const expired = Date.now() - lastCommitted.at > undoWindowMs
    const target = lastCommitted
    if (expired) {
      lastCommitted = null
      return { ...status(), ok: false, error: 'undo-expired', undoOf: target.operationId }
    }
    lastCommitted = null
    const accepted = await beginMode({ mode: 'standard', requestId: `undo-${target.operationId}` })
    return { ...accepted, undoOf: target.operationId }
  }

  async function cancel() {
    // Queued intents die with the cancellation; otherwise a cancel would be
    // followed by the very operation the user just refused.
    if (pendingQueue.length > 0) {
      audit('dsh-mode-queue-cleared', { dropped: pendingQueue.length })
      pendingQueue.length = 0
    }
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

  /**
   * All request checks live here so the blocking (`setMode`) and accepting
   * (`beginMode`) entry points cannot drift apart. Returns a failure response
   * or null when the request may be reserved.
   */
  async function preflight(target, options = {}) {
    if (!DSH_MODES.includes(target)) return { ...status(), ok: false, error: 'invalid-mode' }
    if (platform !== 'win32' && platform !== 'darwin') return { ...status(), ok: false, error: 'unsupported-platform' }
    if (role !== 'mother') return { ...status(), ok: false, error: 'mother-only' }
    if (!supported) return { ...status(), ok: false, error: 'helper-unavailable' }
    if (busy && options.allowBusy !== true) return { ...status(), ok: false, error: 'operation-in-progress' }
    // Reject a Windows elevation-required change before mutating the state
    // machine. v1.5.1 failed inside the try block, rolled the state back to
    // standard and marked it degraded; the next click then retried standard
    // instead of reaching hibernate.
    if (platform === 'win32' && target !== 'standard') {
      try {
        const administrator = await withTimeout(refreshAdministrator(), stageTimeouts.preflight, 'accepted-timeout')
        if (!administrator) return { ...status(), ok: false, error: 'administrator-required' }
      } catch (error) {
        return { ...status(), ok: false, error: error?.code ?? 'administrator-check-failed' }
      }
    }
    return null
  }

  /**
   * Reserve the single in-flight operation slot. Synchronous on purpose: the
   * busy flag and the persisted operationId must change in the same tick so two
   * concurrent accepts cannot both win.
   */
  function reserveOperation(target, fixedOperationId = '') {
    if (busy) return null
    busy = true
    cancelRequested = false
    const operationId = fixedOperationId || randomUUID()
    state.operationId = operationId
    state.pendingMode = target
    state.phase = 'applying'
    state.lastError = null
    resetProgress(target)
    progress.operationId = operationId
    progress.phase = 'applying'
    stage = 'applying'
    persist()
    emitProgress()
    return operationId
  }

  async function executeOperation(target, operationId) {
    const stopLag = startLagMonitor()
    try {
      stage = 'recovering'
      await initialize()
      if (state.lastError === 'journal-unreadable' || state.lastError === 'state-unreadable') throw errorFrom(state.lastError)
      // Windows 的休眠/性能需要管理员；macOS 的 SIGSTOP 与 best-effort nice
      // 对同用户进程无需 root，不能因为非管理员就直接拒绝。
      // The Windows administrator preflight runs before busy/persist so a
      // non-elevated request never degrades the state machine.
      const restored = await replayJournal()
      if (!restored.ok) throw errorFrom('previous-mode-restore-failed', JSON.stringify(restored.failed), { restored })
      stage = 'preparing'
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
        stage = 'scanning'
        const rows = await withTimeout(readRows(), stageTimeouts.execution, 'execution-timeout')
        stage = 'applying'
        // v2.1.5/v2.1.9: a cancel that lands during the scan must stop before
        // any batch starts, even when the scan produced zero candidates.
        if (cancelRequested) return await rollbackToStandard('cancelled', operationId, { stopped })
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
          onProgress: (done, total) => { progress.done = done; progress.total = total; emitProgress() },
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
      recordCommit(target, operationId)
      stage = 'done'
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
      stage = state.phase === 'degraded' ? 'degraded' : 'idle'
      try { persist() } catch { /* status already records a failed operation */ }
      // One terminal event per operation, even on rollback/cancel. The snapshot
      // in status() stays authoritative if a listener missed this.
      emitProgress()
    }
  }

  /**
   * Legacy blocking entry point: validates, runs to completion and returns the
   * final status. Kept for the startup path and for callers that genuinely need
   * the terminal result.
   */
  async function setMode(target) {
    const rejection = await preflight(target)
    if (rejection) return rejection
    const operationId = reserveOperation(target)
    if (!operationId) return { ...status(), ok: false, error: 'operation-in-progress' }
    return await executeOperation(target, operationId)
  }

  /**
   * v2.1.1 accepting entry point: returns `accepted + operationId` as soon as
   * the request is legal, then executes asynchronously. The acknowledgement is
   * never a success claim; callers must poll status or await the operation.
   */
  /**
   * Start the next queued intent if the slot is free. Called after every
   * terminal state so a queued request can never be stranded by an early
   * return inside executeOperation.
   */
  function drainQueue() {
    if (busy || pendingQueue.length === 0) return
    const next = pendingQueue.shift()
    const operationId = reserveOperation(next.mode, next.operationId)
    if (!operationId) {
      pendingQueue.unshift(next)
      return
    }
    audit('dsh-mode-queue-start', { operationId, requestId: next.requestId, remaining: pendingQueue.length })
    void executeOperation(next.mode, operationId).then(
      () => drainQueue(),
      () => drainQueue(),
    )
  }

  async function beginMode(payload) {
    const parsed = parseModeIntent(payload)
    if (!parsed.ok) {
      audit('dsh-mode-begin-rejected', { code: parsed.code, issues: parsed.issues })
      return { ...status(), ok: false, accepted: false, error: parsed.code, issues: parsed.issues }
    }
    const prior = requestLedger.get(parsed.intent.requestId)
    if (prior) {
      if (prior.mode !== parsed.intent.mode) {
        audit('dsh-mode-request-conflict', { requestId: parsed.intent.requestId, priorMode: prior.mode, mode: parsed.intent.mode })
        return { ...status(), ok: false, accepted: false, error: 'request-conflict', requestId: parsed.intent.requestId }
      }
      return {
        ...acceptedEnvelope({ operationId: prior.operationId, requestId: parsed.intent.requestId, mode: parsed.intent.mode }),
        duplicate: true,
        phase: status().phase,
      }
    }
    // `allowBusy` lets a deliberate second request join the queue instead of
    // being rejected; all other checks still run before acceptance.
    const rejection = await preflight(parsed.intent.mode, { allowBusy: true })
    if (rejection) return { ...rejection, accepted: false }

    const operationId = reserveOperation(parsed.intent.mode)
    if (!operationId) {
      if (pendingQueue.length >= MAX_PENDING_QUEUE) {
        return { ...status(), ok: false, accepted: false, error: 'queue-full' }
      }
      const queuedId = randomUUID()
      pendingQueue.push({ operationId: queuedId, mode: parsed.intent.mode, requestId: parsed.intent.requestId })
      rememberRequest(parsed.intent.requestId, queuedId, parsed.intent.mode)
      audit('dsh-mode-queued', { operationId: queuedId, requestId: parsed.intent.requestId, position: pendingQueue.length })
      return acceptedEnvelope({
        operationId: queuedId,
        requestId: parsed.intent.requestId,
        mode: parsed.intent.mode,
        queued: true,
        position: pendingQueue.length,
      })
    }

    void executeOperation(parsed.intent.mode, operationId).then(
      () => drainQueue(),
      () => drainQueue(),
    )
    rememberRequest(parsed.intent.requestId, operationId, parsed.intent.mode)
    return acceptedEnvelope({
      operationId,
      requestId: parsed.intent.requestId,
      mode: parsed.intent.mode,
    })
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

  return { status, initialize, setMode, beginMode, cancel, undoLast, dispose, replayJournal, subscribeProgress }
}
