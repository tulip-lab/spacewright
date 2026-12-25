import { sameWindowIdentity } from './recovery.mjs';

export const WINDOWS_CHANGED = 'SPACEWRIGHT_WINDOWS_CHANGED';
export const WINDOWS_CHANGED_EXIT = 77;

// Tiny, unselected, non-resizable AX helper dialogs can be recreated as their parent
// moves (for example Electron's tiny "Window" surface). Keep them in discovery
// and occupancy checks, but not the immutable layout object census.
export function isObservationOverlay(window) {
  // These two accessory windows belong to the desktop test controller. Ordinary
  // system dialogs (including permission prompts) must still invalidate a plan.
  return window.app === 'ChatGPT'
    && (!window.bundleId || ['com.openai.codex', 'com.openai.chat'].includes(window.bundleId))
    && ['Computer Use', 'Computer Use Controls'].includes(window.title)
    && window.role === 'AXWindow' && window.subrole === 'AXSystemDialog'
    && window.hasAxReference && window.frameVerified && !window.resizable
    && !window.nativeFullscreen && window.frame.w > 0 && window.frame.w <= 600
    && window.frame.h > 0 && window.frame.h <= 400;
}
// AXHelpTag is a transient hover hint, not an application layout window. Require
// a verified, small, non-resizable surface; ordinary dialogs remain guarded.
export function isTransientTooltip(window) {
  return window.role === 'AXHelpTag' && !window.subrole
    && window.hasAxReference && window.frameVerified && !window.resizable
    && !window.nativeFullscreen && window.frame.w > 0 && window.frame.w <= 600
    && window.frame.h > 0 && window.frame.h <= 200;
}
export function executionCensus(windows,selected=[]) {
  const ids=new Set(selected.map(w=>typeof w==='number'?w:w.id));
  return windows.filter(w=>ids.has(w.id) || !w.ignoredDisplay && !isObservationOverlay(w) && !isTransientTooltip(w) && (w.role==='AXHelpTag' || w.resizable || w.subrole!=='AXDialog'
    || !w.frameVerified || !(w.frame.w>0 && w.frame.w<=100 && w.frame.h>0 && w.frame.h<=40)));
}

// Use the same object census at controller and executor boundaries. An ID alone
// is not an incarnation: apps can close a window and reuse its number.
export function assertWindowCensus(expected, windows, selected = []) {
  const current = executionCensus(windows, selected);
  const added = current.filter(w => !expected.some(saved => saved.id === w.id));
  const removed = expected.filter(saved => !current.some(w => w.id === saved.id));
  const changed = expected.filter(saved => {
    const live = current.find(w => w.id === saved.id);
    return live && !sameWindowIdentity(saved, live);
  });
  const duplicates = current.filter((w,index) => current.findIndex(candidate=>candidate.id===w.id)!==index);
  if (expected.length !== current.length || duplicates.length || added.length || removed.length || changed.length) {
    const changes = Object.fromEntries(Object.entries({added,removed,changed,duplicates})
      .map(([key,value]) => [key,value.map(({id,app})=>({id,app}))]));
    throw Object.assign(new Error(`global object census changed; replan required: ${JSON.stringify(changes)}. Some earlier actions may already have completed; once windows stop changing, rerun the same command to create a fresh plan.`), {
      censusChanges: changes,
      code: changed.length || duplicates.length ? undefined : WINDOWS_CHANGED
    });
  }
  return current;
}

function replanWindowError(window, detail, reason) {
  return Object.assign(new Error(`${window.app} window ${window.id}${window.role ? ` (${window.workspaceId}/${window.role})` : ''}: ${detail}; replan required`), {
    code: 'SPACEWRIGHT_REPLAN_SELECTION', windowChange: { windowId: window.id, app: window.app,
      workspaceId: window.workspaceId, role: window.role, reason }
  });
}

