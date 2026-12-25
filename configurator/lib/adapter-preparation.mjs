import { selectRole, selectorResult, workspaceIsActive, finalWindowOwners, isTransientTooltip, isUntitledSupportWindow } from './window-policy.mjs';
import { sameWindowIdentity } from './recovery.mjs';
import { geometryForSpace, gridFrame } from './grid-geometry.mjs';

function framesMatch(a, b, tolerance = 2) {
  return Boolean(a && b && ['x', 'y', 'w', 'h'].every(key => Math.abs(a[key] - b[key]) <= tolerance));
}

export function nativeOutlookLayout(snapshot, workspace, role, space, display) {
  if (workspace.runner !== 'primary_helper' || role?.appKey !== 'outlook' || role.required || role.role !== 'helper'
    || !space || space.label !== workspace.label || space.ignoredDisplay || space.layout !== 'float'
    || !display || display.ignored || space.display !== display.index) return null;
  const candidates = snapshot.windows.filter(window => window.app === 'Microsoft Outlook' && role.appNames.includes(window.app)
    && !isTransientTooltip(window) && !window.minimized && !window.hidden && !window.sticky && !window.nativeFullscreen && window.frameVerified
    && window.frame.w > 0 && window.frame.h > 0
    && (role.windowId == null || role.windowId === window.id));
  const onTarget = candidates.filter(window => window.space === space.index && window.display === display.index);
  const axless = onTarget.filter(window => window.hasAxReference === false);
  if (!axless.length) return null;
  const [window] = axless;
  const grid = workspace.layout.find(region => region.role === role.role)?.grid;
  const expectedFrame = gridFrame(geometryForSpace(display, space.uuid), grid);
  const canAdjust = onTarget.length === 1 && Boolean(window.processFingerprint)
    && expectedFrame?.w > 0 && expectedFrame?.h > 0;
  return { window, grid, expectedFrame, candidateWindowIds: candidates.map(candidate => candidate.id), canAdjust, matches: canAdjust && framesMatch(expectedFrame, window.frame) };
}

