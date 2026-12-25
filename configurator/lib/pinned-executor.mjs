import { sameWindowIdentity } from './recovery.mjs';
import { hasVerifiedSandboxFrame, spaceProtectsCleanup, windowOccupiesSpace } from './finalization-policy.mjs';
import { selectorResult,assertWindowCensus,WINDOWS_CHANGED } from './window-policy.mjs';
import { geometryMatches } from './state-engine.mjs';
import { geometryForSpace } from './grid-geometry.mjs';
import { adaptiveArea, adaptivePlacementFrames, adaptiveResizeAnchor, clippedResizeAxes, observedResizeMinimum } from './adaptive-layout.mjs';
import { describeOccupancyConflicts, framesWithinTolerance, layoutOccupants, occupancyConflicts, spaceRelocationConflicts, verifiedWindowFrame } from './layout-occupancy.mjs';
import { adaptiveWindowIdentity } from './adaptive-observations.mjs';
import { desktopStateError, discoveryFailure } from './discovery.mjs';

export async function confirmPendingMutation(verify, discover, {poll, check, delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))}) {
  for(let attempt=0;attempt<5;attempt++) {
    await check();
    try { return await verify(await discover()); }
    catch(error) {
      if(!['SPACEWRIGHT_GEOMETRY_PENDING','SPACEWRIGHT_FOCUS_PENDING','SPACEWRIGHT_SPACE_PENDING'].includes(error.code) || attempt===4)throw error;
      await poll();await delay(100);
    }
  }
}

export function confirmDesktopMutation(verify, discover, options) {
  return confirmPendingMutation(async snapshot => {
    if (snapshot.completeness !== 'complete' && snapshot.queryTimeouts?.length) throw discoveryFailure(snapshot);
    if (snapshot.completeness === 'complete') {
      const result = await verify(complete(snapshot));
      if (result) return result;
    }
    throw Object.assign(new Error(snapshot.completeness === 'complete'
      ? 'mutation postcondition did not settle'
      : `mutation confirmation discovery incomplete: ${snapshot.message}`), { code: 'SPACEWRIGHT_SPACE_PENDING' });
  }, discover, options);
}

function complete(snapshot) {
  if (snapshot.completeness !== 'complete') throw discoveryFailure(snapshot);
  const age=Date.now()-new Date(snapshot.capturedAt).getTime();
  if(!Number.isFinite(age) || age<0 || age>15000)throw new Error('discovery expired; replan required');
  return snapshot;
}
export function validatePlanObjects(plan,snapshot,workspaceId) {
  complete(snapshot);
  if(plan.scope==='mode' && workspaceId === undefined) {
    assertWindowCensus(plan.preconditions.windows,snapshot.windows,plan.selectedWindows);
  }
  const selected = plan.selectedWindows.filter(window => workspaceId === undefined || window.workspaceId === workspaceId);
  for(const expected of selected) {
    const matches = snapshot.windows.filter(w => w.id === expected.id);
    if (matches.length !== 1) throw Object.assign(new Error(`fixed object precondition changed: ${expected.app} window ${expected.id} is missing or duplicated; replan required`), { code: matches.length ? undefined : WINDOWS_CHANGED });
    const [current] = matches;
    if (current.sticky) throw new Error(`fixed object precondition changed: ${current.app} (${current.id}, became sticky)`);
    const controlsUnavailable = current.hasAxReference === false && expected.workspaceId !== '__sandbox';
    if (!sameWindowIdentity(expected, current) || controlsUnavailable || !selectorResult(current, {
      windowId: expected.id, appNames: [expected.app], selector: expected.selector,
      requireBundleId: expected.requireBundleId, bundleIds: expected.bundleIds
    }).matches) {
      const code = !current || sameWindowIdentity(expected, current) ? WINDOWS_CHANGED : undefined;
      throw Object.assign(new Error(`fixed object precondition changed: ${expected.app} window ${expected.id}: ${controlsUnavailable ? 'Accessibility reference became unavailable' : 'identity or window controls changed'}; replan required`), { code });
    }
  }
  return snapshot;
}
function displayIdentity(snapshot, expected) {
  const matches = snapshot.displays.filter(display => display.uuid === expected?.uuid);
  const [display] = matches;
  if (matches.length !== 1 || display.ignored || JSON.stringify(display.frame) !== JSON.stringify(expected.frame)) {
    throw new Error('planned display identity or frame changed; replan required');
  }
  return display;
}

function displayFor(snapshot,expected,spaceUuid) {
  const display=geometryForSpace(displayIdentity(snapshot,expected),spaceUuid);
  if(JSON.stringify(display.gridGeometry)!==JSON.stringify(expected.gridGeometry))throw new Error('planned display/grid geometry changed; replan required');
  return display;
}
function spaceFor(snapshot,uuid,labels) {
  if(!uuid)throw new Error('planned Space UUID is missing; replan required');
  const space=snapshot.spaces.find(s=>s.uuid===uuid);
  if(!space || space.ignoredDisplay || snapshot.spaces.filter(s=>s.uuid===uuid).length!==1 || !labels.includes(space.label) || snapshot.spaces.filter(s=>s.label===space.label && space.label).length>1)throw new Error('planned Space identity/label changed; replan required');
  return space;
}

