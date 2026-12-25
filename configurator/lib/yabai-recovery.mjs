import { sameWindowIdentity } from './recovery.mjs';
import { executionCensus } from './window-policy.mjs';
import { MISSION_CONTROL_ACTIVE } from './discovery.mjs';

const settingNames = ['top_padding', 'bottom_padding', 'left_padding', 'right_padding', 'window_gap'];
const sorted = values => [...values].sort();
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function complete(snapshot) {
  if (snapshot.completeness !== 'complete') throw new Error('yabai recovery requires complete discovery');
  if (!snapshot.displays.length || !snapshot.spaces.length) throw new Error('yabai recovery requires displays and Spaces');
  const age = Date.now() - new Date(snapshot.capturedAt).getTime();
  if (!Number.isFinite(age) || age < 0 || age > 15000) throw new Error('yabai recovery discovery expired');
  for (const collection of [snapshot.displays, snapshot.spaces]) {
    if (collection.some(item => !item.uuid) || new Set(collection.map(item => item.uuid)).size !== collection.length
      || new Set(collection.map(item => item.index)).size !== collection.length) throw new Error('yabai recovery identities are ambiguous');
  }
  return snapshot;
}

export function recoveryPreview(snapshot) {
  complete(snapshot);
  // Restarting a bsp/stack service loses its tree. Do not pretend labels alone
  // can restore that desktop. SpaceWright's supported recovery is float-only.
  if (snapshot.spaces.some(s => s.layout !== 'float') || snapshot.windows.some(w => w.nativeFullscreen)) {
    throw new Error('safe yabai recovery requires float Spaces without native fullscreen windows; layout was not attempted');
  }
  const labels = snapshot.spaces.map(s => s.label).filter(Boolean);
  if (new Set(labels).size !== labels.length) throw new Error('yabai recovery refuses duplicate Space labels');
  return { dryRun: true, mutates: false, action: 'restart_yabai', maxAttempts: 1,
    spaces: snapshot.spaces.map(s => ({ uuid: s.uuid, label: s.label,
      displayUuid: snapshot.displays.find(d => d.index === s.display)?.uuid })),
    preserves: ['space_labels', 'space_padding', 'window_gap', 'external_bar', 'focused_space'],
    sideEffects: ['restart_yabai', 'reload_yabairc', 'rediscover_and_replan'] };
}

export function createLabelCheckpoint(snapshot, configDigest) {
  recoveryPreview(snapshot);
  const displays = snapshot.displays.map(({ uuid, frame, ignored }) => ({ uuid, frame, ignored: Boolean(ignored) }));
  const spaces = snapshot.spaces.map(({ uuid, label, display }) => ({ uuid, label, displayIndex: display,
    displayUuid: snapshot.displays.find(item => item.index === display)?.uuid }));
  if (spaces.some(space => !space.displayUuid)) throw new Error('Space display ownership is incomplete');
  if (!spaces.some(space => space.label && displays.some(display => display.uuid === space.displayUuid && !display.ignored))) {
    throw new Error('no managed Space labels to checkpoint');
  }
  const desktop = snapshot.desktop;
  const nativeLayout = desktop?.status === 'ready' && desktop.displayLayout?.length === displays.length
    && equal(sorted(desktop.displayUuids || []), sorted(displays.map(display => display.uuid.toUpperCase())))
    ? desktop.displayLayout : null;
  return { schemaVersion: 1, kind: 'cold_labels', status: 'saved', configDigest,
    capturedAt: snapshot.capturedAt, displays, spaces,
    ...(nativeLayout && { nativeLayout, builtInDisplayUuids: snapshot.displays.filter(display => display.builtIn).map(display => display.uuid) }) };
}

