import { adaptiveArea, adaptivePlacementFrames, adaptiveRoles, solveAdaptiveLayout } from './adaptive-layout.mjs';
import { describeOccupancyConflicts, layoutOccupants, occupancyConflicts, spaceRelocationConflicts, verifiedWindowFrame } from './layout-occupancy.mjs';
import { createHash } from 'node:crypto';
import { selectorResult, selectRole,executionCensus,isObservationOverlay,isTransientTooltip,workspaceIsActive,finalWindowOwners,isUntitledSupportWindow } from './window-policy.mjs';
import { executionStepsFor } from './plan-backend.mjs';
import { DEFAULT_BUDGETS } from './execution-coordinator.mjs';
import { balanceColumns, growGrid, tileGrid, uncoveredArea, fitGroups, fittedFrame, frameFits, frameOverlap, overlapAllowed, roleGrid } from './layout-policy.mjs';
import { compileLayout,remapTallLayout,configuredWindows as windowsForVariant } from './config-v2.mjs';
import { cleanupCandidates, hasVerifiedSandboxFrame, sandboxWorkspace, spaceProtectsCleanup, variantLabels,windowOccupiesSpace } from './finalization-policy.mjs';
import { sameWindowIdentity } from './recovery.mjs';
import { sameAdaptiveWindowIdentity } from './adaptive-observations.mjs';
import { nativeOutlookLayout, optionalAxRecoveryWindows, preparationsFor, unavailableSupportWindows } from './adapter-preparation.mjs';
import { geometryForSpace, gridFrame } from './grid-geometry.mjs';
import { confirmedSetupFor, currentDisplayBindings } from './config-v3.mjs';

export const STATE_FORMAT_VERSION = 1;
export const PLAN_FORMAT_VERSION = 1;

const MODES = new Set(['solo', 'wide', 'tall']);
const clone = (value) => structuredClone(value);
const number = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const truthy = (value) => value === true;
const digest = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

function frame(value = {}) {
  return { x: number(value.x), y: number(value.y), w: number(value.w), h: number(value.h) };
}

function normalizedWindow(window) {
  return {
    id: number(window.id),
    pid: number(window.pid),
    processFingerprint: window.processFingerprint || null,
    app: String(window.app || ''),
    bundleId: String(window['bundle-id'] || window.bundleId || ''),
    title: String(window.title || ''),
    role: String(window.role || ''),
    subrole: String(window.subrole || ''),
    display: number(window.display),
    space: number(window.space),
    frame: frame(window.frame || {}),
    frameVerified: window.frameVerified !== false && ['x', 'y', 'w', 'h'].every(key => Number.isFinite(window.frame?.[key])),
    ...(window.nativeBundleId && { nativeBundleId: window.nativeBundleId }),
    ...(Number.isInteger(window.frontRank) && { frontRank: window.frontRank }),
    ...(window.orderedOut === true && { orderedOut: true }),
    ...(window.axFrameUnavailable === true && { axFrameUnavailable: true }),
    movable: truthy(window['can-move']),
    resizable: truthy(window['can-resize']),
    visible: window['is-visible'] !== false,
    minimized: truthy(window['is-minimized']),
    hidden: truthy(window['is-hidden']),
    sticky: truthy(window['is-sticky']),
    nativeFullscreen: truthy(window['is-native-fullscreen']),
    hasAxReference: window['has-ax-reference'] !== false
  };
}

export function normalizeSnapshot(raw = {}, machine = {}) {
  const bindings = currentDisplayBindings(raw, machine);
  const boundRoles = new Map(Object.entries(bindings).map(([role, uuid]) => [uuid, role]));
  const ignoredIndexes = new Set((raw.displays || []).filter(display => machine.displayKinds?.[display.uuid] === 'ignored').map(display => number(display.index)));
  const ignoredSpaces = new Set((raw.spaces || []).filter(space => ignoredIndexes.has(number(space.display))).map(space => number(space.index)));
  const displays = (raw.displays || []).map((display) => ({
    index: number(display.index),
    uuid: String(display.uuid || ''),
    ...(ignoredIndexes.has(number(display.index)) ? { ignored: true } : {}),
    role: boundRoles.get(display.uuid) || null,
    label: String(display.label || display.name || ''),
    frame: frame(display.frame),
    ...(display.gridGeometry ? {gridGeometry:{frame:frame(display.gridGeometry.frame),padding:Object.fromEntries(['top','bottom','left','right'].map(key=>[key,number(display.gridGeometry.padding?.[key])])),gap:number(display.gridGeometry.gap),...(display.gridGeometry.spaces ? { spaces: clone(display.gridGeometry.spaces) } : {})}} : {}),
    builtIn: truthy(display.builtIn ?? display['is-built-in']),
    visible: display['is-visible'] !== false,
    focused: truthy(display['has-focus']),
    spaces: (display.spaces || []).map(number)
  })).sort((a, b) => a.index - b.index);
  const windows = (raw.windows || []).map(window => ({...normalizedWindow(window),
    ...(ignoredIndexes.has(number(window.display)) || ignoredSpaces.has(number(window.space)) ? { ignoredDisplay: true } : {})
  })).sort((a, b) => a.id - b.id);
  const windowsBySpace = new Map();
  for (const window of windows) {
    const items = windowsBySpace.get(window.space) || [];
    items.push(window.id);
    windowsBySpace.set(window.space, items);
  }
  const spaces = (raw.spaces || []).map((space) => ({
    index: number(space.index),
    uuid: String(space.uuid || ''),
    ...(raw.desktop && space.id != null && { managedId: space.id }),
    display: number(space.display),
    ...(ignoredIndexes.has(number(space.display)) ? { ignoredDisplay: true } : {}),
    label: String(space.label || ''),
    layout: String(space.type || space.layout || ''),
    focused: truthy(space['has-focus']),
    visible: space['is-visible'] !== false,
    ...(space['is-visible'] === true && { visibleForCleanup: true }),
    ...(space['is-native-fullscreen'] === true && { nativeFullscreen: true }),
    ...(space.occupancyUnknown === true && { occupancyUnknown: true }),
    windows: windowsBySpace.get(number(space.index)) || []
  })).sort((a, b) => a.index - b.index);
  const completeness = raw.completeness || (raw.unavailable ? 'unavailable' : 'complete');
  const unavailable = completeness === 'unavailable';
  const snapshotCore = { formatVersion: STATE_FORMAT_VERSION, unavailable, completeness, missingQueries: raw.missingQueries || [], displays, spaces, windows };
  return {
    ...snapshotCore,
    snapshotId: digest(snapshotCore).slice(0, 20),
    capturedAt: raw.capturedAt || new Date().toISOString(),
    ...(raw.desktop && { desktop: raw.desktop }),
    ...(raw.queryTimeouts?.length && { queryTimeouts: raw.queryTimeouts }),
    ...(raw.message ? { message: String(raw.message) } : {})
  };
}

export function rebindSnapshotDisplays(snapshot, bindings) {
  const roles = new Map(Object.entries(bindings).map(([role, uuid]) => [uuid, role]));
  const displays = snapshot.displays.map(display => ({ ...display, role: roles.get(display.uuid) || null }));
  const { snapshotId, capturedAt, message, ...core } = snapshot;
  return { ...snapshot, displays, snapshotId: digest({ ...core, displays }).slice(0, 20) };
}

function targetDefinition(config, target = {}) {
  const kind = target.kind || (target.workspace ? 'workspace' : target.profile ? 'profile' : 'mode');
  if (kind === 'workspace') {
    const workspaceId = target.id || target.workspace;
    const mode = target.mode;
    if (!config.workspaces?.[workspaceId]) throw new Error(`unknown workspace “${workspaceId}”; choose an id from config.workspaces`);
    if (!MODES.has(mode) || !config.workspaces[workspaceId].variants?.[mode]) throw new Error(`workspace “${workspaceId}” has no ${mode || 'requested'} variant`);
    return { kind, id: workspaceId, mode, workspaceIds: [workspaceId] };
  }
  if (kind === 'profile') {
    const profileId = target.id || target.profile;
    const profile = config.profiles?.[profileId];
    if (!profile) throw new Error(`unknown profile “${profileId}”; choose an id from config.profiles`);
    const workspaceIds = profile.workspaces?.length
      ? [...profile.workspaces]
      : config.modes[profile.mode].displays.flatMap((display) => display.workspaceOrder);
    return { kind, id: profileId, mode: profile.mode, workspaceIds, profile: clone(profile) };
  }
  const mode = target.mode || target.id;
  if (!MODES.has(mode) || !config.modes?.[mode]) throw new Error(`unknown mode “${mode}”; expected solo, wide, or tall`);
  return { kind: 'mode', id: mode, mode, workspaceIds: config.modes[mode].displays.flatMap((display) => display.workspaceOrder) };
}

function sourceWorkspaceId(config, snapshot) {
  const focusedLabel = snapshot?.spaces?.find((space) => space.focused && !space.ignoredDisplay)?.label;
  if (!focusedLabel) return null;
  return Object.entries(config.workspaces || {}).find(([, workspace]) => Object.entries(workspace.variants || {}).some(([mode, variant]) => (
    variant.spaceLabel || `${workspace.spaceLabel}_${mode}`
  ) === focusedLabel))?.[0] || null;
}

