// SPDX-License-Identifier: AGPL-3.0-or-later
// v1.5.3: installer must wait for a running client even without --updated.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyInstallerWait } from '../patch-installer-wait.mjs'

const fixture = [
  '!macro customCheckAppRunning',
  '  System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerFindProcess(w "$INSTDIR\\${APP_EXECUTABLE_FILENAME}") i.R0 ?c\'',
  '  ${If} $R0 == 0',
  '    ${If} ${isUpdated}',
  '      StrCpy $R1 0',
  '      ${DoWhile} $R0 == 0',
  '        Sleep 250',
  '        System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerFindProcess(w "$INSTDIR\\${APP_EXECUTABLE_FILENAME}") i.R0 ?c\'',
  '        IntOp $R1 $R1 + 1',
  '        ${If} $R1 >= 40',
  '          ${ExitDo}',
  '        ${EndIf}',
  '      ${Loop}',
  '    ${EndIf}',
  '    ${If} $R0 == 0',
  '      MessageBox MB_OK|MB_ICONINFORMATION "$(INSTALLER_RUNNING)" /SD IDOK',
  '      SetErrorLevel 2',
  '      Quit',
  '    ${EndIf}',
  '  ${EndIf}',
  '!macroend',
  '',
].join('\n')

test('the installer waits for the client without requiring the updated flag', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'weng-installer-wait-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }).catch(() => {}) })
  const file = join(root, 'apps', 'desktop', 'scripts', 'installer.nsh')
  await mkdir(join(root, 'apps', 'desktop', 'scripts'), { recursive: true })
  await writeFile(file, fixture, 'utf8')

  applyInstallerWait(root)
  const text = await readFile(file, 'utf8')
  assert.equal(text.includes('${If} ${isUpdated}'), false)
  const wait = text.indexOf('${DoWhile} $R0 == 0')
  const message = text.indexOf('MessageBox MB_OK|MB_ICONINFORMATION')
  assert.ok(wait >= 0)
  assert.ok(message > wait)
})
