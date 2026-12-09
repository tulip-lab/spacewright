import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptiveArea, observedResizeMinimum, solveAdaptiveLayout } from '../lib/adaptive-layout.mjs';
import { starterConfig, compileV2, validateV2 } from '../lib/config-v2.mjs';
import { normalizeSnapshot, buildDesiredState, compareState, buildExecutionPlan, captureWorkspace } from '../lib/state-engine.mjs';
import { confirmDesktopMutation, executePinnedCleanup, executePinnedWorkspace } from '../lib/pinned-executor.mjs';
import { occupancyConflicts } from '../lib/layout-occupancy.mjs';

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
  const editor = { x: 4, y: 35, w: 382, h: 500 };
  const assistant = { windowId: 2, app: 'Assistant', frame: { x: 366, y: 35, w: 650, h: 500 } };
  const planned = solveAdaptiveLayout(adaptive, screen(970, 600), selected, ['editor'], {
    checkOccupancy: regions => ({ conflicts: occupancyConflicts(null, [assistant], editor, regions.map(region => region.frame)) })
  });
  assert.equal(planned.candidate, null);
  assert.deepEqual(planned.rejected.at(-1), { id: 'compact', conflicts: [{ windowId: 2, app: 'Assistant', reason: 'increased overlap' }] });
  assert.deepEqual(occupancyConflicts(null, [assistant], editor, [editor, { ...editor, w: 384 }]), []);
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
  const make = (options, target = { kind: 'mode', id: 'solo', mode: 'solo' }) => {
    const snapshot = normalizeSnapshot(raw, machine);
    const desired = buildDesiredState(config, compileV2(config), target, snapshot, options);
    const comparison = compareState(snapshot, desired, machine, options);
    return { snapshot, plan: buildExecutionPlan(snapshot, desired, comparison), comparison };
  };
  return { raw, config, machine, make };
}

const workspaceTarget = { kind: 'workspace', id: 'coding', mode: 'solo' };
const foreignWindow = { id: 31, app: 'Notes', title: 'Private notes', display: 1, space: 1,
  role: 'AXWindow', subrole: 'AXStandardWindow', 'can-move': true, 'can-resize': true,
  frame: { x: 600, y: 35, w: 350, h: 500 } };