export function labelRecoveryPreview(checkpoint, configDigest) {
  if (checkpoint?.kind !== 'cold_labels' || checkpoint.schemaVersion !== 1
    || !Number.isFinite(Date.parse(checkpoint.capturedAt))
    || !['saved', 'restart_attempted', 'restoring', 'completed'].includes(checkpoint.status)
    || !checkpoint.configDigest || checkpoint.configDigest !== configDigest) {
    throw new Error('no compatible verified Space label checkpoint; save one while yabai is responsive');
  }
  const { displays, spaces } = checkpoint;
  const uniqueUuids = items => Array.isArray(items) && items.length
    && items.every(item => typeof item?.uuid === 'string' && item.uuid)
    && new Set(items.map(item => item.uuid)).size === items.length;
  if (!uniqueUuids(displays) || !uniqueUuids(spaces)
    || displays.some(display => typeof display.ignored !== 'boolean'
      || !['x', 'y', 'w', 'h'].every(key => Number.isFinite(display.frame?.[key])))
    || spaces.some(space => typeof space.label !== 'string' || !displays.some(display => display.uuid === space.displayUuid))) {
    throw new Error('invalid verified Space label checkpoint');
  }
  const labels = spaces.filter(space => space.label);
  if (new Set(labels.map(space => space.label)).size !== labels.length) throw new Error('duplicate labels in Space recovery checkpoint');
  const managedLabels = labels.filter(space => !displays.find(display => display.uuid === space.displayUuid).ignored);
  if (!managedLabels.length) throw new Error('no managed Space labels to restore');
  return { dryRun: true, mutates: false, action: 'restart_unresponsive_yabai', maxAttempts: 1,
    capturedAt: checkpoint.capturedAt, spaces: managedLabels,
    sideEffects: ['restart_yabai', 'reload_yabairc', 'restore_verified_space_labels'] };
}

export function assertNativeSpaceRoster(checkpoint, desktop) {
  const observed = desktop?.spaces;
  if (!Array.isArray(observed) || !observed.length) {
    throw new Error('cannot verify the current Space roster independently of yabai');
  }
  const key = ({ uuid, displayUuid }) => `${displayUuid.toUpperCase()}:${uuid.toUpperCase()}`;
  if (observed.some(space => typeof space?.uuid !== 'string' || !space.uuid
    || typeof space.displayUuid !== 'string' || !space.displayUuid || space.type !== 0)
    || !equal(sorted(observed.map(key)), sorted(checkpoint.spaces.map(key)))) {
    throw new Error('live Space roster differs from the checkpoint or contains a fullscreen Space');
  }
}

export function assertCurrentSpaceMetadata(checkpoint, spaces) {
  const expected = new Map(checkpoint.spaces.map(space => [space.uuid, space]));
  if (spaces.length !== expected.size || new Set(spaces.map(space => space.uuid)).size !== expected.size
    || spaces.some(space => {
      const previous = expected.get(space.uuid);
      return !previous || !Number.isInteger(previous.displayIndex) || space.display !== previous.displayIndex
        || space.label !== previous.label || (space.type || space.layout) !== 'float'
        || space['is-native-fullscreen'] === true;
    })) {
    throw new Error('current yabai Space labels, layout or ownership do not match the checkpoint');
  }
}

export function assertYabaiUnresponsive(probe) {
  if (probe.code === 0) throw Object.assign(
    new Error('yabai answered the display query; use spacewright repair-yabai for guarded recovery'),
    { code: 'SPACEWRIGHT_YABAI_RESPONSIVE' }
  );
  if (!probe.timedOut) throw new Error(`cannot establish a yabai display query timeout: ${probe.stderr || probe.code}`);
}

