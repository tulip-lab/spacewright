import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareSpaceMove } from '../lib/yabai-space-move.mjs';
import { restoreWindow } from '../lib/recovery.mjs';
import { confirmDesktopMutation } from '../lib/pinned-executor.mjs';

const space = { uuid: 'TARGET', displayUuid: 'SCREEN', type: 0, managedId: 4294967300 };
const desktop = { status: 'ready', spaces: [space] };
const intent = { spaceUuid: 'target', targetDisplayUuid: 'screen', windowId: 129 };
function addition(version = '2.1.34') {
  const packets = [];
  const connect = async () => async request => {
    packets.push(request);
    return Buffer.from(version + '\0\x5d\0\0\0\n');
  };
  return { packets, connect };
}

test('one window goes to the managed ID of the pinned UUID only after dispatch', async () => {
  const { packets, connect } = addition();
  const move = await prepareSpaceMove(desktop, intent, {}, connect);
  assert.deepEqual(packets, [Buffer.from([1, 0, 1])]);
  assert.equal(move.backend, 'yabai_sa');
  await move.run();
  assert.equal(packets.length, 2);
  assert.deepEqual(packets[1], Buffer.from([13, 0, 19, 4, 0, 0, 0, 1, 0, 0, 0, 129, 0, 0, 0]));
  await assert.rejects(confirmDesktopMutation(() => false,
    async () => ({ completeness: 'complete', capturedAt: new Date().toISOString() }),
    { check() {}, poll() {}, delay() {} }), { code: 'SPACEWRIGHT_SPACE_PENDING' });
});

test('missing or incompatible addition leaves dispatch to ordinary yabai', async () => {
  const { packets, connect } = addition('2.1.35');
  assert.equal(await prepareSpaceMove(null, intent, {}, connect), null);
  assert.equal(await prepareSpaceMove(desktop, intent, {}, async () => null), null);
  assert.equal(await prepareSpaceMove(desktop, intent, {}, connect), null);
  assert.equal(packets.length, 1);
});

test('refuse ambiguous, fullscreen or invalid destinations and invalid window IDs', async () => {
  for (const spaces of [[], [space, space], [space, { ...space, uuid: 'OTHER' }],
    ...[{ displayUuid: 'OTHER' }, { type: 4 }, { managedId: 0 }, { managedId: 2 ** 53 }].map(change => [{ ...space, ...change }])]) {
    const { packets, connect } = addition();
    await assert.rejects(prepareSpaceMove({ ...desktop, spaces }, intent, {}, connect), /native target/);
    assert.equal(packets.length, 1);
  }
  for (const windowId of [0, 1.5, 2 ** 32]) {
    await assert.rejects(prepareSpaceMove(desktop, { ...intent, windowId }, {}, addition().connect), /native target/);
  }
});

test('recovery journals the backend first and verifies the actual Space after moving', async () => {
  const window = { id: 129, pid: 111, app: 'Editor', frame: {}, space: 2 };
  const current = { ...window, space: 1 };
  const snapshot = { completeness: 'complete', windows: [current], spaces: [{ ...space, index: 2 }] };
  const events = [];
  const options = {
    discover: async () => snapshot, run: () => assert.fail('duplicate dispatch'),
    beforeCommand: async (_, move) => events.push(move.backend),
    prepareMove: async () => ({ backend: 'yabai_sa', run: async () => events.push('move') })
  };
  await assert.rejects(restoreWindow(window, space.uuid, options), /postcondition failed/);
  assert.deepEqual(events, ['yabai_sa', 'move']);
  options.prepareMove = async () => ({ backend: 'yabai_sa', run: async () => { current.space = 2; } });
  assert.equal((await restoreWindow(window, space.uuid, options)).status, 'completed');
});