function adaptiveOccupancyGuard(plan, workspace) {
  const layout = plan.adaptiveLayouts?.find(item => item.workspaceId === workspace.workspaceId);
  const movesSpace = workspace.adaptiveLayout && plan.actions.some(action => action.workspaceId === workspace.workspaceId && action.type === 'move_space');
  if (!layout?.candidate && !movesSpace) return null;
  const placements = (layout?.regions || []).map(region => ({
    ...region, identity: plan.selectedWindows.find(window => window.workspaceId === workspace.workspaceId && window.role === region.role)
  }));
  const ids = new Set(placements.map(({ identity }) => identity.id));
  const assertNoConflicts = (space, conflicts) => {
    if (conflicts.length) throw new Error(`${describeOccupancyConflicts(workspace.label, space?.uuid, conflicts)}; replan required`);
  };
  const check = (snapshot, space, display, before, proposed) => {
    const obstacles = layoutOccupants(snapshot, space, display, plan.nonoccupyingGhostApps)
      .filter(({ windowId }) => !ids.has(windowId));
    assertNoConflicts(space, occupancyConflicts(space, obstacles, before, proposed));
  };
  const verifyWorkspace = (snapshot, space, display, finalizing = false) => {
    if (finalizing && space.display !== display.index) throw new Error('planned adaptive Space changed display; replan required');
    if (space && movesSpace && space.display !== display.index) {
      assertNoConflicts(space, spaceRelocationConflicts(snapshot, space, plan.nonoccupyingGhostApps, ids));
    }
    for (const { frame, identity } of placements) {
      const window = snapshot.windows.find(item => item.id === identity.id);
      if (!sameWindowIdentity(identity, window)) throw new Error('planned adaptive window identity changed; replan required');
      if (window.sticky) assertNoConflicts(space, [{ windowId: window.id, app: window.app, reason: 'became sticky' }]);
      const current = verifiedWindowFrame(window);
      if (!current) throw new Error(`${describeOccupancyConflicts(workspace.label, space?.uuid,
        [{ windowId: window.id, app: window.app, reason: 'geometry unverified' }])}; replan required`);
      const resident = space && window.space === space.index && window.display === display.index;
      if (finalizing && (!resident || !framesWithinTolerance(current, frame))) {
        throw new Error(`${describeOccupancyConflicts(workspace.label, space?.uuid,
          [{ windowId: window.id, app: window.app, reason: 'placement unconfirmed' }])}; replan required`);
      }
      const arrival = resident ? [] : [window.display === display.index && (!space || space.display === display.index) ? current : null];
      const origin = layout.origins?.[window.id];
      // Compare pending changes and the already applied placement to the same
      // baseline, including after the last command and before finalization.
      const frames = adaptivePlacementFrames(arrival.includes(null) ? null : current, frame, display);
      if (!framesWithinTolerance(origin, frame) && resident) frames.push(current);
      check(snapshot, space, display, origin, [...arrival, ...frames]);
    }
  };
  return {
    resolveDisplay: (snapshot, uuid) => layout?.candidate
      ? displayFor(snapshot, workspace.targetDisplay, uuid) : displayIdentity(snapshot, workspace.targetDisplay),
    checkChange: (snapshot, space, display, windowId, proposed) =>
      check(snapshot, space, display, layout?.origins?.[windowId], [proposed]),
    verifyWorkspace
  };
}
function focusAnchor(snapshot, space) {
  return { uuid: space.uuid, label: space.label, displayUuid: snapshot.displays.find(d => d.index === space.display)?.uuid };
}

function resolveFocusAnchor(snapshot, anchor) {
  const space = spaceFor(snapshot, anchor.uuid, [anchor.label]);
  const display = snapshot.displays.find(d => d.index === space.display);
  if (!anchor.displayUuid || display?.uuid !== anchor.displayUuid || display.ignored) {
    throw new Error('focus recovery Space changed displays; replan required');
  }
  return space;
}

async function focusSpace(snapshot, anchor, type, mutate) {
  const space = resolveFocusAnchor(snapshot, anchor);
  if (space.focused && space.visible) return;
  await mutate(['-m', 'space', '--focus', String(space.index)], {
    type, spaceUuid: anchor.uuid, targetDisplayUuid: anchor.displayUuid, reversible: false
  }, after => {
    if (after.completeness !== 'complete') {
      throw Object.assign(new Error(`Space focus discovery incomplete: ${after.message}`), { code: 'SPACEWRIGHT_FOCUS_PENDING' });
    }
    const focused = resolveFocusAnchor(complete(after), anchor);
    if (!focused.focused || !focused.visible) {
      const actual = after.spaces.find(item => item.focused);
      const name = item => item ? item.label || `Space ${item.index}` : 'no confirmed Space';
      throw Object.assign(new Error(`Space focus did not settle: expected ${name(focused)}, observed ${name(actual)}`), {
        code: 'SPACEWRIGHT_FOCUS_PENDING', focus: { expected: focusAnchor(after, focused), actual: actual ? focusAnchor(after, actual) : null,
          targetVisible: focused.visible }
      });
    }
    return true;
  });
}

