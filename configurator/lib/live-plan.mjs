import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { currentDisplayBindings, resolveModeTransition, resolveV3 } from './config-v3.mjs';
import { readSpaceLabelHints, readVerifiedLayout } from './space-label-history.mjs';
import { buildDesiredState, buildExecutionPlan, compareState, rebindSnapshotDisplays } from './state-engine.mjs';
import { desktopStateError } from './discovery.mjs';
import { readAdaptiveMinimums } from './adaptive-observations.mjs';

import { compileV2 } from './config-v2.mjs';

const execFileAsync = promisify(execFile);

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
    ...(snapshot.desktop && { desktopIssue: desktopStateError(snapshot.desktop) }) };
  const savedReceipts = layout.sandbox?.configDigest === desired.configDigest ? layout.sandbox.receipts : [];
  const comparison = compareState(snapshot, desired, machine, {
    ...planning, spaceLabelHints, adaptiveMinimums: activeMinimums, adaptiveRetentions,
    sandboxGeometryRetained: [...(sandboxGeometryRetained || []), ...savedReceipts]
  });
  const plan = buildExecutionPlan(snapshot, desired, comparison, planning);
  return { desired, comparison, plan, activeMinimums };
}
