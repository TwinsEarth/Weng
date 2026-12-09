// SPDX-License-Identifier: AGPL-3.0-or-later
// Make the NSIS installer wait for a running client even when it was launched
// without the updater's --updated flag. v1.5.2's updater calls shell.openPath,
// so upstream's ${isUpdated}-only wait never runs and NSIS aborts immediately.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Apply the wait to an extracted upstream tree. Throws if the block moved. */
export function applyInstallerWait(root) {
  const file = join(root, 'apps', 'desktop', 'scripts', 'installer.nsh')
  let text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  const from = [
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
  ].join('\n')
  const to = [
    '    StrCpy $R1 0',
    '    ${DoWhile} $R0 == 0',
    '      Sleep 250',
    '      System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerFindProcess(w "$INSTDIR\\${APP_EXECUTABLE_FILENAME}") i.R0 ?c\'',
    '      IntOp $R1 $R1 + 1',
    '      ${If} $R1 >= 40',
    '        ${ExitDo}',
    '      ${EndIf}',
    '    ${Loop}',
    '    ${If} $R0 == 0',
  ].join('\n')
  if (!text.includes(from)) throw new Error('installer wait: expected customCheckAppRunning block not found')
  text = text.replace(from, to)
  writeFileSync(file, text)
  return file
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('patch-installer-wait.mjs')) {
  const root = process.argv[2] ?? 'src'
  console.log('installer wait applied:', applyInstallerWait(root))
}
