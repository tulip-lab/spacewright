import { verifyInstallation } from './install-source-digest.mjs';
import { discoverDisplays } from '../configurator/lib/discovery.mjs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify, isDeepStrictEqual } from 'node:util';
import { assertConfigurationReadable, atomicText, hash, packageConfigurationGuard, stableRead, syncDirectory, verifyRuntimeDocument, withPackageConfigurationWrite } from '../configurator/lib/config-store.mjs';
import { acquireExecution, processIsLive, readJson, releaseLock } from '../configurator/lib/execution-coordinator.mjs';

const exec = promisify(execFile);
const [action, prefixArg, bootstrapArg, cliArg, version, selector, v2Mode, dryRunFlag] = process.argv.slice(2);
const prefix = resolve(prefixArg);
const current = join(prefix, 'current');
const releases = join(prefix, 'releases');
const backups = join(prefix, 'upgrade-backups');
const pendingPath = join(prefix, '.spacewright-transition.json');
const links = [[resolve(bootstrapArg), join(current, 'conf.d/spacewright.fish')],
  [resolve(cliArg), join(current, 'bin/spacewright')]];
const configRoot = resolve(process.env.SPACEWRIGHT_CONFIG_ROOT || join(process.env.XDG_CONFIG_HOME || join(process.env.HOME, '.config'), 'spacewright'));
const stateRoot = resolve(process.env.SPACEWRIGHT_STATE_ROOT || join(process.env.XDG_STATE_HOME || join(process.env.HOME, '.local/state'), 'spacewright'));
const machinePath = join(stateRoot, 'machine.json');
const dryRun = dryRunFlag === '--dry-run';
const sourceNames = ['config.v2.json', 'config.v3.json'];
const runtimeName = 'generated/runtime.json';
const managedFiles = [...sourceNames, runtimeName];
const planningFiles = ['machine.json', 'verified-layout.json', 'adaptive-minimums.json'];
const modes = ['solo', 'wide', 'tall'];
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$/;
const digestPattern = /^[0-9a-f]{64}$/;

function inside(parent, child) {
  const path = relative(parent, child);
  return path !== '' && !isAbsolute(path) && path !== '..' && !path.startsWith('../');
}

async function info(path) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

async function directory(path, required = true) {
  const entry = await info(path);
  if (entry ? !entry.isDirectory() : required) throw new Error(`expected a managed directory: ${path}`);
  return Boolean(entry);
}

async function file(path, required = true) {
  const entry = await info(path);
  if (!entry && !required) return null;
  if (!entry?.isFile()) throw new Error(`expected a regular file: ${path}`);
  return readFile(path, 'utf8');
}

async function link(path) {
  const entry = await info(path);
  if (!entry) return null;
  if (!entry.isSymbolicLink()) throw new Error(`refusing to replace non-symlink ${path}`);
  return readlink(path);
}

async function replaceLink(path, target) {
  if (await link(path) === target) return;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await symlink(target, temporary);
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally { await rm(temporary, { force: true }); }
}

async function removeFile(path) {
  await rm(path, { force: true });
  await syncDirectory(dirname(path));
}

async function identity(packageVersion, requireDigest = true, verify = true) {
  if (!versionPattern.test(packageVersion)) throw new Error('invalid managed release version');
  await directory(releases);
  const root = join(releases, packageVersion);
  await directory(root);
  if ((await file(join(root, '.spacewright-release'))).trim() !== packageVersion
    || (await file(join(root, 'VERSION'))).trim() !== packageVersion) throw new Error(`unrecognized release: ${root}`);
  const sourceDigest = (await file(join(root, 'SOURCE_DIGEST'), requireDigest))?.trim() ?? null;
  const sourceCommit = (await file(join(root, 'SOURCE_COMMIT'), false))?.trim() ?? null;
  if (sourceDigest !== null && !digestPattern.test(sourceDigest)) throw new Error(`invalid release digest: ${root}`);
  if (sourceCommit !== null && !/^[0-9a-f]{40,64}$/.test(sourceCommit)) throw new Error(`invalid release commit: ${root}`);
  const manifestDigest = verify && verifyInstallation(root, sourceDigest);
  return { packageVersion, sourceDigest, sourceCommit, ...(manifestDigest && { manifestDigest }) };
}

async function currentIdentity(required) {
  const target = await link(current);
  if (target === null && !required) return null;
  if (!target || dirname(target) !== releases) throw new Error(`refusing unmanaged current link: ${current}`);
  return identity(relative(releases, target), required, required);
}

