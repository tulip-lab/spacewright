import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

const [root, source, ...items] = process.argv.slice(2);
const hash = createHash('sha256');
const generated = new Set(['bin/spacewright-banner', 'bin/spacewright-setup-info', 'bin/spacewright-screen-geometry']
  .filter(path => !existsSync(join(source, path))));
if (existsSync(join(source, 'node_modules/yaml'))) items.push('node_modules/yaml');

function add(path) {
  if (generated.has(path)) return;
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
process.stdout.write(hash.digest('hex') + '\n');