export function assertReplanSelections(before, after, effects = []) {
  const oldWindows = before.plan.preconditions.windows;
  const newWindows = after.plan.preconditions.windows;
  const duplicate = newWindows.find((window, index) => newWindows.findIndex(candidate => candidate.id === window.id) !== index);
  if (duplicate) throw replanWindowError(duplicate, 'window ID is duplicated', 'ambiguous_identity');
  const reused = oldWindows.find(old => newWindows.some(current => current.id === old.id && !sameWindowIdentity(old, current)));
  if (reused) throw replanWindowError(reused, 'application process or window identity changed', 'identity_changed');
  for (const old of before.plan.selectedWindows) {
    const role = before.plan.workspaces.find(workspace => workspace.workspaceId === old.workspaceId)?.windows.find(role => role.role === old.role);
    const current = after.plan.selectedWindows.find(window => window.id === old.id);
    const live = after.snapshot.windows.find(window => window.id === old.id);
    if (!current && live?.hasAxReference === false && role && !role.required && old.processFingerprint
      && sameWindowIdentity(old, live) && live.frameVerified && !live.minimized && !live.hidden && !live.sticky && !live.nativeFullscreen) {
      const previous = before.snapshot.windows.find(window => window.id === old.id);
      const origin = before.snapshot.spaces.find(space => space.index === previous?.space);
      const destination = after.snapshot.spaces.find(space => space.index === live.space);
      const verifiedMove = effects.some(effect => effect.type === 'move_window' && effect.status === 'verified_success'
        && effect.windowId === old.id && sameWindowIdentity(old, effect.identity) && destination?.uuid === effect.spaceUuid);
      const replacement = after.plan.selectedWindows.some(window => window.workspaceId === old.workspaceId && window.role === old.role
        && !before.plan.selectedWindows.some(previous => previous.id === window.id));
      if (!replacement && destination && !destination.ignoredDisplay && (destination.uuid === origin?.uuid || verifiedMove)) continue;
    }
    if (!current && !live) {
      const beforeRole = before.plan.selectedWindows.filter(window => window.workspaceId === old.workspaceId && window.role === old.role);
      const afterRole = after.plan.selectedWindows.filter(window => window.workspaceId === old.workspaceId && window.role === old.role);
      const replacements = afterRole.filter(window => !beforeRole.some(previous => previous.id === window.id));
      if (!replacements.length && (!role?.required || old.workspaceId === '__sandbox')) continue;
      // A uniquely selected replacement on the same Space is owned by the
      // same role only if the original app process is still the same.
      const previousWindow = before.snapshot.windows.find(window => window.id === old.id);
      const originalSpace = before.snapshot.spaces.find(space => space.index === previousWindow?.space);
      const replacement = replacements.length === 1 && after.snapshot.windows.find(window => window.id === replacements[0].id);
      const replacementSpace = replacement && after.snapshot.spaces.find(space => space.index === replacement.space);
      if (role && beforeRole.length === 1 && afterRole.length === 1 && originalSpace && replacementSpace?.uuid === originalSpace.uuid
        && old.processFingerprint && sameWindowIdentity({ ...old, id: replacement.id }, replacement)) continue;
    }
    if (current && (old.workspaceId !== current.workspaceId || old.role !== current.role)) {
      throw replanWindowError(old, `selection ownership changed to ${current.workspaceId}/${current.role}`, 'ownership_changed');
    }
    if (!current) {
      const detail = !live ? 'window closed or was replaced' : !live.hasAxReference ? 'Accessibility reference became unavailable'
        : role && selectorResult(live, role).reasons.length ? `window no longer matches its role (${selectorResult(live, role).reasons.join(', ')})`
          : 'window is no longer uniquely selected for its role';
      throw replanWindowError(old, `selection or ownership changed: ${detail}`, !live ? 'window_missing' : !live.hasAxReference ? 'ax_unavailable' : 'selection_changed');
    }
  }
}

