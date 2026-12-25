import { processIdentities } from './execution-coordinator.mjs';
import { normalizeSnapshot } from './state-engine.mjs';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const packageRoot=fileURLToPath(new URL('../..',import.meta.url));
const execFileAsync=promisify(execFile);
export const YABAI_QUERY_TIMEOUT_EXIT = 80;
export const MISSION_CONTROL_EXIT = 82;
export const MISSION_CONTROL_ACTIVE = 'SPACEWRIGHT_MISSION_CONTROL_ACTIVE';

export function discoveryFailure(snapshot) {
  return Object.assign(new Error(snapshot.message || 'incomplete discovery; no mutation permitted'), {
    code: snapshot.queryTimeouts?.length ? 'SPACEWRIGHT_YABAI_QUERY_TIMEOUT' : 'SPACEWRIGHT_DISCOVERY_INCOMPLETE'
  });
}
function queryError(message, code) {
  return Object.assign(new Error(message), { code: code === 124 ? 'SPACEWRIGHT_TIMEOUT' : 'SPACEWRIGHT_QUERY_FAILED' });
}

async function runReadOnly(executable,args,{deadline=Date.now()+5000,signal}={}) {
  if(signal?.aborted)throw signal.reason || new Error('cancelled');
  const timeout=deadline-Date.now();
  if(timeout<=0)throw Object.assign(new Error('discovery deadline exceeded'),{code:'SPACEWRIGHT_TIMEOUT'});
  try {
    const {stdout,stderr}=await execFileAsync(executable,args,{timeout,killSignal:'SIGKILL',signal,maxBuffer:10*1024*1024});
    return {code:0,stdout,stderr};
  } catch(error) {
    if(signal?.aborted)throw signal.reason || error;
    return {code:error.killed?124:error.code || 1,stdout:error.stdout || '',stderr:error.stderr || error.message};
  }
}
function runScreenHelper(args, options, run = runReadOnly) {
  const binary = join(packageRoot, 'bin', 'spacewright-screen-geometry');
  return existsSync(binary) ? run(binary, args, options)
    : run('/usr/bin/swift', [join(packageRoot, 'helpers', 'spacewright-screen-geometry.swift'), ...args], options);
}

export async function readDesktopStatus({ deadline = Date.now() + 5000, signal, includeSpaces = false } = {}) {
  const args = includeSpaces ? ['--desktop-state', '--space-roster'] : ['--desktop-state'];
  const result = await runScreenHelper(args, { deadline, signal });
  if (result.code) return { status: 'desktop_state_unknown' };
  try { return JSON.parse(result.stdout); }
  catch { return { status: 'desktop_state_unknown' }; }
}

export function desktopStateError(desktop, expectedLayout) {
  let status = desktop?.status || 'desktop_state_unknown';
  if (status === 'ready' && (!Array.isArray(desktop.displayLayout) || !desktop.displayLayout.length)) {
    status = 'desktop_state_unknown';
  }
  if (status === 'ready' && expectedLayout && JSON.stringify(desktop.displayLayout) !== JSON.stringify(expectedLayout)) {
    status = 'display_changed';
  }
  if (status === 'ready') return null;
  const messages = {
    mission_control_active: 'Mission Control is active; exit the window overview and try again',
    session_locked: 'the desktop session is locked; unlock it and try again',
    session_unavailable: 'the desktop session is unavailable; return to the active login session',
    display_settling: 'the display configuration is settling; wait for the displays to stabilize',
    display_unavailable: 'the display configuration is unavailable',
    display_changed: 'the display configuration changed; replan required'
  };
  return Object.assign(new Error(messages[status] || 'desktop readiness could not be confirmed'), {
    code: `SPACEWRIGHT_${status.toUpperCase()}`
  });
}

export async function waitForDesktopReady(read, { delay, samples = 5, expectedLayout } = {}) {
  let last, previous;
  for (let sample = 0; sample < samples; sample++) {
    const status = await read();
    last = desktopStateError(status, expectedLayout);
    if (last?.code === 'SPACEWRIGHT_DISPLAY_CHANGED') throw last;
    if (!last && previous && JSON.stringify(status.displayLayout) === JSON.stringify(previous)) return status;
    previous = last ? null : status.displayLayout;
    if (sample + 1 < samples) await delay(150);
  }
  throw last || desktopStateError({ status: 'display_settling' });
}

