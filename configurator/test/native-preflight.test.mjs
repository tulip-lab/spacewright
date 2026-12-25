import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSpaceMoves, plannedSpaceMoves, prepareSpaceMove } from '../lib/yabai-space-move.mjs';
import { normalizeSnapshot } from '../lib/state-engine.mjs';
import { layoutProgress, independentPlacement, isolatedResizeFailure } from '../lib/layout-progress.mjs';
import { restoreWindow } from '../lib/recovery.mjs';
import { confirmDesktopMutation, executePinnedCleanup } from '../lib/pinned-executor.mjs';

const display = { uuid: 'SCREEN', index: 2 };
const target = { index: 9, uuid: 'TARGET', id: 31, display: 2, label: 'active' };
const native = { uuid: target.uuid, displayUuid: display.uuid, type: 0, managedId: target.id };
const desktop = { status: 'ready', displayLayout: ['SCREEN:1200:1800'], spaces: [native] };
const snapshot = normalizeSnapshot({ displays: [display], spaces: [target], desktop });
const selected = { workspaceId: 'active', id: 110, role: 'file', pid: 30, app: 'Files' };
const move = { type: 'move_window', workspaceId: 'active', windowId: selected.id };
const workspace = { workspaceId: 'active', label: 'active', targetDisplay: display,
  targetSpace: snapshot.spaces[0], windows: [{ role: 'file', required: false }] };
const plan = { scope: 'mode', workspaces: [{ workspaceId: 'unused', targetSpace: null }, workspace],
  selectedWindows: [selected], actions: [move, { type: 'verify' }] };
const handshake = async () => async packet => {
  assert.deepEqual([...packet], [1, 0, 1], 'preview sent a mutation');
  return Buffer.from('2.1.34\0\x5d\0\0\0\n');
};
const preview = (state, roster, input = plan) =>
  checkSpaceMoves(state, plannedSpaceMoves(input), async () => roster, {}, handshake);

test('normalize and verify a native managed ID independent of a changing desktop index', async () => {
  assert.equal(snapshot.spaces[0].managedId, 31);
  assert.deepEqual(await preview(snapshot, desktop), []);
  assert.deepEqual(await preview({ ...snapshot, spaces: [{ ...snapshot.spaces[0], index: 8 }] }, desktop), []);
  for (const managedId of [undefined, 9, 0, -1, '31', 2 ** 53]) {
    const [issue] = await preview(snapshot, { ...desktop, spaces: [{ ...native, managedId }] });
    assert.equal(issue.code, 'native_space_target_invalid');
    assert.equal(issue.workspaceId, 'active');
  }
  for (const spaces of [[native, native], [native, { ...native, uuid: 'OTHER' }], [{ ...native, displayUuid: 'OTHER' }], [{ ...native, type: 4 }]]) {
    assert.equal((await preview(snapshot, { ...desktop, spaces }))[0].severity, 'blocker');
  }
  assert.equal((await preview(snapshot, { ...desktop, displayLayout: ['changed'] }))[0].severity, 'blocker');
});

test('implicit creation moves require a capable backend, resize-only plans never touch it', async () => {
  const creation = { ...plan, workspaces: [{ ...workspace, targetSpace: null }],
    actions: [{ type: 'ensure_space', workspaceId: 'active' }] };
  assert.equal(plannedSpaceMoves(creation)[0].creating, true);
  assert.deepEqual(await preview(snapshot, desktop, creation), []);
  assert.equal((await preview(snapshot, { ...desktop, spaces: [{ ...native, managedId: undefined }] }, creation))[0].severity, 'blocker');
  assert.deepEqual(await checkSpaceMoves(snapshot, plannedSpaceMoves({ ...plan, actions: [{ ...move, type: 'resize_window' }] }),
    assert.fail, {}, assert.fail), []);
  const backend = async () => null;
  assert.equal((await checkSpaceMoves(snapshot, plannedSpaceMoves(creation), async () => desktop, {}, backend))[0].severity, 'blocker');
  const intent = plannedSpaceMoves(plan)[0];
  await assert.rejects(prepareSpaceMove(desktop, intent, { requireNative: true }, backend), /unavailable/);
  await assert.rejects(prepareSpaceMove(desktop, { ...intent, expectedManagedId: 88 }, { requireNative: true }, handshake), /native target/);
});

