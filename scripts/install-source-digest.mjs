import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const inputs = ['lib', 'config', 'schemas', 'conf.d', 'bin', 'configurator', 'helpers', 'scripts',
  'package.json', 'package-lock.json', 'LICENSE', 'README.md', 'CHANGELOG.md', 'SECURITY.md'];
const helpers = ['bin/spacewright-banner', 'bin/spacewright-setup-info',
  'bin/spacewright-screen-geometry', 'bin/spacewright-ax-window-position'];
const yaml = 'node_modules/yaml';

function digest(root, items, excluded = [], domain = '') {
  const hash = createHash('sha256').update(domain);
  function add(path) {
    if (excluded.includes(path)) return;
    const absolute = join(root, path);
    const info = lstatSync(absolute, { throwIfNoEntry: false });
    if (!info) {
      hash.update(JSON.stringify([path, 'missing']));
    } else if (info.isDirectory()) {
      hash.update(JSON.stringify([path, 'directory']));
      for (const name of readdirSync(absolute).sort()) add(join(path, name));
    } else if (info.isSymbolicLink()) {
      hash.update(JSON.stringify([path, 'link', readlinkSync(absolute)]));
    } else if (info.isFile()) {
      hash.update(JSON.stringify([path, 'file', info.mode & 0o111, createHash('sha256').update(readFileSync(absolute)).digest('hex')]));
    } else {
      throw new Error(`unsupported installation input: ${path}`);
    }
  }
  for (const item of items) add(item);
  return hash.digest('hex');
}

// The version prefix prevents a lost manifest from silently downgrading a new
// installation to source-only verification. Swift outputs are built locally.
export function sourceDigest(root, bundledYaml) {
  return digest(root, bundledYaml ? [...inputs, yaml] : inputs, helpers, 'spacewright-source-v1\n');
}

export function installManifest(root, bundledYaml) {
  return {
    version: 1, bundledYaml,
    sourceDigest: sourceDigest(root, bundledYaml),
    dependencies: digest(root, ['node_modules']),
    nativeHelpers: digest(root, helpers)
  };
}

export function verifyInstallation(root, recorded) {
  const path = join(root, 'INSTALL_MANIFEST.json');
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry) {
    if (!entry.isFile()) throw new Error('invalid installation manifest');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof manifest.bundledYaml === 'boolean' && manifest.sourceDigest === recorded
      && isDeepStrictEqual(manifest, installManifest(root, manifest.bundledYaml))) {
      return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
    }
  } else if (recorded === null) {
    // Only ordinary installation after comparing the checkout permits pre-digest builds.
    return null;
  } else {
    // Legacy installers included YAML only if supplied by the checkout.
    for (const items of [inputs, [...inputs, yaml]]) {
      if (digest(root, items, helpers) === recorded) return null;
    }
  }
  throw new Error(`installed content differs from release digest: ${root}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, source, action] = process.argv.slice(2);
  const bundled = existsSync(join(source, yaml));
  if (action === 'manifest') console.log(JSON.stringify(installManifest(root, bundled)));
  else if (action === 'verify') {
    const path = join(root, 'SOURCE_DIGEST');
    verifyInstallation(root, existsSync(path) ? readFileSync(path, 'utf8').trim() : null);
  } else if (action === 'items') console.log(inputs.join('\n'));
  else console.log(sourceDigest(root, bundled));
}