// Some yabai releases omit is-built-in even on laptops. Only use positive
// native evidence for the same UUID and keep explicit provider values.
const needsPanelKind = d => d.id && d.builtIn == null && d['is-built-in'] == null;
function withNativePanels(displays, desktop) {
  if (desktop?.status !== 'ready' || !Array.isArray(desktop.builtInUuids)) return displays;
  const builtIn = new Set(desktop.builtInUuids.map(uuid => uuid.toUpperCase()));
  return displays.map(d => needsPanelKind(d) && builtIn.has(d.uuid.toUpperCase())
    ? { ...d, 'is-built-in': true } : d);
}

export async function discoverGridGeometry(displays,spaces,{executable='yabai',deadline=Date.now()+5000,signal,run=runReadOnly,onWindowFrames=()=>{},onDesktop=()=>{},gridScope=null}={}) {
  // Fixture/query providers may already supply geometry or omit native display
  // IDs. Native yabai always supplies IDs; its usable frame must be discovered.
  if(!displays.some(d=>d.id && !d.gridGeometry))return displays;
  const result=await runScreenHelper([],{deadline:Math.min(deadline,Date.now()+5000),signal},run);
  if (result.code) throw queryError(`usable display geometry unavailable: ${result.stderr}`, result.code);
  const native=JSON.parse(result.stdout);
  onDesktop(native.desktop);
  displays = withNativePanels(displays, native.desktop);
  const screens=native.displays;
  if(!Array.isArray(screens))throw new Error('native display geometry is invalid');
  if(!Array.isArray(native.windows))throw new Error('native window geometry is invalid');
  onWindowFrames(native.windows);
  const needsGrid = display => display.id && !display.gridGeometry && (!gridScope || display.uuid === gridScope.displayUuid);
  if (!displays.some(needsGrid)) return displays;
  const config=async args=>{
    const r=await run(executable,['-m','config',...args],{deadline:Math.min(deadline,Date.now()+3000),signal});
    if (r.code) throw queryError(`grid configuration query failed: ${r.stderr}`, r.code);
    return r.stdout.trim();
  };
  const external=(await config(['external_bar'])).split(':');
  if(!['off','main','all'].includes(external[0]) || external.length!==3 || !external.slice(1).every(v=>Number.isFinite(Number(v))))throw new Error('invalid external bar geometry');
  const keys = ['top_padding', 'bottom_padding', 'left_padding', 'right_padding', 'window_gap'];
  const settings = async args => {
    const values = await Promise.all(keys.map(key => config([...args, key])));
    if (!values.every(value => /^\d+$/.test(value))) throw new Error('invalid grid padding/gap');
    const [top, bottom, left, right, gap] = values.map(Number);
    return { padding: { top, bottom, left, right }, gap };
  };
  const defaults = await settings([]);
  const spacesByUuid = Object.create(null);
  // Bound simultaneous config queries even when many Spaces are attached.
  const targets = spaces.filter(space => (!gridScope || space.uuid === gridScope.spaceUuid)
    && displays.some(display => display.index === space.display && display.id && !display.gridGeometry));
  for (let start = 0; start < targets.length; start += 4) {
    const batch = targets.slice(start, start + 4);
    const values = await Promise.all(batch.map(space => settings(['--space', String(space.index)])));
    for (const [index, space] of batch.entries()) {
      if (space.uuid) spacesByUuid[space.uuid] = values[index];
    }
  }
  return displays.map(display => {
    if (!needsGrid(display)) return display;
    const matches = screens.filter(screen => screen.uuid.toUpperCase() === display.uuid.toUpperCase());
    if (matches.length !== 1) throw new Error('display usable frame missing or ambiguous');
    const frame = { ...matches[0].frame };
    // The native helper reserves the system menu bar. External bar padding is additional.
    if (external[0] === 'all' || external[0] === 'main' && display.index === 1) {
      frame.y += Number(external[1]);
      frame.h -= Number(external[1]) + Number(external[2]);
    }
    return { ...display, gridGeometry: { frame, ...defaults, spaces: spacesByUuid } };
  });
}
export function applyNativeWindowFrames(windows,frames) {
  if(frames===null)return {windows,missing:[]}; // fixture provider without native IDs
  const missing=[];
  const order = new Map(frames.filter(row => row.onScreen).map((row, i) => [row, i]));
  const resolved=windows.map(window=>{
    const candidates=frames.filter(f=>Number(f.id)===Number(window.id));
    const native=candidates.length===1 && Number(candidates[0].pid)===Number(window.pid)?candidates[0]:null;
    const valid=native && ['x','y','w','h'].every(k=>Number.isFinite(native.frame?.[k])) && native.frame.w>=0 && native.frame.h>=0;
    if(valid)return {...window,frame:native.frame,frameVerified:true,
      ...(native.nativeBundleId && {nativeBundleId:native.nativeBundleId}),
      ...(order.has(native) && {frontRank:order.get(native)}),
      ...(native.orderedOut === true && window.role === 'AXWindow' && !window['is-hidden']
        && !window['is-minimized'] && !window['is-native-fullscreen'] && { orderedOut: true }),
      ...(window.frame?.w === 0 && window.frame?.h === 0 && native.frame.w > 0 && native.frame.h > 0 && { axFrameUnavailable:true }) };
    // Noninteractive root/helper surfaces can be absent from WindowServer.
    // Movable windows used for layout cannot silently use cached AX bounds.
    if(window['can-move'] && !window['is-minimized'] && !window['is-native-fullscreen'])missing.push(`window_geometry:${window.id}`);
    return {...window,frameVerified:false};
  });
  return {windows:resolved,missing};
}
function discoveryQueries(executable, deadline, signal, readDesktop = readDesktopStatus) {
  const queryValue = async (...args) => {
    const result = await runReadOnly(executable, ['-m', 'query', ...args], { deadline: Math.min(deadline, Date.now() + 5000), signal });
    if (result.code) {
      const timeout = result.code === 124;
      throw Object.assign(new Error(timeout
        ? `yabai query ${args.join(' ')} timed out`
        : result.stderr || `yabai query ${args.join(' ')} failed (${result.code})`),
      { code: timeout ? 'SPACEWRIGHT_TIMEOUT' : 'SPACEWRIGHT_QUERY_FAILED' });
    }
    return JSON.parse(result.stdout);
  };
  const query = async (...args) => {
    const value = await queryValue(...args);
    if (!Array.isArray(value)) throw new Error(`invalid query ${args.join(' ')}`);
    return value;
  };
  const queryCollection = async (plural, singular, limit) => {
    let collectionError;
    try { return await query(`--${plural}`); }
    catch (error) {
      if (signal?.aborted || Date.now() >= deadline) throw error;
      collectionError = error;
    }
    try { return await queryIndexedCollection(plural, singular, limit); }
    catch (error) {
      if (signal?.aborted) throw signal.reason || error;
      throw Object.assign(new Error(`bulk ${plural} query: ${collectionError.message}; indexed fallback: ${error.message}`),
        { code: error.code || collectionError.code });
    }
  };
  const queryIndexedCollection = async (plural, singular, limit) => {
    // Establish the endpoint independently. A failed indexed query must never
    // mean end-of-list: timeouts and malformed replies are incomplete discovery.
    let last;
    try {
      last = await queryValue(`--${plural}`, `--${singular}`, 'last');
      if (!last || Array.isArray(last) || !Number.isInteger(last.index) || last.index < 1
        || last.index > limit || typeof last.uuid !== 'string' || !last.uuid) throw new Error(`invalid ${plural} fallback endpoint`);
    } catch (error) {
      if (plural !== 'displays' || signal?.aborted || Date.now() >= deadline || error.code === 'SPACEWRIGHT_TIMEOUT') throw error;
      try { return await queryDisplaysFromNativeCensus(limit); }
      catch (nativeError) {
        if (signal?.aborted) throw signal.reason || nativeError;
        throw Object.assign(new Error(`${error.message.trim()}; macOS display census: ${nativeError.message}`),
          { code: nativeError.code || error.code });
      }
    }
    const values = await queryIndexedEntries(plural, singular, last.index);
    const confirmed=await queryValue(`--${plural}`,`--${singular}`,'last');
    if(confirmed?.index!==last.index || confirmed?.uuid!==last.uuid || values.at(-1).uuid!==last.uuid)throw new Error(`${plural} changed during indexed discovery`);
    return values;
  };
  const queryIndexedEntries = async (plural, singular, count) => {
    const values = [], uuids = new Set();
    for (let index = 1; index <= count; index++) {
      const value = await queryValue(`--${plural}`, `--${singular}`, String(index));
      if (!value || Array.isArray(value) || value.index !== index || typeof value.uuid !== 'string' || !value.uuid
        || uuids.has(value.uuid)) throw new Error(`invalid ${singular} ${index}`);
      uuids.add(value.uuid);
      values.push(value);
    }
    return values;
  };
  const queryDisplaysFromNativeCensus = async limit => {
    const census = async expectedLayout => {
      const state = await readDesktop({ deadline, signal });
      const issue = desktopStateError(state, expectedLayout);
      if (issue) throw issue;
      const uuids = state.displayUuids;
      if (!Array.isArray(uuids) || !uuids.length || uuids.length > limit || uuids.length !== state.displayLayout.length
        || uuids.some(uuid => typeof uuid !== 'string' || !uuid)) throw new Error('invalid macOS display inventory');
      const normalized = uuids.map(uuid => uuid.toUpperCase()).sort();
      if (new Set(normalized).size !== normalized.length) throw new Error('duplicate macOS display UUIDs');
      return { uuids: normalized, layout: state.displayLayout };
    };
    const before = await census();
    const displays = await queryIndexedEntries('displays', 'display', before.uuids.length);
    const ids = displays.map(display => display.uuid.toUpperCase()).sort();
    if (JSON.stringify(ids) !== JSON.stringify(before.uuids)) throw new Error('indexed display UUIDs disagree with macOS');
    if (displays.some(({ frame }) => !['x', 'y', 'w', 'h'].every(key => Number.isFinite(frame?.[key]))
      || frame.w <= 0 || frame.h <= 0)) throw new Error('invalid indexed display frame');
    const after = await census(before.layout);
    if (JSON.stringify(after.uuids) !== JSON.stringify(before.uuids)) throw new Error('macOS display inventory changed during indexed discovery');
    return displays;
  };
  return { query, queryCollection };
}

