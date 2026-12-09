import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { durableJson } from './operation-journal.mjs';

const historyFile = stateRoot => join(stateRoot, 'verified-layout.json');

export async function readVerifiedLayout(stateRoot) {
  try {
    const value = JSON.parse(await readFile(historyFile(stateRoot), 'utf8'));
    if (value?.schemaVersion !== 1 || !Array.isArray(value.spaces)) return { spaces: [] };
    const validSpaces = value.spaces.filter(space => typeof space?.uuid === 'string' && typeof space.label === 'string');
    const sandbox = Array.isArray(value.sandbox?.receipts)
      ? { ...value.sandbox, receipts: value.sandbox.receipts.filter(item => item?.identity?.processFingerprint) } : undefined;
    const adaptiveMinimums = Array.isArray(value.adaptiveMinimums)
      ? value.adaptiveMinimums.filter(item => item?.identity?.processFingerprint && item.area && item.minimum) : [];
    return { spaces: validSpaces, sandbox, adaptiveMinimums, indexed: true };
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return { spaces: [] };
  }
}

async function recentLabeledSpaces(stateRoot, limit) {
  let names;
  try { names = await readdir(join(stateRoot, 'runs')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const journals = names.filter(name => /^[0-9]+-[a-f0-9]+\.json$/.test(name)).sort().reverse().slice(0, limit);
  const observed = new Map();
  for (const name of journals) {
    let journal;
    try { journal = JSON.parse(await readFile(join(stateRoot, 'runs', name), 'utf8')); }
    catch { continue; }
    if (journal.status !== 'completed') continue;
    for (const space of journal.after?.spaces || []) {
      if (space.uuid && space.label && !space.ignoredDisplay && !observed.has(space.uuid)) {
        observed.set(space.uuid, { uuid: space.uuid, label: space.label });
      }
    }
    if (observed.size >= 256) break;
  }
  return [...observed.values()];
}

// Seed the compact index from older installations once under the execution
// lease. A verified relabel supersedes the old name for the same UUID.
export async function rememberVerifiedLayout(stateRoot, snapshot, plan, receipts = [], observations = []) {
  const previous = await readVerifiedLayout(stateRoot);
  const knownSpaces = previous.indexed ? previous.spaces : await recentLabeledSpaces(stateRoot, 100);
  const observed = snapshot.spaces.filter(space => space.uuid && space.label && !space.ignoredDisplay);
  const spaces = new Map(observed.map(space => [space.uuid, { uuid: space.uuid, label: space.label }]));
  for (const space of knownSpaces) {
    if (!spaces.has(space.uuid)) spaces.set(space.uuid, space);
  }

  const sandbox = plan.scope === 'mode' ? {
    configDigest: plan.configDigest,
    receipts: [
      ...receipts.filter(item => item.identity?.processFingerprint),
      ...(previous.sandbox?.configDigest === plan.configDigest ? previous.sandbox.receipts : [])
    ].filter((item, index, all) => all.findIndex(other => other.identity.id === item.identity.id) === index).slice(0, 128)
  } : previous.sandbox;
  const minimumByWindow = new Map();
  for (const item of [...observations, ...(previous.adaptiveMinimums || [])]) {
    const key = JSON.stringify([item.configDigest, item.workspaceId, item.role, item.identity, item.displayUuid, item.spaceUuid, item.area]);
    const current = minimumByWindow.get(key);
    const minimum = current ? Object.fromEntries(['minWidth', 'minHeight'].map(axis => [
      axis, Math.max(current.minimum[axis] || 0, item.minimum[axis] || 0)
    ])) : item.minimum;
    minimumByWindow.set(key, { ...item, minimum });
  }
  const adaptiveMinimums = [...minimumByWindow.values()].slice(0, 128);
  const next = { spaces: [...spaces.values()].slice(0, 256), sandbox, adaptiveMinimums };
  if (!previous.indexed || JSON.stringify({ spaces: previous.spaces, sandbox: previous.sandbox, adaptiveMinimums: previous.adaptiveMinimums }) !== JSON.stringify(next)) {
    await durableJson(historyFile(stateRoot), { schemaVersion: 1, ...next });
  }
}

export async function readSpaceLabelHints(stateRoot, desired, snapshot, limit = 100, layout = null) {
  const missingLabels = new Set(desired.workspaces.map(workspace => workspace.label));
  const unlabeled = new Set();
  for (const space of snapshot.spaces) {
    if (space.label) missingLabels.delete(space.label);
    else if (space.uuid && !space.ignoredDisplay) unlabeled.add(space.uuid);
  }
  if (!missingLabels.size || !unlabeled.size) return {};

  const index = layout || await readVerifiedLayout(stateRoot);
  const spaces = index.indexed ? index.spaces : await recentLabeledSpaces(stateRoot, limit);
  const hints = new Map();
  for (const space of spaces) {
    if (missingLabels.has(space.label) && unlabeled.has(space.uuid) && !hints.has(space.label)) hints.set(space.label, space.uuid);
  }
  return Object.fromEntries(hints);
}
