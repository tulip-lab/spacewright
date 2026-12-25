// Pure scope policy. Destruction always uses the full discovered occupancy,
// never the subset selected for layout.
import { remapTallLayout } from './config-v2.mjs';
import { isUntitledSupportWindow } from './window-policy.mjs';

export function assertWorkspaceSpaceContinuity(plan, snapshot, effects = []) {
  for (const workspace of plan.workspaces) {
    if (!workspace.targetSpace) {
      const appeared = snapshot.spaces.filter(s => s.label === workspace.label);
      if (appeared.length && (appeared.length !== 1 || !effects.some(e => {
        const space = appeared[0];
        const displayUuid = snapshot.displays?.find(d => d.index === space.display)?.uuid;
        return e.type === 'ensure_space' && e.workspaceId === workspace.workspaceId
          && e.status === 'verified_success' && e.postcondition?.createdSpaceUuid === space.uuid
          && displayUuid && e.targetDisplayUuid === displayUuid
          && e.postcondition.targetDisplayUuid === displayUuid
          && (!workspace.targetDisplay || workspace.targetDisplay.uuid === displayUuid);
      }))) {
        throw new Error('target Space appeared after planning; replan required');
      }
      continue;
    }
    const uuid = workspace.targetSpace.uuid;
    if (!uuid) continue;
    const current = snapshot.spaces.find(s => s.uuid === uuid);
    // Inactive workspaces may be removed by this plan's cleanup phase. Only a
    // verified operation for the exact planned identity authorizes that absence.
    const removed = !current && !plan.selectedWindows.some(w => w.workspaceId === workspace.workspaceId)
      && plan.actions.some(a => a.type === 'remove_empty_space' && a.spaceUuid === uuid
        && a.label === workspace.targetSpace.label
        && effects.some(e => e.type === a.type && e.spaceUuid === uuid && e.label === a.label
          && e.displayUuid === a.displayUuid && e.status === 'verified_success' && e.postcondition === true));
    if (!removed && (!current || ![workspace.targetSpace.label, workspace.label].includes(current.label))) {
      throw new Error('planned Space disappeared or its label changed; replan required');
    }
  }
}

export function variantLabels(config, ids, mode) {
  const claims = Object.entries(config.workspaces).flatMap(([id,w]) => Object.entries(w.variants).map(([variant,v]) => ({workspaceId:id,mode:variant,label:v.spaceLabel || `${w.spaceLabel}_${variant}`})));
  const opposite=claims.filter(c=>ids.includes(c.workspaceId) && c.mode!==mode && !claims.some(t=>ids.includes(t.workspaceId) && t.mode===mode && t.label===c.label))
    .map(c=>({...c,conflict:claims.some(other=>other.label===c.label && other.workspaceId!==c.workspaceId)}));
  return [...new Map(opposite.map(c=>[`${c.workspaceId}:${c.label}`,c])).values()];
}
export function cleanupCandidates(snapshot, desired,activeIds=new Set(desired.workspaces.map(w=>w.workspaceId))) {
  const drifts=[];
  if (snapshot.completeness!=='complete') return drifts;
  const claims=[...(desired.oppositeVariants || []),...desired.workspaces.filter(w=>!activeIds.has(w.workspaceId)).map(w=>({workspaceId:w.workspaceId,label:w.label,conflict:new Set(desired.labelOwners?.[w.label] || [w.workspaceId]).size>1}))];
  for (const claim of claims) {
    const spaces=snapshot.spaces.filter(s=>s.label===claim.label);
    if (claim.conflict || spaces.length>1) { drifts.push({code:'opposite_label_conflict',severity:'blocker',workspaceId:claim.workspaceId,label:claim.label}); continue; }
    for (const space of spaces) {
      if (space.ignoredDisplay || spaceProtectsCleanup(space)) continue;
      if(!space.uuid){drifts.push({code:'cleanup_space_identity_missing',severity:'blocker',workspaceId:claim.workspaceId,label:claim.label});continue;}
      const occupied=snapshot.windows.some(w=>w.space===space.index && windowOccupiesSpace(w,desired.nonoccupyingGhostApps));
      const survivor=snapshot.spaces.some(s=>s.display===space.display && s.uuid!==space.uuid && !claims.some(c=>c.label===s.label));
      if (occupied || !survivor) {drifts.push({code:'opposite_space_retained',severity:'warning',workspaceId:claim.workspaceId,spaceUuid:space.uuid,reason:occupied?'occupied':'last_survivor'});continue;}
      drifts.push({code:'empty_space_cleanup_required',severity:'change',spaceUuid:space.uuid,display:space.display,displayUuid:snapshot.displays.find(d=>d.index===space.display)?.uuid,label:space.label,cleanupScope:desired.target.kind==='workspace'?'workspace':'mode'});
    }
  }
  return drifts;
}