test('workspace and aggregate adaptive plans protect unmanaged, uncontrollable and unverified occupants', () => {
  for (const changes of [{}, { 'can-move': false, 'can-resize': false, 'has-ax-reference': false },
    { frameVerified: false }, { frame: null }, { 'is-visible': false }, { 'is-sticky': true, space: 2 }]) {
    const { raw, make } = fixture(screen(970, 600));
    raw.windows.pop();
    raw.windows.push({ ...foreignWindow, ...changes });
    for (const target of [undefined, workspaceTarget]) {
      const { plan } = make({}, target);
      assert.equal(plan.executable, false, JSON.stringify(changes));
      assert.equal(plan.adaptiveLayouts[0].candidate, null);
      assert.equal(plan.adaptiveLayouts[0].rejected[0].conflicts[0].windowId, 31);
      assert.match(plan.blockers[0].message, /coding_solo.*Notes \(31/);
      assert.doesNotMatch(JSON.stringify(plan.blockers), /Private notes/);
      assert.ok(!plan.actions.some(action => action.windowId === 31));
    }
  }
});

test('adaptive placement ignores a verified tooltip and respects Space membership and unknown rosters', () => {
  const { raw, make } = fixture(screen(970, 600));
  raw.windows.pop();
  raw.windows.push({ ...foreignWindow, id: 30, role: 'AXHelpTag', subrole: '', 'can-resize': false,
    frame: { x: 610, y: 35, w: 100, h: 50 } }, { ...foreignWindow, space: 2 },
  { id: 32, app: 'Headless root', display: 1, space: 1, 'is-visible': false, 'has-ax-reference': false });
  const safe = make({}, workspaceTarget).plan;
  assert.equal(safe.executable, true);
  assert.deepEqual(safe.adaptiveLayouts[0].obstacles, []);
  raw.spaces[0].occupancyUnknown = true;
  const uncertain = make({}, workspaceTarget).plan;
  assert.equal(uncertain.executable, false);
  assert.match(uncertain.blockers[0].message, /Space coding_solo.*occupancy unconfirmed/);
});

test('a sticky window matching an adaptive role remains an obstacle', async () => {
  const { raw, machine, make } = fixture(screen(970, 600));
  const assistant = raw.windows.pop();
  const approved = make({}, workspaceTarget).plan;
  assert.equal(approved.executable, true);
  raw.windows.push({ ...assistant, 'is-sticky': true, space: 2, frame: { x: 610, y: 45, w: 200, h: 60 } });
  const { plan, comparison } = make({}, workspaceTarget);
  assert.equal(plan.executable, false);
  const match = comparison.matches.find(item => item.role === 'assistant');
  assert.deepEqual(match.rejected, [{ windowId: 2, reasons: ['sticky'] }]);
  assert.equal(plan.adaptiveLayouts[0].rejected[0].conflicts[0].windowId, 2);
  raw.windows.pop();
  raw.windows[0]['is-sticky'] = true;
  await assert.rejects(executePinnedWorkspace(approved, 'coding', {
    discover: async () => normalizeSnapshot(raw, machine),
    mutate: () => assert.fail('a sticky selection must be revalidated before writing')
  }), /Code \(1, became sticky\)/);
});

test('an adaptive Space move protects residents even without a usable candidate', async () => {
  const { raw, config, machine, make } = fixture(screen(900, 600));
  config.workspaces.coding.windows.editor.required = false;
  raw.displays.push({ ...screen(1200, 800, 900), uuid: 'OTHER', index: 2 });
  raw.spaces[0].display = 2;
  const [editor] = raw.windows.splice(0);
  const approved = make({}, workspaceTarget).plan;
  assert.equal(approved.executable, true);
  assert.ok(approved.actions.some(action => action.type === 'move_space'));
  assert.equal(approved.adaptiveLayouts, undefined);
  const discover = async () => normalizeSnapshot(raw, machine);
  raw.windows.push({ ...foreignWindow, display: 2, 'is-minimized': true, frame: { ...foreignWindow.frame, x: 1500 } });
  await assert.rejects(executePinnedWorkspace(approved, 'coding', {
    discover, mutate: () => assert.fail('Space move must stop before writing')
  }), /Notes \(31, would move with the Space\)/);

  raw.windows[0]['is-minimized'] = false;
  assert.ok(make().plan.blockers.some(item => item.code === 'adaptive_space_move_blocked'));
  assert.ok(!make().plan.workspaces.some(workspace => workspace.workspaceId === '__sandbox'));
  raw.windows.push({ ...editor, display: 2, frame: { ...editor.frame, x: 900 } });
  const skipped = make({}, workspaceTarget).plan;
  assert.equal(skipped.adaptiveLayouts[0].candidate, null);
  assert.ok(skipped.warnings.some(item => item.code === 'adaptive_window_retained'));
  assert.ok(skipped.blockers.some(item => item.code === 'adaptive_space_move_blocked' && item.message.includes('Notes (31')));
});

test('fallback keeps the optional role and unmanaged occupants outside Sandbox', () => {
  const { raw, make } = fixture(screen(2304, 1296));
  raw.windows[0].frame = adaptiveArea(raw.displays[0]);
  raw.windows.push({ ...foreignWindow, frame: { x: 1600, y: 800, w: 350, h: 400 } });
  const { plan, comparison } = make();
  assert.equal(plan.adaptiveLayouts[0].candidate, 'compact');
  assert.deepEqual(plan.adaptiveLayouts[0].obstacles.map(window => window.windowId), [2, 31]);
  assert.deepEqual(plan.adaptiveLayouts[0].rejected.map(item => item.conflicts[0].windowId), [31, 31]);
  assert.deepEqual(comparison.matches.find(match => match.role === 'assistant').retainedWindowIds, [2]);
  assert.ok(!plan.workspaces.some(workspace => workspace.workspaceId === '__sandbox'));
});

test('only an earlier explicit move can release a resident before the adaptive workspace', async () => {
  const { raw, config, machine, make } = fixture(screen(970, 600));
  raw.windows.pop();
  raw.windows.push(structuredClone(foreignWindow));
  raw.spaces.push({ index: 2, display: 1, uuid: 'N', label: 'notes_solo', type: 'float' });
  config.apps.notes = { name: 'Notes', match: { appNames: ['Notes'] } };
  config.workspaces.notes = {
    name: 'Notes', spaceLabel: 'notes', windows: { notes: { app: 'notes', required: true } },
    variants: { solo: { layout: { type: 'canvas', regions: [{ role: 'notes', grid: '1:1:0:0:1:1' }] } } }
  };
  config.modes.solo.displays[0].workspaceOrder = ['coding', 'notes'];
  assert.equal(make().plan.executable, false);
  config.modes.solo.displays[0].workspaceOrder.reverse();
  const { plan } = make();
  assert.equal(plan.executable, true);
  assert.ok(plan.actions.some(action => action.type === 'move_window' && action.windowId === 31 && action.workspaceId === 'notes'));
  const discover = async () => normalizeSnapshot(raw, machine);
  const mutations = [];
  const mutate = async (args, intent, verify) => {
    mutations.push(args[3]);
    const window = raw.windows.find(window => window.id === intent.windowId);
    const [a, b] = args[4].slice(4).split(':').map(Number);
    if (args[3] === '--move') Object.assign(window.frame, { x: a, y: b });
    else Object.assign(window.frame, { w: a, h: b });
    assert.ok(await verify(await discover()));
  };
  await assert.rejects(executePinnedWorkspace(plan, 'coding', { discover, mutate }), /Notes \(31, new overlap\)/);
  assert.deepEqual(mutations, []);
  raw.windows[1].space = 2; // Fresh discovery confirms the earlier move's destination.
  await executePinnedWorkspace(plan, 'coding', { discover, mutate });
  assert.deepEqual(mutations, ['--resize', '--move']);
  assert.equal(make({}, workspaceTarget).comparison.converged, true);

  raw.windows[0].frame = { x: 0, y: 0, w: 500, h: 400 };
  raw.spaces.pop();
  raw.windows[1].space = 1;
  const creating = make().plan;
  assert.equal(creating.executable, true);
  assert.ok(creating.actions.some(action => action.type === 'ensure_space' && action.workspaceId === 'notes'));
  assert.ok(creating.actions.some(action => action.type === 'move_window' && action.windowId === 31 && action.workspaceId === 'notes'));
});

for (const change of ['ordinary window', 'unknown geometry', 'display geometry']) {
  for (const timing of ['before execution', 'between resize and move']) {
    test(`pinned adjustment stops for ${change} ${timing}`, async () => {
      const { raw, machine, make } = fixture(screen(970, 600));
      raw.windows.pop();
      raw.windows[0].frame = { x: 0, y: 38, w: 450, h: 350 };
      raw.spaces.push({ index: 2, display: 1, uuid: 'B', label: 'sandbox_solo', type: 'float', 'is-visible': false });
      const { plan } = make();
      assert.equal(plan.executable, true);
      const inject = () => {
        if (change === 'display geometry') raw.displays[0].frame.w -= 20;
        else raw.windows.push({ ...foreignWindow, frameVerified: change !== 'unknown geometry',
          frame: { x: 610, y: 45, w: 200, h: 60 } });
      };
      if (timing === 'before execution') inject();
      const discover = async () => normalizeSnapshot(raw, machine);
      const mutations = [];
      const mutate = async (args, intent, verify) => {
        mutations.push(args[3]);
        assert.equal(args[3], '--resize');
        const [w, h] = args[4].slice(4).split(':').map(Number);
        Object.assign(raw.windows[0].frame, { w, h });
        assert.ok(await verify(await discover()));
        inject();
      };
      const reason = change === 'display geometry' ? /display identity or frame changed/
        : change === 'ordinary window' ? /Notes \(31, new overlap\)/ : /Notes \(31, geometry unverified\)/;
      await assert.rejects(executePinnedWorkspace(plan, 'coding', { discover, mutate }), reason);
      assert.deepEqual(mutations, timing === 'before execution' ? [] : ['--resize']);
      assert.ok(plan.actions.some(action => action.type === 'remove_empty_space'));
      await assert.rejects(executePinnedCleanup(plan, { discover, mutate }), /replan required/);
      assert.deepEqual(mutations, timing === 'before execution' ? [] : ['--resize']);
    });
  }
}

test('cleanup rechecks a confirmed placement before removing any Space', async () => {
  const { raw, machine, make } = fixture(screen(970, 600));
  raw.windows.pop();
  raw.spaces.push({ index: 2, display: 1, uuid: 'B', label: 'sandbox_solo', type: 'float', 'is-visible': false });
  const { plan } = make();
  assert.equal(plan.executable, true);
  raw.windows[0].frame = plan.adaptiveLayouts[0].regions[0].frame;
  raw.windows.push(foreignWindow);
  const discover = async () => normalizeSnapshot(raw, machine);
  await assert.rejects(executePinnedCleanup(plan, { discover, mutate: () => assert.fail('cleanup must stop') }),
    /Space coding_solo.*Notes \(31, new overlap\)/);
  raw.windows.pop();
  assert.equal(make({}, workspaceTarget).comparison.converged, true);
});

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
