// SPDX-License-Identifier: AGPL-3.0-or-later
// Release overlay for 脚手架+ v1.3.7.
//
// The upstream desktop config keeps its own kernel version; the Weng naming
// patch pins the release label to v1.2.3 and only ships the Fang bundle on
// Windows. This overlay moves the label to v1.3.7 and ships the same bundle
// (plus the native macOS launcher) in both installers. It runs after
// 0002-v1.2.3-naming.patch and fails loudly if the expected lines move.
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2] ?? 'src'
const file = path.join(root, 'apps', 'desktop', 'scripts', 'electron-builder-config.mjs')
let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')

function replaceOnce(from, to, label) {
  if (!text.includes(from)) throw new Error(`v1.3.7 overlay: missing ${label}`)
  text = text.replace(from, to)
}

replaceOnce("version: '1.2.3'", "version: '1.3.7'", 'release version')
replaceOnce('脚手架Plus-1.2.3-', '脚手架Plus-1.3.7-', 'artifact name')

const windowsOnlyResources = `      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../fang-plugin', import.meta.url)), to: 'fang-plugin' }] : []),
      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../fang-web-entry', import.meta.url)), to: 'fang-web-entry' }] : []),`

const bothPlatformResources = `      { from: fileURLToPath(new URL('../fang-plugin', import.meta.url)), to: 'fang-plugin' },
      { from: fileURLToPath(new URL('../fang-web-entry', import.meta.url)), to: 'fang-web-entry' },
      ...(packagesWindows ? [] : [{ from: fileURLToPath(new URL('../launcher/性能模式—启动器.app', import.meta.url)), to: 'launcher/性能模式—启动器.app' }]),`

replaceOnce(windowsOnlyResources, bothPlatformResources, 'Windows-only Fang resources')

// Unpack the complete Windows CUA package, not only native/bin. Electron's
// resolver otherwise sees the physical package directory without package.json
// and fails with "Cannot find package '@deepseek-ai/dsh-cua-windows'".
replaceOnce(
  "    '**/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/**/*']",
  "    '**/node_modules/@deepseek-ai/dsh-cua-windows/**/*']",
  'CUA package unpack glob',
)

fs.writeFileSync(file, text)

// Xcode 16.4 / Swift 6 rejects capturing the actor-isolated `enclosing`
// wrapper inside the WindowGeometry.resolve closure. Read its bounds first and
// capture the Sendable CGRect instead.
const axWorkerFile = path.join(root, 'packages', 'experimental', 'cua-macos', 'native', 'Sources', 'CuaNative', 'AXWorker.swift')
let axWorker = fs.readFileSync(axWorkerFile, 'utf8').replace(/\r\n/g, '\n')
const captureEnclosing = 'window = try WindowGeometry.resolve(owner: identity, windowID: enclosing.id) { try ax().bounds(enclosing.element) }'
const captureBounds = 'let enclosingBounds = try ax().bounds(enclosing.element)\n                window = try WindowGeometry.resolve(owner: identity, windowID: enclosing.id) { enclosingBounds }'
if (!axWorker.includes(captureEnclosing)) throw new Error('v1.3.7 overlay: missing AXWorker enclosing capture')
axWorker = axWorker.replace(captureEnclosing, captureBounds)
fs.writeFileSync(axWorkerFile, axWorker)
console.log('v1.3.7 overlay applied:', file, axWorkerFile)