async function verifyLinks(paired) {
  for (const [path, target] of links) {
    const actual = await link(path);
    if ((paired && actual !== target) || (actual !== null && !inside(prefix, actual))) {
      throw new Error(`refusing unmanaged activation link: ${path}; paired changes require the standard current links`);
    }
  }
}

async function readFiles() {
  await directory(configRoot);
  await directory(join(configRoot, 'generated'), false);
  return Object.fromEntries(await Promise.all(managedFiles.map(async name => [name, await file(join(configRoot, name), false)])));
}

function activeName(files) {
  const name = sourceNames.findLast(candidate => files[candidate] !== null);
  if (!name) throw new Error('paired changes require a portable v2 or v3 source configuration');
  return name;
}

function digests(files) {
  return Object.fromEntries(managedFiles.map(name => [name, files[name] === null ? null : hash(files[name])]));
}

async function snapshot() {
  const planning = Object.fromEntries(await Promise.all(planningFiles.map(async name => [name, await file(join(stateRoot, name), false)])));
  return { release: await currentIdentity(true), files: await readFiles(), planning };
}

function snapshotId(id) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error('invalid upgrade backup ID');
  return join(backups, `${id}.json`);
}

async function readBackup(id) {
  await directory(backups);
  const path = snapshotId(id);
  const record = JSON.parse(await file(path));
  const { checksum, ...backup } = record;
  if (backup.version !== 1 || checksum !== hash(backup) || !isDeepStrictEqual(backup.roots, roots)
    || !managedFiles.every(name => backup.files[name] === null || typeof backup.files[name] === 'string')
    || !isDeepStrictEqual(backup.fileDigests, digests(backup.files))) throw new Error(`backup is invalid or belongs to different roots: ${path}`);
  return backup;
}

async function saveBackup(before, mode) {
  const id = randomUUID();
  await directory(backups, false);
  await mkdir(backups, { mode: 0o700, recursive: true });
  await syncDirectory(prefix);
  const backup = { version: 1, roots, release: before.release, files: before.files, fileDigests: digests(before.files),
    machineSha256: before.planning['machine.json'] === null ? null : hash(before.planning['machine.json']), v2Mode: mode || null };
  await atomicText(snapshotId(id), JSON.stringify({ ...backup, checksum: hash(backup) }));
  return id;
}

