#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const release = JSON.parse(readFileSync(join(scriptDir, 'release.json'), 'utf8'));

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const version = arg('version', release.desktopVersion);
const platform = arg('platform', process.platform);
const artifact = resolve(arg('artifact'));
const outDir = resolve(arg('out', 'dist'));
const commit = arg('commit', process.env.GITHUB_SHA ?? '');
// The Release asset is ASCII (jiaoshoujia-plus-...), while the builder may
// produce a localized filename. The sidecar and manifest must describe the
// published asset so a downloaded pair can be verified without renaming.
const assetName = arg('asset-name', basename(artifact));
const manifestName = arg('manifest-name', 'manifest.json');
if (!/^[A-Za-z0-9._-]+\.json$/.test(manifestName)) {
  console.error(`release-manifest: invalid manifest name: ${manifestName}`);
  process.exit(1);
}
if (!existsSync(artifact)) {
  console.error(`release-manifest: artifact not found: ${artifact}`);
  process.exit(1);
}
if (version !== release.desktopVersion) {
  console.error(`release-manifest: version ${version} != release.json ${release.desktopVersion}`);
  process.exit(1);
}

async function sha256(file) {
  const hash = createHash('sha256');
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolvePromise);
  });
  return hash.digest('hex');
}

const artifactName = basename(artifact);
const artifactHash = await sha256(artifact);
const artifactSize = statSync(artifact).size;
mkdirSync(outDir, { recursive: true });

const shaFile = join(outDir, `${assetName}.sha256`);
writeFileSync(shaFile, `${artifactHash}  ${assetName}\n`, 'utf8');

const manifest = {
  schemaVersion: 1,
  product: '脚手架+',
  version,
  platform,
  commit,
  upstreamCommit: release.upstreamCommit,
  coreVersion: release.coreVersion,
  fangPackageVersion: release.fangPackageVersion,
  fangBundleSha256: release.fangBundleSha256,
  fangWebEntrySha256: release.fangWebEntrySha256,
  generatedAt: new Date().toISOString(),
  artifact: {
    name: assetName,
    builtName: artifactName,
    size: artifactSize,
    sha256: artifactHash,
  },
  files: [assetName, `${assetName}.sha256`, manifestName],
};

writeFileSync(join(outDir, manifestName), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`release-manifest: ${artifactName} ${artifactSize} bytes sha256=${artifactHash}`);