export function selectorResult(window, desired) {
  const selector = desired.selector || {};
  const reasons = [];
  // Ignored displays are excluded as destinations, never as window sources.
  if (isObservationOverlay(window) && desired.windowId !== window.id && selector.subrole !== 'AXSystemDialog') reasons.push('observation_overlay');
  if (isTransientTooltip(window) && desired.windowId !== window.id && selector.role !== 'AXHelpTag') reasons.push('transient_tooltip');
  if (desired.windowId != null && window.id !== desired.windowId) reasons.push('fixed_window');
  if (desired.appNames.length && !desired.appNames.includes(window.app)) reasons.push('app_name');
  // Standard yabai snapshots do not expose a bundle identifier. Treat bundle IDs
  // as a stronger match only when discovery supplied one, while retaining the
  // portable app-name fallback used by the Fish runtime.
  const bundleId = window.bundleId || window.nativeBundleId;
  if (desired.requireBundleId && !bundleId) reasons.push('bundle_id_unavailable');
  if (desired.bundleIds?.length && bundleId && !desired.bundleIds.includes(bundleId)) reasons.push('bundle_id');
  if (desired.excludedWindowIds?.includes(window.id)) reasons.push('reserved_by_mode');
  if (window.orderedOut) reasons.push('ordered_out');
  if (window.minimized) reasons.push('minimized');
  if (window.hidden) reasons.push('hidden');
  if (window.sticky) reasons.push('sticky');
  if (window.nativeFullscreen && !desired.allowNativeFullscreen) reasons.push('native_fullscreen_requires_adapter');
  if (selector.movable === true && !window.movable) reasons.push('not_movable');
  if (selector.resizable === true && !window.resizable) reasons.push('not_resizable');
  if (selector.visible === true && !window.visible) reasons.push('not_visible');
  if (selector.non_empty_title === true && !window.title) reasons.push('empty_title');
  if (selector.title_include && !window.title.includes(selector.title_include)) reasons.push('title_missing_required_text');
  if (selector.title_exclude && window.title.includes(selector.title_exclude)) reasons.push('title_contains_excluded_text');
  if (selector.role && window.role !== selector.role) reasons.push('role');
  if (selector.subrole && window.subrole !== selector.subrole) reasons.push('subrole');
  return { matches: reasons.length === 0, reasons };
}

export function isUntitledSupportWindow(workspace, role, window) {
  return workspace.runner === 'gtd_support' && role.appKey === 'dia' && !role.required
    && role.appNames.includes(window.app) && window.hasAxReference === true && window.frameVerified
    && window.role === 'AXWindow' && window.subrole === 'AXStandardWindow' && !window.title.trim();
}

export function selectRole(windows, desired, { used = [], targetSpace = null } = {}) {
  const usedIds = new Set(used);
  const eligible = windows.filter((w) => w.hasAxReference !== false && selectorResult(w, desired).matches && !usedIds.has(w.id)).sort((a,b) => a.id-b.id);
  const title = desired.selector?.prefer_title;
  const titled = title ? eligible.filter(window => window.title.includes(title)) : [];
  const candidates = titled.length ? titled : eligible;
  const preferred = candidates.filter(window => window.space === targetSpace);
  const ambiguous = desired.cardinality !== 'many' && candidates.length > 1 && preferred.length !== 1;
  return { eligible, preferred, ambiguous, selected: ambiguous ? [] : desired.cardinality === 'many' ? eligible : [preferred[0] || candidates[0]].filter(Boolean) };
}

export function workspaceIsActive(snapshot, workspace) {
  const activation = workspace.activation || (workspace.runner === 'office_document' ? { type: 'windowPresent', role: 'primary' } : { type: 'always' });
  if (activation.type === 'always') return true;
  if (activation.type === 'anyWindowPresent') return workspace.windows.some(role=>snapshot.windows.some(window=>selectorResult(window,role).matches));
  if (activation.type !== 'windowPresent') return false;
  const watched = workspace.windows.find((window) => window.role === activation.role);
  return Boolean(watched && snapshot.windows.some(window=>selectorResult(window,watched).matches));
}

export function finalWindowOwners(workspaces, contextualApps = []) {
  const owners = new Map();
  for (const workspace of [...workspaces].reverse()) {
    for (const desiredWindow of workspace.windows) {
      if ((desiredWindow.ownership || 'lastApplicable') === 'independent') continue;
      if (!owners.has(desiredWindow.appKey)) owners.set(desiredWindow.appKey, workspace.workspaceId);
    }
  }
  for (const rule of contextualApps) {
    if (workspaces.some((workspace) => workspace.workspaceId === rule.ownerWorkspaceId)) owners.set(rule.appKey, rule.ownerWorkspaceId);
  }
  return owners;
}
