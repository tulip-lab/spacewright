import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describeDisplays, starterV3, topologyKey } from '../lib/config-v3.mjs';
import { hash, packageConfigurationGuard, stableRead, withConfigurationWrite } from '../lib/config-store.mjs';

import { installManifest, verifyInstallation } from '../../scripts/install-source-digest.mjs';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));

test('paired upgrade and rollback verify the target build and recover interrupted publication', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spacewright-paired-install-'));
  const prefix = join(root, 'package'), releases = join(prefix, 'releases');
  const configRoot = join(root, 'config'), stateRoot = join(root, 'state');
  const guard = join(configRoot, '.configuration-write');
  const guardMetadata = packageConfigurationGuard(prefix);
  const executionGuard = join(stateRoot, 'execution.lock');
  t.after(async () => {
    const remaining = await lstat(guard).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (remaining?.isSymbolicLink()) await exec('/usr/bin/chflags', ['-h', 'nouchg', guard]);
    if (await lstat(executionGuard).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })) await exec('/usr/bin/chflags', ['nouchg', executionGuard]);
    await rm(root, { recursive: true, force: true });
  });
  const fakeBin = join(root, 'fake-bin'), binRoot = join(root, 'bin'), fishRoot = join(root, 'fish');
  const profiles = join(configRoot, 'displayprofiles');
  await Promise.all([releases, configRoot, stateRoot, fakeBin, binRoot, join(fishRoot, 'conf.d'), profiles]
    .map(path => mkdir(path, { recursive: true })));
  const historicalPackage = process.env.SPACEWRIGHT_TEST_OLD_RELEASE;
  const oldVersion = historicalPackage ? basename(historicalPackage) : '0.0.1-old';
  const newVersion = '0.0.2-new';
  const oldRelease = join(releases, oldVersion), newRelease = join(releases, newVersion);
  for (const release of [newRelease, oldRelease]) {
    if (release === oldRelease && historicalPackage) {
      await cp(historicalPackage, release, { recursive: true, verbatimSymlinks: true });
      continue;
    }
    await mkdir(release);
    for (const name of ['bin', 'conf.d', 'config', 'configurator', 'lib', 'schemas']) {
      await cp(join(repo, name), join(release, name), { recursive: true });
    }
    for (const name of ['VERSION', '.spacewright-release']) await writeFile(join(release, name), basename(release));
    await writeFile(join(release, 'SOURCE_COMMIT'), hash(basename(release)).slice(0, 40));
  }
  if (!historicalPackage) {
    const schemaPath = join(oldRelease, 'schemas', 'spacewright-v3.schema.json');
    const schema = JSON.parse(await readFile(schemaPath, 'utf8'));
    schema.$defs.layout.oneOf = schema.$defs.layout.oneOf.filter(item => item.$ref !== '#/$defs/adaptiveLayout');
    await writeFile(schemaPath, JSON.stringify(schema));
  }
  for (const release of historicalPackage ? [newRelease] : [oldRelease, newRelease]) {
    const manifest = installManifest(release, false);
    await writeFile(join(release, 'SOURCE_DIGEST'), manifest.sourceDigest);
    await writeFile(join(release, 'INSTALL_MANIFEST.json'), JSON.stringify(manifest));
  }
  await writeFile(join(prefix, '.spacewright-install-root'), 'spacewright-install-root-v1');
  const current = join(prefix, 'current');
  const cliPath = join(binRoot, 'spacewright');
  await symlink(oldRelease, current);
  await symlink(join(current, 'bin', 'spacewright'), cliPath);
  await symlink(join(current, 'conf.d', 'spacewright.fish'), join(fishRoot, 'conf.d', 'spacewright.fish'));

  const oldConfig = starterV3();
  oldConfig.workspaces.coding.windows.editor.required = false;
  const newConfig = structuredClone(oldConfig);
  const setup = newConfig.hardwareProfiles.mac_mini.setups.single_wide;
  newConfig.workspaces.coding.configurations[setup.workspaceConfigurations.coding].layout = {
    type: 'adaptive',
    candidates: [{ id: 'editor', direction: 'columns', lanes: [{ weight: 1, slots: [{ weight: 1, roles: ['editor'] }] }] }]
  };
  const source = join(configRoot, 'config.v3.json'), candidate = join(root, 'candidate.json');
  const runtime = join(configRoot, 'generated', 'runtime.json');
  const machinePath = join(stateRoot, 'machine.json'), mockLog = join(root, 'mutations');
  const displayPath = join(root, 'displays.json');
  const oldSource = `${JSON.stringify(oldConfig, null, 4)}\n`;
  const newSource = JSON.stringify(newConfig);
  // yabai may omit is-built-in even though the Auto snapshot supplies false.
  const displays = [{ index: 1, uuid: 'D', frame: { x: 0, y: 0, w: 1920, h: 1080 }, spaces: [1] }];
  const spaces = [{ index: 1, uuid: 'S', display: 1, label: '', type: 'float', windows: [], 'has-focus': true }];
  const machine = { version: 2, hardwareProfile: 'mac_mini', hardwareProfileConfirmed: true, displayBindings: { wide: 'D' },
    topologySelections: {} };
  machine.topologySelections[topologyKey(describeDisplays({ displays }, machine))] = 'single_wide';
  const machineText = JSON.stringify(machine);
  await writeFile(source, oldSource);
  await writeFile(candidate, newSource);
  await writeFile(machinePath, machineText);
  await writeFile(displayPath, JSON.stringify(displays));
  await writeFile(mockLog, '');
  await writeFile(join(profiles, 'display-solo-primary.fish'),
    '#!/bin/sh\nprintf "display profile invoked\\n" >> "$MOCK_LOG"\nexit 77\n', { mode: 0o755 });
  await writeFile(join(fakeBin, 'yabai'), `#!${process.execPath}
const args = process.argv.slice(2);
const fs = require('node:fs');
const displays = JSON.parse(fs.readFileSync(process.env.MOCK_DISPLAYS, 'utf8')), spaces = ${JSON.stringify(spaces)};
if (args[1] === 'query') {
  if (process.env.MISSING_SNAPSHOT) process.exit(98);
  const collection = { '--displays': displays, '--spaces': spaces, '--windows': [] }[args[2]];
  console.log(JSON.stringify(args.length > 3 ? collection[0] : collection));
} else if (args[1] === 'config' && args.length === 3) console.log('0');
else {
  fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify(args) + '\\n');
  process.exit(99);
}
`, { mode: 0o755 });

  const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, MOCK_LOG: mockLog, MOCK_DISPLAYS: displayPath,
    SPACEWRIGHT_CONFIG_ROOT: configRoot, SPACEWRIGHT_STATE_ROOT: stateRoot, SPACEWRIGHT_DISPLAY_PROFILES_ROOT: profiles };
  const install = (args, extraEnv = {}) => exec('fish', ['--no-config', join(repo, 'scripts', 'install.fish'),
    '--prefix', prefix, '--fish-config-root', fishRoot, '--bin-root', binRoot, ...args],
  { env: { ...env, ...extraEnv }, maxBuffer: 16 * 1024 * 1024 });
  const cli = (...args) => exec(cliPath, args, { env, maxBuffer: 16 * 1024 * 1024 });
  const json = async promise => JSON.parse((await promise).stdout);
  const upgrade = ['--version', newVersion, '--upgrade-config', candidate];
  const before = async () => [await readlink(current), await readFile(source, 'utf8'), await readFile(runtime, 'utf8')];

  async function checkEditedRelease(release, args) {
    const path = join(release, 'configurator', 'cli.mjs');
    const original = await readFile(path);
    await writeFile(path, "throw new Error('edited compiler must never run');");
    try {
      for (const suffix of [['--dry-run'], []]) {
        await assert.rejects(install([...args, ...suffix]), /installed content differs/);
      }
    } finally { await writeFile(path, original); }
  }

  await cli('config-compile');
  const original = await before();
  await checkEditedRelease(newRelease, upgrade);
  await checkEditedRelease(oldRelease, upgrade);
  await assert.rejects(cli('config-v3-check', candidate), /layout/);
  await writeFile(candidate, '{"version":3}');
  await assert.rejects(install(upgrade), /required|must|unknown/);
  await writeFile(candidate, newSource);
  await assert.rejects(install(upgrade, { MISSING_SNAPSHOT: '1' }), /validation pending/);
  const targetCompiler = join(newRelease, 'configurator', 'cli.mjs');
  const failCompile = join(root, 'fail-compile.mjs');
  await writeFile(failCompile, `
if (process.argv[1] === process.env.TEST_TARGET_COMPILER && process.argv[2] === 'compile') {
  throw new Error('test: target compiler failed after validation');
}
`);
  await assert.rejects(install(upgrade, { NODE_OPTIONS: `--import=${failCompile}`, TEST_TARGET_COMPILER: targetCompiler }),
    /target compiler failed after validation/);
  await withConfigurationWrite(configRoot, async () => {
    await assert.rejects(install(upgrade), /active or incomplete/);
  });
  assert.deepEqual(await before(), original);
  await assert.rejects(readdir(join(prefix, 'upgrade-backups')), { code: 'ENOENT' });

  const preview = await json(install([...upgrade, '--dry-run']));
  assert.equal(preview.status, 'ready');
  assert.equal(preview.generated.source_sha256, hash(newSource));
  assert.equal(preview.plan.target.mode, 'wide');
  assert.deepEqual(await before(), original);

  const managedBootstrap = join(fishRoot, 'conf.d', 'spacewright.fish');
  await rm(managedBootstrap);
  await symlink(candidate, managedBootstrap);
  await assert.rejects(install(upgrade), /unmanaged activation link/);
  assert.equal(await readlink(managedBootstrap), candidate);
  await rm(managedBootstrap);
  await symlink(join(current, 'conf.d', 'spacewright.fish'), managedBootstrap);

  const injection = join(root, 'interrupt.mjs');
  await writeFile(injection, `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.rename;
fs.rename = async (from, to) => {
  await rename(from, to);
  if (to === process.env.INTERRUPT_AFTER) process.kill(process.pid, 'SIGKILL');
};
const symlink = fs.symlink;
fs.symlink = async (from, to) => {
  await symlink(from, to);
  if (to === process.env.INTERRUPT_AFTER) process.kill(process.pid, 'SIGKILL');
};
syncBuiltinESMExports();
`);
  const interrupt = path => ({ NODE_OPTIONS: `--import=${injection}`, INTERRUPT_AFTER: path });
  for (const path of [guardMetadata, guard]) {
    await assert.rejects(install(upgrade, interrupt(path)), { signal: 'SIGKILL' });
    assert.deepEqual(await before(), original);
    if (path === guard) {
      assert.equal(await readlink(guard), guardMetadata);
      await assert.rejects(stableRead(source, machinePath), /--recover/);
    } else await assert.rejects(lstat(guard), { code: 'ENOENT' });
    assert.equal((await json(install(['--recover', '--dry-run']))).status, 'guard-only');
    assert.equal((await json(install(['--recover']))).status, 'guard-released');
    await assert.rejects(lstat(guard), { code: 'ENOENT' });
    await assert.rejects(lstat(guardMetadata), { code: 'ENOENT' });
    await cli('config-check');
  }

  // The legacy compiler could formerly repair the stale guard and make a
  // half-published, same-format source executable with the previous release.
  const compatibleConfig = structuredClone(oldConfig);
  compatibleConfig.workspaces.coding.name = 'Coding after compatible edit';
  const compatibleSource = JSON.stringify(compatibleConfig);
  await writeFile(candidate, compatibleSource);
  await assert.rejects(install(upgrade, interrupt(source)), { signal: 'SIGKILL' });
  assert.equal(await readFile(source, 'utf8'), compatibleSource);
  assert.equal(await readlink(current), oldRelease);
  // Exercise the exact rename used by the unmodified legacy repair even
  // when the historical package is unavailable and the test uses a fixture.
  await assert.rejects(rename(guard, join(configRoot, 'legacy-repair')), { code: 'EPERM' });
  await assert.rejects(cli('config-compile', '--repair-incomplete-save'), /--recover|EPERM|operation not permitted/i);
  await assert.rejects(cli('mode', 'auto', '--dry-run', '--json'), /incomplete|in progress/);
  await assert.rejects(cli('display', 'solo'), /--recover|EPERM|operation not permitted/i);
  assert.equal(await readFile(mockLog, 'utf8'), '');
  assert.equal((await json(install(['--recover']))).packageVersion, oldVersion);
  assert.deepEqual(await before(), original);
  await writeFile(candidate, newSource);

  await assert.rejects(install(upgrade, interrupt(source)), { signal: 'SIGKILL' });
  assert.equal(await readlink(current), oldRelease);
  assert.equal(await readFile(source, 'utf8'), newSource);
  await assert.rejects(stableRead(source, machinePath), /--recover/);
  await assert.rejects(cli('mode', 'auto', '--dry-run', '--json'), /incomplete|in progress/);
  await assert.rejects(install(upgrade), /--recover/);
  const uninstall = () => exec('fish', ['--no-config', join(repo, 'scripts', 'uninstall.fish'),
    '--prefix', prefix, '--fish-config-root', fishRoot, '--bin-root', binRoot], { env });
  await assert.rejects(uninstall(), /--recover/);
  assert.equal(await readlink(cliPath), join(current, 'bin', 'spacewright'));

  await checkEditedRelease(oldRelease, ['--recover']);
  const recoverPreview = await json(install(['--recover', '--dry-run']));
  assert.equal(recoverPreview.packageVersion, oldVersion);
  const recovery = await json(install(['--recover']));
  assert.equal(recovery.packageVersion, oldVersion);
  assert.deepEqual(await before(), original);

  const upgraded = await json(install(upgrade));
  assert.equal(upgraded.packageVersion, newVersion);
  assert.equal(upgraded.sourceCommit, hash(newVersion).slice(0, 40));
  assert.equal(upgraded.generated.source_sha256, hash(newSource));
  assert.equal((await cli('version')).stdout.trim(), newVersion);
  await cli('config-check');
  assert.equal((await json(cli('config-status'))).generation_id, upgraded.generated.generation_id);
  assert.equal((await json(install(upgrade))).status, 'already-current');

  const rollback = ['--rollback', upgraded.backupId];
  displays[0].frame.w = 2304;
  await writeFile(displayPath, JSON.stringify(displays));
  await checkEditedRelease(oldRelease, rollback);
  const rollbackPreview = await json(install([...rollback, '--dry-run']));
  assert.equal(rollbackPreview.packageVersion, oldVersion);
  assert.equal(rollbackPreview.sourceCommit, (await readFile(join(oldRelease, 'SOURCE_COMMIT'), 'utf8')).trim());
  assert.equal(rollbackPreview.sourceDigest, (await readFile(join(oldRelease, 'SOURCE_DIGEST'), 'utf8')).trim());
  assert.equal(rollbackPreview.generated.source_sha256, hash(oldSource));
  assert.notEqual(rollbackPreview.generated.context_sha256, recovery.generated.context_sha256);
  assert.equal(rollbackPreview.plan.target.mode, 'wide');
  // Even after the last path is switched, a crash keeps the executor blocked
  // until the package transaction itself is recovered.
  await assert.rejects(install(rollback, interrupt(current)), { signal: 'SIGKILL' });
  assert.equal(await readlink(current), oldRelease);
  await assert.rejects(exec(join(repo, 'bin', 'spacewright'), ['config-compile', '--repair-incomplete-save'], { env }), /--recover/);
  assert.equal((await json(install(['--recover']))).packageVersion, newVersion);
  const rolledBack = await json(install(rollback));
  const recoverySnapshot = JSON.parse(await readFile(rolledBack.backupPath, 'utf8'));
  assert.equal(recoverySnapshot.release.packageVersion, newVersion);
  assert.equal(recoverySnapshot.fileDigests['config.v3.json'], hash(newSource));
  assert.equal((await cli('version')).stdout.trim(), oldVersion);
  await cli('config-check');
  assert.equal((await json(cli('config-status'))).generation_id, rolledBack.generated.generation_id);
  assert.equal((await json(cli('mode', 'auto', '--dry-run', '--json'))).plan.planId, rolledBack.plan.id);
  assert.equal((await json(install(rollback))).status, 'already-current');
  assert.equal(await readFile(machinePath, 'utf8'), machineText);
  assert.equal(await readFile(mockLog, 'utf8'), '');
});

