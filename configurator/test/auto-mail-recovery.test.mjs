import test from 'node:test';
import assert from 'node:assert/strict';
import { starterConfig, compileV2 } from '../lib/config-v2.mjs';
import { normalizeSnapshot, buildDesiredState, compareState, buildExecutionPlan } from '../lib/state-engine.mjs';
import { preparationCommand, preparationsFor, verifyPreparation } from '../lib/adapter-preparation.mjs';
import { processIdentities, processIdentity } from '../lib/execution-coordinator.mjs';

const machine = { displayBindings: { primary: 'D' } };
function mailPlan({ recovered = false, attemptedRefresh = false, attemptedObservation = false, outlookWindowId = 11,
  noOutlookWindow = false, outlookRunning = false, outlookRequired = false, sameSpace = false, positioned = false, attemptedNative = false, tooltip = false, composer = false } = {}) {
  const config = starterConfig();
  config.apps.outlook = { name: 'Outlook', match: { appNames: ['Microsoft Outlook'] } };
  config.workspaces.coding.windows = {
    primary: { app: 'code', required: true },
    helper: { app: 'outlook', required: outlookRequired }
  };
  const variant = {
    layout: { type: 'canvas', regions: [
      { role: 'primary', grid: '1:2:0:0:1:1' },
      { role: 'helper', grid: '1:2:1:0:1:1' }
    ] },
    runtime: { runner: 'primary_helper', primaryAloneLayout: [{ role: 'primary', grid: '1:1:0:0:1:1' }] }
  };
  for (const mode of ['solo', 'wide', 'tall']) config.workspaces.coding.variants[mode] = variant;
  const raw = {
    displays: [{ index: 1, uuid: 'D', frame: { x: 0, y: 0, w: 1000, h: 800 } }],
    spaces: [{ index: 1, uuid: 'S', display: 1, label: 'coding_solo', type: 'float', 'has-focus': true },
      { index: 2, uuid: 'O', display: 1, label: 'support_solo', type: 'float' }],
    windows: [
      { id: 10, pid: 100, app: 'Code', title: 'Editor', display: 1, space: 1,
        frame: { x: 0, y: 0, w: recovered || positioned ? 500 : 1000, h: 800 }, 'can-move': true, 'can-resize': true },
      ...(!noOutlookWindow ? [{ id: outlookWindowId, pid: 101, app: 'Microsoft Outlook', display: 1, space: sameSpace ? 1 : 2, processFingerprint: 'outlook-process',
        frame: { x: sameSpace && !positioned ? 10 : 500, y: 0, w: 500, h: 800 }, 'has-ax-reference': recovered,
        'can-move': recovered, 'can-resize': recovered }] : []),
      ...(composer ? [{ id: 13, pid: 101, app: 'Microsoft Outlook', title: 'Compose', display: 1, space: 2,
        frame: { x: 10, y: 10, w: 550, h: 550 }, 'can-move': true, 'can-resize': true }] : []),
      ...(tooltip ? [{ id: 12, pid: 101, app: 'Microsoft Outlook', display: 1, space: 1, role: 'AXHelpTag',
        frame: { x: 600, y: 10, w: 100, h: 21 }, 'has-ax-reference': true, 'can-resize': false }] : [])
    ]
  };
  const snapshot = normalizeSnapshot(raw, machine);
  const desired = buildDesiredState(config, compileV2(config), { kind: 'workspace', id: 'coding', mode: 'solo' }, snapshot);
  const runningApps = new Set(outlookRunning ? ['Microsoft Outlook'] : []);
  const attemptedOptionalWindows = new Set([
    ...(attemptedRefresh ? ['coding:helper:refresh_app'] : []),
    ...(attemptedObservation ? ['coding:helper:observe_space'] : []),
    ...(attemptedNative ? ['coding:helper:outlook_native_bounds'] : [])
  ]);
  const comparison = compareState(snapshot, desired, machine, { runningApps,attemptedOptionalWindows });
  const plan = buildExecutionPlan(snapshot, desired, comparison,
    { attemptedOptionalWindows,runningApps });
  return { snapshot, desired, comparison, plan };
}

