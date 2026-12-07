import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { currentDisplayBindings } from './config-v3.mjs';
import { readSpaceLabelHints, readVerifiedLayout } from './space-label-history.mjs';
import { buildDesiredState, buildExecutionPlan, compareState } from './state-engine.mjs';

const execFileAsync = promisify(execFile);

export async function planDesktop({ config, runtime, target, snapshot, machine, stateRoot, signal,
  contextSnapshot, sandboxWindowIds, sandboxGeometryRetained, displayProfile, displayPrepared, attemptedOptionalWindows, allowOptionalAxRecovery }) {
  const options = { contextSnapshot, sandboxWindowIds, displayBindings: currentDisplayBindings(snapshot, machine),
    displayKinds: machine.displayKinds };
  let desired = buildDesiredState(config, runtime, target, snapshot, options);
  const layout = await readVerifiedLayout(stateRoot);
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
  const planning = { attemptedOptionalWindows, runningApps, displayPrepared, allowOptionalAxRecovery };
  const savedReceipts = layout.sandbox?.configDigest === desired.configDigest ? layout.sandbox.receipts : [];
  const comparison = compareState(snapshot, desired, machine, {
    ...planning, spaceLabelHints, sandboxGeometryRetained: [...(sandboxGeometryRetained || []), ...savedReceipts]
  });
  const plan = buildExecutionPlan(snapshot, desired, comparison, planning);
  return { desired, comparison, plan };
}
