import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptiveArea, observedResizeMinimum, solveAdaptiveLayout } from '../lib/adaptive-layout.mjs';
import { starterConfig, compileV2, validateV2 } from '../lib/config-v2.mjs';
import { normalizeSnapshot, buildDesiredState, compareState, buildExecutionPlan, captureWorkspace } from '../lib/state-engine.mjs';
import { confirmDesktopMutation, executePinnedWorkspace } from '../lib/pinned-executor.mjs';

const lane = (weight, ...roles) => ({ weight, slots: roles.map(role => ({ weight: 1, roles: [role] })) });
const adaptive = {
  type: 'adaptive',
  minimums: {
    editor: { minWidth: 923, minHeight: 320 },
    assistant: { minWidth: 975, minHeight: 380 }
  },
  candidates: [
    { id: 'columns', direction: 'columns', lanes: [lane(1, 'editor'), lane(1, 'assistant')] },
    { id: 'rows', direction: 'rows', lanes: [lane(1, 'editor'), lane(1, 'assistant')] },
    { id: 'compact', direction: 'rows', lanes: [lane(1, 'editor')] }
  ]
};
const selected = { editor: [1], assistant: [2] };
const screen = (w, h, x = 0) => ({
  uuid: 'D', index: 1, frame: { x, y: 0, w, h },
  gridGeometry: { frame: { x, y: 31, w, h: h - 31 },
    padding: { left: 4, right: 4, top: 4, bottom: 4 }, gap: 4 }
});

test('one adaptive policy handles scaled Wide, Tall, Sidecar and insufficient areas', () => {
  for (const [name, display, choice] of [
    ['Wide', screen(2304, 1296), 'columns'],
    ['Scaled Wide', screen(1920, 1080), 'columns'],
    ['Wide + Tall target', screen(1278, 1704, -1278), 'rows'],
    ['Sidecar', screen(1024, 768, -1024), 'rows'],
    ['Compact', screen(970, 600), 'compact'],
    ['Too small', screen(900, 500), null]
  ]) {
    const planned = solveAdaptiveLayout(adaptive, display, selected, ['editor']);
    assert.equal(planned.candidate, choice, name);
    const area = adaptiveArea(display);
    for (const { role, frame } of planned.regions) {
      assert.ok(frame.x >= area.x && frame.y >= area.y && frame.x + frame.w <= area.x + area.w && frame.y + frame.h <= area.y + area.h);
      assert.ok(frame.w >= adaptive.minimums[role].minWidth && frame.h >= adaptive.minimums[role].minHeight);
    }
    if (choice === 'columns') assert.equal(planned.regions[1].frame.x - planned.regions[0].frame.x - planned.regions[0].frame.w, area.gap);
    if (choice === 'rows') assert.equal(planned.regions[1].frame.y - planned.regions[0].frame.y - planned.regions[0].frame.h, area.gap);
  }
});

test('absent roles release their lane and optional dimensions are never forced into the layout', () => {
  const planned = solveAdaptiveLayout(adaptive, screen(970, 600), { editor: [1] }, ['editor']);
  assert.equal(planned.candidate, 'columns');
  assert.deepEqual(planned.regions[0].frame, { x: 4, y: 35, w: 962, h: 561 });
  const stacked = structuredClone(adaptive);
  stacked.candidates[0].lanes = [{ weight: 1, slots: [{ weight: 1, roles: ['editor', 'assistant'] }] }];
  assert.deepEqual(solveAdaptiveLayout(stacked, screen(1200, 800), selected, ['editor']).regions.map(item => item.overlapWith), [['assistant'], ['editor']]);
});

test('compact fallback refuses to introduce overlap with an optional window kept on the same Space', () => {
  const planned = solveAdaptiveLayout(adaptive, screen(970, 600), selected, ['editor'], {}, {
    editor: { x: 4, y: 35, w: 420, h: 500 },
    assistant: { x: 430, y: 35, w: 500, h: 500 }
  });
  assert.equal(planned.candidate, null);
  assert.deepEqual(planned.rejected.at(-1), { id: 'compact', conflicts: ['assistant'] });
});

test('observations require a partially effective shrink and cannot confuse position or ignored commands', () => {
  const before = { w: 1024, h: 700 };
  assert.deepEqual(observedResizeMinimum(before, { w: 923, h: 510 }, { w: 800, h: 510 }), { minWidth: 923 });
  assert.equal(observedResizeMinimum(before, before, { w: 800, h: 510 }), null);
  assert.equal(observedResizeMinimum(before, { w: 1024, h: 700, x: 300 }, { w: 1024, h: 700 }), null);
  assert.equal(observedResizeMinimum(before, { w: 1200, h: 510 }, { w: 800, h: 510 }), null);
});