export function buildDesiredState(config, runtime, target = {}, snapshot = null, options = {}) {
  const resolved = targetDefinition(config, target);
  const sourceWorkspace = sourceWorkspaceId(config, options.contextSnapshot ?? snapshot);
  const contextualRules = resolved.kind === 'workspace' ? [] : (runtime.modes?.[`work_${resolved.mode}`]?.contextual_apps || []);
  const sourceRuleIndex = contextualRules.findIndex((rule) => rule.workspace_ids.includes(sourceWorkspace));
  const fallbackFocusIndex = contextualRules.findIndex((rule) => rule.focus_owner === true);
  const focusRuleIndex = sourceRuleIndex >= 0 ? sourceRuleIndex : fallbackFocusIndex;
  const contextualApps = contextualRules.map((rule, index) => ({
    appKey: rule.app_key,
    workspaceIds: clone(rule.workspace_ids),
    ownerWorkspaceId: rule.workspace_ids.includes(sourceWorkspace) ? sourceWorkspace : rule.fallback_workspace_id,
    focusOwner: index === focusRuleIndex
  }));
  const placement = new Map();
  for (const display of config.modes[resolved.mode].displays) for (const workspaceId of display.workspaceOrder) placement.set(workspaceId, display.role);
  const workspaces = resolved.workspaceIds.map((workspaceId) => {
    const workspace = config.workspaces[workspaceId];
    const variant = workspace.variants[resolved.mode];
    const runtimeId = variant.command || `spacewright_${workspaceId}_${resolved.mode}`;
    const configuredWindows = windowsForVariant(config,workspaceId,resolved.mode);
    const runner = variant.runtime?.runner || 'generic_layout';
    const adaptiveLayout = variant.layout.type === 'adaptive' ? clone(variant.layout) : null;
    const resizableRoles = adaptiveLayout ? adaptiveRoles(adaptiveLayout) : null;
    const layout = compileLayout(variant.layout);
    const displayRole = placement.get(workspaceId);
    const displayUuid = options.displayBindings?.[displayRole];
    const isSidecar = options.displayKinds?.[displayUuid] === 'sidecar';
    const compiledLayout = resolved.mode === 'tall' && !isSidecar
      ? remapTallLayout(layout, config.settings?.tallTopPercent ?? 50) : layout;
    return {
      runtimeId,
      runner,
      adapter:variant.runtime?.runnerOptions?.adapter || null,
      workspaceId,
      name: workspace.name,
      mode: resolved.mode,
      label: variant.spaceLabel || `${workspace.spaceLabel}_${resolved.mode}`,
      spaceLayout:'float',
      displayRole,
      runtimeDisplayRole: variant.runtime?.displayRole || placement.get(workspaceId),
      activation: clone(variant.activation || (runner === 'office_document' ? { type: 'windowPresent', role: configuredWindows.find(w=>w.role==='primary')?.role || configuredWindows.find(w=>w.required)?.role || configuredWindows[0]?.role } : runner==='fixed_adapter'?{type:'anyWindowPresent'}:{ type: 'always' })),
      layout: compiledLayout,
      ...(adaptiveLayout && { adaptiveLayout }),
      primaryAloneLayout: clone(variant.runtime?.primaryAloneLayout || []),
      windows: configuredWindows.map((window) => {
        const portable = workspace.windows[window.role] || {};
        const appKey = window.app_key || portable.app;
        return {
          role: window.role,
          appKey,
          appNames: clone(config.apps?.[appKey]?.match?.appNames || []),
          bundleIds: clone(config.apps?.[appKey]?.match?.bundleIds || []),
          ...(config.apps?.[appKey]?.match?.requireBundleId && { requireBundleId: true }),
          required: Boolean(window.required),
          ownership: window.ownership || portable.ownership || 'lastApplicable',
          cardinality: window.cardinality || portable.cardinality || ((runner === 'gtd_support' && window.role === 'dia' || runner === 'office_document' && window.role === 'primary') ? 'many' : 'one'),
          selector: {
            ...clone(window.selector || portable.selector || {movable:true}),
            ...(compiledLayout.some(item=>item.role===window.role && (item.grid || item.resize_abs)) ? { resizable: true } : {}),
            ...(resizableRoles?.includes(window.role) ? { movable: true, resizable: true } : {})
          }
        };
      })
    };
  });
  const desired = {
    formatVersion: STATE_FORMAT_VERSION,
    target: { kind: resolved.kind, id: resolved.id, mode: resolved.mode },
    workspaces,
    oppositeVariants: variantLabels(config, resolved.workspaceIds, resolved.mode),
    labelOwners:Object.fromEntries(Object.values(config.workspaces).flatMap(w=>Object.entries(w.variants).map(([mode,v])=>v.spaceLabel || `${w.spaceLabel}_${mode}`)).map(label=>[label,Object.entries(config.workspaces).filter(([,w])=>Object.entries(w.variants).some(([mode,v])=>(v.spaceLabel || `${w.spaceLabel}_${mode}`)===label)).map(([id])=>id)])),
    cleanup: clone(runtime.modes?.[`work_${resolved.mode}`]?.cleanup || []),
    cleanupEmptySpaces: config.settings?.cleanupEmptySpaces || 'managed',
    postprocessors: clone(config.modes?.[resolved.mode]?.postprocessors || []),
    contextualApps,
    expansionShellBundleIds: config.settings?.expansionShellBundleIds || [],
    nonoccupyingGhostApps: ['word', 'powerpoint', 'input_source_pro']
      .flatMap((appKey) => config.apps?.[appKey]?.match?.appNames || []),
    orchestration: resolved.profile ? {
      displayProfile: resolved.profile.displayConfig?.profile || null,
      focusWorkspace: resolved.profile.focusBehaviour?.workspace || null,
      reconcile: resolved.profile.settings?.reconcile !== false
    } : {
      displayProfile: null,
      focusWorkspace: resolved.kind === 'workspace' ? resolved.id
        : contextualApps.find((rule) => rule.focusOwner)?.ownerWorkspaceId || null,
      reconcile: true
    },
    configDigest: digest(config),
    executionBudgets:clone(config.settings?.executionBudgets || {}),
    runtimeSourceDigest: runtime.generated?.source_sha256 || null
  };
  if (snapshot && resolved.kind === 'workspace' && config.settings?.respectModeOwnership) {
    // A shortcut must not claim another active workspace's windows. Resolve
    // against the full mode before limiting mutation to this one workspace.
    const mode = buildDesiredState(config, runtime, { kind: 'mode', mode: resolved.mode }, null,
      { ...options, contextSnapshot: options.contextSnapshot ?? snapshot });
    const global = compareState(snapshot, mode, {}, options);
    const [workspace] = workspaces;
    const claimed = new Map();
    for (const match of global.matches) {
      if (match.workspaceId === workspace.workspaceId) continue;
      for (const id of [...(match.selectedWindowIds || []), ...(match.retainedWindowIds || []), match.nativeWindowId]) {
        if (id != null) claimed.set(id, match.workspaceId);
      }
    }
    for (const role of workspace.windows) {
      const local = global.matches.find(m => m.workspaceId === workspace.workspaceId && m.role === role.role);
      if (local?.supersededByWorkspaceId) role.modeOwner = local.supersededByWorkspaceId;
      const excluded = snapshot.windows.filter(w => claimed.has(w.id) && selectorResult(w, role).matches);
      if (excluded.length) {
        role.excludedWindowIds = excluded.map(w => w.id);
        if (!role.required && !snapshot.windows.some(w => selectorResult(w, role).matches)) {
          role.modeOwner = claimed.get(excluded[0].id);
        }
      }
    }
  }
  if (snapshot && resolved.kind === 'mode') {
    // Sandbox must use the same display bindings as the final comparison.
    // Otherwise an unlabeled target Space cannot be inferred here, so an
    // ambiguous app window can be assigned to both a workspace and Sandbox.
    const displayBindings = Object.fromEntries(snapshot.displays.filter(display=>display.role).map(display=>[display.role,display.uuid]));
    const assignments = compareState(snapshot, desired, {displayBindings}, options);
    const reservedIds = new Set(assignments.matches.flatMap(match => [
      ...(match.selectedWindowIds || []), ...(match.retainedWindowIds || []),
      ...(match.nativeWindowId ? [match.nativeWindowId] : [])
    ]));
    for (const id of assignments.adaptiveOccupantIds || []) reservedIds.add(id);
    for (const window of snapshot.windows) {
      if (window.hidden || window.sticky || (!window.bundleId && !window.nativeBundleId
          && workspaces.some(w => w.windows.some(r => r.requireBundleId && r.appNames.includes(window.app))))) {
        reservedIds.add(window.id);
      }
    }
    const sandbox = sandboxWorkspace(snapshot, desired, runtime, reservedIds, options);
    if (sandbox) desired.workspaces.push(sandbox);
  }
  return { ...desired, desiredStateId: digest(desired).slice(0, 20) };
}


function normalizedFrame(windowFrame, displayFrame) {
  if (!displayFrame?.w || !displayFrame?.h) return null;
  return {
    x: (windowFrame.x - displayFrame.x) / displayFrame.w,
    y: (windowFrame.y - displayFrame.y) / displayFrame.h,
    w: windowFrame.w / displayFrame.w,
    h: windowFrame.h / displayFrame.h
  };
}

export function geometryMatches(window, display, layout, tolerance = 2) {
  if(window.frameVerified===false)return {comparable:false,matches:null,reason:'native window geometry unavailable'};
  if (layout?.move_abs || layout?.resize_abs) {
    const expected = gridFrame(display,layout.grid) || {...window.frame};
    if (layout.move_abs) [expected.x, expected.y] = layout.move_abs.replace(/^abs:/,'').split(':').map(Number);
    if (layout.resize_abs) [expected.w, expected.h] = layout.resize_abs.replace(/^abs:/,'').split(':').map(Number);
    const delta = Object.fromEntries(Object.keys(expected).map(k=>[k,Math.abs(expected[k]-window.frame[k])]));
    return {comparable:true,matches:Object.values(delta).every(v=>Number.isFinite(v) && v<=tolerance),expected,actual:window.frame,delta};
  }
  const expected = gridFrame(display,layout?.grid);
  const actual = window.frame;
  if (!expected || !actual) return { comparable: false, matches: null, expected, actual };
  const delta = Object.fromEntries(['x', 'y', 'w', 'h'].map((key) => [key, Math.abs(expected[key] - actual[key])]));
  return { comparable: true, matches: Object.values(delta).every((value) => value <= tolerance), expected, actual, delta };
}

function drift(code, severity, workspace, details = {}) {
  return { code, severity, workspaceId: workspace.workspaceId, label: workspace.label, ...details };
}

function matchingWindows(snapshot, desiredWindow, excludeSticky = false) {
  return snapshot.windows.map(window => ({
    window, result: excludeSticky && window.sticky ? { matches: false, reasons: ['sticky'] } : selectorResult(window, desiredWindow)
  }));
}

