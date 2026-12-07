#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const release = JSON.parse(readFileSync(join(scriptDir, 'release.json'), 'utf8'));
const root = resolve(process.argv[2] ?? 'src');

function fail(message) {
  console.error(`normalize-fang-version: ${message}`);
  process.exit(1);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

const pluginDir = join(root, 'apps', 'desktop', 'fang-plugin');
if (!existsSync(join(pluginDir, 'package.json'))) {
  fail(`bundled plugin package.json not found under ${pluginDir}`);
}

const packageFile = join(pluginDir, 'package.json');
const manifest = readJson(packageFile);
const packageVersion = String(release.fangPackageVersion);
manifest.version = packageVersion;
writeJson(packageFile, manifest);

const typeCandidates = [
  join(pluginDir, 'src', 'kernel', 'types.mjs'),
  join(pluginDir, 'lib', 'kernel', 'types.mjs'),
];
const typeFile = typeCandidates.find((file) => existsSync(file));
if (!typeFile) fail('bundled plugin kernel types.mjs not found');

const source = readFileSync(typeFile, 'utf8');
const versionPattern = /(FANG_VERSION\s*=\s*)(['"])([^'"]+)\2/;
if (!versionPattern.test(source)) fail(`FANG_VERSION not found in ${typeFile}`);
const nextSource = source.replace(versionPattern, `$1$2${packageVersion}$2`);
writeFileSync(typeFile, nextSource, 'utf8');

const finalPackage = readJson(packageFile);
const finalTypes = readFileSync(typeFile, 'utf8');
const finalVersion = versionPattern.exec(finalTypes)?.[3];
if (finalPackage.version !== packageVersion) fail('package version did not persist');
if (finalVersion !== packageVersion) fail('FANG_VERSION did not persist');
console.log(`normalize-fang-version: package=${finalPackage.version} kernel=${finalVersion}`);