async function restoreResizeFocus(query, target, returnTo, mutate) {
  let previous = target;
  for (const anchor of returnTo) {
    const snapshot = complete(await query());
    // The user may have switched Spaces during the retry.
    if (!resolveFocusAnchor(snapshot, previous).focused) return;
    await focusSpace(snapshot, anchor, 'resize_focus_restore', mutate);
    previous = anchor;
  }
}

function resizeFocusContext(snapshot, space) {
  const visible = snapshot.spaces.filter(candidate => candidate.display === space.display && candidate.visible);
  const focused = snapshot.spaces.filter(candidate => candidate.focused);
  if (visible.length !== 1 || focused.length !== 1 || focused[0].ignoredDisplay) return null;
  const target = focusAnchor(snapshot, space);
  const returnTo = [...new Map([...visible, ...focused].map(item => [item.uuid, focusAnchor(snapshot, item)])).values()];
  for (const anchor of returnTo) resolveFocusAnchor(snapshot, anchor);
  return { target, returnTo };
}

function geometryError(expected, result, adaptive = false) {
  const positionMismatch = result.delta?.x > 2 || result.delta?.y > 2;
  const sizeMismatch = result.delta?.w > 2 || result.delta?.h > 2;
  const kind = positionMismatch && sizeMismatch ? 'position and size mismatch'
    : positionMismatch ? 'position mismatch'
      : sizeMismatch ? (adaptive ? 'size mismatch; cause unconfirmed' : 'size mismatch (check the application minimum window size)')
        : 'unverified geometry';
  return Object.assign(new Error(`window geometry postcondition failed for ${expected.app} (${expected.id}): expected ${JSON.stringify(result.expected)}, actual ${JSON.stringify(result.actual)}; ${kind}`), {
    code: 'SPACEWRIGHT_GEOMETRY_PENDING', positionOnly: positionMismatch && !sizeMismatch
  });
}

function framesAgree(previous, current) {
  return ['x', 'y', 'w', 'h'].every(axis => Math.abs(previous[axis] - current[axis]) <= 2);
}

function resizeEvidenceIssue({ window, space, display }) {
  if (!space.visible) return 'target Space is not visible';
  if (space.occupancyUnknown) return 'target Space occupancy is unconfirmed';
  if (window.display !== display.index) return 'window is no longer on the target display';
  if (!window.visible || window.hidden || window.minimized) return 'window is hidden or minimized';
  if (!window.frameVerified || window.axFrameUnavailable || window.frame.w <= 0 || window.frame.h <= 0) return 'window frame is unverified';
  if (window.nativeFullscreen || window.sticky) return 'window layout mode is no longer eligible';
  if (!window.movable || !window.resizable) return 'window no longer reports move and resize support';
  return null;
}

async function corroborateResizeEvidence(before, last, rediscover, error) {
  const reject = reason => {
    error.message += `; size evidence rejected: ${reason}`;
    throw error;
  };
  const check = sample => {
    if (before.desktop || sample.desktop) {
      const desktopIssue = desktopStateError(sample.desktop, before.desktop?.displayLayout);
      if (desktopIssue) reject(desktopIssue.message);
    }
    const issue = resizeEvidenceIssue(sample);
    if (issue) reject(issue);
    if (before.space.layout !== sample.space.layout) reject('target Space layout changed');
    if (JSON.stringify(before.space.windows) !== JSON.stringify(sample.space.windows)) reject('target Space occupancy changed');
  };
  check(before);
  if (!last) reject('no comparable frame after the acknowledged resize');
  check(last);
  let current = await rediscover();
  check(current);
  if (last.focus !== current.focus) reject('desktop focus changed during observation');
  if (!framesAgree(last.window.frame, current.window.frame)) {
    // Let transient frame changes settle using one additional read, without replaying the resize.
    const settled = await rediscover();
    check(settled);
    if (current.focus !== settled.focus) reject('desktop focus changed during observation');
    if (!framesAgree(current.window.frame, settled.window.frame)) reject('window frame did not stabilize');
    current = settled;
  }
  return current;
}