export function spaceProtectsCleanup(space) {
  return space.focused || space.visibleForCleanup || space.nativeFullscreen || space.occupancyUnknown;
}
export function sandboxWorkspace(snapshot, desired, runtime, selectedIds, { sandboxWindowIds: eligibleIds, displayKinds } = {}) {
  const claimed=(window)=>Object.values(runtime.workspaces || {}).some(w=>w.label===snapshot.spaces.find(s=>s.index===window.space && !s.ignoredDisplay)?.label && (w.windows || []).some(r=>runtime.apps?.[r.app_key]?.names?.includes(window.app)));
  const smartGitApps = new Set(desired.workspaces.flatMap(workspace => workspace.windows)
    .filter(role => role.appKey === 'smartgit' && role.selector?.non_empty_title).flatMap(role => role.appNames));
  const smartGitOwners = snapshot.windows.filter(w => selectedIds.has(w.id) && smartGitApps.has(w.app) && w.title && w.pid > 0);
  // SmartGit moves its colocated untitled companion with the main window.
  // Keep the companion in discovery and occupancy without assigning a second destination.
  const followsSmartGitOwner = w => !w.title && w.role === 'AXWindow' && w.subrole === 'AXStandardWindow'
    && smartGitOwners.some(owner => owner.pid === w.pid && owner.app === w.app && owner.space === w.space);
  const titledDiaApps = new Set(desired.workspaces.flatMap(workspace => workspace.windows)
    .filter(role => role.appKey === 'dia' && role.selector?.non_empty_title).flatMap(role => role.appNames));
  const intentionallyUntitled = w => titledDiaApps.has(w.app) && !w.title.trim()
    && w.role === 'AXWindow' && w.subrole === 'AXStandardWindow';
  const windows=snapshot.windows.filter(w=>(!eligibleIds || eligibleIds.has(w.id)) && !selectedIds.has(w.id) && !claimed(w)
    && !w.orderedOut && !followsSmartGitOwner(w)
    && !desired.workspaces.some(workspace => workspace.windows.some(role => isUntitledSupportWindow(workspace, role, w))) && !intentionallyUntitled(w)
    && w.movable && w.resizable && !w.sticky && !w.minimized && !w.nativeFullscreen).sort((a,b)=>a.id-b.id);
  if (!windows.length) return null;
  const displayForRole = role => snapshot.displays.find(display => display.role === role && !display.ignored);
  const lanes = [...new Set(desired.workspaces.map(workspace => workspace.displayRole))];
  const externalLane = lanes.find(role => {
    const display = displayForRole(role);
    return display && !display.builtIn && displayKinds?.[display.uuid] !== 'sidecar';
  });
  const hasSidecar = lanes.some(role => displayKinds?.[displayForRole(role)?.uuid] === 'sidecar');
  // A Sidecar lane has explicitly assigned workspaces. Collect extra windows
  // on the external display without assuming their minimum or fixed sizes.
  const collectOnly = Boolean(hasSidecar && externalLane);
  const displayRole = collectOnly ? externalLane : desired.target.mode === 'solo' ? 'primary'
    : lanes.find(role => role !== 'primary') || lanes[0];
  const display = displayForRole(displayRole);
  // Two side-by-side windows on a portrait display can fall below app minimum
  // widths. Stack them in the two physical panels, retaining the Tall split.
  const columns=windows.length===2 && display?.frame.h>display?.frame.w ? 1 : Math.ceil(Math.sqrt(windows.length));
  const rows=Math.ceil(windows.length/columns);
  const layout=windows.map((w,i)=>({role:`window_${w.id}`,grid:`${rows}:${columns}:${i%columns}:${Math.floor(i/columns)}:1:1`}));
  return {workspaceId:'__sandbox',runtimeId:'__sandbox',runner:'generic_layout',mode:desired.target.mode,name:'Sandbox',label:`sandbox_${desired.target.mode}`,displayRole,activation:{type:'always'},
    windows:windows.map(w=>({role:`window_${w.id}`,appKey:`sandbox_${w.id}`,appNames:[w.app],bundleIds:w.bundleId?[w.bundleId]:[],required:true,ownership:'independent',cardinality:'one',windowId:w.id,selector:{movable:true}})),
    layout: collectOnly ? [] : desired.target.mode === 'tall' ? remapTallLayout(layout, runtime.settings?.tallTopPercent ?? 50) : layout};
}

export function hasVerifiedSandboxFrame(window, display) {
  const frame = window.frame;
  const bounds = display?.frame;
  return Boolean(window.frameVerified && bounds && window.display === display.index
    && frame.w > 0 && frame.h > 0 && frame.x >= bounds.x && frame.y >= bounds.y
    && frame.x + frame.w <= bounds.x + bounds.w && frame.y + frame.h <= bounds.y + bounds.h);
}

export function windowOccupiesSpace(window, knownGhostApps = []) {
  if (window.sticky) return false;
  const emptyNonmovableShell = !window.title && !window.role && !window.subrole && !window.movable;
  if (emptyNonmovableShell && window.frameVerified === false && knownGhostApps.includes(window.app)) return false;
  // Some applications leave an invisible root surface behind after their last
  // interactive window closes.  Requiring every negative signal keeps this
  // generic rule narrower than the reviewed per-application compatibility list.
  const headlessRootSurface = emptyNonmovableShell
    && !window.resizable
    && !window.visible
    && !window.hasAxReference
    && window.frameVerified === false;
  return !headlessRootSurface;
}
