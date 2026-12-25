import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readJson } from './execution-coordinator.mjs';
import { confirmationKey, currentDisplayBindings, resolveModeTransition, resolveV3 } from './config-v3.mjs';
import { readSpaceLabelHints, readVerifiedLayout } from './space-label-history.mjs';
import { buildDesiredState, buildExecutionPlan, compareState, rebindSnapshotDisplays } from './state-engine.mjs';
import { checkSpaceMoves, needsSpaceMoveCompatibility, plannedSpaceMoves } from './yabai-space-move.mjs';
import { desktopStateError, readDesktopStatus } from './discovery.mjs';
import { readAdaptiveMinimums } from './adaptive-observations.mjs';

import { compileV2 } from './config-v2.mjs';

const execFileAsync = promisify(execFile);

// Both read-only previews and the lease holder must reject unfinished restores.
export async function pendingServiceRecovery(stateRoot) {
  const directory = join(stateRoot, 'service-recovery');
  const names = await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names.sort()) {
    if (!/^\d+-[a-f0-9]{8}\.json$/.test(name)) continue;
    const checkpoint = await readJson(join(directory, name));
    if (['saved', 'completed'].includes(checkpoint?.status)) continue;
    const checkpointId = name.slice(0, -5);
    return { code: 'unfinished_yabai_recovery', severity: 'blocker', checkpointId,
      message: `unfinished yabai recovery; restore Space metadata before layout: spacewright repair-yabai --resume=${checkpointId}` };
  }
  return null;
}

export function resolvePlanContext(portableConfig, { machine, hardware, snapshot, target, displayTransition }) {
  const automatic = target.kind === 'mode' && target.id === 'auto';
  if (automatic && (portableConfig.version !== 3 || displayTransition)) {
    throw new Error('Auto requires a confirmed v3 setup and preserves the current display configuration');
  }
  if (portableConfig.version !== 3) {
    return { config: portableConfig, machine, snapshot, target, runtime: compileV2(portableConfig), resolution: null, automatic };
  }
  if (snapshot.missingQueries?.includes('displays')) throw new Error(snapshot.message || 'display discovery is unavailable');
  const resolution = displayTransition
    ? resolveModeTransition(portableConfig, { machine, hardware, snapshot, mode: target.mode })
    : resolveV3(portableConfig, { machine, hardware, snapshot });
  const mode = portableConfig.hardwareProfiles[resolution.hardwareProfileId].setups[resolution.setupId].compatibilityMode;
  const normalizedTarget = automatic ? { ...target, id: mode, mode }
    : target.kind === 'workspace' && !target.mode ? { ...target, mode } : target;
  const pinnedMachine = { ...machine, displayBindings: resolution.displayBindings };
  delete pinnedMachine.topologyBindings;
  return { config: resolution.v2, machine: pinnedMachine, snapshot: rebindSnapshotDisplays(snapshot, resolution.displayBindings),
    target: normalizedTarget, runtime: compileV2(resolution.v2), resolution, automatic };
}

// Re-project only after the display profile has settled. The original
// physical assignment and the source configuration remain authoritative.
export function preparedDisplayContext(initial, snapshot, hardware) {
  if (!initial.resolution) return { ...initial, displayPrepared: true, snapshot };
  const resolved = resolvePlanContext(initial.portableConfig, {
    machine: initial.savedMachine, hardware, snapshot, target: initial.target
  });
  const before = initial.resolution, after = resolved.resolution;
  if (after.hardwareProfileId !== before.hardwareProfileId || after.setupId !== before.setupId
      || confirmationKey(snapshot, initial.savedMachine) !== before.topologyKey
      || JSON.stringify(after.displayBindings) !== JSON.stringify(before.displayBindings)) {
    throw new Error('hardware setup changed during display preparation; confirmation required');
  }
  // Size overrides may change geometry, never selectors, adapters or policy.
  const scope = config => {
    const copy = structuredClone(config);
    for (const workspace of Object.values(copy.workspaces)) {
      for (const variant of Object.values(workspace.variants)) delete variant.layout;
    }
    return copy;
  };
  if (JSON.stringify(scope(initial.config)) !== JSON.stringify(scope(resolved.config))) {
    throw new Error('execution scope changed during display preparation');
  }
  return { ...initial, ...resolved, hardware, displayPrepared: true };
}

export async function planDesktop({ config, runtime, target, snapshot, machine, stateRoot, signal,
  contextSnapshot, sandboxWindowIds, sandboxGeometryRetained, displayProfile, displayPrepared, attemptedOptionalWindows,
  allowOptionalAxRecovery, allowSingleAxRecovery, automaticRecovery, activeMinimums: frozenMinimums, adaptiveRetentions = [] }) {
  const layout = await readVerifiedLayout(stateRoot);
  const activeMinimums = frozenMinimums ?? [...await readAdaptiveMinimums(stateRoot), ...(layout.adaptiveMinimums || [])];
  const options = { contextSnapshot, sandboxWindowIds, displayBindings: currentDisplayBindings(snapshot, machine),
    displayKinds: machine.displayKinds, adaptiveMinimums: activeMinimums, adaptiveRetentions };
  let desired = buildDesiredState(config, runtime, target, snapshot, options);
  const spaceLabelHints = await readSpaceLabelHints(stateRoot, desired, snapshot, undefined, layout);
  if (Object.keys(spaceLabelHints).length) {
    desired = buildDesiredState(config, runtime, target, snapshot, { ...options, spaceLabelHints });
  }
  if (displayProfile) desired.orchestration.displayProfile = displayProfile;

  const runningApps = new Set();
  if (desired.workspaces.some(workspace => workspace.runner === 'primary_helper'
    && workspace.windows.some(role => !role.required && role.role === 'helper' && role.appKey === 'outlook'))
    && !snapshot.windows.some(window => window.app === 'Microsoft Outlook')) {
    try {
      const { stdout } = await execFileAsync('pgrep', ['-x', 'Microsoft Outlook'], { timeout: 1000, signal });
      if (stdout.trim()) runningApps.add('Microsoft Outlook');
    } catch (error) {
      if (signal?.aborted) throw signal.reason || error;
      // This read only determines whether an absent optional app can be reopened.
    }
  }
  const planning = { attemptedOptionalWindows, runningApps, displayPrepared, allowOptionalAxRecovery, allowSingleAxRecovery, automaticRecovery,
    pendingRecovery: await pendingServiceRecovery(stateRoot),
    ...(snapshot.desktop && { desktopIssue: desktopStateError(snapshot.desktop) }) };
  const savedReceipts = layout.sandbox?.configDigest === desired.configDigest ? layout.sandbox.receipts : [];
  const comparison = compareState(snapshot, desired, machine, {
    ...planning, spaceLabelHints, adaptiveMinimums: activeMinimums, adaptiveRetentions,
    sandboxGeometryRetained: [...(sandboxGeometryRetained || []), ...savedReceipts]
  });
  let plan = buildExecutionPlan(snapshot, desired, comparison, planning);
  if (plan.executable && snapshot.desktop && needsSpaceMoveCompatibility) {
    const options = { deadline: Date.now() + 2000, signal };
    const issues = await checkSpaceMoves(snapshot, plannedSpaceMoves(plan),
      () => readDesktopStatus({ ...options, includeSpaces: true }), options);
    if (issues.length) plan = buildExecutionPlan(snapshot, desired, comparison, { ...planning, moveBlockers: issues });
  }
  return { desired, comparison, plan, activeMinimums };
}
