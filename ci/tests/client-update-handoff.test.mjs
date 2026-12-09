// SPDX-License-Identifier: AGPL-3.0-or-later
// v1.5.3 Windows update handoff: never start NSIS before the client exits.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  installerProcessName,
  WINDOWS_HANDOFF_SCRIPT,
  windowsHandoffArgs,
} from '../client-update/install-handoff.ts'

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

test('the handoff script waits for the client process before installing', () => {
  const ready = WINDOWS_HANDOFF_SCRIPT.indexOf('Set-Content -LiteralPath $ReadyFile')
  const wait = WINDOWS_HANDOFF_SCRIPT.indexOf('Get-Process')
  const install = WINDOWS_HANDOFF_SCRIPT.indexOf('Start-Process -FilePath')
  assert.ok(ready >= 0)
  assert.ok(wait > ready)
  assert.ok(install > wait)
  assert.match(WINDOWS_HANDOFF_SCRIPT, /Stop-Process -Force/)
})

test('the image name matches the installed client executable', () => {
  assert.equal(
    installerProcessName('C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe'),
    'DeepSeek Harness',
  )
})

test('the detached powershell call receives the script, installer, and image name', () => {
  const args = windowsHandoffArgs(
    'C:\\Users\\fangw\\AppData\\Roaming\\DeepSeek Harness\\updates\\install-after-exit.ps1',
    'C:\\Users\\fangw\\AppData\\Roaming\\DeepSeek Harness\\updates\\jiaoshoujia-plus-1.5.3-win-x64-unsigned.exe',
    'DeepSeek Harness',
    'C:\\Users\\fangw\\AppData\\Roaming\\DeepSeek Harness\\updates\\install-after-exit.ready',
  )
  assert.deepEqual(args.slice(0, 2), ['-NoProfile', '-NonInteractive'])
  assert.equal(args[args.indexOf('-Installer') + 1], 'C:\\Users\\fangw\\AppData\\Roaming\\DeepSeek Harness\\updates\\jiaoshoujia-plus-1.5.3-win-x64-unsigned.exe')
  assert.equal(args[args.indexOf('-ProcessName') + 1], 'DeepSeek Harness')
  assert.equal(args[args.indexOf('-ReadyFile') + 1], 'C:\\Users\\fangw\\AppData\\Roaming\\DeepSeek Harness\\updates\\install-after-exit.ready')
})

test('the client schedules install before its forced exit', async () => {
  const source = await readFile(new URL('../client-update/client-update.ts', import.meta.url), 'utf8')
  const launch = source.indexOf('await launchInstallerAfterExit(target)')
  const exit = source.indexOf('setTimeout(() => { app.exit(0) }')
  assert.ok(launch >= 0)
  assert.ok(exit > launch)
  assert.equal(source.includes('app.quit()'), false)
  assert.match(source, /shell\.showItemInFolder\(target\)/)
})

test('a real detached helper waits for the probe process, then runs the installer', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'weng-handoff-'))
  let probe
  let helper
  t.after(async () => {
    if (probe !== undefined && probe.exitCode === null) probe.kill()
    if (helper !== undefined && helper.exitCode === null) helper.kill()
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  })

  const probePath = join(directory, 'WengHandoffProbe.exe')
  await copyFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'ping.exe'), probePath)
  probe = spawn(probePath, ['-t', '127.0.0.1'], { stdio: 'ignore' })
  await once(probe, 'spawn')

  const marker = join(directory, 'installed.txt')
  const ready = join(directory, 'install-after-exit.ready')
  const installer = join(directory, 'installer.cmd')
  await writeFile(installer, `@echo off\r\necho installed>"${marker}"\r\n`, 'utf8')
  const script = join(directory, 'install-after-exit.ps1')
  await writeFile(script, WINDOWS_HANDOFF_SCRIPT, 'utf8')

  helper = spawn('powershell.exe', windowsHandoffArgs(script, installer, 'WengHandoffProbe', ready), {
    stdio: 'ignore',
    windowsHide: true,
  })
  await once(helper, 'spawn')

  const readyDeadline = Date.now() + 10_000
  while (!existsSync(ready) && Date.now() < readyDeadline) await sleep(100)
  assert.equal(existsSync(ready), true, 'the helper must confirm startup before the client exits')

  await sleep(1500)
  assert.equal(existsSync(marker), false, 'installer must not run while the client process is alive')

  const exited = once(probe, 'exit')
  probe.kill()
  await exited

  const deadline = Date.now() + 15_000
  while (!existsSync(marker) && Date.now() < deadline) await sleep(200)
  assert.equal(existsSync(marker), true, 'installer must run after the client process exits')
})
