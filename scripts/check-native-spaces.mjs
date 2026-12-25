// Read-only hardware acceptance. Run separately from isolated fixtures.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(process.argv[2] || fileURLToPath(new URL('..', import.meta.url)));
const load = name => import(pathToFileURL(resolve(root, 'configurator/lib', name + '.mjs')));
const { readDesktopStatus, discoverSpaceMetadata, discoverDisplays } = await load('discovery');
const { normalizeSnapshot } = await load('state-engine');
const { needsSpaceMoveCompatibility, checkSpaceMoves } = await load('yabai-space-move');
const [desktop, spaces, displays] = await Promise.all([
  readDesktopStatus({ includeSpaces: true }), discoverSpaceMetadata(), discoverDisplays()
]);
assert.equal(desktop.status, 'ready');
assert.equal(displays.completeness, 'complete');
const snapshot = normalizeSnapshot({ desktop, spaces, displays: displays.displays });
const targets = snapshot.spaces.filter(s => !s.nativeFullscreen);
assert.ok(targets.length, 'missing normal desktop Spaces');
const moves = targets.map(s => {
  const displayUuid = snapshot.displays.find(d => d.index === s.display)?.uuid;
  const native = desktop.spaces.filter(item => item.uuid === s.uuid.toUpperCase());
  assert.equal(native.length, 1, 'UUID missing or duplicated');
  assert.equal(native[0].displayUuid, displayUuid.toUpperCase());
  assert.equal(native[0].type, 0);
  assert.ok(Number.isSafeInteger(s.managedId) && s.managedId > 0);
  assert.equal(native[0].managedId, s.managedId, 'WindowServer and yabai managed IDs differ');
  assert.equal(desktop.spaces.filter(item => item.managedId === s.managedId).length, 1);
  // This ID is only checked for range. The preflight never dispatches a move.
  return { spaceUuid: s.uuid, targetDisplayUuid: displayUuid, windowId: 1 };
});
if (needsSpaceMoveCompatibility) {
  assert.deepEqual(await checkSpaceMoves(snapshot, moves, () => readDesktopStatus({ includeSpaces: true }),
    { deadline: Date.now() + 5000 }), []);
}
console.log(JSON.stringify({ verifiedSpaces: moves.length, nativeHandshake: needsSpaceMoveCompatibility, mutates: false }));