function identities(displays, spaces) {
  return JSON.stringify([
    displays.map(d => [d.index, d.uuid, d.frame?.x, d.frame?.y, d.frame?.w, d.frame?.h, d.spaces?.slice().sort()]).sort(),
    spaces.map(s => [s.index, s.uuid, s.display, s.label || '', s.type || s.layout]).sort()
  ]);
}

export function desktopRelations(displays, spaces, windows = []) {
  const displayByIndex = new Map(displays.map(d => [d.index, d]));
  const spaceByIndex = new Map(spaces.map(s => [s.index, s]));
  const failures = [];
  if (displayByIndex.size !== displays.length || new Set(displays.map(d => d.uuid)).size !== displays.length
    || spaceByIndex.size !== spaces.length || new Set(spaces.map(s => s.uuid)).size !== spaces.length) failures.push('duplicate_desktop_identity');
  if (spaces.some(s => !displayByIndex.has(s.display))) failures.push('space_display_mismatch');
  if (displays.some(d => Array.isArray(d.spaces) && (new Set(d.spaces).size !== d.spaces.length
    || d.spaces.some(index => spaceByIndex.get(index)?.display !== d.index)
    || spaces.some(s => s.display === d.index && !d.spaces.includes(s.index))))) failures.push('display_space_mismatch');
  const ordinary = windows.filter(w => !w['is-sticky'] && (w.space || w['can-move'] || w.title || w.role));
  if (ordinary.some(w => !spaceByIndex.has(w.space) || w.display != null
    && (!displayByIndex.has(w.display) || w.display !== spaceByIndex.get(w.space).display))) failures.push('window_space_display_mismatch');
  if (new Set(windows.map(w => w.id)).size !== windows.length) failures.push('duplicate_window_identity');
  return failures;
}

