// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// 脚手架+ host heap plan and runtime ceiling probe.
//
// Boundary (measured, not marketing):
// - `--max-old-space-size` only sets the V8 old-space budget. Node accepts very
//   large values and reports them back through v8.getHeapStatistics().
// - A runtime can still cap the effective limit (Electron builds ship pointer
//   compression, which caps a single isolate near 4 GiB). The only honest way
//   to know is to launch the real runtime with the real flags and read
//   heap_size_limit.
// - The host process contract is 1..16 GiB. Larger capacity belongs to the
//   archive tier (session files on disk), not to the desktop/Host JS heap.
import { execFile } from 'node:child_process'

export const HEAP_PRESETS_GB = Object.freeze([8, 12, 16])
export const HEAP_DEFAULT_GB = 8
export const HEAP_MIN_GB = 1
// Host runtime contract. Fang forks have their own 1..512 GiB task budget;
// they do not share this Host heap.
export const HEAP_MAX_GB = 16
export const ARCHIVE_MIN_GB = 16
export const ARCHIVE_MAX_GB = 512

const GIB = 1024 * 1024 * 1024
const MIB = 1024 * 1024

function integerInRange(value, min, max) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim()
  if (!/^\d+$/.test(text)) return null
  const amount = Number(text)
  return Number.isSafeInteger(amount) && amount >= min && amount <= max ? amount : null
}

/** Host V8 heap budget: 1..16 GiB input; runtime probe remains authoritative. */
export function normalizeHeapGB(value, fallback = HEAP_DEFAULT_GB) {
  if (value === undefined || value === null || value === '') return fallback
  return integerInRange(value, HEAP_MIN_GB, HEAP_MAX_GB)
}

export function heapMiB(value) {
  const gb = normalizeHeapGB(value, null)
  return gb === null ? null : gb * 1024
}

export function buildHeapNodeOptions(value, inherited = '') {
  const mib = heapMiB(value)
  if (mib === null) return null
  const prefix = String(inherited ?? '').replace(/(?:^|\s)--max-old-space-size(?:=|\s+)\d+/g, '').trim()
  return `${prefix ? prefix + ' ' : ''}--max-old-space-size=${mib}`
}

export function rendererHeapFlags(value) {
  const mib = heapMiB(value)
  return mib === null ? null : `--js-flags=--max-old-space-size=${mib}`
}

/** Disk-tier session archive capacity target: 16..512 GiB. */
export function normalizeArchiveGB(value, fallback = 64) {
  if (value === undefined || value === null || value === '') return fallback
  return integerInRange(value, ARCHIVE_MIN_GB, ARCHIVE_MAX_GB)
}

/**
 * Reconcile a requested heap budget with what the runtime actually grants and
 * what the machine can back with RAM.
 * @returns {{requestedGB:number|null,effectiveGB:number,runtimeLimitGB:number|null,availableGB:number|null,issues:string[],warnings:string[]}}
 */
export function evaluateHeapPlan(options = {}) {
  const requested = normalizeHeapGB(options.requestedGB, null)
  if (requested === null) {
    return {
      requestedGB: null, effectiveGB: 0, runtimeLimitGB: null, availableGB: null,
      issues: ['invalid-heap-size'], warnings: [`堆上限必须是 ${HEAP_MIN_GB}–${HEAP_MAX_GB} GiB 的整数，且不得超过运行时实测上限`],
    }
  }
  const runtimeLimit = Number.isFinite(Number(options.runtimeLimitGB)) && Number(options.runtimeLimitGB) > 0
    ? Number(options.runtimeLimitGB)
    : null
  const available = Number.isFinite(Number(options.availableGB)) && Number(options.availableGB) > 0
    ? Number(options.availableGB)
    : null
  const issues = []
  const warnings = []
  const effective = runtimeLimit === null ? requested : Math.min(requested, runtimeLimit)
  if (runtimeLimit !== null && effective < requested) {
    issues.push('runtime-clamped')
    warnings.push(`运行时只授予 ${runtimeLimit} GiB，已按实测值降级为 ${effective} GiB`)
  }
  if (available !== null && requested > available) {
    issues.push('swap-risk')
    warnings.push(`请求 ${requested} GiB 超过可用物理内存 ${available} GiB，将触发磁盘交换，性能可能下降`)
  }
  if (requested > HEAP_MAX_GB) {
    issues.push('host-heap-ceiling')
    warnings.push(`主 Host 只支持 ${HEAP_MAX_GB} GiB；更大容量请使用归档层，不要抬升 Host 堆`)
  }
  return { requestedGB: requested, effectiveGB: effective, runtimeLimitGB: runtimeLimit, availableGB: available, issues, warnings }
}

/**
 * Read heap_size_limit from a runtime started with the same flags DSH uses.
 * Runs the runtime as a plain Node process (Electron needs ELECTRON_RUN_AS_NODE=1).
 */
export function probeRuntimeHeap(runtimePath, runtimeArgs = [], options = {}) {
  const timeout = Math.max(1000, Number(options.timeoutMs) || 20000)
  const env = { ...process.env, ...(options.env ?? {}) }
  if (options.electron === true && env.ELECTRON_RUN_AS_NODE === undefined) env.ELECTRON_RUN_AS_NODE = '1'
  const script = "const v8=require('node:v8');const s=v8.getHeapStatistics();process.stdout.write(JSON.stringify({heap_size_limit:s.heap_size_limit,node:process.version,arch:process.arch}))"
  return new Promise((resolve) => {
    execFile(runtimePath, [...runtimeArgs, '-e', script], { timeout, windowsHide: true, env, maxBuffer: MIB }, (error, stdout) => {
      if (error) {
        resolve({ ok: false, error: error.killed ? 'probe-timeout' : 'probe-failed', detail: String(error.message ?? error) })
        return
      }
      try {
        const parsed = JSON.parse(String(stdout).trim())
        const limit = Number(parsed.heap_size_limit)
        if (!Number.isFinite(limit) || limit <= 0) throw new Error('heap_size_limit missing')
        resolve({
          ok: true,
          heapSizeLimitBytes: limit,
          heapSizeLimitGB: +(limit / GIB).toFixed(2),
          runtimeVersion: String(parsed.node ?? ''),
          arch: String(parsed.arch ?? ''),
        })
      } catch (parseError) {
        resolve({ ok: false, error: 'probe-unparsable', detail: String(parseError.message ?? parseError) })
      }
    })
  })
}

/** Human-readable one-liner for logs and the Launcher summary. */
export function describeHeapPlan(plan) {
  if (!plan || plan.requestedGB === null) return '堆配置无效'
  const base = `V8 堆 ${plan.effectiveGB} GiB / 请求 ${plan.requestedGB} GiB`
  return plan.warnings.length ? `${base}（${plan.warnings.join('；')}）` : base
}