async function resizeWithFocusRetry({ before, resolve, apply, query, discover, mutate, retry, keepFocus, canRetainSandbox }, allowFocusRetry) {
  try {
    await apply(before);
  } catch (error) {
    if (error.code !== 'SPACEWRIGHT_GEOMETRY_PENDING' || !allowFocusRetry || before.space.visible) throw error;
    const snapshot = await discover();
    const next = resolve(snapshot);
    const context = !next.space.visible && resizeFocusContext(snapshot, next.space);
    if (!context) throw error;
    const { target, returnTo } = context;
    try { await retry(); }
    catch (budgetError) {
      if (canRetainSandbox && budgetError.code === 'SPACEWRIGHT_EXECUTION_BUDGET_EXHAUSTED' && budgetError.budget === 'commandRetry') {
        throw error;
      }
      throw budgetError;
    }
    const fresh = await discover();
    const { window: beforeFocus } = resolve(fresh);
    if (!resolveFocusAnchor(fresh, returnTo.at(-1)).focused || !resolveFocusAnchor(fresh, returnTo[0]).visible) throw error;
    let completed = false;
    try {
      await focusSpace(fresh, target, 'resize_focus', mutate);
      const focusedSnapshot = await discover().catch(focusError => {
        if (focusError.code === 'SPACEWRIGHT_DISCOVERY_INCOMPLETE') {
          focusError.frameBeforeResizeFocus = beforeFocus.frame;
        }
        throw focusError;
      });
      const focusedTarget = resolve(focusedSnapshot);
      if (!focusedTarget.space.focused || !focusedTarget.space.visible) throw error;
      await apply(focusedTarget);
      completed = true;
    } finally {
      if (!completed || !keepFocus) await restoreResizeFocus(query, target, returnTo, mutate);
    }
  }
}

