import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readJson } from './execution-coordinator.mjs';
import { durableJson } from './operation-journal.mjs';
import { sameWindowIdentity } from './recovery.mjs';

const indexPath = stateRoot => join(stateRoot, 'adaptive-minimums.json');
const axes = ['minWidth', 'minHeight'];
const maxObservations = 128;

export function adaptiveWindowIdentity({ id, pid, app, bundleId, processFingerprint }) {
  return { id, pid, app, bundleId,
    processHash: processFingerprint && createHash('sha256').update(processFingerprint).digest('hex') };
}

export function sameAdaptiveWindowIdentity(expected, current) {
  if (!expected || !current) return false;
  // Older verified-layout entries carry the original fingerprint.
  if (!expected.processHash) return Boolean(expected.processFingerprint && sameWindowIdentity(expected, current));
  return sameWindowIdentity({ ...expected, processFingerprint: expected.processHash },
    { ...current, processFingerprint: adaptiveWindowIdentity(current).processHash });
}

export async function readAdaptiveMinimums(stateRoot) {
  const index = await readJson(indexPath(stateRoot), null);
  return index?.schemaVersion === 1 && Array.isArray(index.observations)
    ? index.observations.filter(item => item?.identity?.processHash && item.configDigest && item.area
      && axes.some(axis => Number.isSafeInteger(item.minimum?.[axis]) && item.minimum[axis] > 0)).slice(0, maxObservations)
    : [];
}

function observationKey(item) {
  return JSON.stringify([item.configDigest, item.workspaceId, item.role, item.spaceUuid, item.displayUuid,
    item.area, item.identity.id, item.identity.pid, item.identity.processHash, item.identity.bundleId]);
}

// Called by a pinned worker before returning the observation to its controller.
// The execution lease serializes writers, and each observation survives a
// subsequent failure, cancellation, or controller exit independently of layout history.
export async function saveAdaptiveMinimum(stateRoot, observation) {
  const key = observationKey(observation);
  const entries = await readAdaptiveMinimums(stateRoot);
  const previous = entries.find(item => observationKey(item) === key);
  const evidence = { ...previous?.evidence };
  const minimum = { ...previous?.minimum };
  for (const axis of axes) {
    if (observation.minimum[axis] >= (minimum[axis] || 0)) {
      minimum[axis] = observation.minimum[axis];
      evidence[axis] = observation.evidence[axis];
    }
  }
  const merged = { ...observation, minimum, evidence };
  await durableJson(indexPath(stateRoot), {
    schemaVersion: 1, observations: [merged, ...entries.filter(item => observationKey(item) !== key)].slice(0, maxObservations)
  });
}