async function prepare(release, files, planning, mode) {
  const root = join(releases, release.packageVersion);
  const temp = await mkdtemp(join(tmpdir(), 'spacewright-upgrade-'));
  const stagedConfig = join(temp, 'config');
  const stagedState = join(temp, 'state');
  const selected = activeName(files);
  const source = files[selected];
  const schema = selected === sourceNames[1] ? 3 : 2;
  try {
    const env = { ...process.env, SPACEWRIGHT_CONFIG_ROOT: stagedConfig, SPACEWRIGHT_STATE_ROOT: stagedState,
      SPACEWRIGHT_DISPLAY_PROFILES_ROOT: join(temp, 'displayprofiles'), SPACEWRIGHT_USE_LEGACY: '0' };
    delete env.SPACEWRIGHT_CONFIG_FILE;
    for (const key of Object.keys(env)) if (key.startsWith('SPACEWRIGHT_EXECUTION_')) delete env[key];
    const run = async (bin, args) => {
      try {
        return (await exec(bin, args, { env, timeout: 45000, maxBuffer: 16 * 1024 * 1024 })).stdout;
      } catch (error) {
        let details = error.stderr?.trim();
        if (!details && error.stdout) {
          try {
            const report = JSON.parse(error.stdout);
            details = report.reason?.message || report.plan?.blockers?.map(blocker => blocker.message || blocker.code).join(', ');
          } catch { /* Report the process error if it produced no structured diagnostic. */ }
        }
        throw new Error(`${args[0]}: ${details || error.message}`);
      }
    };
    const cli = (...args) => run(join(root, 'bin', 'spacewright'), args);
    const compiled = (...args) => run('node', [join(root, 'configurator', 'cli.mjs'), ...args]);
    const candidate = join(stagedConfig, selected);
    await atomicText(candidate, source);
    for (const name of planningFiles) {
      if (planning[name] !== null) await atomicText(join(stagedState, name), planning[name]);
    }
    await compiled('validate', candidate);
    if (schema === 2 && !modes.includes(mode)) throw new Error('a v2 configuration requires --v2-mode=solo, wide or tall');
    let runtime, preview, status, expected;
    try {
      runtime = await compiled('compile', candidate, `--state-root=${stagedState}`);
      await atomicText(join(stagedConfig, runtimeName), runtime);
      await cli('config-check');
      preview = JSON.parse(schema === 3 ? await cli('mode', 'auto', '--dry-run', '--json')
        : await cli('apply', mode, '--dry-run', '--json'));
      status = JSON.parse(await cli('config-status'));
      // Verify against the display census used by the actual Auto plan as well
      // as the fresh discovery performed by config-status.
      const planSnapshot = join(temp, 'plan-snapshot.json');
      const compilePreview = async snapshot => {
        await atomicText(planSnapshot, JSON.stringify(snapshot));
        return JSON.parse(await compiled('compile', candidate, `--state-root=${stagedState}`, `--snapshot=${planSnapshot}`));
      };
      expected = await compilePreview(preview.snapshot);
      const generated = JSON.parse(runtime).generated;
      if (schema === 3 && !release.manifestDigest && generated.context_sha256 !== expected.generated.context_sha256
          && generated.runtime_sha256 === expected.generated.runtime_sha256) {
        // Legacy compilers hashed an omitted built-in flag differently from
        // the false emitted by the planner. Confirm omission on the same panel.
        const census = await discoverDisplays();
        const legacy = structuredClone(preview.snapshot);
        if (census.unavailable || census.displays.length !== legacy.displays.length) throw new Error('display census changed');
        for (const display of legacy.displays) {
          const raw = census.displays.find(d => d.uuid === display.uuid && d.index === display.index);
          if (!raw || !isDeepStrictEqual(raw.frame, display.frame)
              || (raw.builtIn ?? raw['is-built-in'] ?? false) !== display.builtIn) throw new Error('display census changed');
          if (!Object.hasOwn(raw, 'is-built-in') && !Object.hasOwn(raw, 'builtIn')) delete display.builtIn;
        }
        if (!isDeepStrictEqual(legacy, preview.snapshot)) expected = await compilePreview(legacy);
      }
    } catch (error) {
      throw new Error(`validation pending for ${release.packageVersion}: ${error.message}; rerun with a reliable confirmed desktop snapshot`);
    }
    const document = JSON.parse(runtime);
    const verified = verifyRuntimeDocument(document, expected);
    if (status.current !== true || !verified.ok || document.generated.source_sha256 !== hash(source)
      || preview.dryRun !== true || preview.mutates !== false || preview.plan.executable !== true
      || preview.snapshot?.completeness !== 'complete') {
      throw new Error(`validation pending for ${release.packageVersion}: ${verified.ok ? 'runtime or read-only plan could not be verified' : verified.detail}`);
    }
    return { files: { ...files, [runtimeName]: runtime }, generated: document.generated,
      plan: { id: preview.plan.planId, target: preview.plan.target, actionCount: preview.plan.actions?.length,
        adaptiveLayouts: preview.plan.adaptiveLayouts?.map(({ workspaceId, candidate }) => ({ workspaceId, candidate })) } };
  } finally { await rm(temp, { recursive: true, force: true }); }
}

async function publish(prepared, release) {
  for (const name of managedFiles) {
    const path = join(configRoot, name);
    const present = await file(path, false);
    if (present === prepared.files[name]) continue;
    if (prepared.files[name] === null) await removeFile(path);
    else await atomicText(path, prepared.files[name]);
  }
  await replaceLink(current, join(releases, release.packageVersion));
}

const roots = { configRoot, stateRoot, links };
const recoveryHint = 'run scripts/install.fish --recover with the same prefix, config, state and activation paths';

async function acquireTransitionExecution(recover) {
  const path = join(stateRoot, 'execution.lock');
  const setProtection = flag => exec('/usr/bin/chflags', [flag ? 'uchg' : 'nouchg', path], { timeout: 5000 });
  let protectedLease = false;
  let owner;
  if (recover && await directory(path, false)) {
    const flags = (await exec('/usr/bin/stat', ['-f', '%Sf', path], { timeout: 5000 })).stdout.trim().split(',');
    if (flags.includes('uchg')) {
      owner = await readJson(join(path, 'owner.json'));
      if (owner?.controller !== 'package-transition' || owner.packagePrefix !== prefix || processIsLive(owner.pid)) {
        throw new Error('protected execution lock belongs to an active or different operation');
      }
      protectedLease = true;
    }
  }
  const interrupted = Boolean(owner);
  if (!interrupted) {
    ({ owner } = await acquireExecution(stateRoot, { controller: 'package-transition', packagePrefix: prefix }, { inherit: false }));
  }
  return {
    protect: async () => {
      if (protectedLease) return;
      // Legacy commands do not all read the portable configuration. Keep
      // their execution lock from being reclaimed until recovery completes.
      await setProtection(true);
      protectedLease = true;
      await syncDirectory(stateRoot);
    },
    release: async () => {
      if (protectedLease) await setProtection(false);
      // Leave a dead owner's unprotected lock to the standard acquisition
      // path. A new controller may already be reclaiming it.
      if (!interrupted) await releaseLock(stateRoot, owner);
    },
  };
}