export async function executePinnedWorkspace(plan,workspaceId,{discover: discoverState,discoverFocus,mutate,moveNativePosition,retryResize,retainSandboxGeometry,recordAdaptiveMinimum,recordAdaptiveRetention,createdSpaces={},registerCreated=async()=>{}}) {
  const byId=plan.workspaces.filter(w=>w.workspaceId===workspaceId);
  const matches=byId.length?byId:plan.workspaces.filter(w=>w.runtimeId===workspaceId);
  if(matches.length!==1)throw new Error('workspace outside fixed plan or runtime id is ambiguous');
  const workspace=matches[0];
  let uuid=workspace.targetSpace?.uuid || createdSpaces[workspace.workspaceId];
  const query = () => discoverState({ displayUuid: workspace.targetDisplay?.uuid, spaceUuid: uuid });
  const focusQuery = discoverFocus || query;
  const discover = async () => validatePlanObjects(plan, await query(), workspace.workspaceId);
  let snapshot=complete(await discover());
  const display=displayFor(snapshot,workspace.targetDisplay,uuid);
  const creating=!uuid;
  const occupancy = adaptiveOccupancyGuard(plan, workspace);
  if (occupancy) {
    const space = creating ? null : spaceFor(snapshot, uuid, [workspace.label, workspace.targetSpace?.label || '']);
    occupancy.verifyWorkspace(snapshot, space, display);
  }
  if(creating) {
    if(!plan.actions.some(a=>a.type==='ensure_space' && a.workspaceId===workspace.workspaceId) || snapshot.spaces.some(s=>s.label===workspace.label))throw new Error('unplanned Space creation; replan required');
    const before=new Set(snapshot.spaces.map(s=>s.uuid));
    let confirmedUuid;
    await mutate(['-m','space','--create',String(display.index)],{type:'ensure_space',workspaceId:workspace.workspaceId,targetDisplayUuid:display.uuid,reversible:false},s=>{
      const target=displayIdentity(s,workspace.targetDisplay);
      const added=s.spaces.filter(x=>!before.has(x.uuid));
      if (!added.length) return false;
      if (added.length!==1 || added[0].display!==target.index) throw new Error('created Space is ambiguous; replan required');
      confirmedUuid=added[0].uuid;
      return {createdSpaceUuid:confirmedUuid,targetDisplayUuid:display.uuid};
    });
    snapshot=complete(await discover());
    const added=snapshot.spaces.filter(s=>!before.has(s.uuid));
    if(added.length!==1 || added[0].uuid!==confirmedUuid || added[0].display!==displayFor(snapshot,workspace.targetDisplay).index)throw new Error('created Space is ambiguous; replan required');
    uuid=added[0].uuid;createdSpaces[workspace.workspaceId]=uuid;
    await registerCreated(createdSpaces);
    await mutate(['-m','space',String(added[0].index),'--label',workspace.label],{type:'label',workspaceId:workspace.workspaceId,spaceUuid:uuid,reversible:false},s=>s.spaces.find(x=>x.uuid===uuid)?.label===workspace.label);
  }
  const resolveSpace = current => spaceFor(current, uuid, [workspace.label, workspace.targetSpace?.label || '']);
  let initialSnapshot = creating ? null : snapshot;
  if(creating || plan.actions.some(a=>a.type==='set_space_layout' && a.workspaceId===workspace.workspaceId)) {
    const current = initialSnapshot || complete(await discover());
    const space = resolveSpace(current);
    occupancy?.verifyWorkspace(current, space, displayFor(current, workspace.targetDisplay, uuid));
    const layout = workspace.spaceLayout || 'float';
    initialSnapshot = null;
    await mutate(['-m','space',String(space.index),'--layout',layout],{type:'set_space_layout',workspaceId:workspace.workspaceId,spaceUuid:uuid,layout,reversible:false},s=>s.spaces.find(x=>x.uuid===uuid)?.layout===layout);
  }
  for(const action of plan.actions.filter(a=>a.workspaceId===workspace.workspaceId)) {
    if(action.type==='recover_space_label' || action.type==='move_space') {
      const current = initialSnapshot || complete(await discover());
      const space = resolveSpace(current);
      initialSnapshot = null;
      const operation=action.type==='move_space'?'--display':'--label';
      const currentDisplay=displayFor(current,workspace.targetDisplay,uuid);
      occupancy?.verifyWorkspace(current, space, currentDisplay);
      const value=operation==='--display'?String(currentDisplay.index):workspace.label;
      await mutate(['-m','space',String(space.index),operation,value],{type:action.type,spaceUuid:uuid,workspaceId:workspace.workspaceId,reversible:false},s=>{
        const live=spaceFor(s,uuid,[workspace.label,space.label]);
        return operation==='--display'?live.display===displayIdentity(s,workspace.targetDisplay).index:live.label===value;
      });
    }
  }
  const selected=plan.selectedWindows.filter(w=>w.workspaceId===workspace.workspaceId);
  const keepResizeFocus = plan.scope === 'workspace'
    && plan.actions.some(action => action.type === 'focus_workspace' && action.workspaceId === workspace.workspaceId);
  let preparedFocus;
  try {
    for(const expected of selected) {
      const actions=plan.actions.filter(a=>a.windowId===expected.id && a.workspaceId===workspace.workspaceId);
      const originalWindow = snapshot.windows.find(window => window.id === expected.id);
      if(creating && !actions.some(a=>a.type==='move_window'))actions.unshift({type:'move_window'});
      for(const action of actions) {
        const snapshot = initialSnapshot || complete(await discover());
        initialSnapshot = null;
        const current = snapshot.windows.find(w => w.id === expected.id);
        if(!sameWindowIdentity(expected,current) || !selectorResult(current,{windowId:expected.id,appNames:[expected.app],selector:expected.selector}).matches)throw new Error('planned window identity/precondition changed; replan required');
        const space=spaceFor(snapshot,uuid,[workspace.label,workspace.targetSpace?.label || '']);
        const display=displayFor(snapshot,workspace.targetDisplay,uuid);
        if (space.display !== display.index) throw new Error('planned target Space changed display; replan required');
        occupancy?.verifyWorkspace(snapshot, space, display);
        const intent = { type: action.type, workspaceId: workspace.workspaceId, role: expected.role,
          windowId: expected.id, identity: expected, spaceUuid: uuid, targetDisplayUuid: display.uuid,
          expectedManagedId: space.managedId, recoveryCandidate: current,
          recoverySpaceUuid: snapshot.spaces.find(s => s.index === current.space)?.uuid, reversible: true };
        if(action.type==='move_window') {
          if (current.space === space.index && current.display === display.index) continue;
          await mutate(['-m','window',String(expected.id),'--space',String(space.index)],intent,s=>{
            const destination=spaceFor(s,uuid,[workspace.label,space.label]);
            const target=displayFor(s,workspace.targetDisplay,uuid);
            const live=s.windows.find(w=>w.id===expected.id);
            if (!sameWindowIdentity(expected,live) || destination.display!==target.index) throw new Error('window or target Space changed during move confirmation');
            if (live.space!==destination.index || live.display!==target.index) return false;
            if (space.managedId != null && destination.managedId !== space.managedId) throw new Error('native Space identity changed during confirmation');
            occupancy?.checkChange(s, destination, target, expected.id, verifiedWindowFrame(live));
            return true;
          });
        } else if(action.type==='resize_window') {
          const commands=action.grid?[['--grid',action.grid]]:Object.entries(action.geometry || {}).map(([key,value])=>key==='grid'?['--grid',value]:[key==='move_abs'?'--move':'--resize',`abs:${value.replace(/^abs:/,'')}`]);
          let beforeCommand = snapshot;
          for(const [op,value] of commands) {
            const resolve = snapshot => {
              const space = spaceFor(complete(snapshot), uuid, [workspace.label]);
              const display = displayFor(snapshot, workspace.targetDisplay, uuid);
              const windows = snapshot.windows.filter(window => window.id === expected.id);
              const [window] = windows;
              if (windows.length !== 1 || !sameWindowIdentity(expected, window) || window.space !== space.index || space.display !== display.index) {
                throw new Error('planned resize window or Space changed; replan required');
              }
              const focus = snapshot.spaces.filter(candidate => candidate.focused).map(candidate => candidate.uuid).sort().join(',');
              return { space, display, window, focus, desktop: snapshot.desktop, snapshot };
            };
            const layout=op==='--grid'?{grid:value}:op==='--move'?{move_abs:value}:{resize_abs:value};
            let lastFailure;
            const checkChange = (before, after, actual = after.window.frame) => {
              if (!framesWithinTolerance(verifiedWindowFrame(before.window), actual)) {
                occupancy?.checkChange(after.snapshot, after.space, after.display, before.window.id, actual);
              }
            };
            let commandStart;
            const verify = s => {
              const current = resolve(s);
              checkChange(commandStart, current, verifiedWindowFrame(current.window));
              const result=geometryMatches(current.window,current.display,layout);
              if(!result.matches) {
                lastFailure = current;
                throw geometryError(expected, result, action.adaptive);
              }
              return true;
            };
            const geometryIntent = window => ({
              ...intent, recoveryCandidate:window, recoverySpaceUuid:uuid, geometry:action.grid || action.geometry
            });
            const issueGeometry = (operation, argument, window, confirm = verify) => {
              if (action.adaptive && operation === '--move' && window.axFrameUnavailable && window.pid > 1 && moveNativePosition) {
                const [x, y] = argument.slice(4).split(':').map(Number);
                return moveNativePosition(window, x, y, geometryIntent(window), confirm);
              }
              return mutate(['-m','window',String(expected.id),operation,argument], geometryIntent(window), confirm);
            };
            let correctedPosition = false;
            const apply = async before => {
              let {window,space,display} = before;
              occupancy?.verifyWorkspace(before.snapshot, space, display);
              if (action.adaptive && geometryMatches(window, display, layout).matches) return;
              if (action.adaptive && op === '--resize' && window.frameVerified && window.display === display.index) {
                const planned = geometryMatches(window, display, action.geometry).expected;
                const anchor = adaptiveResizeAnchor(window.frame, planned, display);
                if (anchor) {
                  checkChange(before, before, geometryMatches(window, display, anchor).expected);
                  await issueGeometry('--move', `abs:${anchor.move_abs}`, window, state => {
                    const current = resolve(state);
                    checkChange(before, current, verifiedWindowFrame(current.window));
                    const result = geometryMatches(current.window, current.display, anchor);
                    if (!result.matches) throw geometryError(expected, result);
                    return true;
                  });
                  // Measure size limits from the state after the position change.
                  before = resolve(await discover());
                  ({window,space,display} = before);
                }
              }
              commandStart = before;
              checkChange(before, before, geometryMatches(window, display, layout).expected);
              lastFailure = null;
              try { await issueGeometry(op,value,window); }
              catch (error) {
                const observeGrid = action.observeGridMinimum && op === '--grid' && space.visible && !error.positionOnly;
                if ((action.adaptive && op === '--resize' || observeGrid) && error.code === 'SPACEWRIGHT_GEOMETRY_PENDING') {
                  const current = await corroborateResizeEvidence(before, lastFailure, async () => resolve(await discover()), error);
                  const result = geometryMatches(current.window, current.display, layout);
                  if (result.matches) return;
                  if (observeGrid && (result.delta.x > 2 || result.delta.y > 2)) throw error;
                  const edge = clippedResizeAxes(result.actual, result.expected, display.frame);
                  if (edge.length) {
                    error.message = `display edge clipped ${edge.join(' and ')} for ${expected.app} (${expected.id}): expected ${JSON.stringify(result.expected)}, actual ${JSON.stringify(result.actual)}`;
                    throw error;
                  }
                  const focusChanged = before.focus !== current.focus;
                  const { id, app, processFingerprint } = expected;
                  const context = { workspaceId: workspace.workspaceId, role: action.role, identity: adaptiveWindowIdentity(expected),
                    displayUuid: display.uuid, spaceUuid: uuid, area: adaptiveArea(display) };
                  const minimum = observedResizeMinimum(window.frame, result.actual, result.expected);
                  if (minimum) {
                    if (!processFingerprint || !recordAdaptiveMinimum) {
                      error.message += '; size evidence rejected: persistent window identity or size recorder unavailable';
                      throw error;
                    }
                    const evidence = Object.fromEntries([['minWidth','w'], ['minHeight','h']]
                      .filter(([key]) => Object.hasOwn(minimum, key)).map(([key, axis]) => [key, {
                        operation: observeGrid ? 'grid' : 'resize_abs', exitCode: 0, before: window.frame[axis],
                        requested: result.expected[axis], observed: result.actual[axis], observedAt: new Date().toISOString()
                      }]));
                    const replan = await recordAdaptiveMinimum({ ...context, minimum, evidence }, result.actual);
                    error.message = `observed application size constraint for ${app} (${id}): ${JSON.stringify(minimum)}; saved for a fresh plan`;
                    if (focusChanged) error.message += '; desktop focus changed during resize';
                    if (replan !== false && !focusChanged) error.code = 'SPACEWRIGHT_ADAPTIVE_MINIMUM';
                    else error.message += '; preview or run the layout again';
                    throw error;
                  }
                  if (observeGrid) throw error;
                  if (framesAgree(window.frame, result.actual)) {
                    error.message = `resize acknowledged but the window remained unchanged for ${app} (${id}); size refusal unconfirmed`;
                    const role = workspace.windows?.find(item => item.role === action.role);
                    if (!focusChanged && role && !role.required && !creating && processFingerprint && recordAdaptiveRetention
                      && originalWindow?.frameVerified && originalWindow.space === current.space.index && originalWindow.display === display.index
                      && framesAgree(originalWindow.frame, result.actual)) {
                      await recordAdaptiveRetention({ ...context, frame: result.actual });
                      error.code = 'SPACEWRIGHT_ADAPTIVE_MINIMUM';
                    }
                  } else {
                    error.message = `resize changed the frame for ${app} (${id}), but the requested size was not confirmed; size refusal unconfirmed. Expected ${JSON.stringify(result.expected)}, actual ${JSON.stringify(result.actual)}`;
                  }
                  throw error;
                }
                if (op!=='--grid' || !error.positionOnly || !space.visible || !retryResize || correctedPosition) throw error;
                const current=resolve(await discover());
                const result=geometryMatches(current.window,current.display,layout);
                if (!current.space.visible || current.window.display !== current.display.index || !current.window.movable || !result.comparable) throw error;
                if (result.matches) return;
                if (!geometryError(expected,result).positionOnly) throw geometryError(expected,result);
                await retryResize();
                correctedPosition=true;
                const x = Math.round(result.expected.x), y = Math.round(result.expected.y);
                commandStart = current;
                const correction = { ...geometryIntent(current.window), positionCorrection: true };
                if (current.window.axFrameUnavailable && current.window.pid > 1 && moveNativePosition) {
                  await moveNativePosition(current.window, x, y, correction, verify);
                } else {
                  await mutate(['-m','window',String(expected.id),'--move',`abs:${x}:${y}`], correction, verify);
                }
              }
            };
            let start = beforeCommand || await discover();
            let before = resolve(start);
            if (action.focusBeforeResize && !before.space.visible && !preparedFocus) {
              start = await discover();
              before = resolve(start);
              if (!before.space.visible) {
                preparedFocus = resizeFocusContext(start, before.space);
                if (!preparedFocus) throw new Error('could not confirm focus for planned workspace resize');
                await focusSpace(start, preparedFocus.target, 'resize_focus', mutate);
                before = resolve(await discover());
              }
            }
            const canRetainSandbox = workspace.workspaceId === '__sandbox' && op === '--grid' && Boolean(retainSandboxGeometry);
            try {
              await resizeWithFocusRetry({
                before, resolve, apply, query:focusQuery, discover, mutate,
                retry:retryResize, keepFocus:keepResizeFocus, canRetainSandbox
              }, action.focusRetry === 'hidden_space_once' && Boolean(retryResize));
            } catch (error) {
              if (!canRetainSandbox || error.code !== 'SPACEWRIGHT_GEOMETRY_PENDING' && !error.frameBeforeResizeFocus) throw error;
              const { space, display, window } = resolve(await discover());
              if (space.layout !== 'float' || !hasVerifiedSandboxFrame(window, display)) throw error;
              if (error.frameBeforeResizeFocus && ['x', 'y', 'w', 'h'].some(key => window.frame[key] !== error.frameBeforeResizeFocus[key])) {
                throw error;
              }
              await retainSandboxGeometry({ identity: expected, spaceUuid: space.uuid,
                displayUuid: display.uuid, displayFrame: display.gridGeometry?.frame || display.frame, frame: window.frame, grid: value,
                expectedFrame: geometryMatches(window, display, { grid: value }).expected });
            }
            beforeCommand = null;
          }
        }
      }
    }
    if (occupancy) {
      const after = await discover();
      const space = resolveSpace(after);
      occupancy.verifyWorkspace(after, space, occupancy.resolveDisplay(after, uuid), true);
    }
  } finally {
    if (preparedFocus) await restoreResizeFocus(focusQuery, preparedFocus.target, preparedFocus.returnTo, mutate);
  }
  return createdSpaces;
}
function verifyAdaptiveFinalization(plan, snapshot, createdSpaces) {
  for (const workspace of plan.workspaces || []) {
    const occupancy = adaptiveOccupancyGuard(plan, workspace);
    if (!occupancy) continue;
    const uuid = workspace.targetSpace?.uuid || createdSpaces[workspace.workspaceId];
    const space = spaceFor(snapshot, uuid, [workspace.label]);
    occupancy.verifyWorkspace(snapshot, space, occupancy.resolveDisplay(snapshot, uuid), true);
  }
}