export async function recoverUnresponsiveYabai({ checkpoint, configDigest, probe, discover, discoverSpaces,
  check, mutate, persist, consume, restart, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const preview = labelRecoveryPreview(checkpoint, configDigest);
  const order = items => [...items].sort((a, b) => a.uuid.localeCompare(b.uuid));
  const managed = new Set(preview.spaces.map(space => space.uuid));
  const continuity = snapshot => {
    complete(snapshot);
    const displays = snapshot.displays.map(({ uuid, frame, ignored }) => ({ uuid, frame, ignored: Boolean(ignored) }));
    if (!equal(order(displays), order(checkpoint.displays))) throw new Error('displays changed since the Space label checkpoint');
    const expected = new Map(checkpoint.spaces.map(space => [space.uuid, space]));
    if (snapshot.spaces.length !== expected.size || snapshot.spaces.some(space => {
      const saved = expected.get(space.uuid);
      const owner = snapshot.displays.find(display => display.index === space.display)?.uuid;
      return !saved || saved.displayUuid !== owner || space.layout !== 'float'
        || (space.label && space.label !== saved.label);
    })) throw new Error('Space identity, display ownership, layout or label changed since the checkpoint');
    if (snapshot.windows.some(window => window.nativeFullscreen)) throw new Error('native fullscreen prevents Space label recovery');
    return snapshot;
  };
  const read = async query => { await check(); const snapshot = await query(); await check(); return continuity(snapshot); };
  if (checkpoint.status === 'saved') {
    assertYabaiUnresponsive(await probe());
    await consume('serviceRecovery');
    await check();
    const armRestart = async () => {
      await persist({ ...checkpoint, status: 'restart_attempted' });
    };
    const verifyRestart = async () => {
      for (let attempt = 0; attempt < 8; attempt++) {
        await check();
        const current = await discoverSpaces();
        if (current.completeness === 'complete') { continuity(current); return true; }
        await consume('confirmation');
        await delay(150);
      }
      throw new Error('yabai did not become responsive after restart');
    };
    if (restart) await restart({ armRestart, verifyRestart, checkpoint });
    else {
      await armRestart();
      await mutate(['--restart-service'], { type: 'restart_yabai', reversible: false }, verifyRestart);
    }
  }
  await read(discover);
  await persist({ ...checkpoint, status: 'restoring' });
  for (const saved of preview.spaces) {
    const snapshot = await read(discoverSpaces);
    const space = snapshot.spaces.find(item => item.uuid === saved.uuid);
    if (space.label === saved.label) continue;
    await mutate(['-m', 'space', String(space.index), '--label', saved.label],
      { type: 'restore_space_label', spaceUuid: saved.uuid, label: saved.label, reversible: false },
      async () => (await read(discoverSpaces)).spaces.find(item => item.uuid === saved.uuid)?.label === saved.label);
  }
  const final = await read(discoverSpaces);
  const labels = final.spaces.filter(space => managed.has(space.uuid));
  if (labels.some(space => !space.label)) throw new Error('Space label restoration did not verify');
  await persist({ ...checkpoint, status: 'completed' });
  return { spaces: labels.length, capturedAt: checkpoint.capturedAt, restored: ['space_labels'] };
}

export function assertServiceRecoveryInput(expected, current) {
  complete(current);
  const displays = snapshot => snapshot.displays.map(({uuid,frame})=>({uuid,frame})).sort((a,b)=>a.uuid.localeCompare(b.uuid));
  const spaces = snapshot => snapshot.spaces.map(s=>({uuid:s.uuid,label:s.label,
    displayUuid:snapshot.displays.find(d=>d.index===s.display)?.uuid})).sort((a,b)=>a.uuid.localeCompare(b.uuid));
  if (!equal(displays(expected),displays(current)) || !equal(spaces(expected),spaces(current))) throw new Error('desktop identities changed before yabai recovery; replan required');
  const before=executionCensus(expected.windows), after=executionCensus(current.windows,before);
  if (before.length!==after.length || before.some(saved=>{
    const live=after.find(w=>w.id===saved.id);
    return !sameWindowIdentity(saved,live)
      || expected.spaces.find(s=>s.index===saved.space)?.uuid!==current.spaces.find(s=>s.index===live.space)?.uuid;
  })) throw new Error('window identities or ownership changed before yabai recovery; replan required');
}

export function assertRecoveryContinuity(checkpoint, snapshot) {
  complete(snapshot);
  if (checkpoint.schemaVersion !== 1 || !Array.isArray(checkpoint.displays) || !Array.isArray(checkpoint.spaces)
    || !Array.isArray(checkpoint.windows) || !checkpoint.settings) throw new Error('invalid yabai recovery checkpoint');
  if (!/^(off|main|all):\d+:\d+$/.test(checkpoint.externalBar)
    || checkpoint.spaces.some(s => typeof s.label !== 'string' || !s.displayUuid
      || settingNames.some(name => typeof checkpoint.settings[s.uuid]?.[name] !== 'string' || !/^\d+$/.test(checkpoint.settings[s.uuid][name])))) {
    throw new Error('invalid saved Space settings');
  }
  const displays = value => value.map(d => ({ uuid: d.uuid, frame: d.frame })).sort((a, b) => a.uuid.localeCompare(b.uuid));
  if (!equal(displays(checkpoint.displays), displays(snapshot.displays))) throw new Error('displays changed during yabai recovery; restore stopped');
  if (!equal(sorted(checkpoint.spaces.map(s => s.uuid)), sorted(snapshot.spaces.map(s => s.uuid)))) throw new Error('Space identities changed during yabai recovery; restore stopped');
  for (const saved of checkpoint.spaces) {
    const current = snapshot.spaces.find(s => s.uuid === saved.uuid);
    if (snapshot.displays.find(d => d.index === current.display)?.uuid !== saved.displayUuid
      || current.layout !== 'float' || current.label && current.label !== saved.label) throw new Error('Space ownership or label changed during yabai recovery; restore stopped');
  }
  const windows = executionCensus(snapshot.windows, checkpoint.windows);
  // Restarting yabai can discover additional app windows. Restoring Space
  // metadata does not move them; the caller rediscovers and replans afterward.
  // Once restart has been attempted, a saved window may have closed. Metadata
  // restoration never moves windows, and layout requires a fresh plan. Retain
  // the original checkpoint identities so a reused ID still fails closed.
  if (checkpoint.windows.some(saved => {
    const current = windows.find(w => w.id === saved.id);
    if (!current && ['restart_attempted', 'restoring', 'completed'].includes(checkpoint.status)) return false;
    return !sameWindowIdentity(saved, current) || snapshot.spaces.find(s => s.index === current.space)?.uuid !== saved.spaceUuid;
  })) throw new Error('window identities or ownership changed during yabai recovery; layout was not attempted');
  if (snapshot.windows.some(w => w.nativeFullscreen)) throw new Error('native fullscreen appeared during yabai recovery');
  return snapshot;
}

// All commands, writes and waits are supplied by the lease-owning caller. This
// module never bypasses cancellation, total deadlines or the operation journal.
export async function recoverYabai({ waitForOverviewExit, ...operations }) {
  if (!waitForOverviewExit || operations.resume) return restoreYabai(operations);
  let checkpoint;
  try {
    return await restoreYabai({ ...operations, persist: async value => {
      await operations.persist(value);
      checkpoint = structuredClone(value);
    } });
  } catch (error) {
    if (error.code !== MISSION_CONTROL_ACTIVE || !['restart_attempted', 'restoring'].includes(checkpoint?.status)) throw error;
    // Only this lease's durable checkpoint can be retried. Starting over
    // from discovery rechecks identities before using any Space index.
    await waitForOverviewExit();
    return restoreYabai({ ...operations, resume: checkpoint });
  }
}

async function restoreYabai({ discover, query, mutate, persist, check, consume, resume, expectedSnapshot,
  shouldRestart = () => true, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  let checkpoint = resume;
  const checkedDiscovery = async () => { await check(); const value = await discover(); await check(); return value; };
  const continuity = snapshot => {
    assertRecoveryContinuity(checkpoint, snapshot);
    for (const saved of checkpoint.windows) {
      if (snapshot.windows.some(window => window.id === saved.id)) continue;
      checkpoint.disappearedWindows ||= [];
      if (!checkpoint.disappearedWindows.some(window => window.id === saved.id)) {
        checkpoint.disappearedWindows.push({ id: saved.id, app: saved.app, observedAt: snapshot.capturedAt });
      }
    }
    return snapshot;
  };
  if (!checkpoint) {
    const before = await checkedDiscovery();
    if (!shouldRestart(before)) return null;
    recoveryPreview(before);
    if (expectedSnapshot) assertServiceRecoveryInput(expectedSnapshot,before);
    const settings = {};
    for (const space of before.spaces) {
      settings[space.uuid] = {};
      for (const name of settingNames) {
        await check();
        const value = (await query(['-m', 'config', '--space', String(space.index), name])).trim();
        if (!/^\d+$/.test(value)) throw new Error(`cannot preserve ${name}; yabai recovery was not started`);
        settings[space.uuid][name] = value;
      }
    }
    const externalBar = (await query(['-m', 'config', 'external_bar'])).trim();
    if (!/^(off|main|all):\d+:\d+$/.test(externalBar)) throw new Error('cannot preserve external_bar; yabai recovery was not started');
    checkpoint = { schemaVersion: 1, status: 'saved', createdAt: new Date().toISOString(),
      displays: before.displays.map(({uuid, frame}) => ({uuid, frame})),
      spaces: before.spaces.map(s => ({ uuid: s.uuid, index: s.index, label: s.label,
        displayUuid: before.displays.find(d => d.index === s.display)?.uuid })),
      windows: executionCensus(before.windows).map(w => ({ id: w.id, pid: w.pid, app: w.app, bundleId: w.bundleId,
        processFingerprint: w.processFingerprint, spaceUuid: before.spaces.find(s => s.index === w.space)?.uuid })),
      focusedSpaceUuid: before.spaces.find(s => s.focused)?.uuid, settings, externalBar };
    // Persist before consuming the restart budget or touching the service.
    await persist(checkpoint);
    const fresh = await checkedDiscovery();
    if (!shouldRestart(fresh)) return null;
    if (expectedSnapshot) assertServiceRecoveryInput(expectedSnapshot,fresh);
    continuity(fresh);
    if (checkpoint.spaces.some(s => {
      const current = fresh.spaces.find(c => c.uuid === s.uuid);
      return current.label !== s.label || current.index !== s.index;
    })) throw new Error('Space labels or indexes changed before yabai recovery');
    await consume('serviceRecovery');
    await check();
    checkpoint.status = 'restart_attempted'; await persist(checkpoint);
    await mutate(['--restart-service'], { type: 'restart_yabai', reversible: false }, async () => {
      for (let attempt = 0; attempt < 40; attempt++) {
        const snapshot = await checkedDiscovery();
        if (snapshot.completeness === 'complete') { continuity(snapshot); return true; }
        await consume('confirmation'); await delay(100);
      }
      throw new Error('yabai did not become available after restart; resume the saved recovery checkpoint');
    });
  }
  if (!['saved', 'restart_attempted', 'restoring', 'completed'].includes(checkpoint.status)) throw new Error('invalid yabai recovery checkpoint status');
  continuity(await checkedDiscovery());
  checkpoint.status = 'restoring'; await persist(checkpoint);
  for (const saved of checkpoint.spaces) {
    let snapshot = continuity(await checkedDiscovery());
    let space = snapshot.spaces.find(s => s.uuid === saved.uuid);
    if (space.label !== saved.label) {
      await mutate(['-m', 'space', String(space.index), '--label', saved.label],
        {type:'restore_space_label', spaceUuid:saved.uuid, label:saved.label, reversible:false},
        async () => (await checkedDiscovery()).spaces.find(s => s.uuid === saved.uuid)?.label === saved.label);
    }
    for (const name of settingNames) {
      const value = checkpoint.settings[saved.uuid]?.[name];
      if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('invalid saved Space settings');
      let args = ['-m', 'config', '--space', String(space.index), name];
      if ((await query(args)).trim() === value) continue;
      snapshot = continuity(await checkedDiscovery());
      space = snapshot.spaces.find(s => s.uuid === saved.uuid);
      args = ['-m', 'config', '--space', String(space.index), name];
      await mutate([...args, value], {type:'restore_space_setting', spaceUuid:saved.uuid, name, value, reversible:false},
        async () => {
          const fresh = continuity(await checkedDiscovery());
          return (await query(['-m','config','--space',String(fresh.spaces.find(s=>s.uuid===saved.uuid).index),name])).trim() === value;
        });
    }
  }
  if (!/^(off|main|all):\d+:\d+$/.test(checkpoint.externalBar)) throw new Error('invalid saved external_bar setting');
  if ((await query(['-m','config','external_bar'])).trim() !== checkpoint.externalBar) {
    await check();
    await mutate(['-m','config','external_bar',checkpoint.externalBar], {type:'restore_external_bar',reversible:false},
      async () => (await query(['-m','config','external_bar'])).trim() === checkpoint.externalBar);
  }
  const final = continuity(await checkedDiscovery());
  const focused = final.spaces.find(s => s.uuid === checkpoint.focusedSpaceUuid);
  if (focused && !focused.focused) {
    await mutate(['-m','space','--focus',String(focused.index)], {type:'restore_focus',spaceUuid:focused.uuid,reversible:false},
      async () => (await checkedDiscovery()).spaces.some(s=>s.uuid===focused.uuid && s.focused));
  }
  const after = continuity(await checkedDiscovery());
  if (checkpoint.spaces.some(s => after.spaces.find(c => c.uuid === s.uuid)?.label !== s.label)) throw new Error('Space labels were not restored');
  for (const saved of checkpoint.spaces) {
    const space = after.spaces.find(s => s.uuid === saved.uuid);
    for (const name of settingNames) {
      if ((await query(['-m','config','--space',String(space.index),name])).trim() !== checkpoint.settings[saved.uuid][name]) throw new Error('Space settings were not restored');
    }
  }
  if ((await query(['-m','config','external_bar'])).trim() !== checkpoint.externalBar) throw new Error('external bar setting was not restored');
  const verified = continuity(await checkedDiscovery());
  if (after.spaces.some(s => verified.spaces.find(v=>v.uuid===s.uuid)?.index !== s.index)
    || checkpoint.spaces.some(s => verified.spaces.find(v=>v.uuid===s.uuid)?.label !== s.label)) throw new Error('Space indexes or labels changed during recovery verification');
  checkpoint.status = 'completed'; checkpoint.finishedAt = new Date().toISOString(); await persist(checkpoint);
  return checkpoint;
}