function emptyCleanupSpaces(snapshot, desired, bindings) {
  if (snapshot.completeness && snapshot.completeness !== 'complete') return [];
  if (desired.cleanupEmptySpaces === 'none' || desired.target.kind === 'workspace') return [];
  const occupants = snapshot.windows.filter((window) => windowOccupiesSpace(window, desired.nonoccupyingGhostApps || []));
  const ordinaryCount = (space) => occupants.filter((window) => window.space === space.index).length;
  const primaryDisplay = snapshot.displays.find((display) => display.uuid === bindings.primary);
  const firstPrimarySpace = primaryDisplay
    ? snapshot.spaces.filter((space) => space.display === primaryDisplay.index).sort((a, b) => a.index - b.index)[0]
    : null;
  // Only a leading unlabeled Space is Home. A later blank left between managed
  // workspaces is a cleanup candidate, matching the legacy shortcut policy.
  const home = firstPrimarySpace && !firstPrimarySpace.label ? firstPrimarySpace : null;
  const candidates = [];
  for (const display of snapshot.displays) {
    if (display.ignored) continue;
    const lane = snapshot.spaces.filter((space) => space.display === display.index).sort((a, b) => a.index - b.index);
    const survivor = lane.find((space) => home && space.uuid === home.uuid)
      || lane.find((space) => ordinaryCount(space) > 0)
      || lane[0];
    for (const space of lane) {
      if (!space.uuid || space.uuid === survivor?.uuid || ordinaryCount(space) > 0 || spaceProtectsCleanup(space)) continue;
      const managed = /^sandbox_(solo|wide|tall)$/.test(space.label);
      if (desired.cleanupEmptySpaces === 'managed' && !managed) continue;
      if (space.label && !managed) continue;
      candidates.push(space);
    }
  }
  return candidates.sort((a, b) => b.index - a.index);
}

function inferUnlabeledSpace(snapshot, workspace, expectedDisplay, owners, reservedSpaceUuids) {
  if (!expectedDisplay) return null;
  const candidateIndexes = new Set();
  for (const desiredWindow of workspace.windows) {
    if ((desiredWindow.ownership || 'lastApplicable') !== 'independent' && owners.get(desiredWindow.appKey) !== workspace.workspaceId) continue;
    const identitySelector={...desiredWindow,allowNativeFullscreen:true,selector:{...desiredWindow.selector,movable:false,resizable:false,visible:false}};
    for (const { window, result } of matchingWindows(snapshot, identitySelector)) {
      if (result.matches && windowOccupiesSpace(window) && !isUntitledSupportWindow(workspace, desiredWindow, window)) candidateIndexes.add(window.space);
    }
  }
  const candidates = snapshot.spaces.filter((space) => candidateIndexes.has(space.index)
    && space.display === expectedDisplay.index
    && !space.label
    && !reservedSpaceUuids.has(space.uuid));
  return candidates.length === 1 ? candidates[0] : null;
}

// Only compare normal, on-screen windows with trustworthy native order. Keep
// focus-dependent measurements outside the immutable command preconditions.
function visibilityReport(snapshot, matches) {
  const visible = snapshot.windows.filter(w => w.frameVerified && Number.isInteger(w.frontRank)
    && w.frame.w > 0 && w.frame.h > 0 && !w.orderedOut);
  if (!visible.length) return {};
  const visibility = [];
  for (const match of matches) for (const id of match.selectedWindowIds || []) {
    const win = visible.find(w => w.id === id);
    if (!win) continue;
    const above = visible.filter(w => w.frontRank < win.frontRank);
    const covers = above.map(w => w.frame);
    const screens = snapshot.displays.map(d => d.gridGeometry?.frame || d.frame);
    // Subtract the exposed part outside the union of usable screens.
    const exposed = rect => Math.max(0, uncoveredArea(rect, covers) - uncoveredArea(rect, [...covers, ...screens]));
    const area = exposed(win.frame);
    const title = { ...win.frame, h: Math.min(28, win.frame.h) };
    visibility.push({workspaceId: match.workspaceId, role: match.role, windowId: id,
      visiblePercent: Math.round(1000 * area / (win.frame.w * win.frame.h)) / 10,
      exposedArea: area, exposedTitleArea: exposed(title),
      coveringIds: above.filter(w => frameOverlap(win.frame, w.frame)).map(w => w.id)});
  }
  return {visibility};
}