function nativeOutlookWindow(preparation, snapshot) {
  const space = snapshot.spaces.find(candidate => candidate.uuid === preparation.spaceUuid);
  const display = snapshot.displays.find(candidate => candidate.uuid === preparation.displayUuid);
  const window = snapshot.windows.find(candidate => candidate.id === preparation.window.id);
  if (!space || space.label !== preparation.spaceLabel || space.layout !== 'float' || space.ignoredDisplay || !display
    || display.ignored || space.display !== display.index || !sameWindowIdentity(preparation.window, window)
    || window.app !== 'Microsoft Outlook' || window.space !== space.index || window.display !== display.index
    || window.minimized || window.hidden || window.sticky || window.nativeFullscreen || !window.frameVerified
    || !framesMatch(preparation.expectedFrame, gridFrame(geometryForSpace(display, space.uuid), preparation.grid), 0)) {
    throw new Error('native Outlook window, Space or display changed; replan required');
  }
  return window;
}
const complexRunners=new Set(['office_document','gtd_support','primary_helper','gtd_review','gtd_meeting','gtd_ai','fixed_adapter']);
const optionalAxApps = new Set(['calendar', 'reminders', 'notes', 'cyberduck']);
const identity=w=>({id:w.id,app:w.app,pid:w.pid,bundleId:w.bundleId,processFingerprint:w.processFingerprint});
export const AX_UNAVAILABLE_EXIT = 76;
export function axReferenceError(preparation) {
  const windows = preparation.windows.map(w => `${w.app} (${w.id})`).join(', ');
  return Object.assign(new Error(`yabai window references unavailable after Space observation: ${windows}. A bounded service recovery is required before layout; use spacewright repair-yabai if automatic recovery cannot complete.`), { code: 'SPACEWRIGHT_AX_UNAVAILABLE' });
}
function spaceObservations(snapshot, desired, owners, { attemptedOptionalWindows, displayBindings }) {
  const spaces=new Map();
  const titleObservations = [];
  for(const workspace of desired.workspaces)for(const role of workspace.windows) {
    if (role.modeOwner || (role.ownership !== 'independent' && owners.get(role.appKey) !== workspace.workspaceId)) continue;
    // An inaccessible optional window must not block all other roles or
    // trigger a service restart. Keep it in the occupancy census and report
    // it as unavailable; a later run can select it once AX access returns.
    if(!role.required)continue;
    if (!attemptedOptionalWindows.has(`${workspace.workspaceId}:${role.role}:observe_space`)) {
      const observation = thunderbirdTitleObservation(snapshot, workspace, role, displayBindings[workspace.displayRole]);
      if (observation) {
        titleObservations.push(observation);
        continue;
      }
    }
    // A unique one-window selection need not recover other AX-less app surfaces.
    // Keep unknown surfaces in discovery and occupancy checks.
    const selection=selectRole(snapshot.windows,role,{targetSpace:snapshot.spaces.find(s=>s.label===workspace.label && !s.ignoredDisplay)?.index});
    if((role.cardinality!=='many' || !role.required) && !selection.ambiguous && selection.selected.length
      && selection.selected.every(w=>w.hasAxReference!==false))continue;
    for(const window of snapshot.windows) {
      // Without an AX reference, titles, roles and capabilities are unknown,
      // not evidence that an observed app window is absent or unlayoutable.
      if(role.windowId!=null && role.windowId!==window.id)continue;
      if(window.hasAxReference!==false || !role.appNames.includes(window.app) || window.minimized || window.sticky
        || !window.frameVerified || window.frame.w<=0 || window.frame.h<=0)continue;
      const space=snapshot.spaces.find(s=>s.index===window.space);
      if(!space)continue;
      let preparation=spaces.get(space.uuid);
      if(!preparation) {
        preparation={type:'observe_space',workspaceId:workspace.workspaceId,role:role.role,window:identity(window),windows:[],roles:[],spaceUuid:space.uuid,
          displayUuid:snapshot.displays.find(d=>d.index===space.display)?.uuid,
          departureSpaceUuid:snapshot.spaces.find(s=>s.display===space.display && s.uuid!==space.uuid)?.uuid,
          returnSpaceUuid:snapshot.spaces.find(s=>s.focused)?.uuid,
          sideEffects:['focus_space','restore_focus'],phaseLimitMs:8000,budget:'confirmation',requiresReplan:true,
          fallback:{type:'restart_yabai',maxAttempts:1,budget:'serviceRecovery',sideEffects:['restart_yabai','restore_space_labels_and_settings','rediscover_and_replan']}};
        spaces.set(space.uuid,preparation);
      }
      if(!preparation.windows.some(w=>w.id===window.id))preparation.windows.push(identity(window));
      if(!preparation.roles.some(r=>r.workspaceId===workspace.workspaceId && r.role===role.role))preparation.roles.push({workspaceId:workspace.workspaceId,role:role.role});
    }
  }
  return [...spaces.values(), ...titleObservations];
}

function boundedSpaceObservation(snapshot, workspace, role, window) {
  const space = snapshot.spaces.find(s => s.index === window.space);
  const display = snapshot.displays.find(d => d.index === space?.display);
  const departure = snapshot.spaces.find(s => s.display === space?.display && s.uuid !== space?.uuid);
  if (!space || !display || !departure || space.ignoredDisplay) return null;
  const visible = snapshot.spaces.filter(candidate => candidate.display === space.display && candidate.visible);
  return {type:'observe_space',workspaceId:workspace.workspaceId,role:role.role,
    window:identity(window),windows:[identity(window)],roles:[{workspaceId:workspace.workspaceId,role:role.role}],selection:role,
    spaceUuid:space.uuid,displayUuid:display.uuid,departureSpaceUuid:departure.uuid,
    returnSpaceUuid:snapshot.spaces.find(s=>s.focused)?.uuid,bestEffort:true,
    ...(visible.length === 1 ? { returnDisplaySpaceUuid: visible[0].uuid } : {}),
    sideEffects:['focus_space','restore_focus'],phaseLimitMs:3000,budget:'confirmation',requiresReplan:true};
}