test('explicit workspace wins over a missing UUID and global actions remain unassigned', () => {
  const journal = { status: 'failed', effects: [], steps: [{ workspaceId: 'active', status: 'failed', durationMs: 3 }],
    verification: { drifts: [{ code: 'workspace_inactive', workspaceId: 'unused' }] } };
  const result = layoutProgress(journal, plan, plan);
  assert.equal(result.pending[0].workspaceId, 'active');
  assert.equal(result.pending[1].workspaceId, undefined);
  assert.deepEqual(result.workspaces.map(w => w.status), ['inactive', 'failed']);
  assert.equal(result.workspaces[1].durationMs, 3);
});

test('only optional confirmed resize mismatches can be isolated and no dependent work can follow', () => {
  const step = { action: 'workspace', workspaceId: 'active' };
  const effect = { ...move, type: 'resize_window', role: 'file', status: 'failed', exitCode: 0, errorCode: 'SPACEWRIGHT_GEOMETRY_PENDING' };
  assert.ok(isolatedResizeFailure({ plan }, step, [effect]));
  for (const change of [{ type: 'move_window' }, { exitCode: 1 }, { errorCode: 'SPACEWRIGHT_TIMEOUT' }, { role: 'unknown' }]) {
    assert.ok(!isolatedResizeFailure({ plan }, step, [{ ...effect, ...change }]));
  }
  const next = { action: 'workspace', workspaceId: 'other' };
  const isolated = new Set(['active']);
  const context = { comparison: { matches: [] }, plan: { ...plan,
    workspaces: [...plan.workspaces, { workspaceId: 'other', targetSpace: { uuid: 'OTHER' } }],
    selectedWindows: [selected, { workspaceId: 'other', id: 111, pid: 31, app: 'Notes' }] } };
  assert.ok(independentPlacement(context, next, isolated));
  for (const action of ['finalize_mode', 'cleanup_workspace', 'focus', 'postprocess']) {
    assert.ok(!independentPlacement(context, { action }, isolated));
  }
  context.comparison.matches.push({ workspaceId: 'other', supersededByWorkspaceId: 'active' });
  assert.ok(!independentPlacement(context, next, isolated));
  context.comparison.matches = [];
  context.plan.selectedWindows[1].pid = selected.pid;
  assert.ok(!independentPlacement(context, next, isolated));
});

test('cleanup refuses a selected window that left its destination', async () => {
  await assert.rejects(executePinnedCleanup({ ...plan, actions: [{ type: 'remove_empty_space', spaceUuid: 'EMPTY' }] }, {
    discover: async () => ({ ...snapshot, capturedAt: new Date().toISOString(), windows: [{ ...selected, space: 4 }] }),
    mutate: assert.fail
  }), /placement changed/);
});

test('restore waits for observed placement without dispatching twice, including a second restore', async () => {
  const window = { ...selected, display: 2, space: 9, frame: { x: 10, y: 10, w: 400, h: 400 } };
  let calls = 0, polls = 0;
  const discover = async () => ({ ...snapshot, capturedAt: new Date().toISOString(),
    windows: [{ ...window, space: polls ? 9 : 4 }] });
  const options = { discover, run: async () => { calls++; },
    confirmMove: verify => confirmDesktopMutation(verify, discover, { check() {}, poll() { polls++; }, delay() {} }) };
  await restoreWindow(window, 'TARGET', options);
  await restoreWindow(window, 'TARGET', options);
  assert.equal(calls, 1);
  assert.equal(polls, 1);
});
