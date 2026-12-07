// SPDX-License-Identifier: AGPL-3.0-or-later
// Build-time patch: make the bundled Fang heap planner consume the launcher's
// runtime contract instead of validating against a static 512 GiB ceiling.
//
// Inputs from the launcher (single contract):
//   JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB  measured/declared host ceiling (1..16)
//   JIAOSHOUJIA_AVAILABLE_PHYSICAL_GB  physical RAM available for planning
//
// The fork heap remains a child Host budget; it must clamp to the measured
// runtime ceiling and report the clamp, never fail silently or exceed it.
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const targetRoot = resolve(process.argv[2] ?? process.cwd())
const heapPlanPath = join(targetRoot, 'apps', 'desktop', 'fang-plugin', 'src', 'lib', 'heap-plan.mjs')
const agentHeapPath = join(targetRoot, 'apps', 'desktop', 'fang-plugin', 'src', 'lib', 'agent-heap.mjs')

function fail(message) {
  console.error(`patch-fang-heap-contract: ${message}`)
  process.exit(1)
}

function replaceOnce(text, from, to, label) {
  const count = text.split(from).length - 1
  if (count !== 1) fail(`${label}: expected 1 anchor, found ${count}`)
  return text.replace(from, to)
}

let heapPlan = readFileSync(heapPlanPath, 'utf8')
if (!heapPlan.includes('JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB')) {
  heapPlan = replaceOnce(heapPlan, [
    'const GIB = 1024 * 1024 * 1024',
    'const MIB = 1024 * 1024',
  ].join('\n'), [
    'const GIB = 1024 * 1024 * 1024',
    'const MIB = 1024 * 1024',
    '',
    'const RUNTIME_HEAP_LIMIT_ENV = \'JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB\'',
    'const AVAILABLE_PHYSICAL_ENV = \'JIAOSHOUJIA_AVAILABLE_PHYSICAL_GB\'',
    '',
    'function positiveNumberEnv(name) {',
    '  const raw = process.env[name]',
    '  if (raw === undefined || raw === null || String(raw).trim() === \'\') return null',
    '  const value = Number(String(raw).trim())',
    '  return Number.isFinite(value) && value > 0 ? value : null',
    '}',
    '',
    '/** Host runtime ceiling injected by the launcher; null when not launched by it. */',
    'export function runtimeHeapLimitGB() {',
    '  return positiveNumberEnv(RUNTIME_HEAP_LIMIT_ENV)',
    '}',
    '',
    '/** Physical RAM available for planning; null when the launcher did not report it. */',
    'export function availablePhysicalGB() {',
    '  return positiveNumberEnv(AVAILABLE_PHYSICAL_ENV)',
    '}',
  ].join('\n'), 'heap-plan constants')
}
heapPlan = replaceOnce(heapPlan, [
  '  const runtimeLimit = Number.isFinite(Number(options.runtimeLimitGB)) && Number(options.runtimeLimitGB) > 0',
  '    ? Number(options.runtimeLimitGB)',
  '    : null',
  '  const available = Number.isFinite(Number(options.availableGB)) && Number(options.availableGB) > 0',
  '    ? Number(options.availableGB)',
  '    : null',
].join('\n'), [
  '  const runtimeLimit = Number.isFinite(Number(options.runtimeLimitGB)) && Number(options.runtimeLimitGB) > 0',
  '    ? Number(options.runtimeLimitGB)',
  '    : runtimeHeapLimitGB()',
  '  const available = Number.isFinite(Number(options.availableGB)) && Number(options.availableGB) > 0',
  '    ? Number(options.availableGB)',
  '    : availablePhysicalGB()',
].join('\n'), 'evaluateHeapPlan defaults')
heapPlan = replaceOnce(heapPlan, '  if (requested > 16 && runtimeLimit !== null) {', '  if (effective > 16) {', 'heap tier warning')

let agentHeap = readFileSync(agentHeapPath, 'utf8')
if (!agentHeap.includes('plan.effectiveGB')) {
  agentHeap = replaceOnce(agentHeap, [
    '  const mib = heapMiB(plan.requestedGB)',
    '  const runtimeClamped = plan.runtimeLimitGB !== null && plan.runtimeLimitGB + 0.05 < plan.requestedGB',
    '  if (runtimeClamped) {',
    '    return { ok: false, error: \'runtime-clamped\', requestedGB: plan.requestedGB, runtimeLimitGB: plan.runtimeLimitGB, warnings: plan.warnings }',
    '  }',
    '  return {',
    '    ok: true,',
    '    heapGB: plan.requestedGB,',
    '    heapMiB: mib,',
    '    nodeOptions: buildHeapNodeOptions(plan.requestedGB, options.inheritedNodeOptions),',
    '    runtimeLimitGB: plan.runtimeLimitGB,',
    '    availableGB: plan.availableGB,',
    '    warnings: plan.warnings,',
    '    isolation: plan.requestedGB > 16 ? \'dedicated-worker-required\' : \'dedicated-child-host\',',
    '  }',
  ].join('\n'), [
    '  const effectiveGB = plan.effectiveGB',
    '  const mib = heapMiB(effectiveGB)',
    '  return {',
    '    ok: true,',
    '    heapGB: effectiveGB,',
    '    requestedGB: plan.requestedGB,',
    '    heapMiB: mib,',
    '    nodeOptions: buildHeapNodeOptions(effectiveGB, options.inheritedNodeOptions),',
    '    runtimeLimitGB: plan.runtimeLimitGB,',
    '    availableGB: plan.availableGB,',
    '    warnings: plan.warnings,',
    '    isolation: effectiveGB > 16 ? \'dedicated-worker-required\' : \'dedicated-child-host\',',
    '  }',
  ].join('\n'), 'resolveAgentHeap clamp')
}

if (!heapPlan.includes('JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB') || !agentHeap.includes('plan.effectiveGB')) {
  fail('heap contract patch did not land')
}
writeFileSync(heapPlanPath, heapPlan, 'utf8')
writeFileSync(agentHeapPath, agentHeap, 'utf8')
console.log(`fang heap contract applied: ${heapPlanPath} ${agentHeapPath}`)
