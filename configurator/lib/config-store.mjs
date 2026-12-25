import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, readlink, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CONFIG_COMPILER_VERSION, compileV2 } from './config-v2.mjs';
import { compileV3 } from './config-v3.mjs';
import { isDeepStrictEqual, promisify } from 'node:util';
export const hash = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
export async function buildIdentity(packageRoot) {
  const read = async name => (await readFile(join(packageRoot, name), 'utf8').catch(() => '')).trim() || null;
  const [packageVersion, sourceCommit] = await Promise.all([read('VERSION'), read('SOURCE_COMMIT')]);
  return { packageVersion, sourceCommit };
}

export function generationDocument(config, resolution, source = `${JSON.stringify(config, null, 2)}\n`) {
  if(!isDeepStrictEqual(JSON.parse(source),config))throw new Error('source bytes no longer match the configuration being compiled');
  const runtime = config.version === 3 ? compileV3(config, resolution) : compileV2(config);
  const context = config.version === 3 ? {
    machine: resolution.machine,
    hardware: {modelIdentifier:resolution.hardware?.modelIdentifier || '',family:resolution.hardware?.family || '',productName:resolution.hardware?.productName || ''},
    // Exclude focus and window/Space state; include display geometry and physical identity.
    displays: resolution.snapshot.displays.map((d) => ({ uuid: d.uuid, index: d.index, frame: d.frame, builtIn: d.builtIn ?? d['is-built-in'] ?? false })).sort((a, b) => a.uuid.localeCompare(b.uuid))
  } : null;
  const generated = { format_version: 2, compiler_version: CONFIG_COMPILER_VERSION, source_version: config.version,
    source_sha256: hash(source), context_sha256: hash(context), runtime_sha256: hash(runtime) };
  generated.generation_id = hash(generated).slice(0, 24);
  return { ...runtime, generated };
}
// Hash the parsed body in producer insertion order; file indentation/newlines
// are not part of runtime_sha256. Source bytes deliberately remain significant.
export function verifyRuntimeDocument(actual, expected) {
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(actual) || !object(actual.generated)) return {ok:false,detail:'compiled runtime or generated metadata is invalid; run spacewright config-compile'};
  const {generated, ...body} = actual;
  const errors = [];
  for (const field of Object.keys(expected.generated)) {
    if (generated[field] !== expected.generated[field]) errors.push(`${field} is missing or stale`);
  }
  const bodyDigest = hash(body);
  if (bodyDigest !== generated.runtime_sha256) errors.push('runtime body integrity does not match runtime_sha256');
  if (bodyDigest !== expected.generated.runtime_sha256) errors.push('runtime body differs from the active compiled configuration');
  const generation = Object.fromEntries(Object.keys(expected.generated).filter(key => key !== 'generation_id').map(key => [key,generated[key]]));
  if (generated.generation_id !== hash(generation).slice(0,24)) errors.push('generation_id does not match its metadata');
  return errors.length ? {ok:false,detail:`${errors.join('; ')}; run spacewright config-compile`}
    : {ok:true,detail:'compiled runtime body, source, versions, context and generation are current'};
}