export async function executePinnedCleanup(plan,{discover,mutate,prepareCleanup=async()=>{},createdSpaces={}}) {
  for(const action of plan.actions.filter(a=>a.type==='remove_empty_space')) {
    await prepareCleanup();
    const snapshot=complete(await discover(plan.adaptiveLayouts?.length ? null : {}));
    verifyAdaptiveFinalization(plan, snapshot, createdSpaces);
    // Recheck the full placement set on each removal. Indices can change
    // between successive deletions, so bind each window through its UUID.
    for (const expected of plan.selectedWindows || []) {
      const workspace = plan.workspaces.find(w => w.workspaceId === expected.workspaceId);
      const uuid = workspace?.targetSpace?.uuid || createdSpaces[expected.workspaceId];
      const live = snapshot.windows.find(w => w.id === expected.id);
      const target = snapshot.spaces.find(s => s.uuid === uuid);
      if (!uuid || !target || !sameWindowIdentity(expected, live) || live.space !== target.index
        || live.display !== target.display || uuid === action.spaceUuid) {
        throw new Error('window placement changed before cleanup; replan required');
      }
    }
    const space=spaceFor(snapshot,action.spaceUuid,[action.label]);
    const display=snapshot.displays.find(d=>d.uuid===action.displayUuid);
    if(!display || space.display!==display.index)throw new Error('cleanup display changed; replan required');
    if(spaceProtectsCleanup(space))continue;
    if(snapshot.windows.some(w=>w.space===space.index && windowOccupiesSpace(w,plan.nonoccupyingGhostApps)))throw new Error('planned cleanup Space is occupied; retained');
    if(snapshot.spaces.filter(s=>s.display===space.display).length<=1)throw new Error('cleanup would remove the last surviving Space');
    await mutate(['-m','space',String(space.index),'--destroy'],{...action,reversible:false}, after => {
      if (after.completeness === 'complete') {
        complete(after);
        const displays = after.displays.filter(item => item.uuid === action.displayUuid && !item.ignored);
        if (displays.length !== 1) throw new Error('cleanup display changed during confirmation; replan required');
        if (!after.spaces.some(item => item.uuid === action.spaceUuid)) return true;
        const remaining = spaceFor(after, action.spaceUuid, [action.label]);
        if (remaining.display !== displays[0].index) {
          throw new Error('cleanup Space moved during confirmation; replan required');
        }
      }
      throw Object.assign(new Error('Space removal was not confirmed for the planned UUID'), { code: 'SPACEWRIGHT_SPACE_PENDING' });
    });
  }
}
export async function executePinnedFocus(plan, workspaceId, { discoverFocus, mutate, createdSpaces = {} }) {
  if (!plan.actions.some(action => action.type === 'focus_workspace' && action.workspaceId === workspaceId)) {
    throw new Error('workspace focus outside the fixed plan');
  }
  const workspace = plan.workspaces.find(item => item.workspaceId === workspaceId);
  if (!workspace) throw new Error('focus workspace outside the fixed plan');
  const snapshot = complete(await discoverFocus());
  await focusSpace(snapshot, {
    uuid: workspace.targetSpace?.uuid || createdSpaces[workspaceId],
    label: workspace.label,
    displayUuid: workspace.targetDisplay?.uuid
  }, 'workspace_focus', mutate);
}

