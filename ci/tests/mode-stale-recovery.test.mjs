// Regression: stale mode-journal entries must not block a mode switch.
// Windows execFile reports a helper failure as numeric error.code=2 while the
// helper's JSON sits on stdout; recovery must see the real helper code.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { createDshModeController, parseHelperFailure } from '../client-mode/dsh-mode.ts'

function tempRoot() {
  const root = fs.mkdtempSync(path.join(process.env.TMP || process.env.TEMP || '.', 'weng-mode-stale-'))
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const helperPath = path.join(root, 'weng-mode-helper.exe')
  fs.writeFileSync(helperPath, '')
  return { root, dataDir, helperPath }
}

function appliedJournal(dataDir, helperPath, pid = 999999, startTicks = '639323364834397291') {
  return createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir,
    helperPath,
    readRows: async () => [{
      pid,
      name: 'node.exe',
      createdAt: startTicks,
      commandLine: 'node.exe E:\\Weng\\resources\\fang-job-host.js',
      executablePath: 'E:\\Weng\\node.exe',
      workingSetMB: 100,
      mainWindow: false,
    }],
    runHelper: async (action) => {
      if (action === 'status') return { ok: true, isAdministrator: true }
      if (action === 'priority') return { ok: true, originalPriority: 32, priority: 32768 }
      return { ok: true }
    },
    audit: () => {},
  })
}

test('parseHelperFailure turns execFile exit code 2 into the helper error code', () => {
  const raw = new Error('Command failed: weng-mode-helper.exe priority ...')
  raw.code = 2
  raw.stdout = JSON.stringify({
    ok: false,
    error: 'process-identity-mismatch',
    detail: 'PID identity changed; no priority action was performed.',
  })
  const parsed = parseHelperFailure(raw)
  assert.equal(parsed?.code, 'process-identity-mismatch')
  assert.match(parsed?.message ?? '', /PID identity changed/)
})

test('a PID that now belongs to another process is dropped, not retried forever', async () => {
  const { dataDir, helperPath } = tempRoot()
  const first = appliedJournal(dataDir, helperPath)
  const applied = await first.setMode('performance')
  assert.equal(applied.ok, true)
  const journalPath = path.join(dataDir, 'dsh-mode-journal.json')
  assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).entries.length, 1)

  const calls = []
  const second = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir,
    helperPath,
    audit: () => {},
    execFile: async (_file, argv) => {
      calls.push(argv)
      const error = new Error('Command failed: weng-mode-helper.exe priority ...')
      error.code = 2
      error.stdout = JSON.stringify({
        ok: false,
        error: 'process-identity-mismatch',
        detail: 'PID identity changed; no priority action was performed.',
      })
      throw error
    },
  })
  const replay = await second.replayJournal()
  assert.equal(replay.ok, true)
  assert.equal(replay.failed.length, 0)
  assert.equal(replay.resumed[0]?.replaced, true)
  assert.ok(calls.some((argv) => argv[0] === 'priority'))
  assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).entries.length, 0)
})

test('a helper open-process-failed is reconciled through inspect', async () => {
  const { dataDir, helperPath } = tempRoot()
  const first = appliedJournal(dataDir, helperPath)
  const applied = await first.setMode('performance')
  assert.equal(applied.ok, true)

  const second = createDshModeController({
    platform: 'win32',
    role: 'mother',
    dataDir,
    helperPath,
    audit: () => {},
    execFile: async (_file, argv) => {
      const error = new Error(`Command failed: weng-mode-helper.exe ${argv[0]}`)
      error.code = 2
      error.stdout = JSON.stringify(argv[0] === 'priority'
        ? { ok: false, error: 'open-process-failed', detail: 'Access is denied.' }
        : { ok: false, error: 'process-not-found', detail: 'The process has exited.' })
      throw error
    },
  })
  const replay = await second.replayJournal()
  assert.equal(replay.ok, true)
  assert.equal(replay.resumed[0]?.exited, true)
})
