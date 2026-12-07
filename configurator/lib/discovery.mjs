import { processIdentities } from './execution-coordinator.mjs';
import { normalizeSnapshot } from './state-engine.mjs';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
const packageRoot=fileURLToPath(new URL('../..',import.meta.url));
const execFileAsync=promisify(execFile);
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
export async function discoverGridGeometry(displays,spaces,{executable='yabai',deadline=Date.now()+5000,signal,run=runReadOnly,onWindowFrames=()=>{},gridScope=null}={}) {
  // Fixture/query providers may already supply geometry or omit native display
  // IDs. Native yabai always supplies IDs; its usable frame must be discovered.
  if(!displays.some(d=>d.id && !d.gridGeometry))return displays;
  const binary=join(packageRoot,'bin','spacewright-screen-geometry');
  const result=await run(existsSync(binary)?binary:'/usr/bin/swift',existsSync(binary)?[]:[join(packageRoot,'helpers','spacewright-screen-geometry.swift')],{deadline:Math.min(deadline,Date.now()+5000),signal});
  if(result.code)throw new Error(`usable display geometry unavailable: ${result.stderr}`);
  const native=JSON.parse(result.stdout);
  const screens=native.displays;
  if(!Array.isArray(screens))throw new Error('native display geometry is invalid');
  if(!Array.isArray(native.windows))throw new Error('native window geometry is invalid');
  onWindowFrames(native.windows);
  const needsGrid = display => display.id && !display.gridGeometry && (!gridScope || display.uuid === gridScope.displayUuid);
  if (!displays.some(needsGrid)) return displays;
  const config=async args=>{
    const r=await run(executable,['-m','config',...args],{deadline:Math.min(deadline,Date.now()+3000),signal});
    if(r.code)throw new Error(`grid configuration query failed: ${r.stderr}`);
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
  const resolved=windows.map(window=>{
    const candidates=frames.filter(f=>Number(f.id)===Number(window.id));
    const native=candidates.length===1 && Number(candidates[0].pid)===Number(window.pid)?candidates[0]:null;
    const valid=native && ['x','y','w','h'].every(k=>Number.isFinite(native.frame?.[k])) && native.frame.w>=0 && native.frame.h>=0;
    if(valid)return {...window,frame:native.frame,frameVerified:true};
    // Noninteractive root/helper surfaces can be absent from WindowServer.
    // Movable windows used for layout cannot silently use cached AX bounds.
    if(window['can-move'] && !window['is-minimized'] && !window['is-native-fullscreen'])missing.push(`window_geometry:${window.id}`);
    return {...window,frameVerified:false};
  });
  return {windows:resolved,missing};
}
function discoveryQueries(executable, deadline, signal) {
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
    const last=await queryValue(`--${plural}`,`--${singular}`,'last');
    if(!last || Array.isArray(last) || !Number.isInteger(last.index) || last.index<1 || last.index>limit || typeof last.uuid!=='string' || !last.uuid)throw new Error(`invalid ${plural} fallback endpoint`);
    const values=[];
    const uuids=new Set();
    for(let index=1;index<=last.index;index++) {
      const value=await queryValue(`--${plural}`,`--${singular}`,String(index));
      if(!value || Array.isArray(value) || value.index!==index || typeof value.uuid!=='string' || !value.uuid || uuids.has(value.uuid))throw new Error(`invalid ${singular} ${index}`);
      uuids.add(value.uuid);values.push(value);
    }
    const confirmed=await queryValue(`--${plural}`,`--${singular}`,'last');
    if(confirmed?.index!==last.index || confirmed?.uuid!==last.uuid || values.at(-1).uuid!==last.uuid)throw new Error(`${plural} changed during indexed discovery`);
    return values;
  };
  return { query, queryCollection };
}

export async function discoverDisplays({ deadline = Date.now() + 10000, signal, executable = 'yabai' } = {}) {
  const { queryCollection } = discoveryQueries(executable, deadline, signal);
  try {
    const displays = await queryCollection('displays', 'display', 16);
    return { displays, completeness: 'complete', unavailable: false };
  } catch (error) {
    if (signal?.aborted) throw signal.reason || error;
    return { displays: [], completeness: 'unavailable', unavailable: true, message: error.message, code: error.code };
  }
}

export async function discoverFocusState(machine, { deadline, signal, executable = 'yabai' }) {
  const { queryCollection } = discoveryQueries(executable, deadline, signal);
  const capturedAt = new Date().toISOString();
  try {
    const [displays, spaces] = await Promise.all([queryCollection('displays', 'display', 16), queryCollection('spaces', 'space', 64)]);
    return normalizeSnapshot({ capturedAt, displays, spaces, windows: [], completeness: 'complete' }, machine);
  } catch (error) {
    if (signal?.aborted) throw signal.reason || error;
    return { completeness: 'unavailable', message: error.message };
  }
}

export async function discoverState(machine = {}, { deadline = Date.now() + 15000, signal, executable = 'yabai', gridScope = null } = {}) {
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
  let displays = results[0].status === 'fulfilled' ? results[0].value : [];
  const spaces = results[1].status === 'fulfilled' ? results[1].value : [];
  let windows = results[2].status === 'fulfilled' ? results[2].value : [];
  const missingQueries = results.slice(0, 2).flatMap((r, i) => r.status === 'rejected' ? [i ? 'spaces' : 'displays'] : []);
  const failures = results.slice(0, 2).flatMap((result, index) => result.status === 'rejected'
    ? [`${index ? 'spaces' : 'displays'}: ${result.reason.message}`] : []);
  let nativeFrames=null;
  try { displays=await discoverGridGeometry(displays,spaces,{executable,deadline,signal,gridScope,onWindowFrames:value=>{nativeFrames=value;}}); }
  catch(error) { missingQueries.push(`grid_geometry:${error.message}`); }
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
          failures.push(`${query}: ${result.reason.message}`);
        }
      });
      windows = [...new Map(windows.map((w) => [w.id, w])).values()];
    }
  }
  if (signal?.aborted) throw signal.reason || new Error('cancelled');
  const geometry=applyNativeWindowFrames(windows,nativeFrames);
  windows=geometry.windows;missingQueries.push(...geometry.missing);
  const pids = [...new Set(windows.map((w) => Number(w.pid)).filter((pid) => pid > 1))];
  const processes = await processIdentities(pids);
  windows = windows.map((w) => ({ ...w, processFingerprint: processes.get(Number(w.pid)) || null }));
  const completeness = missingQueries.length ? (displays.length || spaces.length || windows.length ? 'partial' : 'unavailable') : 'complete';
  return normalizeSnapshot({ capturedAt, displays, spaces, windows, completeness, missingQueries,
    ...(completeness !== 'complete' ? { message: `live yabai discovery ${completeness}; missing ${missingQueries.join(', ')}${failures.length ? ` (${failures.join('; ')})` : ''}` } : {}) }, machine);
}