function protectUnconfirmedOccupancy(spaces, windows, nativeDesktop) {
  const windowsById = new Map(windows.map(window => [window.id, window]));
  return spaces.map(space => {
    const roster = Array.isArray(space.windows) ? space.windows : null;
    const uncertain = nativeDesktop && (typeof space['is-visible'] !== 'boolean' || !roster)
      || roster?.some(id => {
        const window = windowsById.get(id);
        return !window || !window['is-sticky'] && window.space !== space.index;
      });
    return uncertain ? { ...space, occupancyUnknown: true } : space;
  });
}

export async function discoverDisplays({ deadline = Date.now() + 10000, signal, executable = 'yabai', readDesktop = readDesktopStatus } = {}) {
  const { queryCollection } = discoveryQueries(executable, deadline, signal, readDesktop);
  try {
    let displays = await queryCollection('displays', 'display', 16);
    if (displays.some(needsPanelKind)) displays = withNativePanels(displays, await readDesktop({ deadline, signal }));
    return { displays, completeness: 'complete', unavailable: false };
  } catch (error) {
    if (signal?.aborted) throw signal.reason || error;
    return { displays: [], completeness: 'unavailable', unavailable: true, message: error.message, code: error.code };
  }
}

export function discoverSpaceMetadata({ deadline = Date.now() + 2500, signal, executable = 'yabai' } = {}) {
  const { queryCollection } = discoveryQueries(executable, deadline, signal);
  return queryCollection('spaces', 'space', 64);
}