test('adaptive expansion moves off the screen edge before recording a real size limit', async () => {
  const display = screen(1920, 1080);
  const space = { index: 1, uuid: 'S', display: 1, label: 'control', visible: true, focused: true };
  const window = { id: 151, pid: 501, app: 'KeePassXC', processFingerprint: 'fixture-501',
    display: 1, space: 1, frameVerified: true, visible: true, movable: true, resizable: true,
    frame: { x: 1098, y: 35, w: 818, h: 1041 } };
  const selected = { ...window, workspaceId: 'control', selector: { movable: true, resizable: true } };
  const plan = { scope: 'workspace', workspaces: [{ workspaceId: 'control', label: 'control',
    targetDisplay: display, targetSpace: space }], selectedWindows: [selected], actions: [{
    type: 'resize_window', adaptive: true, workspaceId: 'control', role: 'keepassx', windowId: window.id,
    geometry: { resize_abs: '979:412', move_abs: '937:35' }
  }] };
  const discover = async () => ({
    completeness: 'complete', capturedAt: new Date().toISOString(), displays: [display], spaces: [space], windows: [structuredClone(window)]
  });
  const commands = [], observations = [];
  await assert.rejects(executePinnedWorkspace(plan, 'control', {
    discover,
    recordAdaptiveMinimum: async item => { observations.push(item.minimum); },
    mutate: async (args, intent, verify) => {
      commands.push(args.slice(3));
      const [a, b] = args[4].slice(4).split(':').map(Number);
      if (args[3] === '--move') Object.assign(window.frame, { x: a, y: b });
      else Object.assign(window.frame, { w: Math.min(a, 1920 - window.frame.x), h: Math.max(b, 532) });
      return confirmDesktopMutation(verify, discover, { check: async () => {}, poll: async () => {}, delay: async () => {} });
    }
  }), { code: 'SPACEWRIGHT_ADAPTIVE_MINIMUM' });
  assert.deepEqual(commands, [['--move', 'abs:937:35'], ['--resize', 'abs:979:412']]);
  assert.deepEqual(observations, [{ minHeight: 532 }]);
});

test('a resize clipped at the display edge does not supply application size evidence', async () => {
  const display = screen(1200, 900);
  const space = { index: 1, uuid: 'S', display: 1, label: 'coding', visible: true, focused: true };
  const window = { id: 10, pid: 501, app: 'Code', processFingerprint: 'fixture-501',
    display: 1, space: 1, frameVerified: true, visible: true, movable: true, resizable: true,
    frame: { x: 600, y: 0, w: 250, h: 900 } };
  const plan = { scope: 'workspace', workspaces: [{ workspaceId: 'coding', label: 'coding',
    targetDisplay: display, targetSpace: space }], selectedWindows: [{ ...window, workspaceId: 'coding' }],
    actions: [{ type: 'resize_window', adaptive: true, workspaceId: 'coding', role: 'editor', windowId: window.id,
      geometry: { resize_abs: '600:450', move_abs: '600:0' } }] };
  const discover = async () => ({ completeness: 'complete', capturedAt: new Date().toISOString(),
    displays: [display], spaces: [space], windows: [structuredClone(window)] });
  await assert.rejects(executePinnedWorkspace(plan, 'coding', {
    discover,
    recordAdaptiveMinimum: async () => assert.fail('edge clipping must not be recorded as an application minimum'),
    mutate: async (args, intent, verify) => {
      Object.assign(window.frame, { x: 850, w: 350, h: 550 });
      return confirmDesktopMutation(verify, discover, { check: async () => {}, poll: async () => {}, delay: async () => {} });
    }
  }), /display edge clipped width/);
});

