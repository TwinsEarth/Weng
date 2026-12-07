#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Keep one host heap contract across the launcher, Electron main, and Host.
//
// The launcher may expose 1..16 GiB (release.json hostHeapMaxGB). The main
// process and the Host child must consume JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB,
// not silently accept a larger request. Fang forks have a separate task budget
// and do not share this host ceiling.
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2] ?? 'src'
const mainFile = path.join(root, 'apps', 'desktop', 'src', 'main.ts')
const hostFile = path.join(root, 'apps', 'desktop', 'src', 'host-process.ts')

function fail(message) {
  console.error(`heap contract: ${message}`)
  process.exit(1)
}

function read(file) {
  if (!fs.existsSync(file)) fail(`missing ${file}`)
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
}

function write(file, text) {
  fs.writeFileSync(file, text)
}

function replaceOnce(text, from, to, label) {
  if (!text.includes(from)) fail(`missing ${label}`)
  return text.replace(from, to)
}

let main = read(mainFile)
const mainBefore = `const REQUESTED_HEAP_GB = Number(process.env.JIAOSHOUJIA_HEAP_GB)
const JIAOSHOUJIA_HEAP_GB = Number.isInteger(REQUESTED_HEAP_GB) && REQUESTED_HEAP_GB >= 1 && REQUESTED_HEAP_GB <= 16
  ? REQUESTED_HEAP_GB
  : 0`
const mainAfter = `const REQUESTED_HEAP_GB = Number(process.env.JIAOSHOUJIA_HEAP_GB)
const RUNTIME_HEAP_LIMIT_GB = Number(process.env.JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB)
const HOST_HEAP_MAX_GB = 16
const RUNTIME_HEAP_CEILING_GB = Number.isInteger(RUNTIME_HEAP_LIMIT_GB) && RUNTIME_HEAP_LIMIT_GB >= 1
  ? Math.min(HOST_HEAP_MAX_GB, RUNTIME_HEAP_LIMIT_GB)
  : HOST_HEAP_MAX_GB
const JIAOSHOUJIA_HEAP_GB = Number.isInteger(REQUESTED_HEAP_GB) && REQUESTED_HEAP_GB >= 1 && REQUESTED_HEAP_GB <= RUNTIME_HEAP_CEILING_GB
  ? REQUESTED_HEAP_GB
  : 0`
main = replaceOnce(main, mainBefore, mainAfter, 'main heap contract')
main = replaceOnce(
  main,
  "process.env.JIAOSHOUJIA_EFFECTIVE_HEAP_GB = JIAOSHOUJIA_HEAP_GB > 0 ? String(JIAOSHOUJIA_HEAP_GB) : '0'",
  "process.env.JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB = String(RUNTIME_HEAP_CEILING_GB)\nprocess.env.JIAOSHOUJIA_EFFECTIVE_HEAP_GB = JIAOSHOUJIA_HEAP_GB > 0 ? String(JIAOSHOUJIA_HEAP_GB) : '0'",
  'effective heap export',
)
write(mainFile, main)

let host = read(hostFile)
host = host.includes('    // 512 GiB is only an input sanity bound; the launcher probes the real limit.')
  ? host.replace('    // 512 GiB is only an input sanity bound; the launcher probes the real limit.', '    // 16 GiB is the Host contract; the launcher probes the real limit before launch.')
  : host
const hostBefore = `    const requestedHeapGB = Number(environment.JIAOSHOUJIA_HEAP_GB)
    const heapArgs = Number.isInteger(requestedHeapGB) && requestedHeapGB >= 1 && requestedHeapGB <= 16
      ? [\`--max-old-space-size=\${requestedHeapGB * 1024}\`]
      : []`
const hostAfter = `    const requestedHeapGB = Number(environment.JIAOSHOUJIA_HEAP_GB)
    const runtimeHeapLimitGB = Number(environment.JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB)
    const hostHeapCeilingGB = Number.isInteger(runtimeHeapLimitGB) && runtimeHeapLimitGB >= 1
      ? Math.min(16, runtimeHeapLimitGB)
      : 16
    const effectiveHeapGB = Number.isInteger(requestedHeapGB) && requestedHeapGB >= 1 && requestedHeapGB <= hostHeapCeilingGB
      ? requestedHeapGB
      : 0
    const heapArgs = effectiveHeapGB > 0
      ? [\`--max-old-space-size=\${effectiveHeapGB * 1024}\`]
      : []
    environment.JIAOSHOUJIA_EFFECTIVE_HEAP_GB = String(effectiveHeapGB)
    environment.JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB = String(hostHeapCeilingGB)`
host = replaceOnce(host, hostBefore, hostAfter, 'host heap contract')
write(hostFile, host)

console.log('heap contract applied:', mainFile, hostFile)