test('AX-less optional Outlook gets one bounded reopen before mail layout planning', async () => {
  const { snapshot, desired, comparison, plan } = mailPlan();
  assert.ok(comparison.drifts.some(d => d.code === 'optional_windows_unavailable' && d.role === 'helper'));
  assert.equal(plan.executable, true);
  assert.equal(plan.preparations.length, 1);
  const preparation = plan.preparations[0];
  assert.equal(preparation.commandPolicy, 'outlook_reopen');
  assert.equal(preparation.bestEffort, true);
  const observation = mailPlan({ attemptedRefresh: true }).plan.preparations[0];
  assert.equal(observation.type, 'observe_space');
  assert.equal(observation.spaceUuid, 'O');
  assert.equal(preparationsFor(snapshot, desired, { attemptedOptionalWindows: new Set(['coding:helper:refresh_app','coding:helper:observe_space']) }).length, 0);
  assert.equal(mailPlan({ attemptedRefresh: true, outlookWindowId: 22 }).plan.preparations[0].type, 'observe_space');
  const exhausted = mailPlan({ attemptedRefresh: true, attemptedObservation: true });
  assert.equal(exhausted.plan.preparations.length, 0);
  assert.equal(exhausted.plan.executable, true);
  assert.equal(exhausted.comparison.converged, true);
  assert.ok(exhausted.plan.warnings.some(w => w.code === 'outlook_window_unavailable'));
  const [exe, args] = preparationCommand(preparation, snapshot);
  assert.equal(exe, 'osascript');
  assert.equal(args.at(-1), 'Microsoft Outlook');
  const unavailable = await verifyPreparation(preparation,
    { discover: async () => snapshot, poll: async () => {}, delay: async () => {} });
  assert.equal(unavailable.outcome, 'optional_unavailable');
  assert.equal(mailPlan({ recovered: true }).plan.preparations.length, 0);
  assert.ok(mailPlan({ recovered: true }).plan.selectedWindows.some(w => w.role === 'helper' && w.id === 11));
});

test('running optional Outlook without a window is reopened once and warns if still unavailable', () => {
  const first = mailPlan({ noOutlookWindow: true, outlookRunning: true });
  assert.equal(first.plan.executable, true);
  assert.equal(first.plan.preparations[0].type, 'refresh_app');
  assert.equal(first.plan.preparations[0].window.id, null);
  assert.equal(preparationCommand(first.plan.preparations[0], first.snapshot)[0], 'osascript');
  const exhausted = mailPlan({ noOutlookWindow: true, outlookRunning: true, attemptedRefresh: true });
  assert.equal(exhausted.plan.preparations.length, 0);
  assert.equal(exhausted.plan.executable, true);
  assert.ok(exhausted.plan.warnings.some(w => w.code === 'outlook_window_unavailable'));
  assert.equal(mailPlan({ noOutlookWindow: true }).plan.preparations.length, 0);
});

test('a missing required Outlook window still blocks layout', () => {
  const { plan } = mailPlan({ noOutlookWindow: true, outlookRunning: true, outlookRequired: true });
  assert.equal(plan.executable, false);
  assert.ok(plan.blockers.some(b => b.code === 'required_window_missing' && b.role === 'helper'));
});