export function compareState(snapshot, desired, machine = {}, options = {}) {
  const drifts = [];
  const matches = [];
  const adaptiveLayouts = [];
  const adaptiveOccupantIds = new Set();
  const earlierMoves = new Map();
  const addUnavailableDia = (workspace, role, windows, partiallyAvailable = false) => {
    drifts.push(drift('dia_window_unavailable', desired.target.kind === 'workspace' && !partiallyAvailable ? 'blocker' : 'warning', workspace, {
      role: role.role, windowIds: windows.map(window => window.id),
      message: `GTD Support: yabai cannot access ${windows.length} Dia window(s) (${windows.map(window => window.id).join(', ')}). Run spacewright repair-yabai to recover window references.`
    }));
  };
  for (const win of snapshot.windows || []) {
    if (win.bundleId || win.nativeBundleId || win.minimized || win.hidden || win.sticky) continue;
    const workspace = desired.workspaces.find(w => w.windows.some(role => role.requireBundleId && role.appNames.includes(win.app)));
    if (workspace) drifts.push(drift('window_identity_unavailable', 'warning', workspace, {
      windowId: win.id, role: workspace.windows.find(r => r.requireBundleId && r.appNames.includes(win.app)).role,
      message: `${win.app} (${win.id}) left in place because its bundle identifier is unavailable`
    }));
  }
  const bindings = options.displayBindings ?? currentDisplayBindings(snapshot, machine);
  const usedWindowIds = new Set();
  for(const label of new Set(desired.workspaces.map(w=>w.label))) {
    const claims=desired.workspaces.filter(w=>w.label===label);
    if(claims.length>1)drifts.push({code:'space_label_claim_duplicate',severity:'blocker',label,workspaceIds:claims.map(w=>w.workspaceId)});
  }
  if (snapshot.completeness && snapshot.completeness !== 'complete') drifts.push({ code: 'discovery_incomplete', severity: 'blocker', missingQueries: snapshot.missingQueries });
  if (options.desktopIssue) drifts.push({ code: options.desktopIssue.code, severity: 'blocker', message: options.desktopIssue.message });
  if (options.pendingRecovery) drifts.push(options.pendingRecovery);
  if (snapshot.unavailable) drifts.push({ code: 'snapshot_unavailable', severity: 'blocker', message: snapshot.message || 'live state is unavailable' });
  for(const preparation of preparationsFor(snapshot,desired).filter(p=>p.type==='observe_space' && !p.bestEffort)) {
    drifts.push({code:'window_ax_reference_missing',severity:'change',spaceUuid:preparation.spaceUuid,windowIds:preparation.windows.map(w=>w.id)});
  }
  const activeWorkspaces = desired.workspaces.filter((workspace) => {
    const active = workspaceIsActive(snapshot, workspace);
    if (!active) {
      const watched = workspace.windows.find(role => role.role === workspace.activation?.role);
      const unavailable = unavailableSupportWindows(snapshot, workspace, watched);
      drifts.push(drift('workspace_inactive', 'warning', workspace, { reason: unavailable.length ? 'window_ax_reference_missing' : 'primary_window_missing' }));
      if (unavailable.length) addUnavailableDia(workspace, watched, unavailable);
    }
    return active;
  });
  const owners = finalWindowOwners(activeWorkspaces, desired.contextualApps || []);
  const reservedSpaceUuids = new Set();
  const resolvedSpaces = new Map();
  for (const workspace of activeWorkspaces) {
    const plannedRegions = [];
    const expectedUuid = bindings[workspace.displayRole] || null;
    let expectedDisplay = expectedUuid ? snapshot.displays.find((display) => display.uuid === expectedUuid) : null;
    if (!expectedUuid) drifts.push(drift('display_binding_missing', 'blocker', workspace, { displayRole: workspace.displayRole }));
    else if (!expectedDisplay || expectedDisplay.ignored) drifts.push(drift('display_disconnected', 'blocker', workspace, { displayRole: workspace.displayRole, displayUuid: expectedUuid }));
    const labeledSpaces = snapshot.spaces.filter((space) => space.label === workspace.label);
    if (labeledSpaces.length > 1) drifts.push(drift('space_label_duplicate', 'blocker', workspace, { spaces: labeledSpaces.map((space) => space.uuid) }));
    let targetSpace = labeledSpaces[0] || null;
    if (targetSpace?.ignoredDisplay) drifts.push(drift('space_on_ignored_display', 'blocker', workspace, { spaceUuid: targetSpace.uuid }));
    if (!targetSpace) {
      const hintedUuid = options.spaceLabelHints?.[workspace.label];
      const hintedSpace = hintedUuid ? snapshot.spaces.find((space) => space.uuid === hintedUuid && !space.ignoredDisplay && !space.label && !reservedSpaceUuids.has(space.uuid)) : null;
      targetSpace = hintedSpace || inferUnlabeledSpace(snapshot, workspace, expectedDisplay, owners, reservedSpaceUuids);
      if (targetSpace) drifts.push(drift('space_label_missing', 'change', workspace, { displayRole: workspace.displayRole, spaceUuid: targetSpace.uuid, spaceIndex: targetSpace.index }));
      else drifts.push(drift('space_missing', 'change', workspace, { displayRole: workspace.displayRole }));
    }
    if (targetSpace) {
      reservedSpaceUuids.add(targetSpace.uuid);
      resolvedSpaces.set(workspace.workspaceId, targetSpace);
    }
    if (targetSpace && expectedDisplay && targetSpace.display !== expectedDisplay.index) drifts.push(drift('space_on_wrong_display', 'change', workspace, { spaceUuid: targetSpace.uuid, actualDisplay: targetSpace.display, expectedDisplay: expectedDisplay.index }));
    if(targetSpace?.layout && targetSpace.layout!==(workspace.spaceLayout || 'float'))drifts.push(drift('space_layout_mismatch','change',workspace,{spaceUuid:targetSpace.uuid,layout:workspace.spaceLayout || 'float'}));
    expectedDisplay = geometryForSpace(expectedDisplay, targetSpace?.uuid);
    const fitEnabled = !desired.orchestration?.displayProfile || options.displayPrepared;
    const assignedRoles = [];
    const helper = workspace.windows.find(role => role.role === 'helper'
      && (role.ownership === 'independent' || owners.get(role.appKey) === workspace.workspaceId));
    const nativeOutlook = fitEnabled && labeledSpaces.length === 1
      ? nativeOutlookLayout(snapshot, workspace, helper, targetSpace, expectedDisplay) : null;
    for (const desiredWindow of workspace.windows) {
      const candidates = matchingWindows(snapshot, desiredWindow, Boolean(workspace.adaptiveLayout));
      const ownership = desiredWindow.ownership || 'lastApplicable';
      const cardinality = desiredWindow.cardinality || ((workspace.runner === 'gtd_support' && desiredWindow.role === 'dia' || workspace.runner === 'office_document' && desiredWindow.role === 'primary') ? 'many' : 'one');
      const owner = desiredWindow.modeOwner || (ownership === 'independent' ? workspace.workspaceId : owners.get(desiredWindow.appKey));
      if (owner !== workspace.workspaceId) {
        if (desiredWindow.modeOwner) drifts.push(drift('window_reserved_by_mode', 'warning', workspace, {
          role: desiredWindow.role, owner, message: `${workspace.label}: ${desiredWindow.role} reserved for ${owner} by mode ownership`
        }));
        matches.push({
          workspaceId: workspace.workspaceId,
          role: desiredWindow.role,
          required: desiredWindow.required,
          selectedWindowId: null,
          candidates: candidates.filter(({ result }) => result.matches).map(({ window }) => window.id),
          rejected: [],
          supersededByWorkspaceId: owner
        });
        continue;
      }
      const nativeHelper = desiredWindow === helper && nativeOutlook;
      const retained = candidates.filter(({ window }) => isUntitledSupportWindow(workspace, desiredWindow, window)).map(({ window }) => window.id);
      const selectable = retained.length || workspace.adaptiveLayout
        ? snapshot.windows.filter(window => !retained.includes(window.id) && (!workspace.adaptiveLayout || !window.sticky))
        : snapshot.windows;
      const { eligible, selected, ambiguous } = selectRole(nativeHelper ? [] : selectable,
        { ...desiredWindow, cardinality }, { used: usedWindowIds, targetSpace: targetSpace?.index });
      const match = {
        workspaceId: workspace.workspaceId,
        role: desiredWindow.role,
        required: desiredWindow.required,
        selectedWindowId: selected[0]?.id || null,
        selectedWindowIds: selected.map((window) => window.id),
        candidates: candidates.filter(({ result }) => result.matches).map(({ window }) => window.id),
        rejected: candidates.filter(({ window, result }) => !result.matches && desiredWindow.appNames.includes(window.app)).map(({ window, result }) => ({ windowId: window.id, reasons: result.reasons }))
      };
      matches.push(match);
      if (retained.length) {
        match.retainedWindowIds = retained;
        drifts.push(drift('untitled_support_window_retained', 'warning', workspace, {
          role: desiredWindow.role, windowIds: retained,
          message: `${workspace.label}: left ${retained.length} untitled Dia window(s) in place`
        }));
      }
      if (ambiguous) {
        match.retainedWindowIds = [...retained, ...eligible.map(window => window.id)];
        drifts.push(drift('window_match_ambiguous', desiredWindow.required ? 'blocker' : 'warning', workspace, {
          role: desiredWindow.role, candidateWindowIds: eligible.map(window => window.id)
        }));
        continue;
      }
      if (nativeHelper) {
        match.nativeWindowId = nativeOutlook.window.id;
        match.retainedWindowIds = nativeOutlook.candidateWindowIds;
        if (!nativeOutlook.matches) drifts.push(drift('outlook_layout_held', 'warning', workspace, {
          role: 'helper', windowId: nativeOutlook.window.id,
          message: 'GTD Mail: kept the existing layout because Outlook is on this Space but its region is unverified'
        }));
        continue;
      }
      const orderedOut = desiredWindow.required ? [] : match.rejected.filter(item =>
        item.reasons.length === 1 && item.reasons[0] === 'ordered_out');
      if (orderedOut.length) {
        drifts.push(drift('optional_windows_unavailable', 'warning', workspace, {
          role: desiredWindow.role, windowIds: orderedOut.map(item => item.windowId),
          message: `${workspace.label}: skipped ${desiredWindow.role} because macOS reports the window is ordered out`
        }));
      }
      const unavailableDia = unavailableSupportWindows(snapshot, workspace, desiredWindow);
      const unavailable = desiredWindow.required || unavailableDia.length ? [] : snapshot.windows.filter(window =>
        desiredWindow.appNames.includes(window.app) && !window.ignoredDisplay && !window.hidden
        && window.hasAxReference === false && window.frameVerified && !window.minimized && !window.sticky
        && !window.nativeFullscreen && window.frame.w > 0 && window.frame.h > 0);
      const outlookUnavailable = !selected.length && !desiredWindow.required && workspace.runner === 'primary_helper'
        && desiredWindow.role === 'helper' && desiredWindow.appKey === 'outlook'
        && (options.runningApps?.has('Microsoft Outlook')
          || options.attemptedOptionalWindows?.has(`${workspace.workspaceId}:${desiredWindow.role}:refresh_app`)
          || snapshot.windows.some(window => desiredWindow.appNames.includes(window.app) && !window.minimized && !window.sticky
            && window.frameVerified && window.frame.w > 0 && window.frame.h > 0));
      if (unavailableDia.length) {
        addUnavailableDia(workspace, desiredWindow, unavailableDia, selected.length > 0);
      } else if (unavailable.length) {
        drifts.push(drift('optional_windows_unavailable', 'warning', workspace, {
          role: desiredWindow.role, windowIds: unavailable.map(window => window.id),
          message: `${workspace.label}: ${desiredWindow.role} window is present but yabai has no accessibility reference`
        }));
      }
      if (!selected.length) {
        if (outlookUnavailable) drifts.push(drift('outlook_window_unavailable', 'warning', workspace, {
          role: desiredWindow.role, message: 'Microsoft Outlook has no window that yabai can control'
        }));
        if (retained.length || orderedOut.length || unavailableDia.length || unavailable.length) continue;
        // Warnings participate in the plan digest. Keep transient helpers in
        // the diagnostic census without attributing their limits to the app.
        const rejectedReasons = [...new Set(match.rejected.flatMap(({ reasons }) =>
          reasons.includes('observation_overlay') || reasons.includes('transient_tooltip') ? [] : reasons))].sort();
        drifts.push(drift(desiredWindow.required ? 'required_window_missing' : 'optional_window_missing', desiredWindow.required ? 'blocker' : 'warning', workspace, {
          role: desiredWindow.role, appKey: desiredWindow.appKey,
          ...(rejectedReasons.length ? { rejectedReasons } : {})
        }));
        continue;
      }
      for (const window of selected) usedWindowIds.add(window.id);
      assignedRoles.push({ desiredWindow, selected, match });
    }

    const roleSelections = Object.fromEntries(assignedRoles.map(({ desiredWindow, selected }) => [
      desiredWindow.role, selected.map(window => window.id)
    ]));
    if (nativeOutlook) roleSelections.helper = [nativeOutlook.window.id];
    const observedMinimums = {};
    const heldRoles = [];
    if (expectedDisplay && (workspace.adaptiveLayout || workspace.runner === 'generic_layout')) {
      const area = JSON.stringify(adaptiveArea(expectedDisplay));
      for (const { desiredWindow, selected } of assignedRoles) {
        if (selected.length !== 1) continue;
        const observations = options.adaptiveMinimums?.filter(entry => entry.configDigest === desired.configDigest && entry.workspaceId === workspace.workspaceId
          && entry.role === desiredWindow.role && entry.displayUuid === expectedDisplay.uuid
          && entry.spaceUuid === targetSpace?.uuid
          && JSON.stringify(entry.area) === area
          && sameAdaptiveWindowIdentity(entry.identity, selected[0]));
        if (observations?.length) observedMinimums[desiredWindow.role] = Object.fromEntries(['minWidth', 'minHeight']
          .map(key => [key, Math.max(0, ...observations.map(item => Number.isSafeInteger(item.minimum?.[key]) ? item.minimum[key] : 0))]));
        const window = selected[0];
        if (!desiredWindow.required && window?.frameVerified && window.space === targetSpace?.index
          && options.adaptiveRetentions?.some(entry => entry.workspaceId === workspace.workspaceId
            && entry.role === desiredWindow.role && entry.spaceUuid === targetSpace?.uuid && entry.displayUuid === expectedDisplay.uuid
            && JSON.stringify(entry.area) === area && sameAdaptiveWindowIdentity(entry.identity, window)
            && JSON.stringify(entry.frame) === JSON.stringify(window.frame))) heldRoles.push(desiredWindow.role);
      }
    }
    let adaptation = null;
    const adaptiveDisplay = workspace.adaptiveLayout && fitEnabled && expectedDisplay;
    const movingSpace = adaptiveDisplay && targetSpace && targetSpace.display !== adaptiveDisplay.index;
    const occupants = adaptiveDisplay ? layoutOccupants(snapshot, targetSpace, adaptiveDisplay, desired.nonoccupyingGhostApps) : [];
    for (const occupant of occupants) adaptiveOccupantIds.add(occupant.windowId);
    const movesEarlier = windowId => earlierMoves.has(windowId) && earlierMoves.get(windowId) !== targetSpace?.uuid;
    const departing = movingSpace ? [...earlierMoves.keys()].filter(movesEarlier) : [];
    if (adaptiveDisplay && assignedRoles.length) {
      const checkOccupancy = regions => {
        const placed = new Set(regions.flatMap(({ role }) => roleSelections[role]));
        // Workspace steps run in desired order, including Sandbox last.
        // Only a specific earlier move to a different Space can release a resident.
        const obstacles = occupants.filter(({ windowId }) => !placed.has(windowId) && !movesEarlier(windowId));
        const origins = {};
        const relocationConflicts = movingSpace
          ? spaceRelocationConflicts(snapshot, targetSpace, desired.nonoccupyingGhostApps, new Set([...departing, ...placed])) : [];
        const geometryConflicts = regions.flatMap(({ role, frame }) => {
          const window = snapshot.windows.find(item => item.id === roleSelections[role][0]);
          const current = verifiedWindowFrame(window);
          if (!current) return [{ windowId: window.id, app: window.app, reason: 'geometry unverified' }];
          const resident = targetSpace?.index === window.space && !movingSpace;
          origins[window.id] = resident ? current : null;
          const arrival = resident ? [] : [window.display === expectedDisplay.index && !movingSpace ? current : null];
          const frames = adaptivePlacementFrames(arrival.includes(null) ? null : current, frame, expectedDisplay);
          return occupancyConflicts(targetSpace, obstacles, resident ? current : null, [...arrival, ...frames]);
        });
        const conflicts = [...relocationConflicts, ...geometryConflicts];
        return conflicts.length
          ? { conflicts: [...new Map(conflicts.map(item => [JSON.stringify(item), item])).values()],
            message: describeOccupancyConflicts(workspace.label, targetSpace?.uuid, conflicts) }
          : { obstacles, origins };
      };
      adaptation = solveAdaptiveLayout(workspace.adaptiveLayout, expectedDisplay, roleSelections,
        assignedRoles.filter(item => item.desiredWindow.required).map(item => item.desiredWindow.role),
        { observed: observedMinimums, holdRoles: heldRoles, checkOccupancy });
    }
    if (movingSpace && !adaptation?.candidate) {
      const conflicts = spaceRelocationConflicts(snapshot, targetSpace, desired.nonoccupyingGhostApps, new Set(departing));
      if (conflicts.length) drifts.push(drift('adaptive_space_move_blocked', 'blocker', workspace, {
        spaceUuid: targetSpace.uuid, conflicts, message: describeOccupancyConflicts(workspace.label, targetSpace.uuid, conflicts)
      }));
    }
    if (adaptation) adaptiveLayouts.push({ workspaceId: workspace.workspaceId, ...adaptation });
    let effectiveLayout = adaptation ? adaptation.regions.map(({ role, frame, overlapWith }) => ({
      role, resize_abs: `${frame.w}:${frame.h}`, move_abs: `${frame.x}:${frame.y}`, overlapWith
    })) : workspace.layout.map(region => {
      const minimum = observedMinimums[region.role];
      if (!minimum || !region.grid || !region.fit) return region;
      const fit = { ...region.fit };
      for (const axis of ['minWidth', 'minHeight']) {
        if (minimum[axis] > (fit[axis] || 0)) fit[axis] = minimum[axis];
      }
      return { ...region, fit };
    });
    if (!workspace.adaptiveLayout && fitEnabled && expectedDisplay) {
      effectiveLayout = balanceColumns(effectiveLayout, roleSelections, expectedDisplay);
    }
    const grouped = !workspace.adaptiveLayout && fitEnabled && expectedDisplay ? fitGroups(effectiveLayout, roleSelections, expectedDisplay) : new Map();
    for (const { desiredWindow, selected, match } of assignedRoles) {
      const retainWindow = id => {
        match.retainedWindowIds = [...(match.retainedWindowIds || []), id];
        match.selectedWindowIds = match.selectedWindowIds.filter(windowId => windowId !== id);
        match.selectedWindowId = match.selectedWindowIds[0] ?? null;
      };
      if (adaptation?.retained.includes(desiredWindow.role)) {
        const reasons = adaptation.rejected.map(item => item.needed
          ? `${item.id} needs ${item.needed.w}×${item.needed.h}` : `${item.id} blocked by ${item.message}`);
        const conflicts = adaptation.candidate ? [] : adaptation.rejected.flatMap(item => item.conflicts || []);
        drifts.push(drift('adaptive_window_retained', desiredWindow.required ? 'blocker' : 'warning', workspace, {
          role: desiredWindow.role, windowIds: selected.map(window => window.id),
          ...(conflicts.length && { conflicts }),
          message: heldRoles.includes(desiredWindow.role)
            ? `${workspace.label}: ${desiredWindow.role} stayed in place after an acknowledged resize left it unchanged; size refusal unconfirmed${adaptation.candidate ? '' : ` (${reasons.join(', ')})`}`
            : `${workspace.label}: ${desiredWindow.role} has no slot in ${adaptation.candidate || 'a fitting layout'} (${[adaptation.area.w + '×' + adaptation.area.h + ' available', ...reasons].join(', ')})`
        }));
        if (!desiredWindow.required) for (const window of selected) retainWindow(window.id);
        continue;
      }
      if (workspace.runner === 'primary_helper' && desiredWindow.role === 'primary' && nativeOutlook && !nativeOutlook.matches) {
        for (const window of selected) retainWindow(window.id);
        continue;
      }
      const groupChoice = grouped.get(desiredWindow.role);
      if (groupChoice === 'unavailable') {
        drifts.push(drift('window_group_does_not_fit', desiredWindow.required ? 'blocker' : 'warning', workspace, {
          role: desiredWindow.role, message: `${workspace.label}: ${desiredWindow.role} was left in place because neither group layout fits`
        }));
        if (!desiredWindow.required) for (const window of selected) retainWindow(window.id);
        continue;
      }
      const layout = effectiveLayout.find((item) => item.role === desiredWindow.role);
      for (const [index, window] of selected.entries()) {
        let grid = roleGrid({ ...workspace, mode: workspace.mode || desired.target.mode }, desiredWindow.role, selected, index, roleSelections);
        const display = expectedDisplay || geometryForSpace(snapshot.displays.find((display) => display.index === window.display), targetSpace?.uuid);
        if (targetSpace && layout?.expandWhenAbsent && grid === layout.expandWhenAbsent.grid) {
          const base = gridFrame(display, layout.grid);
          const expanded = gridFrame(display, grid);
          const occupied = snapshot.windows.find(other => {
            // Only disregard a proven non-interactive surface for expansion.
            // Never relax the more conservative Space cleanup census.
            const knownShell = other.nativeBundleId && desired.expansionShellBundleIds?.includes(other.nativeBundleId);
            if ((targetSpace.visible || knownShell) && other.visible === false && other.hasAxReference === false && other.frameVerified
              && !other.movable && !other.resizable && !other.role && !other.subrole && !other.title
              && !other.hidden && !other.minimized && !other.nativeFullscreen) return false;
            if (layout.tileMany && selected.some(member => member.id === other.id)) return false;
            if (other.id === window.id || other.space !== targetSpace.index || other.minimized
              || !windowOccupiesSpace(other, desired.nonoccupyingGhostApps)) return false;
            if (!other.frameVerified || !base || !expanded) return true;
            const added = frameOverlap(expanded, other.frame);
            const existing = frameOverlap(base, other.frame);
            return added && (!existing || added.width > existing.width + 2 || added.height > existing.height + 2);
          });
          if (occupied) {
            grid = layout.grid;
            drifts.push(drift('window_expansion_occupied', 'warning', workspace, {
              role: desiredWindow.role, windowId: window.id, occupantId: occupied.id,
              message: `${workspace.label}: ${desiredWindow.role} cannot expand over ${occupied.app} (${occupied.id})`
            }));
          }
        }
        const hermesHook=desired.target.kind==='mode' && desired.postprocessors?.some(h=>h.name==='gtd_ai_expand_hermes_when_alone');
        if (hermesHook && desiredWindow.appKey==='hermes' && Object.values(roleSelections).flat().length===1
          && !snapshot.windows.some(w=>w.space===targetSpace?.index && w.id!==window.id && windowOccupiesSpace(w,desired.nonoccupyingGhostApps))) grid='1:1:0:0:1:1';
        if (groupChoice === 'normal') grid = layout.grid;
        if (groupChoice === 'fallback') {
          grid = layout.fit.fallbackGrid;
          drifts.push(drift('window_layout_fallback', 'warning', workspace, { role: desiredWindow.role, windowId: window.id, grid }));
        }
        if (fitEnabled && display && layout?.fit?.growWithin && grid === layout.grid) {
          const adjusted = growGrid(display, grid, layout.fit);
          if (adjusted !== grid) {
            grid = adjusted;
            drifts.push(drift('window_layout_fallback', 'warning', workspace, { role: desiredWindow.role, windowId: window.id, grid }));
          }
        }
        if (layout?.tileMany && selected.length > 1 && grid) {
          grid = tileGrid(display, grid, layout.fit, selected.length, index);
        }
        let expectedGeometry = {...layout, ...(grid ? {grid} : {})};
        if(workspace.adapter==='coding_control' && expectedGeometry.move_abs && expectedDisplay) {
          const [x,y]=expectedGeometry.move_abs.replace(/^abs:/,'').split(':').map(Number);
          expectedGeometry.move_abs=`${expectedDisplay.frame.x+x}:${expectedDisplay.frame.y+y}`;
        }
        const fit = fitEnabled ? layout?.fit : null;
        const geometryFor = region => {
          const frame = fit?.aspectRatio && fittedFrame(gridFrame(display, region.grid), fit);
          return frame ? { move_abs: `${frame.x}:${frame.y}`, resize_abs: `${frame.w}:${frame.h}` } : region;
        };
        if (fit?.aspectRatio) {
          expectedGeometry = geometryFor(expectedGeometry);
          grid = expectedGeometry.grid;
        }
        let geometry = geometryMatches(window, display, expectedGeometry);
        if (fit && !groupChoice && geometry.comparable && !frameFits(geometry.expected, fit)) {
          const fallbackGeometry = fit.fallbackGrid && geometryFor({ grid: fit.fallbackGrid });
          const fallback = fallbackGeometry && geometryMatches(window, display, fallbackGeometry);
          if (fallback && frameFits(fallback.expected, fit)) {
            expectedGeometry = fallbackGeometry;
            grid = fallbackGeometry.grid;
            geometry = fallback;
            drifts.push(drift('window_layout_fallback', 'warning', workspace, { role: desiredWindow.role, windowId: window.id, grid: fit.fallbackGrid }));
          } else {
            drifts.push(drift('window_region_too_small', desiredWindow.required ? 'blocker' : 'warning', workspace, { role: desiredWindow.role, windowId: window.id,
              minimum: { width: fit.minWidth, height: fit.minHeight }, expected: geometry.expected, fallback: fallback?.expected,
              message: `${workspace.label}: ${desiredWindow.role} needs at least ${fit.minWidth ?? 1}×${fit.minHeight ?? 1}, assigned ${Math.round(geometry.expected.w)}×${Math.round(geometry.expected.h)}${fallback ? ' (fallback also too small)' : ''}` }));
            if (!desiredWindow.required) retainWindow(window.id);
            continue;
          }
        }
        if (!targetSpace || window.space !== targetSpace.index) {
          drifts.push(drift('window_on_wrong_space', 'change', workspace, { role: desiredWindow.role, windowId: window.id, actualSpace: window.space, expectedSpaceUuid: targetSpace?.uuid ?? null }));
          if (!window.sticky) earlierMoves.set(window.id, targetSpace?.uuid ?? null);
        }
        if (layout && geometry.comparable && geometry.expected) plannedRegions.push({ role: desiredWindow.role, windowId: window.id, frame: geometry.expected });
        if (layout && !geometry.comparable) drifts.push(drift('window_geometry_uncomparable', 'blocker', workspace, {windowId:window.id,role:desiredWindow.role}));
        if (geometry?.comparable && (!geometry.matches || !targetSpace)) {
          const retained = workspace.workspaceId === '__sandbox' && targetSpace?.index === window.space
            && targetSpace.layout === 'float' && hasVerifiedSandboxFrame(window, display)
            && options.sandboxGeometryRetained?.some(item => item.spaceUuid === targetSpace.uuid
              && item.displayUuid === display.uuid && item.grid === grid && item.identity && sameWindowIdentity(item.identity, window)
              && ['x', 'y', 'w', 'h'].every(key => item.frame?.[key] === window.frame[key]
                && item.expectedFrame?.[key] === geometry.expected[key]
                && item.displayFrame?.[key] === (display.gridGeometry?.frame || display.frame)[key]));
          drifts.push(retained
            ? drift('sandbox_geometry_retained', 'warning', workspace, { role: desiredWindow.role, windowId: window.id,
              message: `Sandbox: ${window.app} kept its current size after the grid resize did not take effect` })
            : drift('window_geometry_mismatch', 'change', workspace, { role: desiredWindow.role, windowId: window.id, grid, expectedGeometry, geometry }));
        }
      }
    }
    for (const region of plannedRegions) {
      const others = plannedRegions.filter(item => item !== region && frameOverlap(item.frame, region.frame));
      if (!others.length) continue;
      const area = uncoveredArea(region.frame, others.map(item => item.frame));
      if (area > 0) {
        if (area < region.frame.w * region.frame.h * 0.01) {
          drifts.push(drift('window_layout_limited', 'warning', workspace, {
            role: region.role, windowId: region.windowId, exclusiveArea: area,
            message: `${workspace.label}: ${region.role} may have less than 1% of its area exposed behind other windows`
          }));
        }
        continue;
      }
      drifts.push(drift('window_layout_covered', 'warning', workspace, {
        role: region.role, windowId: region.windowId, coveringIds: others.map(item => item.windowId),
        message: `${workspace.label}: ${region.role} has no exclusive area and can be fully covered by ${others.map(item => item.role).join(', ')}`
      }));
    }
    for (let i = 0; i < plannedRegions.length; i++) for (let j = i + 1; j < plannedRegions.length; j++) {
      const a = plannedRegions[i], b = plannedRegions[j];
      const overlap = frameOverlap(a.frame, b.frame);
      if (overlap && a.role === b.role && effectiveLayout.some(region => region.role === a.role && region.tileMany)) continue;
      if (overlap && !overlapAllowed(effectiveLayout, a.role, b.role)) drifts.push(drift('window_layout_overlap', 'warning', workspace, { roles: [a.role, b.role], windowIds: [a.windowId, b.windowId], overlap }));
    }
  }
  for(const workspace of activeWorkspaces.filter(w=>w.runner==='fixed_adapter')) {
    const space=resolvedSpaces.get(workspace.workspaceId);
    if(!space)continue;
    for(const window of snapshot.windows.filter(w=>w.space===space.index && windowOccupiesSpace(w,desired.nonoccupyingGhostApps))) {
      const owned=workspace.windows.some(role=>selectorResult(window,{...role,allowNativeFullscreen:true,selector:{...role.selector,movable:false,visible:false}}).matches);
      const plannedElsewhere=desired.target.kind!=='workspace' && matches.some(match=>match.workspaceId!==workspace.workspaceId && match.selectedWindowIds?.includes(window.id));
      if(!owned && !plannedElsewhere)drifts.push(drift('fixed_space_foreign_occupant','blocker',workspace,{windowId:window.id,spaceUuid:space.uuid,reason:'foreign object requires an explicit plan outside this workspace'}));
    }
  }
  if (desired.orchestration?.focusWorkspace) {
    const focusSpace = resolvedSpaces.get(desired.orchestration.focusWorkspace);
    if (focusSpace && !focusSpace.focused) drifts.push({ code: 'workspace_focus_mismatch', severity: 'change', focusWorkspace: desired.orchestration.focusWorkspace, spaceUuid: focusSpace.uuid });
  }
  drifts.push(...cleanupCandidates(snapshot, desired,new Set(activeWorkspaces.map(w=>w.workspaceId))));
  for (const space of emptyCleanupSpaces(snapshot, desired, bindings)) {
    if (reservedSpaceUuids.has(space.uuid)) {
      const workspace = activeWorkspaces.find(w=>resolvedSpaces.get(w.workspaceId)?.uuid===space.uuid);
      drifts.push(drift('empty_space_reserved_for_label', 'warning', workspace, {spaceUuid:space.uuid,spaceIndex:space.index}));
      continue;
    }
    if (activeWorkspaces.some(w=>w.label===space.label)) continue;
    drifts.push({
      code: 'empty_space_cleanup_required',
      severity: 'change',
      spaceUuid: space.uuid,
      spaceIndex: space.index,
      display: space.display,
      displayUuid: snapshot.displays.find(d=>d.index===space.display)?.uuid,
      label: space.label
    });
  }
  if (desired.target.kind !== 'workspace') {
    for (const displayRole of new Set(activeWorkspaces.map((workspace) => workspace.displayRole))) {
      const expectedDisplay = snapshot.displays.find((display) => display.uuid === bindings[displayRole]);
      if (!expectedDisplay) continue;
      const lane = activeWorkspaces.filter((workspace) => workspace.displayRole === displayRole);
      const expected = lane.filter((workspace) => resolvedSpaces.has(workspace.workspaceId)).map((workspace) => workspace.workspaceId);
      const actual = lane.filter((workspace) => resolvedSpaces.has(workspace.workspaceId))
        .sort((a, b) => resolvedSpaces.get(a.workspaceId).index - resolvedSpaces.get(b.workspaceId).index)
        .map((workspace) => workspace.workspaceId);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) drifts.push({ code: 'space_order_mismatch', severity: 'change', displayRole, expected, actual });
    }
  }
  const counts = drifts.reduce((result, item) => ({ ...result, [item.severity]: (result[item.severity] || 0) + 1 }), { blocker: 0, change: 0, warning: 0 });
  return {
    formatVersion: STATE_FORMAT_VERSION,
    snapshotId: snapshot.snapshotId,
    desiredStateId: desired.desiredStateId,
    target: clone(desired.target),
    displayBindings:clone(bindings),
    converged: counts.blocker === 0 && counts.change === 0,
    counts,
    drifts,
    matches,
    ...visibilityReport(snapshot, matches),
    ...(adaptiveLayouts.length && { adaptiveLayouts }),
    ...(adaptiveOccupantIds.size && { adaptiveOccupantIds: [...adaptiveOccupantIds] })
  };
}

