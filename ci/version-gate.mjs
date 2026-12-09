#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const recipeRoot = resolve(scriptDir, '..');
const release = JSON.parse(readFileSync(join(scriptDir, 'release.json'), 'utf8'));
const root = resolve(process.argv[2] ?? 'src');
const failures = [];

function fail(message) {
  failures.push(message);
}

function read(file) {
  return readFileSync(file, 'utf8');
}

function expectFile(file) {
  if (!existsSync(file)) {
    fail(`missing file: ${file}`);
    return null;
  }
  return read(file);
}

function expectMatch(file, pattern, label) {
  const text = expectFile(file);
  if (text !== null && !pattern.test(text)) fail(`${label}: ${file}`);
}

function expectAbsent(file, pattern, label) {
  const text = expectFile(file);
  if (text !== null && pattern.test(text)) fail(`${label}: ${file}`);
}

const pluginDir = join(root, 'apps', 'desktop', 'fang-plugin');
const manifestFile = join(pluginDir, 'package.json');
const typesFile = join(pluginDir, 'src', 'kernel', 'types.mjs');
const manifest = JSON.parse(expectFile(manifestFile) ?? '{}');
const types = expectFile(typesFile) ?? '';
const kernelVersion = /FANG_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(types)?.[1];
const packageVersion = String(manifest.version ?? '');
const expectedFang = String(release.fangPackageVersion);
const expectedKernel = String(release.fangKernelVersion);
const expectedDesktop = String(release.desktopVersion);

if (packageVersion !== expectedFang) {
  fail(`Fang package version ${packageVersion} != release.json ${expectedFang}`);
}
if (kernelVersion !== expectedKernel) {
  fail(`Fang FANG_VERSION ${kernelVersion} != release.json ${expectedKernel}`);
}

for (const [label, file, expected] of [
  ['fang-plugin.tgz', join(scriptDir, 'fang-plugin.tgz'), release.fangBundleSha256],
  ['fang-web-entry.tgz', join(scriptDir, 'fang-web-entry.tgz'), release.fangWebEntrySha256],
]) {
  if (!existsSync(file)) {
    fail(`missing ${label}: ${file}`);
    continue;
  }
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (actual !== expected) fail(`${label} sha256 ${actual} != release.json ${expected}`);
}

const launcherFile = join(recipeRoot, 'ci', 'launcher', 'JiaoshoujiaLauncher.cs');
expectMatch(launcherFile, new RegExp(`AssemblyVersion\\("${expectedDesktop.replaceAll('.', '\\.')}\\.0"\\)`), 'launcher AssemblyVersion');
expectMatch(launcherFile, new RegExp(`AssemblyFileVersion\\("${expectedDesktop.replaceAll('.', '\\.')}\\.0"\\)`), 'launcher AssemblyFileVersion');
expectMatch(launcherFile, new RegExp(`启动器 v${expectedDesktop.replaceAll('.', '\\.')}`), 'launcher window version');
expectMatch(launcherFile, new RegExp(`v${expectedDesktop.replaceAll('.', '\\.')} · Desktop`), 'launcher sidebar version');
expectMatch(launcherFile, new RegExp(`HeapMaxGB\\s*=\\s*${release.hostHeapMaxGB}\\b`), 'launcher host heap ceiling');
expectMatch(launcherFile, new RegExp(`ArchiveMinGB\\s*=\\s*${release.archiveMinGB}\\b`), 'launcher archive floor');
expectMatch(launcherFile, new RegExp(`ArchiveMaxGB\\s*=\\s*${release.archiveMaxGB}\\b`), 'launcher archive ceiling');
expectMatch(join(scriptDir, 'apply-release.mjs'), new RegExp(`apply-v${expectedDesktop.replaceAll('.', '\\.')}\\.mjs`), 'release overlay entry');

const mainFile = join(root, 'apps', 'desktop', 'src', 'main.ts');
expectMatch(mainFile, /JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB/, 'main heap runtime limit');
const hostFile = join(root, 'apps', 'desktop', 'src', 'host-process.ts');
expectMatch(hostFile, /JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB/, 'host heap runtime limit');

const clientUpdateRow = join(recipeRoot, 'ci', 'client-update', 'ClientUpdateRow.tsx');
 expectMatch(clientUpdateRow, /snapshot\.releases\.slice\(0, 3\)/, 'client update history preview');

const installerNsh = join(root, 'apps', 'desktop', 'scripts', 'installer.nsh');
expectAbsent(installerNsh, /\$\{If\} \$\{isUpdated\}\s*\n\s*StrCpy \$R1 0/, 'installer update-only process wait');
expectMatch(installerNsh, /\$R1 >= 40/, 'installer process wait budget');