function thunderbirdTitleObservation(snapshot, workspace, role, displayUuid) {
  if (workspace.runner !== 'primary_helper' || role.role !== 'primary' || role.appKey !== 'thunderbird'
    || !role.required || !role.selector?.title_include || role.cardinality === 'many') return null;
  const spaces = snapshot.spaces.filter(space => space.label === workspace.label && !space.ignoredDisplay);
  if (spaces.length !== 1) return null;
  const [space] = spaces;
  if (snapshot.displays.find(display => display.index === space.display)?.uuid !== displayUuid
    || selectRole(snapshot.windows, role).eligible.length) return null;
  // A missing inclusion string can be stale. Keep exclusions, including the
  // compose rule, and require a unique standard window already on this Space.
  const candidates = snapshot.windows.filter(window =>
    role.appNames.includes(window.app) && window.hasAxReference && window.frameVerified
    && window.processFingerprint && window.role === 'AXWindow' && window.subrole === 'AXStandardWindow'
    && !window.hidden && !window.sticky && !window.minimized && !window.nativeFullscreen
    && selectorResult(window, role).reasons.every(reason => reason === 'title_missing_required_text' || reason === 'empty_title'));
  if (candidates.length !== 1 || candidates[0].space !== space.index) return null;
  const observation = boundedSpaceObservation(snapshot, workspace, role, candidates[0]);
  return observation?.returnSpaceUuid ? { ...observation, verifyOriginalSelection: true } : null;
}

function isUnavailableOptionalWindow(window) {
  return window.hasAxReference === false && window.frameVerified && window.frame.w > 0 && window.frame.h > 0
    && !window.hidden && !window.minimized && !window.sticky && !window.nativeFullscreen;
}

export function unavailableSupportWindows(snapshot, workspace, role) {
  if (workspace.runner !== 'gtd_support' || role?.appKey !== 'dia' || role.required) return [];
  return snapshot.windows.filter(window => role.appNames.includes(window.app) && isUnavailableOptionalWindow(window)
    && !window.ignoredDisplay && (role.windowId == null || role.windowId === window.id));
}

function selectableDiaWindows(snapshot, workspace, role) {
  const windows = snapshot.windows.filter(window => !isUntitledSupportWindow(workspace, role, window));
  return selectRole(windows, role).eligible;
}

function diaSpaceObservations(snapshot, workspace, role, displayUuid) {
  const windows = unavailableSupportWindows(snapshot, workspace, role);
  if (!windows.length || role.cardinality !== 'many' && selectableDiaWindows(snapshot, workspace, role).length) return [];
  const bySpace = new Map();
  for (const window of windows) {
    const group = bySpace.get(window.space) || [];
    group.push(window);
    bySpace.set(window.space, group);
  }
  const observations = [];
  for (const group of bySpace.values()) {
    const [first] = group;
    if (first.pid <= 0 || !group.every(window => window.pid === first.pid && window.processFingerprint)) continue;
    const origin = snapshot.spaces.find(space => space.index === first.space && space.layout === 'float' && !space.ignoredDisplay);
    if (!origin || snapshot.displays.find(display => display.index === origin.display)?.uuid !== displayUuid) continue;
    const observation = boundedSpaceObservation(snapshot, workspace, role, first);
    if (observation?.returnSpaceUuid) observations.push({ ...observation, adapter: workspace.runner, windows: group.map(identity) });
  }
  return observations;
}

