// SPDX-License-Identifier: AGPL-3.0-or-later
// Keep the macOS launcher resources on the release label from ci/release.json.
// Usage: node ci/apply-launcher-version.mjs
import fs from 'node:fs'
import path from 'node:path'
import { loadRelease } from './release-config.mjs'

const release = loadRelease(process.cwd())
const files = [
  path.join(process.cwd(), 'ci', 'launcher', 'macos', 'Info.plist'),
  path.join(process.cwd(), 'ci', 'launcher', 'macos', 'Launcher.swift'),
  path.join(process.cwd(), 'ci', 'launcher', 'macos', 'Launcher.html'),
  path.join(process.cwd(), 'ci', 'launcher', 'macos', 'build.sh'),
]
const previous = /1\.3\.\d+/gu
for (const file of files) {
  if (!fs.existsSync(file)) throw new Error(`launcher version: missing ${file}`)
  const text = fs.readFileSync(file, 'utf8')
  if (!previous.test(text)) throw new Error(`launcher version: no 1.3.x label in ${file}`)
  fs.writeFileSync(file, text.replace(previous, release.desktopVersion))
  console.log(`launcher version ${release.desktopVersion}: ${file}`)
}