export async function discoverFocusState(machine, { deadline, signal, executable = 'yabai' }) {
  const { queryCollection } = discoveryQueries(executable, deadline, signal);
  const capturedAt = new Date().toISOString();
  try {
    const [inventory, spaces] = await Promise.all([discoverDisplays({ deadline, signal, executable }), queryCollection('spaces', 'space', 64)]);
    if (inventory.unavailable) throw Object.assign(new Error(inventory.message), { code: inventory.code });
    const { displays } = inventory;
    const missingQueries = desktopRelations(displays, spaces);
    return normalizeSnapshot({ capturedAt, displays, spaces, windows: [], missingQueries,
      completeness: missingQueries.length ? 'partial' : 'complete',
      ...(missingQueries.length && { message: `unstable desktop discovery: ${missingQueries.join(', ')}` }) }, machine);
  } catch (error) {
    if (signal?.aborted) throw signal.reason || error;
    return { completeness: 'unavailable', message: error.message,
      ...(error.code === 'SPACEWRIGHT_TIMEOUT' && { queryTimeouts: ['focus'] }) };
  }
}

// During a Space swipe WindowServer can mark several desktops on one
// display as on-screen and return the animated strip's translated bounds.
// A lone offscreen window is still eligible for ordinary recovery.
export function spaceSlideInProgress(displays, spaces, windows) {
  const standard = windows.filter(w => Number.isInteger(w.frontRank) && w.subrole === 'AXStandardWindow'
    && !w['is-sticky'] && !w['is-minimized'] && !w['is-hidden']);
  return displays.some(display => {
    const group = standard.filter(w => w.display === display.index);
    if (new Set(group.map(w => w.space)).size < 2) return false;
    const bounds = display.frame;
    return group.some(w => spaces.some(s => s.index === w.space && s['is-visible'] === false)
      && (w.frame.x + w.frame.w <= bounds.x || w.frame.x >= bounds.x + bounds.w));
  });
}

export async function discoverState(machine = {}, { deadline = Date.now() + 15000, signal, executable = 'yabai', gridScope = null } = {}) {
  for (let attempt = 0; ; attempt++) {
    const snapshot = await discoverStateOnce(machine, { deadline, signal, executable, gridScope });
    if (attempt >= 2 || deadline - Date.now() < 500 || snapshot.missingQueries?.length !== 1
        || snapshot.missingQueries[0] !== 'space_slide_in_progress') return snapshot;
    await delay(180, undefined, { signal });
  }
}

