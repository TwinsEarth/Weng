// SPDX-License-Identifier: AGPL-3.0-or-later
// Windows installer handoff: the client must be fully gone before NSIS runs,
// otherwise the installer refuses with "DeepSeek Harness is running".
import { basename } from 'node:path'

/**
 * Detached PowerShell helper. It waits for every process with the client image
 * name to disappear, then starts the downloaded installer. If the client still
 * has not exited after the timeout, it force-stops the remaining processes
 * before starting the installer.
 */
export const WINDOWS_HANDOFF_SCRIPT = [
  'param(',
  '  [Parameter(Mandatory = $true)][string]$Installer,',
  '  [Parameter(Mandatory = $true)][string]$ProcessName,',
  '  [Parameter(Mandatory = $true)][string]$ReadyFile,',
  '  [int]$TimeoutSeconds = 60',
  ')',
  'Set-Content -LiteralPath $ReadyFile -Value "ready" -Encoding ASCII',
  '$deadline = (Get-Date).AddSeconds($TimeoutSeconds)',
  'while ((Get-Date) -lt $deadline) {',
  '  $running = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)',
  '  if ($running.Count -eq 0) { break }',
  '  Start-Sleep -Milliseconds 500',
  '}',
  '$running = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)',
  'if ($running.Count -gt 0) {',
  '  $running | Stop-Process -Force -ErrorAction SilentlyContinue',
  '}',
  'Start-Sleep -Milliseconds 1200',
  'Start-Process -FilePath $Installer',
  '',
].join('\r\n')

/** The Windows image name NSIS checks for, derived from the running client. */
export function installerProcessName(execPath: string): string {
  return basename(execPath, '.exe')
}

/** Arguments for the detached powershell.exe that performs the handoff. */
export function windowsHandoffArgs(
  scriptPath: string,
  installerPath: string,
  processName: string,
  readyFile: string,
): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-WindowStyle',
    'Hidden',
    '-File',
    scriptPath,
    '-Installer',
    installerPath,
    '-ProcessName',
    processName,
    '-ReadyFile',
    readyFile,
  ]
}