export function optionalAxRecoveryWindows(preparations, snapshot, { allowSingle = false } = {}) {
  if (snapshot.completeness !== 'complete') return [];
  const apps = new Map();
  const diaWindows = new Map();
  for (const preparation of preparations) {
    if (preparation.type !== 'observe_space' || !preparation.bestEffort) continue;
    const space = snapshot.spaces.find(item => item.uuid === preparation.spaceUuid && !item.ignoredDisplay);
    const role = preparation.selection;
    if (preparation.adapter === 'gtd_support' && role.appKey === 'dia') {
      const workspace = { runner: preparation.adapter };
      if (space?.layout === 'float'
        && snapshot.displays.find(display => display.index === space.display)?.uuid === preparation.displayUuid
        && (role.cardinality === 'many' || !selectableDiaWindows(snapshot, workspace, role).length)
        && preparation.windows.every(expected => snapshot.windows.some(window =>
          window.space === space.index && sameWindowIdentity(expected, window)))) {
        const unavailable = unavailableSupportWindows(snapshot, workspace, role);
        for (const expected of preparation.windows) {
          if (unavailable.some(window => sameWindowIdentity(expected, window))) diaWindows.set(expected.id, expected);
        }
      }
      continue;
    }
    if (!optionalAxApps.has(role.appKey)) continue;
    const candidates = snapshot.windows.filter(window => role.appNames.includes(window.app)
      && (role.windowId == null || role.windowId === window.id) && isUnavailableOptionalWindow(window));
    const window = candidates.length === 1 ? candidates[0] : null;
    if (space && snapshot.displays.find(display => display.index === space.display)?.uuid === preparation.displayUuid
      && window?.space === space.index && sameWindowIdentity(preparation.window, window)
      && window.pid > 0 && window.processFingerprint && isUnavailableOptionalWindow(window)
      && !selectRole(snapshot.windows, role).eligible.length) apps.set(window.app, window);
  }
  const otherApps = allowSingle || new Set([...apps.values()].map(window => window.pid)).size >= 2
    ? [...apps.values()].map(identity) : [];
  return [...diaWindows.values(), ...otherApps];
}

// After a topology change macOS can leave the scheduling windows together
// on an unlabeled desktop. Observe only an isolated, unambiguous source.
// The ordinary observation path still pins identities and restores focus.
function isolatedScheduleSource(snapshot, workspace, role, window, targetUuid) {
  if (snapshot.completeness !== 'complete' || workspace.mode !== 'wide'
    || !['calendar', 'reminders'].includes(role.appKey) || window.ignoredDisplay
    || !window.processFingerprint || !(window.pid > 0) || !targetUuid) return false;
  const target = snapshot.displays.find(display => display.uuid === targetUuid && !display.ignored);
  const source = snapshot.spaces.find(space => space.index === window.space);
  if (!target || !(target.frame.h > target.frame.w) || !source || source.display === target.index
    || source.ignoredDisplay || source.nativeFullscreen || source.occupancyUnknown || source.label
    || source.layout !== 'float' || !source.windows.length) return false;
  const allowed = new Set();
  for (const key of ['calendar', 'reminders']) {
    const member = workspace.windows.find(item => item.appKey === key && !item.required);
    if (!member) return false;
    const matches = snapshot.windows.filter(item => member.appNames.includes(item.app));
    if (matches.length > 1) return false;
    if (matches.length) allowed.add(matches[0].id);
  }
  return allowed.has(window.id) && source.windows.every(id => allowed.has(id));
}