async function verifyRootsOutsidePrefix() {
  const physicalPrefix = await realpath(prefix);
  for (const root of [configRoot, stateRoot]) {
    // Check physical paths too so uninstall cannot remove state or configuration
    // reached through a symlink in an ancestor directory.
    const physicalRoot = await realpath(root).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return root;
    });
    if (root === prefix || inside(prefix, root) || physicalRoot === physicalPrefix || inside(physicalPrefix, physicalRoot)) {
      throw new Error('configuration and state must be outside the installation prefix');
    }
  }
}

async function transition(journal, write) {
  const before = await snapshot();
  if (action !== 'recover' && activeName(before.files) === sourceNames[0] && !modes.includes(v2Mode)) {
    throw new Error('the current v2 configuration requires --v2-mode=solo, wide or tall for recovery');
  }
  let release, files, source, mode = v2Mode;
  if (action === 'upgrade') {
    release = await identity(version);
    source = resolve(selector);
    const candidate = await readFile(source, 'utf8');
    const schema = JSON.parse(candidate)?.version;
    if (![2, 3].includes(schema)) throw new Error('upgrade source must be a portable v2 or v3 configuration');
    if (schema === 2 && before.files[sourceNames[1]] !== null) throw new Error('use a paired backup to restore a v2 configuration over v3');
    files = { ...before.files, [sourceNames[schema - 2]]: candidate };
    // Check the recovery baseline before publishing an upgrade.
    if (!isDeepStrictEqual(release, before.release) || !isDeepStrictEqual(files, before.files)) {
      await prepare(before.release, before.files, before.planning, mode);
    }
  } else {
    const id = journal?.backupId || selector;
    const backup = await readBackup(id);
    release = await identity(backup.release.packageVersion);
    if (!isDeepStrictEqual(release, backup.release)) throw new Error('target release identity differs from the backup');
    files = backup.files;
    source = snapshotId(id);
    mode ||= backup.v2Mode;
    if (journal) {
      if (![journal.toward, release].some(value => isDeepStrictEqual(value, before.release))) throw new Error('current release changed after interruption');
      const actual = digests(before.files);
      for (const name of managedFiles) {
        if (![backup.fileDigests[name], journal.after[name], journal.recovering?.[name]].includes(actual[name])) {
          throw new Error(`managed file changed after interruption: ${name}`);
        }
      }
    }
  }
  const verifyTarget = async () => {
    if (!isDeepStrictEqual(await identity(release.packageVersion), release)) throw new Error('target release changed during preflight');
  };
  await verifyTarget();
  const prepared = await prepare(release, files, before.planning, mode);
  await verifyTarget();
  if (!isDeepStrictEqual(await snapshot(), before)) throw new Error('installed release, configuration or planning state changed during preflight');
  await verifyLinks(true);
  const report = { action, dryRun, status: dryRun ? 'ready' : 'verified', ...release, source,
    activeSource: join(configRoot, activeName(files)), generated: prepared.generated, plan: prepared.plan };
  const unchanged = isDeepStrictEqual(prepared.files, before.files) && isDeepStrictEqual(release, before.release);
  if (dryRun || (unchanged && !journal)) return { ...report, ...(unchanged && { status: 'already-current' }) };

  const id = journal?.backupId || await saveBackup(before, v2Mode);
  console.error(`spacewright ${action}: applying ${release.packageVersion} with source ${source}; dry-run plan ${prepared.plan.id}`);
  // Persist the recovery baseline before touching config, runtime or current.
  // During recovery keep the starting digests in case recovery is interrupted too.
  await write.beginWrite();
  await atomicText(pendingPath, JSON.stringify({ version: 1, roots, backupId: id, toward: journal?.toward || release,
    after: digests(prepared.files), ...(journal && { recovering: digests(before.files) }) }));
  await publish(prepared, release);
  const after = await snapshot();
  const saved = await stableRead(join(configRoot, activeName(files)), machinePath, { ownedWrite: true });
  if (!isDeepStrictEqual(after, { release, files: prepared.files, planning: before.planning })
    || saved.source !== prepared.files[activeName(files)]) throw new Error('published package and configuration failed read-back verification');
  return { ...report, backupId: id, backupPath: snapshotId(id) };
}