export async function executePinnedOrder(plan,{discover,mutate,createdSpaces={}}) {
  if(!plan.actions.some(a=>a.type==='order_spaces'))return;
  const order=plan.actions.find(a=>a.type==='order_spaces');
  for(const displayUuid of new Set(plan.workspaces.map(w=>w.targetDisplay?.uuid).filter(Boolean))) {
    const workspaces=plan.workspaces.filter(w=>w.targetDisplay?.uuid===displayUuid && (w.targetSpace || createdSpaces[w.workspaceId]) && (!order.spaces || order.spaces.some(s=>s.workspaceId===w.workspaceId)));
    let previous=null;
    for(const workspace of workspaces) {
      const uuid=workspace.targetSpace?.uuid || createdSpaces[workspace.workspaceId];
      const snapshot = complete(await discover(plan.adaptiveLayouts?.length ? null : { displayUuid, spaceUuid: uuid }));
      verifyAdaptiveFinalization(plan, snapshot, createdSpaces);
      const display = displayFor(snapshot, workspace.targetDisplay, uuid);
      const space=spaceFor(snapshot,uuid,[workspace.label]);
      if(space.display!==display.index)throw new Error('order target display changed');
      if(previous) {
        const anchor=spaceFor(snapshot,previous,[...plan.workspaces.map(w=>w.label)]);
        if(space.index<anchor.index) {
          // Resolve both identities immediately before issue; never reuse an old index.
          await mutate(['-m','space',String(space.index),'--move',String(anchor.index)],{type:'order_spaces',spaceUuid:uuid,anchorUuid:previous,targetDisplayUuid:displayUuid,reversible:false},s=>{
            const target=spaceFor(s,uuid,[workspace.label]);
            const afterAnchor=spaceFor(s,previous,[anchor.label]);
            const current=s.displays.find(d=>d.uuid===displayUuid);
            if (!current || target.display!==current.index || afterAnchor.display!==current.index) throw new Error('order target display changed during confirmation');
            return target.index>afterAnchor.index;
          });
        }
      }
      previous=uuid;
    }
  }
}