const projectManagerFile = join(root, 'apps', 'desktop', 'src', 'project-manager.ts');
expectMatch(projectManagerFile, /manifest\.dependencies\[BUNDLED_FANG_PLUGIN\]/, 'bundled Fang dependency');
expectMatch(projectManagerFile, /bundle-provenance\.json/, 'bundled Fang provenance');
expectMatch(projectManagerFile, /\.weng-bundled-fang\.json/, 'one-time bundled Fang marker');
expectAbsent(projectManagerFile, /chmodSync\(join\(target, 'native'/, 'bundled Fang helper chmod');

const clientModeIndex = join(root, 'apps', 'desktop', 'src', 'client-mode', 'index.ts');
expectMatch(clientModeIndex, /join\(process\.resourcesPath, 'client-mode', 'native'\)/, 'client-owned mode helper path');
const builderConfig = join(root, 'apps', 'desktop', 'scripts', 'electron-builder-config.mjs');
expectMatch(builderConfig, /to: 'client-mode\/native'/, 'client-owned mode helper resource');
for (const helper of ['darwin/weng-mode-helper', 'win32/weng-mode-helper.exe']) {
  const recipeHelper = join(scriptDir, 'client-mode', 'native', ...helper.split('/'));
  const stagedHelper = join(root, 'apps', 'desktop', 'src', 'client-mode', 'native', ...helper.split('/'));
  if (!existsSync(recipeHelper)) fail(`missing client-owned mode helper: ${recipeHelper}`);
  if (!existsSync(stagedHelper)) fail(`staged client-owned mode helper missing: ${stagedHelper}`);
  if (existsSync(join(pluginDir, 'native', ...helper.split('/')))) {
    fail(`bundled Fang plugin must not carry the Weng mode helper: ${helper}`);
  }
}
expectAbsent(join(scriptDir, 'patch-client-mode-pill.mjs'), /clientPath|write\(clientPath/, 'Fang client mutation');
expectAbsent(join(scriptDir, 'patch-default-plugins.mjs'), /chmodSync|FANG_VERSION/, 'Fang package mutation');

const plist = join(recipeRoot, 'ci', 'launcher', 'macos', 'Info.plist');
expectMatch(plist, new RegExp(`<string>${expectedDesktop.replaceAll('.', '\\.')}</string>`), 'macOS Info.plist version');

const swift = join(recipeRoot, 'ci', 'launcher', 'macos', 'Launcher.swift');
expectMatch(swift, new RegExp(`launcherVersion\\s*=\\s*"${expectedDesktop.replaceAll('.', '\\.')}"`), 'macOS Launcher version');

const html = join(recipeRoot, 'ci', 'launcher', 'macos', 'Launcher.html');
expectMatch(html, new RegExp(expectedDesktop.replaceAll('.', '\\.')), 'macOS Launcher.html version');

const macWorkflow = join(recipeRoot, '.github', 'workflows', 'build-macos.yml');
const macYaml = expectFile(macWorkflow) ?? '';
if (!/release\.json/.test(macYaml)) fail('build-macos.yml must read ci/release.json');
if (/1\.3\.[0-8]/.test(macYaml)) fail('build-macos.yml still references an old hardcoded version');

const winWorkflow = join(recipeRoot, '.github', 'workflows', 'build-windows.yml');
const winYaml = expectFile(winWorkflow) ?? '';
if (!/release\.json/.test(winYaml)) fail('build-windows.yml must read ci/release.json');
if (!/release\.upstreamCommit/.test(winYaml)) fail('build-windows.yml must pin upstream via release.upstreamCommit');

for (const [name, text] of [['build-windows.yml', winYaml], ['build-macos.yml', macYaml]]) {
  if (/ci\/apply-v\d/.test(text)) fail(`${name} must call ci/apply-release.mjs, not a versioned overlay`);
  if (/normalize-fang-version|patch-fang-plugin|patch-fang-heap-contract/.test(text)) {
    fail(`${name} must not modify the bundled Fang plugin`);
  }
}

for (const file of ['publish-client.yml', 'publish-windows.yml']) {
  const target = join(recipeRoot, '.github', 'workflows', file);
  const text = expectFile(target) ?? '';
  if (/v1\.3\.\d/.test(text)) fail(`${file} still hardcodes an old tag`);
  if (!/required:\s*true/.test(text)) fail(`${file} must require an explicit tag input`);
  if (!/release\.json/.test(text)) fail(`${file} must verify the tag against ci/release.json`);
  if (!/expected_sha/.test(text)) fail(`${file} must expose expected_sha provenance verification`);
}

const readme = expectFile(join(recipeRoot, 'README.md')) ?? '';
if (!new RegExp(`## v${expectedDesktop.replaceAll('.', '\\.')}`).test(readme)) fail('README title version');

const envFile = join(recipeRoot, 'ci', 'env.windows');
expectMatch(envFile, new RegExp(`v${expectedDesktop.replaceAll('.', '\\.')}`), 'ci/env.windows version');

if (failures.length > 0) {
  console.error(`version-gate: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}

console.log(`version-gate: desktop=${expectedDesktop} fangPackage=${packageVersion} fangKernel=${kernelVersion}`);