async function main() {
  if (prefix === '/' || prefix === resolve(process.env.HOME)) throw new Error('unsafe installation prefix');
  if (action === 'uninstall' && !await directory(prefix, false)) return { status: 'uninstalled' };
  await directory(prefix);
  if ((await file(join(prefix, '.spacewright-install-root'))).trim() !== 'spacewright-install-root-v1') {
    throw new Error(`unrecognized installation prefix: ${prefix}`);
  }
  if (action === 'upgrade' && !selector) throw new Error('--upgrade-config requires a source file');
  if (v2Mode && !modes.includes(v2Mode)) throw new Error('--v2-mode must be solo, wide or tall');
  const perform = async () => {
    const journal = JSON.parse(await file(pendingPath, false) || 'null');
    const stagedGuard = await info(packageConfigurationGuard(prefix));
    if (action !== 'recover' && (journal || stagedGuard)) {
      throw new Error(`package transition is incomplete; ${recoveryHint}`);
    }
    if (action === 'activate') {
      await verifyLinks(false);
      await currentIdentity(false);
      await identity(version, false);
      for (const [path, target] of links) await replaceLink(path, target);
      await replaceLink(current, join(releases, version));
      return { installed: version, package: join(releases, version), bootstrap: links[0][0], cli: links[1][0] };
    }
    if (action === 'uninstall') {
      if (version !== '--keep-packages') await verifyRootsOutsidePrefix();
      else await currentIdentity(false);
      for (const [path] of links) {
        const entry = await info(path);
        if (entry?.isSymbolicLink() && inside(prefix, await readlink(path))) await removeFile(path);
      }
      if (version === '--keep-packages') {
        const installed = await currentIdentity(false);
        if (installed) await removeFile(current);
      } else {
        const removed = `${prefix}.removed-${randomUUID()}`;
        await rename(prefix, removed);
        await rm(removed, { recursive: true, force: true });
      }
      return { status: 'uninstalled', configurationPreserved: true };
    }
    if (!['upgrade', 'rollback', 'recover'].includes(action)) throw new Error('unknown install action');
    await verifyLinks(true);
    await directory(configRoot);
    await directory(stateRoot, false);
    await verifyRootsOutsidePrefix();
    if (journal && (journal.version !== 1 || !isDeepStrictEqual(journal.roots, roots))) {
      throw new Error(`pending transition belongs to different paths; ${recoveryHint}`);
    }
    if (dryRun) {
      if (action === 'recover' && !journal) return { action, dryRun, status: stagedGuard ? 'guard-only' : 'no-pending-publication' };
      if (action !== 'recover') await assertConfigurationReadable(configRoot);
      const report = await transition(journal);
      if (action !== 'recover') await assertConfigurationReadable(configRoot);
      return report;
    }
    const run = await acquireTransitionExecution(action === 'recover');
    let report;
    try {
      report = await withPackageConfigurationWrite(configRoot, prefix, write => action === 'recover' && !journal
        ? { action, status: stagedGuard ? 'guard-released' : 'no-pending-publication' }
        : transition(journal, { beginWrite: async () => {
          await run.protect();
          await write.beginWrite();
        } }),
      { stateRoot, recover: action === 'recover' });
    } finally {
      // Retain the protected lease if any published paths may still be mixed.
      if (report || !await info(pendingPath)) await run.release();
    }
    if (journal || report.backupId) await removeFile(pendingPath);
    return report;
  };
  if (dryRun) return perform();
  const lease = await acquireExecution(prefix, { controller: 'install' }, { inherit: false });
  try { return await perform(); }
  finally { await lease.release(); }
}

try {
  const result = await main();
  if (action === 'activate') {
    console.log(`installed SpaceWright ${result.installed}\npackage=${result.package}\nbootstrap=${result.bootstrap}\ncli=${result.cli}`);
  } else if (action === 'uninstall') {
    console.log('uninstalled SpaceWright; user configuration was preserved');
  } else if (result) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`spacewright ${action}: ${error.message}`);
  try {
    if (await info(pendingPath) || await info(packageConfigurationGuard(prefix))) {
      console.error(`SpaceWright package transition requires recovery: ${recoveryHint}`);
    }
  } catch { /* Preserve the original failure. */ }
  process.exitCode = 1;
}
