// SPDX-License-Identifier: AGPL-3.0-or-later
// Make the accelerated-core installer put its own Node binary on the child
// PATH. npm lifecycle scripts (koffi/cnoke) invoke `sh -c node ...`; a GUI
// launch has no user shell PATH, so the install failed with `node: not found`.
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2] ?? 'src'
const file = path.join(root, 'apps', 'desktop', 'fang-plugin', 'src', 'lib', 'accelerated-install.mjs')
let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')

function replaceOnce(source, from, to, label) {
  if (!source.includes(from)) throw new Error(`fang plugin accel path: missing ${label}`)
  return source.replace(from, to)
}

if (!text.includes('function withNodeOnPath(')) {
  const anchor = 'function runOnce(spec, { spawnImpl = spawn, timeoutMs = 600000, cwd, env, shell = process.platform === \'win32\' } = {}) {'
  const helper = `function withNodeOnPath(env, nodeBin, platform) {
  const candidate = String(nodeBin || process.execPath)
  const dir = isFile(candidate) ? path.dirname(candidate) : candidate
  const delimiter = platform === 'win32' ? ';' : ':'
  const current = String(env?.PATH ?? env?.Path ?? '')
  const value = current === '' ? dir : \`\${dir}\${delimiter}\${current}\`
  const next = { ...env, PATH: value }
  if (platform === 'win32') next.Path = value
  return next
}

`
  text = replaceOnce(text, anchor, helper + anchor, 'runOnce anchor')
}

const nodeCliReturn = "    return { ok: true, command, argsPrefix: [value], shell: false, source, npmPath: value, kind: 'node-cli' }"
if (text.includes(nodeCliReturn)) {
  text = replaceOnce(
    text,
    nodeCliReturn,
    "    return { ok: true, command, argsPrefix: [value], shell: false, source, npmPath: value, kind: 'node-cli', nodeBin: command }",
    'node cli return',
  )
}

const binReturn = `    source,
    npmPath: value,
    kind: 'bin',
  }`
if (text.includes(binReturn)) {
  text = replaceOnce(
    text,
    binReturn,
    `    source,
    npmPath: value,
    nodeBin: path.dirname(value),
    kind: 'bin',
  }`,
    'bin return',
  )
}

const childEnv = `  const childEnv = {
    ...env,
    npm_config_registry: ACCEL_REGISTRY,
    npm_config_replace_registry_host: 'never',
  }`
if (!text.includes('withNodeOnPath({')) {
  text = replaceOnce(
    text,
    childEnv,
    `  const childEnv = withNodeOnPath({
    ...env,
    npm_config_registry: ACCEL_REGISTRY,
    npm_config_replace_registry_host: 'never',
  }, npm.nodeBin || execPath, platform)`,
    'child env',
  )
}

if (!text.includes('nodeBin: command') || !text.includes('withNodeOnPath({')) {
  throw new Error('fang plugin accel path: patch did not apply')
}
fs.writeFileSync(file, text)
console.log('fang plugin accel path applied:', file)
