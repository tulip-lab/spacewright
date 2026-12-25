import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSnapshot } from '../lib/state-engine.mjs';
import { preparationsFor, preparationCommand } from '../lib/adapter-preparation.mjs';
import { roleGrid, frameOverlap } from '../lib/layout-policy.mjs';
import { gridFrame } from '../lib/grid-geometry.mjs';

const wide = { index: 1, uuid: 'wide', frame: { x: 0, y: 0, w: 1800, h: 1000 } };
const tall = { index: 2, uuid: 'tall', frame: { x: -1200, y: 0, w: 1200, h: 1600 } };
const options = { displayBindings: { auxiliary: tall.uuid } };
const apps = ['Calendar', 'Reminders'];
const desired = { workspaces: [{
  workspaceId: 'communications', mode: 'wide', label: 'chat', displayRole: 'auxiliary', runner: 'generic_layout',
  windows: apps.map(app => ({ role: app.toLowerCase(), appKey: app.toLowerCase(), appNames: [app],
    required: false, selector: { movable: true, resizable: true } }))
}] };
const fixture = () => ({
  displays: [wide, tall],
  spaces: [
    { index: 1, display: 1, uuid: 'main', label: 'main', type: 'float', 'has-focus': true },
    { index: 2, display: 1, uuid: 'source', label: '', type: 'float', 'is-visible': false },
    { index: 3, display: 2, uuid: 'chat', label: 'chat', type: 'float' }
  ],
  windows: apps.map((app, index) => ({ app, id: index + 10, pid: index + 20, processFingerprint: app,
    display: 1, space: 2, 'has-ax-reference': false, frame: { x: 5, y: 50, w: 960, h: 700 } }))
});

test('schedule observation pins the isolated origin and returns to the original desktop', () => {
  const raw = fixture();
  for (const withDestination of [true, false]) {
    if (!withDestination) raw.spaces.pop();
    const snapshot = normalizeSnapshot(raw);
    const plan = preparationsFor(snapshot, desired, options);
    assert.deepEqual(plan.map(step => step.role), ['calendar', 'reminders']);
    const attemptedOptionalWindows = new Set();
    for (const step of plan) {
      assert.equal(step.type, 'observe_space');
      assert.equal(step.bestEffort, true);
      assert.equal(step.spaceUuid, 'source');
      assert.equal(step.returnDisplaySpaceUuid, 'main');
      assert.equal(step.returnSpaceUuid, 'main');
      assert.equal(step.requiresReplan, true);
      attemptedOptionalWindows.add([step.workspaceId, step.role, step.type].join(':'));
    }
    assert.deepEqual(preparationsFor(snapshot, desired, { ...options, attemptedOptionalWindows }), []);
    snapshot.windows[0].processFingerprint = 'replacement';
    assert.throws(() => preparationCommand(plan[0], snapshot), /changed/);
  }
});

test('unmanaged source observation refuses ambiguity, foreign windows and unsafe topology', () => {
  for (const change of [
    r => { r.spaces[1].label = 'personal'; },
    r => { r.spaces[1].occupancyUnknown = true; },
    r => { r.spaces[1].type = 'bsp'; },
    r => { r.completeness = 'partial'; },
    r => { r.windows.push({ ...r.windows[0], id: 99 }); },
    r => { r.windows.push({ ...r.windows[0], app: 'Other', id: 99 }); },
    r => { r.displays[1] = { ...tall, frame: wide.frame }; }
  ]) {
    const raw = fixture();
    change(raw);
    assert.deepEqual(preparationsFor(normalizeSnapshot(raw), desired, options), []);
  }
  assert.deepEqual(preparationsFor(normalizeSnapshot(fixture()), desired, { ...options, displayWillChange: true }), []);
  assert.deepEqual(preparationsFor(normalizeSnapshot(fixture()), desired, {}), []);
});

test('wide support honors a single-window canvas and partitions multiple windows', () => {
  const space = { mode: 'wide', runner: 'gtd_support', layout: [{ role: 'dia', grid: '1:1:0:0:1:1' }] };
  assert.equal(roleGrid(space, 'dia', [1], 0), '1:1:0:0:1:1');
  assert.equal(roleGrid(space, 'dia', [1, 2], 1), '1:2:1:0:1:1');
});

test('a wide document split keeps all documents in the configured column', () => {
  const space = { mode: 'wide', runner: 'office_document', layout: [
    { role: 'helper', grid: '1:10:0:0:3:1' }, { role: 'primary', grid: '1:10:3:0:7:1' }
  ] };
  for (const count of [1, 2, 3, 4]) {
    const roles = { helper: [0], primary: Array.from({ length: count }, (_, i) => i + 1) };
    const helper = gridFrame(wide, roleGrid(space, 'helper', roles.helper, 0, roles));
    assert.equal(helper.w, 540);
    const frames = roles.primary.map((_, i) => gridFrame(wide, roleGrid(space, 'primary', roles.primary, i, roles)));
    assert.equal(frames.reduce((sum, frame) => sum + frame.w * frame.h, 0), 1260000);
    for (const [i, frame] of frames.entries()) {
      assert.ok(frame.x >= 540 && frame.x + frame.w <= 1800);
      assert.ok(frames.slice(0, i).every(other => !frameOverlap(frame, other)));
    }
  }
  assert.equal(roleGrid(space, 'primary', [1], 0, { primary: [1] }), '1:1:0:0:1:1');
});
