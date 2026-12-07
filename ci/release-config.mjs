// SPDX-License-Identifier: AGPL-3.0-or-later
// Single source of truth for Weng's release labels and runtime boundaries.
import fs from 'node:fs'
import path from 'node:path'

export function loadRelease(root = process.cwd()) {
  const file = path.join(root, 'ci', 'release.json')
  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const key of [
    'desktopVersion',
    'fangPackageVersion',
    'fangKernelVersion',
    'fangWebEntryVersion',
    'fangBundleSha256',
    'fangWebEntrySha256',
    'coreVersion',
    'upstreamCommit',
    'macosVersion',
  ]) {
    if (typeof value[key] !== 'string' || value[key].trim() === '') {
      throw new Error(`release.json: missing ${key}`)
    }
  }
  for (const key of ['hostHeapMinGB', 'hostHeapMaxGB', 'fangHeapMinGB', 'fangHeapMaxGB', 'archiveMinGB', 'archiveMaxGB']) {
    if (!Number.isInteger(value[key])) throw new Error(`release.json: ${key} must be an integer`)
  }
  if (value.hostHeapMinGB < 1 || value.hostHeapMaxGB < value.hostHeapMinGB) {
    throw new Error('release.json: invalid host heap range')
  }
  if (value.hostHeapMaxGB > 16) {
    throw new Error('release.json: hostHeapMaxGB exceeds the implemented Host contract (16 GiB)')
  }
  if (value.fangHeapMinGB < 1 || value.fangHeapMaxGB < value.fangHeapMinGB) {
    throw new Error('release.json: invalid Fang heap range')
  }
  if (value.archiveMinGB < 1 || value.archiveMaxGB < value.archiveMinGB) {
    throw new Error('release.json: invalid archive range')
  }
  if (value.fangPackageVersion !== value.desktopVersion) {
    throw new Error('release.json: fangPackageVersion must equal desktopVersion')
  }
  if (value.fangKernelVersion !== value.fangPackageVersion) {
    throw new Error('release.json: fangKernelVersion must equal fangPackageVersion')
  }
  if (value.macosVersion !== value.desktopVersion) {
    throw new Error('release.json: macosVersion must equal desktopVersion')
  }
  for (const key of ['fangBundleSha256', 'fangWebEntrySha256']) {
    if (!/^[0-9a-f]{64}$/.test(value[key])) {
      throw new Error(`release.json: ${key} must be a lowercase sha256 hex digest`)
    }
  }
  return value
}

export function releaseVersion(root = process.cwd()) {
  return loadRelease(root).desktopVersion
}