test('a unique Thunderbird with a stale title gets one guarded observation without accepting compose windows', async () => {
  const { snapshot, desired } = mailPlan({ noOutlookWindow: true });
  const [workspace] = desired.workspaces;
  const [role] = workspace.windows;
  Object.assign(role, { appKey: 'thunderbird', appNames: ['Thunderbird'],
    selector: { title_include: ' - ', title_exclude: 'Write:', resizable: true } });
  const thunderbird = { ...snapshot.windows[0], app: 'Thunderbird', processFingerprint: 'mail-process',
    role: 'AXWindow', subrole: 'AXStandardWindow', title: 'Thunderbird' };
  const at = (title, extra = []) => ({ ...snapshot, windows: [{ ...thunderbird, title }, ...extra] });
  const planFor = (current, attemptedOptionalWindows) => buildExecutionPlan(current, desired,
    compareState(current, desired, machine), { attemptedOptionalWindows });
  const current = at('Thunderbird');
  const plan = planFor(current);
  const [observation] = plan.preparations;
  assert.equal(plan.executable, true);
  assert.equal(observation.verifyOriginalSelection, true);
  assert.equal(observation.window.id, thunderbird.id);
  assert.equal(observation.fallback, undefined);
  const verify = next => verifyPreparation(observation, { discover: async () => next, poll: async () => {}, delay: async () => {} });
  assert.equal((await verify(at('Inbox - Local Folders'))).after[0].id, thunderbird.id);
  assert.equal((await verify(at('Thunderbird', [{ ...thunderbird, id: 21, title: 'Inbox - Local Folders' }]))).outcome, 'optional_unavailable');
  const exhausted = planFor(current, new Set(['coding:primary:observe_space']));
  assert.equal(exhausted.executable, false);
  assert.deepEqual(exhausted.blockers[0].rejectedReasons, ['title_missing_required_text']);
  assert.equal(planFor(at('Write: draft')).preparations.length, 0);
  assert.equal(planFor(at('Thunderbird', [{ ...thunderbird, id: 21 }])).preparations.length, 0);
  const inbox = planFor(at('Inbox - Local Folders'));
  const sent = planFor(at('Sent - Local Folders'));
  assert.deepEqual(inbox.selectedWindows, sent.selectedWindows);
  assert.deepEqual(inbox.actions, sent.actions);
  assert.equal(inbox.planId, sent.planId);
});

test('batched process identity matches individual verification and excludes missing processes', async () => {
  const identities = await processIdentities([process.pid, process.pid, 2147483647]);
  assert.equal(identities.get(process.pid), await processIdentity(process.pid));
  assert.equal(identities.get(2147483647), null);
});


test('an AX-less Outlook in its mail Space reserves the split and can use native bounds', async () => {
  const initial = mailPlan({ sameSpace: true, composer: true });
  assert.equal(initial.plan.preparations[0].type, 'outlook_native_bounds');
  assert.ok(!initial.plan.actions.some(a => a.type === 'resize_window' || a.windowId === 13));
  assert.ok(!initial.plan.selectedWindows.some(w => w.id === 13));

  const { snapshot, plan } = mailPlan({ sameSpace: true, attemptedRefresh: true, attemptedObservation: true });
  assert.equal(plan.preparations.length, 1);
  const [native] = plan.preparations;
  assert.equal(native.type, 'outlook_native_bounds');
  assert.equal(native.spaceUuid, 'S');
  const [executable, args] = preparationCommand(native, snapshot);
  assert.equal(executable, 'osascript');
  assert.deepEqual(args.slice(-5), ['11', '500', '0', '1000', '800']);
  assert.match(args.join(' '), /main window 1/);
  const wrongSpace = { ...snapshot, windows: snapshot.windows.map(w => w.id === 11 ? { ...w, space: 2 } : w) };
  assert.throws(() => preparationCommand(native, wrongSpace), /Space or display changed/);
  const timedOut = await verifyPreparation(native, { discover: async () => snapshot, poll: async () => {}, delay: async () => {} });
  assert.equal(timedOut.outcome, 'optional_unavailable');
  const held = mailPlan({ sameSpace: true, attemptedRefresh: true, attemptedObservation: true, attemptedNative: true });
  assert.equal(held.plan.preparations.length, 0);
  assert.ok(!held.plan.actions.some(a => a.type === 'resize_window'));
  assert.ok(held.plan.warnings.some(d => d.code === 'outlook_layout_held'));

  const positioned = mailPlan({ sameSpace: true, positioned: true, tooltip: true });
  assert.equal(positioned.plan.preparations.length, 0);
  assert.ok(!positioned.plan.actions.some(a => a.type === 'resize_window'));
  assert.equal(positioned.comparison.converged, true);
  const verified = await verifyPreparation(native, { discover: async () => positioned.snapshot, poll: async () => {} });
  assert.equal(verified.outcome, 'native_bounds_verified');
});