export function buildExecutionPlan(snapshot, desired, comparison, options = {}) {
  const orchestration = { ...(desired.orchestration || { displayProfile: null, focusWorkspace: null, reconcile: true }),
    ...(options.displayPrepared ? { displayProfile: null } : {}) };
  const actions = [];
  if (orchestration.displayProfile) actions.push({ type: 'apply_display_profile', profile: orchestration.displayProfile });
  for (const workspace of desired.workspaces) {
    const workspaceDrifts = comparison.drifts.filter((item) => item.workspaceId === workspace.workspaceId);
    if (workspaceDrifts.some((item) => item.code === 'space_missing')) actions.push({ type: 'ensure_space', workspaceId: workspace.workspaceId, label: workspace.label, displayRole: workspace.displayRole });
    for (const item of workspaceDrifts.filter((entry) => entry.code === 'space_label_missing')) actions.push({ type: 'recover_space_label', workspaceId: workspace.workspaceId, label: workspace.label, spaceUuid: item.spaceUuid, spaceIndex: item.spaceIndex });
    if (workspaceDrifts.some((item) => item.code === 'space_on_wrong_display')) actions.push({ type: 'move_space', workspaceId: workspace.workspaceId, label: workspace.label, displayRole: workspace.displayRole });
    for(const item of workspaceDrifts.filter(d=>d.code==='space_layout_mismatch'))actions.push({type:'set_space_layout',workspaceId:workspace.workspaceId,spaceUuid:item.spaceUuid,layout:item.layout});
    for (const item of workspaceDrifts.filter((entry) => entry.code === 'window_on_wrong_space')) actions.push({ type: 'move_window', workspaceId: workspace.workspaceId, role: item.role, windowId: item.windowId, targetLabel: workspace.label });
    for (const item of workspaceDrifts.filter(entry => entry.code === 'window_geometry_mismatch')) {
      const { move_abs, resize_abs } = item.expectedGeometry;
      const action = { type: 'resize_window', workspaceId: workspace.workspaceId, role: item.role,
        windowId: item.windowId, focusRetry: 'hidden_space_once' };
      if (workspace.adaptiveLayout) {
        // Shrink before the final move. The executor can move inward first
        // when expanding from a screen edge would clip the requested size.
        Object.assign(action, { adaptive: true, focusBeforeResize: true, geometry: { resize_abs, move_abs } });
      } else if (move_abs || resize_abs) {
        action.geometry = { ...(item.grid && { grid: item.grid }), ...(move_abs && { move_abs }), ...(resize_abs && { resize_abs }) };
      } else {
        action.grid = item.grid;
        const role = workspace.windows.find(window => window.role === item.role);
        if (workspace.runner === 'generic_layout' && role?.cardinality === 'one' && item.expectedGeometry.fit) {
          action.observeGridMinimum = true;
        }
      }
      actions.push(action);
    }
  }
  for (const item of comparison.drifts.filter((entry) => entry.code === 'empty_space_cleanup_required')) actions.push({ type: 'remove_empty_space', spaceUuid: item.spaceUuid, displayUuid:item.displayUuid, spaceIndex: item.spaceIndex, display: item.display, label: item.label, scope:desired.target.kind==='workspace'?'workspace':'mode' });
  if (desired.target.kind !== 'workspace' && (actions.some((action) => ['ensure_space', 'recover_space_label', 'move_space'].includes(action.type)) || comparison.drifts.some((item) => item.code === 'space_order_mismatch'))) actions.push({ type: 'order_spaces', mode: desired.target.mode,
    spaces:desired.workspaces.filter(w=>!comparison.drifts.some(d=>d.workspaceId===w.workspaceId && d.code==='workspace_inactive')).map(w=>({workspaceId:w.workspaceId,label:w.label,spaceUuid:snapshot.spaces.find(s=>s.label===w.label)?.uuid || comparison.drifts.find(d=>d.workspaceId===w.workspaceId && d.code==='space_label_missing')?.spaceUuid || null,displayUuid:comparison.displayBindings?.[w.displayRole] || snapshot.displays.find(d=>d.role===w.displayRole)?.uuid || null})) });
  if (desired.target.kind === 'mode') {
    const hiddenWorkspaces = new Set(desired.workspaces
      .filter(workspace => snapshot.spaces.some(space => space.label === workspace.label && !space.visible))
      .map(workspace => workspace.workspaceId));
    const hiddenResizes = actions.filter(action => action.type === 'resize_window' && hiddenWorkspaces.has(action.workspaceId));
    const retryBudget = desired.executionBudgets?.commandRetry ?? DEFAULT_BUDGETS.commandRetry;
    if (retryBudget > 0 && hiddenResizes.length > retryBudget) {
      for (const action of hiddenResizes) action.focusBeforeResize = true;
    }
  }
  const preparations=preparationsFor(snapshot,desired,{
    attemptedOptionalWindows: options.attemptedOptionalWindows, runningApps: options.runningApps,
    displayBindings: comparison.displayBindings, displayWillChange: Boolean(orchestration.displayProfile)
  });
  const allowSingle = options.allowSingleAxRecovery === true;
  const optionalAxWindows = (options.allowOptionalAxRecovery && desired.target.kind === 'mode' || allowSingle)
    && ['mode', 'workspace'].includes(desired.target.kind)
    && !orchestration.displayProfile && orchestration.reconcile !== false
    && (desired.executionBudgets?.serviceRecovery ?? DEFAULT_BUDGETS.serviceRecovery) > 0
    ? optionalAxRecoveryWindows(preparations, snapshot, { allowSingle }) : [];
  const optionalAxRecovery = optionalAxWindows.length ? {
    type: 'restart_yabai', maxAttempts: 1, budget: 'serviceRecovery', windows: optionalAxWindows,
    sideEffects: ['restart_yabai', 'restore_space_labels_and_settings', 'rediscover_and_replan']
  } : null;
  for(const preparation of preparations)actions.unshift({...preparation,preparationType:preparation.type,type:'prepare_adapter'});
  const blockers = comparison.drifts.filter(item=>item.severity==='blocker' && !(
    ['required_window_missing', 'dia_window_unavailable'].includes(item.code)
    && preparations.some(p=>p.workspaceId===item.workspaceId && p.role===item.role || p.roles?.some(r=>r.workspaceId===item.workspaceId && r.role===item.role))));
  if (orchestration.displayProfile && snapshot.displays.some(display => display.ignored)) blockers.push({ code: 'display_profile_with_ignored_display', severity: 'blocker', message: 'Physical display profiles cannot preserve ignored displays; use mode auto.' });
  blockers.push(...(options.moveBlockers || []));
  const directlyAffectedWorkspaceIds = new Set(comparison.drifts.filter((item) => item.severity === 'change' && item.workspaceId && !item.code.startsWith('opposite_')).map((item) => item.workspaceId));
  const affectedWorkspaceIds = new Set(directlyAffectedWorkspaceIds);
  if (desired.target.kind === 'mode') {
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const match of comparison.matches) {
        if (!affectedWorkspaceIds.has(match.workspaceId) || !match.supersededByWorkspaceId || affectedWorkspaceIds.has(match.supersededByWorkspaceId)) continue;
        affectedWorkspaceIds.add(match.supersededByWorkspaceId);
        expanded = true;
      }
    }
    for (const workspace of desired.workspaces) {
      if (affectedWorkspaceIds.has(workspace.workspaceId) && !directlyAffectedWorkspaceIds.has(workspace.workspaceId)) {
        actions.push({ type: 'reapply_workspace_dependency', workspaceId: workspace.workspaceId, reason: 'shared_window_owner' });
      }
    }
  }
  const affectedWorkspaces = desired.workspaces.filter((workspace) => affectedWorkspaceIds.has(workspace.workspaceId));
  const needsFinalization = desired.target.kind !== 'workspace' && (affectedWorkspaces.length > 0 || actions.some((action) => ['remove_empty_space', 'order_spaces'].includes(action.type)));
  if (needsFinalization) actions.push({ type: 'finalize_mode', mode: desired.target.mode });
  if (orchestration.focusWorkspace
    && !comparison.drifts.some(item => item.code === 'workspace_inactive' && item.workspaceId === orchestration.focusWorkspace)
    && (actions.length || comparison.drifts.some((item) => item.code === 'workspace_focus_mismatch'))) actions.push({ type: 'focus_workspace', workspaceId: orchestration.focusWorkspace, mode: desired.target.mode });
  if (actions.length) actions.push({ type: 'verify', target: clone(desired.target) });
  const executionSteps = executionStepsFor({ desired, actions, affectedWorkspaces, affectedWorkspaceIds, needsFinalization, orchestration });
  const selectedWindows = comparison.matches.flatMap(match => {
    const role = desired.workspaces.find(w => w.workspaceId === match.workspaceId)?.windows.find(r => r.role === match.role);
    return (match.selectedWindowIds || []).map(id => ({
      workspaceId: match.workspaceId, role: match.role, ...windowIdentity(snapshot.windows.find(w => w.id === id)),
      ...(role?.requireBundleId && { requireBundleId: true, bundleIds: role.bundleIds }),
      selector: role?.selector || {}
    }));
  });
  const preconditions = targetPreconditions(snapshot, desired, comparison);
  const fixedPostprocessors=(desired.postprocessors || []).map(h=>({...h,objects:selectedWindows.filter(w=>h.name==='gtd_ai_expand_hermes_when_alone'?desired.workspaces.find(ws=>ws.workspaceId===w.workspaceId)?.windows.some(r=>r.role===w.role && r.appKey==='hermes'):true)}));
  const planCore = {
    formatVersion: PLAN_FORMAT_VERSION,
    target: clone(desired.target),
    configDigest: desired.configDigest,
    runtimeSourceDigest: desired.runtimeSourceDigest,
    snapshotId: snapshot.snapshotId,
    scope: desired.target.kind === 'workspace' ? 'workspace' : 'mode',
    preconditions, preconditionDigest: digest(preconditions), selectedWindows,
    fixedPostprocessors,
    ...(comparison.adaptiveLayouts && { adaptiveLayouts: comparison.adaptiveLayouts }),
    nonoccupyingGhostApps:desired.nonoccupyingGhostApps || [],
    preparations,
    ...(optionalAxRecovery ? { optionalAxRecovery } : {}),
    workspaces: desired.workspaces.map(workspace => {
      const display = snapshot.displays.find(item => item.uuid === comparison.displayBindings?.[workspace.displayRole] || item.role === workspace.displayRole);
      const targetSpace = snapshot.spaces.find(space => space.label === workspace.label)
        || snapshot.spaces.find(space => comparison.drifts.some(drift => drift.workspaceId === workspace.workspaceId
          && drift.code === 'space_label_missing' && drift.spaceUuid === space.uuid)) || null;
      return { ...workspace, targetDisplay: geometryForSpace(display, targetSpace?.uuid) || null, targetSpace };
    }),
    desiredStateId: desired.desiredStateId,
    executable: blockers.length === 0,
    blockers,
    warnings: comparison.drifts.filter((item) => item.severity === 'warning'),
    actions,
    executionSteps,
    runnerCommands: executionSteps.map((step) => step.command),
    recovery: {
      snapshotId: snapshot.snapshotId,
      strategy: 'bounded_reconcile',
      automaticAttempts: options.automaticRecovery === false || orchestration.reconcile === false ? 0 : 1,
      budgets:desired.executionBudgets || {},
      windowIds: [...new Set(comparison.matches.flatMap((item) => item.selectedWindowIds || [item.selectedWindowId]).filter(Boolean))]
    }
  };
  const { snapshotId: diagnosticSnapshot, recovery: diagnosticRecovery, ...stablePlan } = planCore;
  stablePlan.workspaces = planCore.workspaces.map(({targetDisplay,targetSpace,...workspace}) => ({...workspace,
    targetDisplay: targetDisplay ? {uuid:targetDisplay.uuid,index:targetDisplay.index,role:targetDisplay.role,frame:targetDisplay.frame,gridGeometry:targetDisplay.gridGeometry} : null,
    targetSpace: targetSpace ? {uuid:targetSpace.uuid,index:targetSpace.index,display:targetSpace.display,label:targetSpace.label,layout:targetSpace.layout} : null}));
  return { ...planCore, planId: digest(stablePlan).slice(0, 20), createdAt: options.createdAt || new Date().toISOString() };
}