async function discoverStateOnce(machine, { deadline, signal, executable, gridScope }) {
  const capturedAt = new Date().toISOString();
  const { query, queryCollection } = discoveryQueries(executable, deadline, signal);
  // Keep the authoritative collections independently settled. Displays and
  // Spaces have a bounded single-object fallback because some yabai builds can
  // return a truncated collection while indexed queries remain healthy.
  const results=await Promise.allSettled([
    queryCollection('displays','display',16),
    queryCollection('spaces','space',64),
    query('--windows')
  ]);
  const queryTimeouts = ['displays', 'spaces', 'windows'].filter((_, index) =>
    results[index].status === 'rejected' && results[index].reason.code === 'SPACEWRIGHT_TIMEOUT');
  let displays = results[0].status === 'fulfilled' ? results[0].value : [];
  let spaces = results[1].status === 'fulfilled' ? results[1].value : [];
  let windows = results[2].status === 'fulfilled' ? results[2].value : [];
  const missingQueries = results.slice(0, 2).flatMap((r, i) => r.status === 'rejected' ? [i ? 'spaces' : 'displays'] : []);
  const failures = results.slice(0, 2).flatMap((result, index) => result.status === 'rejected'
    ? [`${index ? 'spaces' : 'displays'}: ${result.reason.message}`] : []);
  const nativeDesktop = displays.some(d => d.id && !d.gridGeometry);
  const initialIdentities = nativeDesktop ? identities(displays, spaces) : null;
  let nativeFrames=null, desktop;
  try { displays=await discoverGridGeometry(displays,spaces,{executable,deadline,signal,gridScope,onWindowFrames:value=>{nativeFrames=value;},onDesktop:value=>{desktop=value;}}); }
  catch (error) {
    missingQueries.push(`grid_geometry:${error.message}`);
    if (error.code === 'SPACEWRIGHT_TIMEOUT') queryTimeouts.push('grid_geometry');
  }
  if (results[2].status === 'rejected') {
    windows = [];
    if (!spaces.length) {
      missingQueries.push('windows');
      failures.push(`windows: ${results[2].reason.message}`);
    }
    else {
      const fallback = await Promise.allSettled(spaces.map((s) => query('--windows', '--space', String(s.index))));
      fallback.forEach((result, index) => {
        if (result.status === 'fulfilled') windows.push(...result.value);
        else {
          const query = `windows:space:${spaces[index].index}`;
          missingQueries.push(query);
          if (result.reason.code === 'SPACEWRIGHT_TIMEOUT' && !queryTimeouts.includes('windows')) queryTimeouts.push('windows');
          failures.push(`${query}: ${result.reason.message}`);
        }
      });
      // Sticky windows may legitimately be returned for more than one Space.
      const ordinary = windows.filter(w => !w['is-sticky']);
      if (new Set(ordinary.map(w => w.id)).size !== ordinary.length) missingQueries.push('window_membership_changed');
      windows = [...new Map(windows.map((w) => [w.id, w])).values()];
    }
  }
  if (nativeDesktop && !missingQueries.length) {
    try {
      const confirmed = await Promise.allSettled([
        queryCollection('displays','display',16), queryCollection('spaces','space',64)
      ]);
      for (const [index, result] of confirmed.entries()) {
        if (result.status === 'rejected' && result.reason.code === 'SPACEWRIGHT_TIMEOUT') {
          queryTimeouts.push(index === 0 ? 'displays' : 'spaces');
        }
      }
      const failure = confirmed.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      const [confirmedDisplays, confirmedSpaces] = confirmed.map(result => result.value);
      if (identities(confirmedDisplays, confirmedSpaces) !== initialIdentities
        || desktop?.status === 'ready' && displays.some(d => !desktop.displayUuids?.includes(d.uuid.toUpperCase()))) {
        missingQueries.push('desktop_changed_during_discovery');
      } else {
        // The final roster can include a new occupant absent from the earlier
        // window census. Retain uncertainty reported by either Space sample.
        const initialSpaces = protectUnconfirmedOccupancy(spaces, windows, nativeDesktop);
        const uncertain = new Set(initialSpaces.filter(space => space.occupancyUnknown).map(space => space.uuid));
        spaces = confirmedSpaces.map(space => uncertain.has(space.uuid) ? { ...space, occupancyUnknown: true } : space);
      }
    } catch { missingQueries.push('desktop_changed_during_discovery'); }
  }
  missingQueries.push(...desktopRelations(displays, spaces, windows));
  if (signal?.aborted) throw signal.reason || new Error('cancelled');
  const geometry=applyNativeWindowFrames(windows,nativeFrames);
  windows=geometry.windows;missingQueries.push(...geometry.missing);
  if (nativeDesktop && !missingQueries.length && spaceSlideInProgress(displays, spaces, windows)) {
    missingQueries.push('space_slide_in_progress');
  }
  const pids = [...new Set(windows.map((w) => Number(w.pid)).filter((pid) => pid > 1))];
  const processes = await processIdentities(pids);
  windows = windows.map((w) => ({ ...w, processFingerprint: processes.get(Number(w.pid)) || null }));
  const completeness = missingQueries.length ? (displays.length || spaces.length || windows.length ? 'partial' : 'unavailable') : 'complete';
  return normalizeSnapshot({ capturedAt, displays, spaces: protectUnconfirmedOccupancy(spaces, windows, nativeDesktop), windows, completeness, missingQueries, queryTimeouts,
    ...(nativeDesktop && { desktop: desktop || { status: 'desktop_state_unknown' } }),
    ...(completeness !== 'complete' ? { message: `live yabai discovery ${completeness}; missing ${missingQueries.join(', ')}${failures.length ? ` (${failures.join('; ')})` : ''}` } : {}) }, machine);
}