export function preparationsFor(snapshot,desired,{attemptedOptionalWindows=new Set(),runningApps=new Set(),displayBindings={},displayWillChange=false}={}) {
  // Active workspaces decide ownership exactly as layout selection does. An
  // inactive primary can still need observation before it becomes selectable;
  // use the full set only for apps with no current active owner.
  const owners=new Map([
    ...finalWindowOwners(desired.workspaces,desired.contextualApps),
    ...finalWindowOwners(desired.workspaces.filter(workspace=>workspaceIsActive(snapshot,workspace)),desired.contextualApps)
  ]);
  const uniquelyManagedLabel = label => desired.labelOwners
    ? Object.hasOwn(desired.labelOwners, label) && desired.labelOwners[label].length === 1
    : desired.workspaces.filter(item => item.label === label).length === 1;
  const observations=spaceObservations(snapshot,desired,owners,{ attemptedOptionalWindows, displayBindings });
  const preparations=[...observations],seen=new Set();
  for(const workspace of desired.workspaces)for(const role of workspace.windows) {
    if (role.modeOwner || (role.ownership !== 'independent' && owners.get(role.appKey) !== workspace.workspaceId)) continue;
    if (!attemptedOptionalWindows.has(`${workspace.workspaceId}:${role.role}:observe_space`)) {
      preparations.push(...diaSpaceObservations(snapshot, workspace, role, displayBindings[workspace.displayRole]));
    }
    // An AX-less Outlook window in the destination can be resized in place.
    // Avoid a focus round-trip and let Outlook verify the exact main window.
    if (workspace.runner==='primary_helper' && role.role==='helper' && role.appKey==='outlook' && !role.required) {
      const targetSpace = snapshot.spaces.filter(space => space.label === workspace.label);
      const display = snapshot.displays.find(item => item.uuid === displayBindings[workspace.displayRole]);
      const native = !displayWillChange && targetSpace.length === 1
        ? nativeOutlookLayout(snapshot, workspace, role, targetSpace[0], display) : null;
      if (native) {
        if (!native.matches && native.canAdjust
          && !attemptedOptionalWindows.has(`${workspace.workspaceId}:${role.role}:outlook_native_bounds`)) {
          preparations.push({ type: 'outlook_native_bounds', workspaceId: workspace.workspaceId, role: role.role,
            commandPolicy: 'outlook_main_window_bounds', window: identity(native.window), grid: native.grid,
            expectedFrame: native.expectedFrame, spaceUuid: targetSpace[0].uuid, spaceLabel: targetSpace[0].label,
            displayUuid: display.uuid, bestEffort: true, sideEffects: ['resize_outlook_main_window'],
            phaseLimitMs: 3000, budget: 'confirmation', requiresReplan: true });
        }
        continue;
      }
      if (selectRole(snapshot.windows, role).eligible.length) continue;
      const candidates=snapshot.windows.filter(w=>role.appNames.includes(w.app) && !w.hasAxReference
        && !w.minimized && !w.sticky && w.frameVerified && w.frame.w>0 && w.frame.h>0);
      if(candidates.length===1 || !candidates.length && workspaceIsActive(snapshot,workspace) && runningApps.has('Microsoft Outlook')
        && !snapshot.windows.some(w=>role.appNames.includes(w.app))) {
        const window=candidates[0] || {id:null,app:'Microsoft Outlook',pid:null,bundleId:'',processFingerprint:null};
        if(!attemptedOptionalWindows.has(`${workspace.workspaceId}:${role.role}:refresh_app`)) {
          preparations.push({type:'refresh_app',workspaceId:workspace.workspaceId,role:role.role,adapter:workspace.runner,
            commandPolicy:'outlook_reopen',window:identity(window),selection:role,bestEffort:true,
            sideEffects:['activate_app','possible_window_creation_or_replacement'],phaseLimitMs:3000,budget:'appRecovery',requiresReplan:true});
        } else if(window.id!=null && !attemptedOptionalWindows.has(`${workspace.workspaceId}:${role.role}:observe_space`)) {
          const observation = boundedSpaceObservation(snapshot, workspace, role, window);
          if (observation) {
            preparations.push(observation);
            continue;
          }
        }
      }
    }
    const cyberduckOnSidecar = role.appKey === 'cyberduck' && workspace.workspaceId === 'coding_control'
      && workspace.displayRole === 'sidecar';
    if (optionalAxApps.has(role.appKey) && (role.appKey !== 'cyberduck' || cyberduckOnSidecar) && !role.required
      && !attemptedOptionalWindows.has(`${workspace.workspaceId}:${role.role}:observe_space`)
      && !selectRole(snapshot.windows, role).eligible.length) {
      const spaces = snapshot.spaces.filter(s => s.label === workspace.label && !s.ignoredDisplay);
      if (spaces.length <= 1) {
        const candidates = snapshot.windows.filter(w => role.appNames.includes(w.app)
          && (role.windowId == null || role.windowId === w.id) && isUnavailableOptionalWindow(w));
        const inTarget = candidates.filter(w => w.space === spaces[0]?.index);
        // Observe a unique window in a managed Space. Keep recovery on the
        // same display except for the existing Sidecar Cyberduck policy.
        const origin = spaces.length === 1 && candidates.length === 1
          && snapshot.spaces.find(s => s.index === candidates[0].space && (cyberduckOnSidecar || s.display === spaces[0].display)
            && !s.ignoredDisplay && uniquelyManagedLabel(s.label));
        const isolated = !displayWillChange && candidates.length === 1
          && isolatedScheduleSource(snapshot, workspace, role, candidates[0], displayBindings[workspace.displayRole]);
        const observed = inTarget.length ? inTarget : (origin || isolated) ? candidates : [];
        if (observed.length === 1) {
          const observation = boundedSpaceObservation(snapshot, workspace, role, observed[0]);
          if (observation?.returnSpaceUuid && !observations.some(p => p.spaceUuid === observation.spaceUuid)) preparations.push(observation);
        }
      }
    }
    const selectable={...role,allowNativeFullscreen:true,selector:{...role.selector,movable:false,resizable:false,visible:false}};
    const {selected,ambiguous}=selectRole(snapshot.windows,selectable);
    if(ambiguous)continue;
    for(const window of selected) {
      if(window.hasAxReference===false)continue; // Observe its Space before app recovery.
      const type=window.nativeFullscreen?'native_fullscreen':complexRunners.has(workspace.runner) && (!window.movable || role.selector.visible && !window.visible)?'refresh_app':null;
      // Optional roles must remain optional even when yabai exposes a stale,
      // unselectable app surface. Preparing that surface would otherwise turn
      // an optional_window_missing warning into a mode-wide hard failure.
      if(type && !role.required)continue;
      if(!type || seen.has(`${type}:${window.app}:${type==='native_fullscreen'?window.id:''}`))continue;
      seen.add(`${type}:${window.app}:${type==='native_fullscreen'?window.id:''}`);
      preparations.push({type,workspaceId:workspace.workspaceId,role:role.role,adapter:workspace.runner,commandPolicy:role.appKey==='outlook' && type==='refresh_app'?'outlook_reopen':type,window:identity(window),selection:role,
        sideEffects:type==='native_fullscreen'?['exit_native_fullscreen','possible_window_replacement']:['activate_app','possible_window_creation_or_replacement'],
        phaseLimitMs:8000,budget:'appRecovery',requiresReplan:true});
    }
  }
  return preparations;
}
export function preparationCommand(preparation,before) {
  if(before.completeness!=='complete')throw new Error('adapter discovery incomplete');
  if (preparation.type === 'outlook_native_bounds') {
    const window = nativeOutlookWindow(preparation, before);
    if (window.hasAxReference !== false) throw new Error('native Outlook window is now controllable; replan required');
    const { x, y, w, h } = preparation.expectedFrame;
    const bounds = [x, y, x + w, y + h].map(Math.round);
    return ['osascript', [
      '-e', 'on run argv',
      '-e', 'if application id "com.microsoft.Outlook" is not running then error "Outlook stopped"',
      '-e', 'tell application id "com.microsoft.Outlook"',
      '-e', 'if not (exists main window 1) then error "Outlook main window is missing"',
      '-e', 'set targetWindow to main window 1',
      '-e', 'if id of targetWindow is not ((item 1 of argv) as integer) then error "Outlook main window changed"',
      '-e', 'if not (visible of targetWindow) or miniaturized of targetWindow then error "Outlook main window is unavailable"',
      '-e', 'set bounds of targetWindow to {(item 2 of argv) as integer, (item 3 of argv) as integer, (item 4 of argv) as integer, (item 5 of argv) as integer}',
      '-e', 'end tell', '-e', 'end run', String(window.id), ...bounds.map(String)
    ]];
  }
  if(preparation.type==='observe_space') {
    const space=before.spaces.find(s=>s.uuid===preparation.spaceUuid);
    if(!space || before.displays.find(d=>d.index===space.display)?.uuid!==preparation.displayUuid)throw new Error('observation Space changed; replan required');
    for(const expected of preparation.windows) {
      const current=before.windows.find(w=>w.id===expected.id);
      if(!sameWindowIdentity(expected,current) || current.space!==space.index)throw new Error('observation window changed; replan required');
    }
    return ['yabai',['-m','space','--focus',String(space.index)]];
  }
  if(preparation.window.id==null) {
    if(preparation.commandPolicy!=='outlook_reopen' || before.windows.some(w=>preparation.selection.appNames.includes(w.app)))
      throw new Error('adapter input changed; replan required');
  } else {
    const current=before.windows.find(w=>w.id===preparation.window.id);
    if(!sameWindowIdentity(preparation.window,current))throw new Error('adapter input identity changed; replan required');
  }
  if(preparation.type==='native_fullscreen')return ['yabai',['-m','window',String(preparation.window.id),'--toggle','native-fullscreen']];
  if(preparation.commandPolicy==='outlook_reopen')return ['osascript',['-e','on run argv','-e','tell application (item 1 of argv) to activate','-e','tell application (item 1 of argv) to reopen','-e','end run',preparation.window.app]];
  return ['open',['-a',preparation.window.app]];
}
export function preparationDepartureCommand(preparation,before) {
  if(preparation.type!=='observe_space')return null;
  preparationCommand(preparation,before); // Validate every identity before focus changes.
  const target=before.spaces.find(s=>s.uuid===preparation.spaceUuid);
  if(!target.focused)return null;
  const departure=before.spaces.find(s=>s.uuid===preparation.departureSpaceUuid && s.display===target.display);
  if(!departure)throw new Error('AX observation needs another Space to leave and revisit the focused Space');
  return ['yabai',['-m','space','--focus',String(departure.index)]];
}
export async function verifyPreparation(preparation,{discover,poll,check=()=>{},delay=ms=>new Promise(r=>setTimeout(r,ms))}) {
  let sawComplete=false,lastIncomplete=null;
  for(let attempt=0;attempt<(preparation.bestEffort?3:12);attempt++) {
    check();if(attempt){await poll();await delay(250);check();}
    const after=await discover();
    if(after.completeness!=='complete') {lastIncomplete=after;continue;}
    sawComplete=true;
    if (preparation.type === 'outlook_native_bounds') {
      const window = nativeOutlookWindow(preparation, after);
      if (framesMatch(preparation.expectedFrame, window.frame)) {
        return { before: preparation.window, after: [identity(window)], outcome: 'native_bounds_verified', requiresReplan: true };
      }
      continue;
    }
    if(preparation.type==='observe_space') {
      const space=after.spaces.find(s=>s.uuid===preparation.spaceUuid);
      if(!space || after.displays.find(d=>d.index===space.display)?.uuid!==preparation.displayUuid)throw new Error('observation Space changed; replan required');
      const windows=preparation.windows.map(expected=>{
        const current=after.windows.find(w=>w.id===expected.id);
        if(!sameWindowIdentity(expected,current) || current.space!==space.index)throw new Error('observation window changed; replan required');
        return current;
      });
      const isDia = preparation.adapter === 'gtd_support' && preparation.selection.appKey === 'dia';
      const selection = isDia ? selectableDiaWindows(after, { runner: preparation.adapter }, preparation.selection)
        : preparation.bestEffort ? selectRole(after.windows, preparation.selection,
          preparation.verifyOriginalSelection ? { targetSpace: space.index } : undefined).selected : [];
      const selectable = !preparation.bestEffort || (preparation.verifyOriginalSelection
        ? selection.length === 1 && sameWindowIdentity(preparation.window, selection[0])
        : isDia ? selection.some(candidate => windows.some(window => sameWindowIdentity(window, candidate)))
          : selection.length > 0);
      if(space.focused && windows.every(w=>w.hasAxReference) && selectable)
        return {before:preparation.windows,after:windows.map(identity),requiresReplan:true};
      continue;
    }
    const selection=selectRole(after.windows,preparation.selection);
    if(!selection.ambiguous && selection.selected.length) return {before:identity(preparation.window),after:selection.selected.map(identity),requiresReplan:true};
  }
  if(!sawComplete)throw new Error(lastIncomplete?.message || 'adapter rediscovery incomplete');
  if(preparation.bestEffort)return {before:identity(preparation.window),after:[],outcome:'optional_unavailable',requiresReplan:true};
  if (preparation.type === 'observe_space') throw axReferenceError(preparation);
  throw new Error('adapter completed without an effective selectable window');
}
export async function executePreparation(preparation,{discover,command,...dependencies}) {
  const check=dependencies.check || (()=>{});
  check();const before=await discover();
  const departure=preparationDepartureCommand(preparation,before);
  if(departure)await command(...departure);
  check();
  const args=preparationCommand(preparation,departure ? await discover() : before);
  await command(...args);
  return verifyPreparation(preparation,{discover,...dependencies});
}