export function layoutIssues(comparison) {
  const issues = new Map();
  for (const drift of comparison?.drifts || []) {
    if (drift.severity !== 'warning') continue;
    const location = `${drift.workspaceId || drift.label}`;
    let issue;
    if (['window_expansion_occupied', 'window_layout_limited'].includes(drift.code)) {
      issue = { workspaceId: drift.workspaceId, kind: 'constrained', role: drift.role, message: drift.message };
    } else if (drift.code === 'window_layout_covered') {
      issue = { workspaceId: drift.workspaceId, kind: 'coverage', role: drift.role, message: drift.message };
    } else if (drift.code === 'window_layout_overlap') {
      issue = { workspaceId: drift.workspaceId, kind: 'overlap', roles: drift.roles,
        message: `${location}: ${drift.roles.join(' and ')} overlap` };
    } else if (drift.code === 'window_layout_fallback') {
      issue = { workspaceId: drift.workspaceId, kind: 'fallback', role: drift.role,
        message: `${location}: ${drift.role} uses its fallback region` };
    } else if (['window_identity_unavailable', 'adaptive_window_retained', 'window_group_does_not_fit', 'window_region_too_small', 'outlook_layout_held', 'untitled_support_window_retained', 'sandbox_geometry_retained', 'dia_window_unavailable'].includes(drift.code)) {
      issue = { workspaceId: drift.workspaceId, kind: 'skipped', role: drift.role, message: drift.message };
    } else if (['optional_windows_unavailable', 'outlook_window_unavailable', 'window_match_ambiguous'].includes(drift.code)) {
      issue = { workspaceId: drift.workspaceId, kind: 'skipped', role: drift.role,
        message: drift.code === 'outlook_window_unavailable' ? `${drift.message}; Outlook was skipped`
          : drift.message || `${location}: ${drift.role} was ${drift.code === 'window_match_ambiguous' ? 'ambiguous' : 'partly or fully unavailable'}` };
    }
    if (issue) {
      const windowIds = drift.windowIds || drift.candidateWindowIds || (drift.windowId ? [drift.windowId] : []);
      const key = JSON.stringify([issue.workspaceId, issue.kind, issue.role || issue.roles]);
      const ids = [...new Set([...(issues.get(key)?.windowIds || []), ...windowIds])];
      issues.set(key, ids.length ? { ...issue, windowIds: ids } : issue);
    }
  }
  for (const item of comparison?.visibility || []) {
    if ((item.exposedArea ?? item.visiblePercent) !== 0) continue;
    const { workspaceId, role, windowId, coveringIds } = item;
    issues.set(JSON.stringify([workspaceId, 'occluded', windowId]), {
      workspaceId, role, windowIds: [windowId], kind: 'occluded',
      message: `${workspaceId}: ${role} (${windowId}) has no exposed on-screen area${coveringIds.length ? ' behind windows ' + coveringIds.join(', ') : ''}`
    });
  }
  return [...issues.values()];
}