test('legacy release digests accept both historical YAML input sets and reject source changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spacewright-legacy-digest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'bin'));
  await mkdir(join(root, 'node_modules/yaml'), { recursive: true });
  const executable = join(root, 'bin/spacewright');
  await writeFile(executable, 'stub\n');
  await writeFile(join(root, 'node_modules/yaml/index.js'), 'yaml\n');
  // Golden digests from the unmodified 15a2205 checkout, without and with bundled YAML.
  const legacy = ['275e715be7ad746e96d3a17aee02e05f65f3dfa23dfefb4a883bc2d0a0ee1ab2',
    '034e605b6d6367eb95e1fa05fbeda983ff943eaa226637ae1a09355ba3fbf034'];
  await writeFile(join(root, 'bin/spacewright-ax-window-position'), 'locally built');
  for (const digest of legacy) assert.equal(verifyInstallation(root, digest), null);
  await mkdir(join(root, 'node_modules/.bin'));
  await symlink('../yaml/bin.mjs', join(root, 'node_modules/.bin/yaml'));
  const manifest = installManifest(root, false);
  assert.throws(() => verifyInstallation(root, manifest.sourceDigest), /differs/);
  await writeFile(join(root, 'INSTALL_MANIFEST.json'), JSON.stringify(manifest));
  assert.ok(verifyInstallation(root, manifest.sourceDigest));
  await writeFile(join(root, 'node_modules/yaml/index.js'), 'edited');
  assert.throws(() => verifyInstallation(root, manifest.sourceDigest), /differs/);
  await rm(join(root, 'INSTALL_MANIFEST.json'));
  await writeFile(executable, 'edited');
  for (const digest of legacy) assert.throws(() => verifyInstallation(root, digest), /differs/);
});