for (const change of ['focus settled', 'focus still changing', 'occupancy changed']) {
  test(`Sidecar height observation after expanding width when ${change}`, async () => {
    const main = screen(1440, 1800);
    const sidecar = { ...screen(1314, 985, 1440), index: 2, uuid: 'SIDECAR' };
    const mainSpace = { index: 1, uuid: 'M', display: 1, label: 'main', visible: true, focused: false };
    const space = { index: 2, uuid: 'S', display: 2, label: 'calendar', visible: true, focused: true, windows: [138] };
    const window = { id: 138, pid: 501, app: 'Reminders', processFingerprint: 'fixture-501',
      display: 2, space: 2, frameVerified: true, visible: true, movable: true, resizable: true,
      frame: { x: 2171, y: 35, w: 579, h: 946 } };
    const plan = { scope: 'workspace', workspaces: [{ workspaceId: 'calendar', label: 'calendar',
      targetDisplay: sidecar, targetSpace: space }], selectedWindows: [{ ...window, workspaceId: 'calendar' }],
      actions: [{ type: 'resize_window', adaptive: true, workspaceId: 'calendar', role: 'reminders', windowId: 138,
        geometry: { resize_abs: '1306:439', move_abs: '1444:542' } }] };
    let resizeSamples = 0;
    let resized = false;
    const discover = async () => {
      if (resized) resizeSamples++;
      const observation = structuredClone(window);
      // The last ordinary confirmation is still moving. Two subsequent
      // reads can corroborate the clamped size without another command.
      if (resized && resizeSamples === 5) observation.frame.y += 4;
      const handedOff = resized && (change !== 'focus still changing' || resizeSamples <= 5);
      const spaces = [{ ...mainSpace, focused: handedOff }, { ...space, focused: !handedOff,
        ...(resized && change === 'occupancy changed' && { windows: [138, 200] }) }];
      return { completeness: 'complete', capturedAt: new Date().toISOString(),
        displays: [main, sidecar], spaces, windows: [observation] };
    };
    const commands = [], evidence = [];
    await assert.rejects(executePinnedWorkspace(plan, 'calendar', {
      discover,
      recordAdaptiveMinimum: async observation => { evidence.push(observation); return true; },
      mutate: async (args, intent, verify) => {
        commands.push(args.slice(3));
        if (args[3] === '--move') window.frame.x = 1444;
        else {
          Object.assign(window.frame, { w: 1306, h: 520 });
          resized = true;
        }
        return confirmDesktopMutation(verify, discover, { check: async () => {}, poll: async () => {}, delay: async () => {} });
      }
    }), error => {
      assert.equal(error.code, 'SPACEWRIGHT_GEOMETRY_PENDING');
      const reason = change === 'focus settled' ? /saved for a fresh plan; desktop focus changed during resize/
        : change === 'focus still changing' ? /size evidence rejected: desktop focus changed during observation/
          : /size evidence rejected: target Space occupancy changed/;
      assert.match(error.message, reason);
      return true;
    });
    assert.deepEqual(commands, [['--move', 'abs:1444:35'], ['--resize', 'abs:1306:439']]);
    assert.deepEqual(evidence.map(observation => observation.minimum), change === 'focus settled' ? [{ minHeight: 520 }] : []);
    if (change === 'focus settled') {
      assert.equal(evidence[0].evidence.minHeight.observed, 520);
      assert.equal(evidence[0].evidence.minHeight.requested, 439);
    }
  });
}

function fixture(display) {
  const config = starterConfig();
  config.workspaces.coding.variants.solo.layout = structuredClone(adaptive);
  config.modes.solo.displays = [{ role: 'primary', workspaceOrder: ['coding'] }];
  const machine = {displayBindings:{primary:'D'}};
  const window = (id, app) => ({ id, app, space: 1, display: 1, 'can-move': true, 'can-resize': true,
    frame: { x: 0, y: 0, w: 500, h: 400 } });
  const raw = { displays: [display], spaces: [{ index: 1, display: 1, uuid: 'S', label: 'coding_solo', type: 'float', 'has-focus': true }],
    windows: [window(1, config.apps[config.workspaces.coding.windows.editor.app].match.appNames[0]),
      window(2, config.apps[config.workspaces.coding.windows.assistant.app].match.appNames[0])] };
  const make = options => {
    const snapshot = normalizeSnapshot(raw, machine);
    const desired = buildDesiredState(config, compileV2(config), {kind:'mode', id:'solo', mode:'solo'}, snapshot, options);
    const comparison = compareState(snapshot, desired, machine, options);
    return { snapshot, plan: buildExecutionPlan(snapshot, desired, comparison), comparison };
  };
  return { raw, config, make };
}

test('adaptive planner retains optional roles outside Sandbox and blocks an unfittable required role', () => {
  const small = fixture(screen(970, 600)).make();
  assert.equal(small.plan.executable, true);
  assert.equal(small.plan.adaptiveLayouts[0].candidate, 'compact');
  assert.ok(!small.plan.actions.some(action => action.windowId === 2));
  assert.ok(!small.plan.workspaces.some(workspace => workspace.workspaceId === '__sandbox'));
  const blocked = fixture(screen(900, 500)).make();
  assert.equal(blocked.plan.executable, false);
  assert.ok(blocked.plan.blockers.some(item => item.role === 'editor' && item.message.includes('923×320')));
});

test('adaptive validation rejects duplicate and multi-window roles, and capture preserves the policy', () => {
  const { config, make } = fixture(screen(1920, 1080));
  const original = structuredClone(config);
  const snapshot = make().snapshot;
  const capture = captureWorkspace(snapshot, { mode:'solo', workspaceId:'separate_draft' }, config);
  assert.deepEqual(capture.adaptivePolicy.layout, adaptive);
  assert.equal(capture.draft.workspace.variants.solo.layout.type, 'canvas');
  assert.deepEqual(config, original);
  config.workspaces.coding.variants.solo.layout.candidates[0].lanes.push(lane(1, 'editor'));
  config.workspaces.coding.windows.assistant.cardinality = 'many';
  const result = validateV2(config);
  assert.ok(result.errors.some(error => error.includes('twice')));
  assert.ok(result.errors.some(error => error.includes('single window')));
});