export async function stableRead(configPath, machinePath, { ownedWrite = false,allowMissingConfig=false } = {}) {
  const read = async () => {
    let source;
    try{source=await readFile(configPath,'utf8');}catch(error){if(error.code!=='ENOENT' || !allowMissingConfig)throw error;source='{}';}
    let machine = '{}';
    if (machinePath) try { machine = await readFile(machinePath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { source, machine };
  };
  const checkGuard = () => assertConfigurationReadable(dirname(configPath), { ownedWrite });
  await checkGuard();
  const before = await read();
  const after = await read();
  await checkGuard();
  if (before.source !== after.source || before.machine !== after.machine) throw new Error('configuration generation changed while loading');
  return { config: JSON.parse(before.source), machine: JSON.parse(before.machine), source: before.source };
}

async function optionalRead(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

export async function assertConfigurationReadable(configRoot, { ownedWrite = false } = {}) {
  const guard = join(configRoot, '.configuration-write');
  try { await lstat(guard); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (ownedWrite && Number(await optionalRead(join(guard, 'owner'))) === process.pid) return;
  if (await optionalRead(join(guard, 'package-transition'))) {
    throw new Error('configuration save is incomplete or in progress; finish with scripts/install.fish --recover');
  }
  throw new Error('configuration save is incomplete or in progress; refusing mixed generation');
}

export async function syncDirectory(path) {
  const directory = await open(path, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

export async function atomicText(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle=await open(temp,'wx',0o600);try{await handle.writeFile(value);await handle.sync();}finally{await handle.close();}
    await rename(temp,path);
    await syncDirectory(dirname(path));
  }
  finally { await rm(temp, { force: true }); }
}
const exec = promisify(execFile);
export const packageConfigurationGuard = prefix => join(prefix, '.spacewright-configuration-guard');

async function assertInactiveWriter(directory, guardStat) {
  const pid = Number(await optionalRead(join(directory, 'owner')));
  if (pid > 1) {
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { alive = error.code !== 'ESRCH'; }
    if (alive) throw new Error('configuration writer is still active; refusing repair');
  } else if (Date.now() - guardStat.mtimeMs < 30000) {
    throw new Error('configuration writer may be starting; retry repair later');
  }
}

async function refuseConfigurationWriter(guard) {
  if (await optionalRead(join(guard, 'package-transition'))) {
    throw new Error('a package transition owns the configuration guard; finish with scripts/install.fish --recover');
  }
  throw new Error('configuration write is active or incomplete; repair the saved generation before retrying');
}

// Keep the original guard visible throughout repair. flock belongs to the
// inherited open file description and is released on close or process exit.
async function takeOverGuard(guard) {
  const entry = await lstat(guard);
  if (!entry.isDirectory() || await optionalRead(join(guard, 'package-transition'))) {
    throw new Error('refusing to repair a non-ordinary guard; use scripts/install.fish --recover for a package transition');
  }
  const handle = await open(guard, 'r');
  try {
    const lock = spawnSync('/usr/bin/perl', ['-MFcntl=:flock', '-e',
      'open(my $dir, "<&=3") or die $!; flock($dir, LOCK_EX|LOCK_NB) or die $!;'],
    { stdio: ['ignore', 'ignore', 'pipe', handle.fd], timeout: 5000 });
    if (lock.status !== 0) throw new Error('could not acquire exclusive configuration repair lock');
    const current = await lstat(guard);
    const held = await handle.stat();
    if (current.dev !== held.dev || current.ino !== held.ino || entry.ino !== held.ino || !current.isDirectory()) {
      throw new Error('configuration guard changed during repair');
    }
    await assertInactiveWriter(guard, current);
    await atomicText(join(guard, 'owner'), String(process.pid));
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// The ordinary configuration guard is retained on incomplete saves. Package
// operations use the same guard path, so readers and writers in older builds
// still recognize it.
export async function withConfigurationWrite(configRoot, operation, { repair = false, trackWrites = false } = {}) {
  const guard = join(configRoot, '.configuration-write');
  await mkdir(configRoot, { recursive: true, mode: 0o700 });
  let inherited;
  try {
    await mkdir(guard, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!repair) return refuseConfigurationWriter(guard);
    inherited = await takeOverGuard(guard);
  }
  if (!inherited) await writeFile(join(guard, 'owner'), String(process.pid), { mode: 0o600 });
  let completed = false;
  // Uninstrumented callers remain conservative. Opted-in callers must mark the
  // first persistent action (including backups) before attempting it.
  let started = Boolean(inherited) || !trackWrites;
  const transaction = { beginWrite: () => { started = true; } };
  try { const result = await operation(transaction); completed = true; return result; }
  finally {
    try { if (completed || !started) await rm(guard, { recursive: true, force: true }); }
    finally { await inherited?.close(); }
  }
}

// Caller must hold the installer prefix lock. Publish the package guard with
// ownership already populated, using an exclusive symlink at the shared lock
// path so an ordinary writer's mkdir cannot race with its creation.
export async function withPackageConfigurationWrite(configRoot, prefix, operation, { stateRoot, recover = false } = {}) {
  const guard = join(configRoot, '.configuration-write');
  const directory = packageConfigurationGuard(prefix);
  const present = path => lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const [existing, packageGuard] = await Promise.all([present(guard), present(directory)]);
  let ownsDirectory = false;
  let published = false;
  let writing = false;
  let immutable = false;
  let completed = false;
  const setImmutable = async flag => {
    // Old releases try to rename stale guards. Protect only this symlink;
    // recovery can still update the owner in its private target directory.
    if (await readlink(guard) !== directory) throw new Error('package configuration guard changed during the transition');
    await exec('/usr/bin/chflags', ['-h', flag ? 'uchg' : 'nouchg', guard], { timeout: 5000 });
    immutable = flag;
  };
  try {
    if (existing) {
      if (!recover) await refuseConfigurationWriter(guard);
      if (!existing.isSymbolicLink() || await readlink(guard) !== directory) {
        throw new Error('configuration guard belongs to a separate save; finish that save before recovering the package');
      }
    }
    if (packageGuard) {
      if (!recover || !packageGuard.isDirectory()
        || await optionalRead(join(directory, 'package-transition')) !== prefix
        || await optionalRead(join(directory, 'config-root')) !== configRoot
        || await optionalRead(join(directory, 'state-root')) !== stateRoot) {
        throw new Error('package configuration guard is unrecognized or belongs to different paths');
      }
      await assertInactiveWriter(directory, packageGuard);
      await atomicText(join(directory, 'owner'), String(process.pid));
      ownsDirectory = true;
      // A previous installer may already have protected the published link.
      published = writing = immutable = Boolean(existing);
    } else {
      if (existing) throw new Error('package configuration guard metadata is missing');
      const staging = await mkdtemp(`${directory}.staging-`);
      try {
        await atomicText(join(staging, 'owner'), String(process.pid));
        await atomicText(join(staging, 'package-transition'), prefix);
        await atomicText(join(staging, 'config-root'), configRoot);
        await atomicText(join(staging, 'state-root'), stateRoot);
        await rename(staging, directory);
        ownsDirectory = true;
        await syncDirectory(prefix);
      } finally { await rm(staging, { recursive: true, force: true }); }
    }
    if (!published) {
      await symlink(directory, guard).catch(error => {
        if (error.code !== 'EEXIST') throw error;
        return refuseConfigurationWriter(guard);
      });
      published = true;
      await syncDirectory(configRoot);
    }

    const result = await operation({
      beginWrite: async () => {
        await setImmutable(true);
        await syncDirectory(configRoot);
        writing = true;
      },
    });
    completed = true;
    return result;
  } finally {
    if (ownsDirectory && (completed || !writing)) {
      if (published) {
        if (immutable) await setImmutable(false);
        if (await readlink(guard) !== directory) throw new Error('package configuration guard changed during the transition');
        await unlink(guard);
        await syncDirectory(configRoot);
      }
      const retired = `${directory}.released-${randomBytes(6).toString('hex')}`;
      await rename(directory, retired);
      await syncDirectory(prefix);
      await rm(retired, { recursive: true, force: true });
    }
  }
}
