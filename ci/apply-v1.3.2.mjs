// SPDX-License-Identifier: AGPL-3.0-or-later
// Release overlay for 脚手架+ v1.3.2.
//
// The upstream desktop config keeps its own kernel version; the Weng naming
// patch pins the release label to v1.2.3 and only ships the Fang bundle on
// Windows. This overlay moves the label to v1.3.2 and ships the same bundle
// (plus the native macOS launcher) in both installers. It runs after
// 0002-v1.2.3-naming.patch and fails loudly if the expected lines move.
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2] ?? 'src'
const file = path.join(root, 'apps', 'desktop', 'scripts', 'electron-builder-config.mjs')
let text = fs.readFileSync(file, 'utf8')

function replaceOnce(from, to, label) {
  if (!text.includes(from)) throw new Error(`v1.3.2 overlay: missing ${label}`)
  text = text.replace(from, to)
}

replaceOnce("version: '1.2.3'", "version: '1.3.2'", 'release version')
replaceOnce('脚手架Plus-1.2.3-', '脚手架Plus-1.3.2-', 'artifact name')

const windowsOnlyResources = `      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../fang-plugin', import.meta.url)), to: 'fang-plugin' }] : []),
      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../fang-web-entry', import.meta.url)), to: 'fang-web-entry' }] : []),`

const bothPlatformResources = `      { from: fileURLToPath(new URL('../fang-plugin', import.meta.url)), to: 'fang-plugin' },
      { from: fileURLToPath(new URL('../fang-web-entry', import.meta.url)), to: 'fang-web-entry' },
      ...(packagesWindows ? [] : [{ from: fileURLToPath(new URL('../launcher/性能模式—启动器.app', import.meta.url)), to: 'launcher/性能模式—启动器.app' }]),`

replaceOnce(windowsOnlyResources, bothPlatformResources, 'Windows-only Fang resources')

fs.writeFileSync(file, text)
console.log('v1.3.2 overlay applied:', file)