function slug(value) {
  const normalized = String(value || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(normalized) ? normalized : `app_${normalized || 'window'}`;
}

function captureGrid(windowFrame, displayFrame) {
  const actual = normalizedFrame(windowFrame, displayFrame);
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const x = clamp(Math.round(actual.x * 12), 0, 11);
  const y = clamp(Math.round(actual.y * 12), 0, 11);
  const w = clamp(Math.round(actual.w * 12), 1, 12 - x);
  const h = clamp(Math.round(actual.h * 12), 1, 12 - y);
  return `12:12:${x}:${y}:${w}:${h}`;
}

function captureAdaptivePolicy(config, label, mode, snapshot, machine) {
  const setup = config?.version === 3 && config.hardwareProfiles?.[machine?.hardwareProfile]?.setups
    ? config.hardwareProfiles[machine.hardwareProfile].setups[confirmedSetupFor(snapshot, machine)] : null;
  const placed = setup && new Set(setup.lanes.flatMap(lane => lane.workspaceOrder));
  const policies = Object.entries(config?.workspaces || {}).flatMap(([workspaceId, workspace]) => {
    if (placed && !placed.has(workspaceId)) return [];
    const active = setup && (setup.workspaceConfigurations[workspaceId] || workspace.defaultConfiguration);
    const configurations = config.version === 3 ? Object.entries(workspace.configurations || {})
      : Object.entries(workspace.variants || {}).filter(([id]) => id === mode);
    return configurations.flatMap(([configurationId, variant]) => (!active || active === configurationId) && variant.layout?.type === 'adaptive'
      && (variant.spaceLabel || `${workspace.spaceLabel}_${configurationId}`) === label
      ? [{ workspaceId, configurationId, layout: clone(variant.layout) }] : []);
  });
  return policies.length === 1 ? policies[0] : null;
}

export function captureWorkspace(snapshot, options = {}, config = null, machine = null) {
  if(snapshot.unavailable || snapshot.completeness && snapshot.completeness !== 'complete') throw Object.assign(new Error('capture requires complete read-only discovery'),{code:'capture_incomplete'});
  const mode = options.mode || 'wide';
  if (!MODES.has(mode)) throw new Error(`invalid capture mode “${mode}”; expected solo, wide, or tall`);
  const space = options.spaceUuid
    ? snapshot.spaces.find((item) => item.uuid === options.spaceUuid)
    : options.spaceIndex
      ? snapshot.spaces.find((item) => item.index === number(options.spaceIndex))
      : snapshot.spaces.find((item) => item.focused);
  if (!space) throw new Error('no Space selected; focus a Space or pass a valid Space UUID/index');
  const display = snapshot.displays.find((item) => item.index === space.display);
  if (!display) throw new Error(`display ${space.display} for the selected Space is unavailable`);
  const policy = captureAdaptivePolicy(config, space.label, mode, snapshot, machine);
  const target = geometryForSpace(display, space.uuid);
  const captureFrame = target.gridGeometry ? adaptiveArea(target) : target.frame;
  const capturedWindows = snapshot.windows.filter(window => window.space === space.index && !isObservationOverlay(window) && !isTransientTooltip(window));
  if(capturedWindows.some(window => window.sticky || window.nativeFullscreen || window.minimized || !window.hasAxReference || !window.visible || !window.movable || !window.resizable || !window.frameVerified)) throw Object.assign(new Error('capture requires visible, movable, resizable windows with verified AX frames; restore unsupported windows or reduce the capture scope'),{code:'capture_unsupported'});
  if (!capturedWindows.length) throw new Error('the selected Space has no visible non-sticky windows to capture');
  const apps = {};
  const windows = {};
  const regions = [];
  const appIds = new Map();
  for (const [index, window] of capturedWindows.entries()) {
    const base = slug(window.app);
    let appId = appIds.get(window.app) || base;
    if(!appIds.has(window.app)) { let suffix=2; while(apps[appId])appId=`${base}_${suffix++}`; }
    appIds.set(window.app, appId);
    const role = index === 0 ? 'primary' : `window_${index + 1}`;
    apps[appId] ||= { name: window.app, match: { appNames: [window.app] } };
    windows[role] = { app: appId, required: index === 0, selector: { movable: true, ...(window.role ? { role: window.role } : {}), ...(window.subrole ? { subrole: window.subrole } : {}) } };
    regions.push({ role, grid: captureGrid(window.frame, captureFrame) });
  }
  const matching = [];
  for(const [index, [role, portable]] of Object.entries(windows).entries()) {
    const intended = capturedWindows[index];
    const desired = {appNames:apps[portable.app].match.appNames,selector:portable.selector};
    let result = selectRole(snapshot.windows,desired);
    if(result.eligible.length !== 1 && intended.title) {
      portable.selector.title_include = intended.title;
      result = selectRole(snapshot.windows,desired);
      if(result.eligible.length > 1) {
        const exclusions = result.eligible.filter(w=>w.id !== intended.id).map(w=>w.title).filter(title=>title && !intended.title.includes(title));
        for(const excluded of exclusions) {
          portable.selector.title_exclude = excluded;
          if(selectRole(snapshot.windows,desired).eligible.length === 1) break;
        }
        result = selectRole(snapshot.windows,desired);
      }
    }
    if(result.eligible.length !== 1 || result.selected[0]?.id !== intended.id) {
      const detail={app:intended.app,role,candidateCount:result.eligible.length,reason:'Give these windows distinct titles or AX types, or reduce the capture scope and retry.'};
      throw Object.assign(new Error(`Cannot uniquely capture ${detail.app} role ${role} (${detail.candidateCount} candidates). ${detail.reason}`),{code:'capture_ambiguous',details:detail});
    }
    matching.push({role,windowId:intended.id,app:intended.app,selector:clone(portable.selector)});
  }
  if(new Set(matching.map(m=>m.windowId)).size !== matching.length) throw Object.assign(new Error('captured role selections overlap'),{code:'capture_ambiguous'});
  const workspaceId = options.workspaceId || slug(space.label || `captured_space_${space.index}`);
  const workspace = {
    name: options.name || (space.label ? space.label.split('_').map((part) => part[0]?.toUpperCase() + part.slice(1)).join(' ') : `Captured Space ${space.index}`),
    spaceLabel: options.spaceLabel || space.label || workspaceId,
    windows,
    variants: { [mode]: { layout: { type: 'canvas', regions } } }
  };
  return {
    formatVersion: STATE_FORMAT_VERSION,
    capturedFrom: { snapshotId: snapshot.snapshotId, spaceUuid: space.uuid, displayUuid: display.uuid, mode },
    draft: { workspaceId, workspace, apps },
    matching,
    ...(policy && { adaptivePolicy: policy }),
    warnings: [
      ...(policy ? [`The captured canvas is a separate draft. The adaptive policy for ${policy.workspaceId} was preserved.`] : []),
      ...matching.filter(item=>item.selector.title_include || item.selector.title_exclude).map(item=>`${item.role}: generated title conditions depend on document titles; review before saving`)
    ]
  };
}

export function summarizeComparison(comparison) {
  return `${comparison.counts.blocker} blocker(s), ${comparison.counts.change} change(s), ${comparison.counts.warning} warning(s)`;
}

export function windowIdentity(window) {
  return window ? { id: window.id, app: window.app, pid: window.pid, processFingerprint: window.processFingerprint || null, bundleId: window.bundleId || '' } : null;
}
export function targetPreconditions(snapshot, desired, comparison) {
  const relevantApps = new Set(desired.workspaces.flatMap((w) => w.windows.flatMap((r) => r.appNames)));
  const displayRoles = new Set(desired.workspaces.map((w) => w.displayRole));
  const labels = new Set(desired.workspaces.map((w) => w.label));
  for (const claim of desired.oppositeVariants || []) labels.add(claim.label);
  const selected = new Set(comparison.matches.flatMap((m) => m.selectedWindowIds || []));
  const destructive = desired.target.kind !== 'workspace';
  const windows = destructive
    ? executionCensus(snapshot.windows, [...selected]).filter(window => selected.has(window.id)
      || relevantApps.has(window.app) || window.subrole === 'AXSystemDialog')
    : snapshot.windows.filter(window => selected.has(window.id) || !window.ignoredDisplay && !isObservationOverlay(window) && !isTransientTooltip(window));
  const censusIds=new Set(windows.map(w=>w.id));
  return {
    configDigest: desired.configDigest,
    displays: snapshot.displays.filter((d) => !d.ignored && (destructive || displayRoles.has(d.role))).map(({ focused, spaces, ...d }) => d),
    spaces: snapshot.spaces.filter((s) => !s.ignoredDisplay && (destructive || labels.has(s.label) || s.windows.some((id) => selected.has(id)))).map(({ focused, visible, ...s }) => ({...s,windows:s.windows.filter(id=>censusIds.has(id))})),
    // Candidate membership and selected identities capture the effect of title
    // rules. Keep raw titles in discovery, where they remain diagnostic.
    windows: windows.filter((w) => destructive || relevantApps.has(w.app)).map(({ title, frame, frontRank, ...window }) => ({
      ...window, frame: selected.has(window.id) ? frame : undefined
    })),
    completeness: snapshot.completeness || 'complete',
    matches: comparison.matches.map(({ rejected, ...m }) => m)
  };
}
