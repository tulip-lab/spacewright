import test from 'node:test';
import { assertReplanSelections, selectRole } from '../lib/window-policy.mjs';
import assert from 'node:assert/strict';
import { buildDesiredState, buildExecutionPlan, captureWorkspace, compareState, layoutIssues, normalizeSnapshot } from '../lib/state-engine.mjs';
import { compileV2, starterConfig, validateV2 } from '../lib/config-v2.mjs';
import { sandboxWorkspace } from '../lib/finalization-policy.mjs';

function fixture({ helperSpace = 1, helperX = 600 } = {}) {
  return normalizeSnapshot({
    capturedAt: '2026-10-02T00:00:00.000Z',
    displays: [{ index: 1, uuid: 'DISPLAY-PRIMARY', frame: { x: 0, y: 0, w: 1200, h: 900 }, 'is-built-in': true, 'has-focus': true, spaces: [1] }],
    spaces: [{ index: 1, uuid: 'SPACE-CODING', display: 1, label: 'coding_solo', type: 'float', 'has-focus': true }],
    windows: [
      { id: 10, pid: 100, app: 'Code', title: 'Project', role: 'AXWindow', subrole: 'AXStandardWindow', display: 1, space: 1, frame: { x: 0, y: 0, w: helperX === 600 ? 1200 : 600, h: 900 }, 'can-move': true, 'can-resize': true, 'is-visible': true },
      { id: 11, pid: 101, app: 'ChatGPT', title: 'Chat', role: 'AXWindow', subrole: 'AXStandardWindow', display: 1, space: helperSpace, frame: { x: 600, y: 0, w: 600, h: 900 }, 'can-move': true, 'can-resize': true, 'is-visible': true }
    ]
  }, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
}

function desired() {
  const config = starterConfig();
  const runtime = compileV2(config);
  return { config, runtime, desired: buildDesiredState(config, runtime, { kind: 'workspace', id: 'coding', mode: 'solo' }) };
}

test('snapshot normalization is deterministic apart from capture time', () => {
  const first = fixture();
  const second = fixture();
  assert.equal(first.snapshotId, second.snapshotId);
  assert.equal(first.displays[0].role, 'primary');
  assert.deepEqual(first.spaces[0].windows, [10, 11]);
});

test('comparison reports a converged workspace', () => {
  const snapshot = fixture();
  const { desired: state } = desired();
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.equal(comparison.counts.blocker, 0);
  assert.equal(comparison.counts.change, 0);
  assert.equal(comparison.converged, true);
});

test('canvas minimum size selects the declared fallback in preview and verification', () => {
  const config = starterConfig(), snapshot = fixture();
  const region = { role: 'editor', grid: '1:3:0:0:1:1', fit: { minWidth: 570, fallbackGrid: '1:1:0:0:1:1' } };
  config.workspaces.coding.variants.solo.layout = { type: 'canvas', regions: [region] };
  const currentPlan = () => {
    const machine = { displayBindings: { primary: 'DISPLAY-PRIMARY' } };
    const desired = buildDesiredState(config, compileV2(config), { kind: 'workspace', id: 'coding', mode: 'solo' }, snapshot);
    const comparison = compareState(snapshot, desired, machine);
    return { comparison, plan: buildExecutionPlan(snapshot, desired, comparison) };
  };
  const verified = currentPlan();
  assert.equal(verified.comparison.converged, true);
  assert.equal(layoutIssues(verified.comparison).find(issue => issue.role === 'editor')?.kind, 'fallback');
  snapshot.windows[0].frame.w = 600;
  assert.equal(currentPlan().plan.actions.find(action => action.type === 'resize_window')?.grid, region.fit.fallbackGrid);
  delete region.fit.fallbackGrid;
  const blocked = currentPlan().plan;
  assert.equal(blocked.executable, false);
  assert.equal(blocked.blockers[0].code, 'window_region_too_small');
  assert.equal(blocked.blockers[0].expected.w, 400);
  assert.equal(validateV2(config).valid, true);
  region.fit.minWidth = -1;
  assert.equal(validateV2(config).valid, false);
});

test('calendar pair selects a declared layout that avoids the neighboring chat window', () => {
  const config = starterConfig();
  for (const [key, name] of [['calendar', 'Calendar'], ['reminders', 'Reminders'], ['chat', 'Messages']]) {
    config.apps[key] = { name, match: { appNames: [name] } };
  }
  config.workspaces.coding.windows = {
    calendar: { app: 'calendar', required: true },
    reminders: { app: 'reminders', required: true },
    chat: { app: 'chat', required: true }
  };
  const fit = { group: 'calendar_pair', minWidth: 570, minHeight: 280 };
  config.workspaces.coding.variants.solo.layout = { type: 'canvas', regions: [
    { role: 'calendar', grid: '100:2:0:0:1:51', fit: { ...fit, fallbackGrid: '2:2:0:0:1:1' } },
    { role: 'reminders', grid: '100:2:1:0:1:51', fit: { ...fit, fallbackGrid: '2:2:1:0:1:1' } },
    { role: 'chat', grid: '2:1:0:1:1:1' }
  ] };
  for (const mode of ['wide', 'tall']) config.workspaces.coding.variants[mode].layout = config.workspaces.coding.variants.solo.layout;
  const snapshot = fixture();
  const window = snapshot.windows[0];
  snapshot.windows = ['Calendar', 'Reminders', 'Messages'].map((app, i) => ({ ...window, id: 21 + i, app }));
  const machine = { displayBindings: { primary: 'DISPLAY-PRIMARY' } };
  const state = buildDesiredState(config, compileV2(config), { kind: 'workspace', id: 'coding', mode: 'solo' }, snapshot);
  const comparison = compareState(snapshot, state, machine);
  const plan = buildExecutionPlan(snapshot, state, comparison);
  assert.equal(plan.executable, true);
  assert.deepEqual(plan.actions.filter(action => ['calendar', 'reminders'].includes(action.role)).map(action => action.grid),
    ['2:2:0:0:1:1', '2:2:1:0:1:1']);
  assert.ok(!comparison.drifts.some(drift => drift.code === 'window_layout_overlap'));
});

test('an arranged individual workspace on another Space produces a focus-only plan', () => {
  const snapshot = fixture();
  snapshot.spaces[0].focused = false;
  const { desired: state } = desired();
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  const plan = buildExecutionPlan(snapshot, state, comparison);
  assert.equal(state.orchestration.focusWorkspace, 'coding');
  assert.equal(comparison.converged, false);
  assert.deepEqual(comparison.drifts.filter(d => d.severity === 'change').map(d => d.code), ['workspace_focus_mismatch']);
  assert.deepEqual(plan.runnerCommands, [['focus', 'coding', 'solo']]);
  snapshot.spaces[0].focused = true;
  const after = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.equal(after.converged, true);
  assert.deepEqual(buildExecutionPlan(snapshot, state, after).actions, []);
});

test('individual workspace focus follows layout and precedes verification', () => {
  const snapshot = fixture({ helperX: 50 });
  snapshot.spaces[0].focused = false;
  const { desired: state } = desired();
  const plan = buildExecutionPlan(snapshot, state, compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } }));
  assert.deepEqual(plan.runnerCommands, [['run', 'coding', 'solo'], ['focus', 'coding', 'solo']]);
  assert.deepEqual(plan.actions.slice(-2).map(a => a.type), ['focus_workspace', 'verify']);
});

test('plan reports live move and resize actions without mutating', () => {
  const snapshot = fixture({ helperSpace: 2, helperX: 50 });
  const { desired: state } = desired();
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  const plan = buildExecutionPlan(snapshot, state, comparison, { createdAt: '2026-10-02T00:00:00.000Z' });
  assert.equal(plan.executable, true);
  assert.ok(plan.actions.some((action) => action.type === 'move_window' && action.windowId === 11));
  assert.ok(plan.actions.some((action) => action.type === 'resize_window' && action.windowId === 10));
  assert.deepEqual(plan.runnerCommands, [['run', 'coding', 'solo'], ['focus', 'coding', 'solo']]);
});

test('missing required windows block execution while optional windows warn', () => {
  const snapshot = fixture();
  snapshot.windows = [];
  snapshot.spaces[0].windows = [];
  snapshot.snapshotId = 'EMPTY';
  const { desired: state } = desired();
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.ok(comparison.drifts.some((item) => item.code === 'required_window_missing' && item.severity === 'blocker'));
  assert.ok(comparison.drifts.some((item) => item.code === 'optional_window_missing' && item.severity === 'warning'));
  assert.equal(buildExecutionPlan(snapshot, state, comparison).executable, false);
});

test('capture produces a validated-shape canvas draft without writing configuration', () => {
  const captured = captureWorkspace(fixture(), { workspaceId: 'captured_coding', name: 'Captured Coding', mode: 'wide' });
  assert.equal(captured.draft.workspaceId, 'captured_coding');
  assert.equal(captured.draft.workspace.variants.wide.layout.type, 'canvas');
  assert.equal(captured.draft.workspace.variants.wide.layout.regions.length, 2);
  assert.deepEqual(Object.keys(captured.draft.apps), ['code', 'chatgpt']);
});

test('desired state keeps mode-specific variants when historical command ids are shared', () => {
  const config = starterConfig();
  config.workspaces.coding.variants.solo.command = 'coding_shared';
  config.workspaces.coding.variants.wide.command = 'coding_shared';
  config.workspaces.coding.variants.solo.spaceLabel = 'coding_solo_exact';
  config.workspaces.coding.variants.wide.spaceLabel = 'coding_wide_exact';
  const runtime = compileV2(config);
  const solo = buildDesiredState(config, runtime, { kind: 'workspace', id: 'coding', mode: 'solo' });
  const wide = buildDesiredState(config, runtime, { kind: 'workspace', id: 'coding', mode: 'wide' });
  assert.equal(solo.workspaces[0].label, 'coding_solo_exact');
  assert.equal(wide.workspaces[0].label, 'coding_wide_exact');
  assert.notDeepEqual(solo.workspaces[0].layout, wide.workspaces[0].layout);
});

test('profile plans carry closed display, workspace, focus, and recovery commands', () => {
  const config = starterConfig();
  config.profiles = { focused: { name: 'Focused', mode: 'solo', workspaces: ['coding'], displayConfig: { profile: 'solo' }, focusBehaviour: { workspace: 'coding' }, settings: { reconcile: false } } };
  const snapshot = fixture({ helperX: 50 });
  const state = buildDesiredState(config, compileV2(config), { kind: 'profile', id: 'focused' });
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  const plan = buildExecutionPlan(snapshot, state, comparison, { createdAt: '2026-10-02T00:00:00.000Z' });
  assert.deepEqual(plan.runnerCommands, [['display', 'solo'], ['run', 'coding', 'solo'], ['finalize', 'solo'], ['focus', 'coding', 'solo']]);
  assert.equal(plan.recovery.automaticAttempts, 0);
  assert.deepEqual(plan.recovery.windowIds, [10, 11]);
});

test('profile orchestration still applies display and final focus when layout is converged', () => {
  const config = starterConfig();
  config.profiles = { focused: { name: 'Focused', mode: 'solo', workspaces: ['coding'], displayConfig: { profile: 'solo' }, focusBehaviour: { workspace: 'coding' }, settings: { reconcile: true } } };
  const snapshot = fixture();
  const state = buildDesiredState(config, compileV2(config), { kind: 'profile', id: 'focused' });
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.equal(comparison.converged, true);
  const plan = buildExecutionPlan(snapshot, state, comparison, { createdAt: '2026-10-02T00:00:00.000Z' });
  assert.deepEqual(plan.actions, [
    { type: 'apply_display_profile', profile: 'solo' },
    { type: 'focus_workspace', workspaceId: 'coding', mode: 'solo' },
    { type: 'verify', target: { kind: 'profile', id: 'focused', mode: 'solo' } }
  ]);
  assert.deepEqual(plan.runnerCommands, [['display', 'solo'], ['focus', 'coding', 'solo']]);
});

test('profile focus mismatch creates a focus-only plan', () => {
  const config = starterConfig();
  config.profiles = { focused: { name: 'Focused', mode: 'solo', workspaces: ['coding'], focusBehaviour: { workspace: 'coding' } } };
  const snapshot = fixture();
  snapshot.spaces[0].focused = false;
  const state = buildDesiredState(config, compileV2(config), { kind: 'profile', id: 'focused' });
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.ok(comparison.drifts.some((item) => item.code === 'workspace_focus_mismatch'));
  const plan = buildExecutionPlan(snapshot, state, comparison, { createdAt: '2026-10-02T00:00:00.000Z' });
  assert.deepEqual(plan.runnerCommands, [['focus', 'coding', 'solo']]);
});

test('AX role selectors reject a mismatched window while bundle ids fall back when unavailable', () => {
  const config = starterConfig();
  config.apps.code.match.bundleIds = ['com.microsoft.VSCode'];
  config.workspaces.coding.windows.editor.selector = { movable: true, role: 'AXDialog' };
  const snapshot = fixture();
  const state = buildDesiredState(config, compileV2(config), { kind: 'workspace', id: 'coding', mode: 'solo' });
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.ok(comparison.drifts.some((item) => item.code === 'required_window_missing'));
  assert.ok(comparison.matches.find((item) => item.role === 'editor').rejected.some((item) => item.reasons.includes('role')));
});

test('aggregate comparison assigns shared apps to the last active workspace', () => {
  const snapshot = normalizeSnapshot({
    capturedAt: '2026-10-02T00:00:00.000Z',
    displays: [{ index: 1, uuid: 'DISPLAY-PRIMARY', frame: { x: 0, y: 0, w: 1200, h: 900 }, spaces: [1, 2] }],
    spaces: [
      { index: 1, uuid: 'SPACE-REVIEW', display: 1, label: 'review_wide', type: 'float' },
      { index: 2, uuid: 'SPACE-CODING', display: 1, label: 'coding_wide', type: 'float' }
    ],
    windows: [
      { id: 10, app: 'Finder', display: 1, space: 1, frame: { x: 0, y: 0, w: 1200, h: 900 }, 'can-move': true },
      { id: 11, app: 'Code', display: 1, space: 2, frame: { x: 600, y: 0, w: 600, h: 900 }, 'can-move': true },
      { id: 12, app: 'ChatGPT', display: 1, space: 2, frame: { x: 0, y: 0, w: 600, h: 900 }, 'can-move': true }
    ]
  });
  const desiredState = {
    desiredStateId: 'SHARED', target: { kind: 'mode', id: 'wide', mode: 'wide' },
    orchestration: { displayProfile: null, focusWorkspace: null, reconcile: true },
    workspaces: [
      { workspaceId: 'review', label: 'review_wide', displayRole: 'primary', runner: 'gtd_review', layout: [{ role: 'finder', grid: '1:1:0:0:1:1' }, { role: 'assistant', grid: '1:1:0:0:1:1' }], windows: [
        { role: 'finder', appKey: 'finder', appNames: ['Finder'], bundleIds: [], required: false, selector: {} },
        { role: 'assistant', appKey: 'chatgpt', appNames: ['ChatGPT'], bundleIds: [], required: false, selector: {} }
      ] },
      { workspaceId: 'coding', label: 'coding_wide', displayRole: 'primary', runner: 'generic_layout', layout: [{ role: 'editor', grid: '1:2:1:0:1:1' }, { role: 'assistant', grid: '1:2:0:0:1:1' }], windows: [
        { role: 'editor', appKey: 'code', appNames: ['Code'], bundleIds: [], required: true, selector: {} },
        { role: 'assistant', appKey: 'chatgpt', appNames: ['ChatGPT'], bundleIds: [], required: false, selector: {} }
      ] }
    ]
  };
  const comparison = compareState(snapshot, desiredState, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.equal(comparison.converged, true);
  assert.equal(comparison.matches.find((item) => item.workspaceId === 'review' && item.role === 'assistant').supersededByWorkspaceId, 'coding');
  assert.equal(comparison.matches.find((item) => item.workspaceId === 'coding' && item.role === 'assistant').selectedWindowId, 12);
  assert.equal(buildExecutionPlan(snapshot, desiredState, comparison).actions.length, 0);
});

test('aggregate reconciliation reapplies downstream owners of shared windows', () => {
  const snapshot = normalizeSnapshot({
    capturedAt: '2026-10-02T00:00:00.000Z',
    displays: [{ index: 1, uuid: 'DISPLAY-PRIMARY', frame: { x: 0, y: 0, w: 1200, h: 900 }, spaces: [1, 2] }],
    spaces: [
      { index: 1, uuid: 'SPACE-CHAT', display: 1, label: 'chat_tall', type: 'float' },
      { index: 2, uuid: 'SPACE-CALENDAR', display: 1, label: 'calendar_tall', type: 'float' }
    ],
    windows: [
      { id: 10, app: 'Calendar', display: 1, space: 2, frame: { x: 0, y: 0, w: 600, h: 900 }, 'can-move': true },
      { id: 11, app: 'Chat', display: 1, space: 1, frame: { x: 0, y: 0, w: 300, h: 450 }, 'can-move': true }
    ]
  });
  const desiredState = {
    desiredStateId: 'SHARED-RECONCILIATION', target: { kind: 'mode', id: 'tall', mode: 'tall' },
    orchestration: { displayProfile: null, focusWorkspace: null, reconcile: true },
    workspaces: [
      { workspaceId: 'chat', runtimeId: 'chat_tall', label: 'chat_tall', displayRole: 'primary', runner: 'generic_layout', layout: [{ role: 'calendar', grid: '1:1:0:0:1:1' }, { role: 'chat', grid: '1:1:0:0:1:1' }], windows: [
        { role: 'calendar', appKey: 'calendar', appNames: ['Calendar'], bundleIds: [], required: false, selector: {} },
        { role: 'chat', appKey: 'chat', appNames: ['Chat'], bundleIds: [], required: false, selector: {} }
      ] },
      { workspaceId: 'calendar', runtimeId: 'calendar_tall', label: 'calendar_tall', displayRole: 'primary', runner: 'generic_layout', layout: [{ role: 'calendar', grid: '1:2:0:0:1:1' }], windows: [
        { role: 'calendar', appKey: 'calendar', appNames: ['Calendar'], bundleIds: [], required: false, selector: {} }
      ] }
    ]
  };
  const comparison = compareState(snapshot, desiredState, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.ok(comparison.drifts.some((item) => item.workspaceId === 'chat' && item.code === 'window_geometry_mismatch'));
  assert.ok(!comparison.drifts.some((item) => item.workspaceId === 'calendar' && item.severity === 'change'));
  const plan = buildExecutionPlan(snapshot, desiredState, comparison);
  assert.deepEqual(plan.runnerCommands, [['run', 'chat', 'tall'], ['run', 'calendar', 'tall'], ['finalize', 'tall']]);
  assert.ok(plan.actions.some((action) => action.type === 'reapply_workspace_dependency' && action.workspaceId === 'calendar'));
});

test('contextual ownership follows the focused workspace and becomes final focus', () => {
  const config = starterConfig();
  config.workspaces.review = structuredClone(config.workspaces.coding);
  config.workspaces.review.name = 'Review';
  config.workspaces.review.spaceLabel = 'review';
  config.workspaces.review.variants.solo.spaceLabel = 'review_solo';
  config.workspaces.review.variants.solo.command = 'review_solo';
  config.modes.solo.displays[0].workspaceOrder = ['review', 'coding'];
  config.modes.solo.contextualApps = [{ app: 'chatgpt', workspaces: ['review', 'coding'], fallbackWorkspace: 'coding', focusOwner: true }];
  const snapshot = fixture();
  snapshot.spaces[0].label = 'review_solo';
  const state = buildDesiredState(config, compileV2(config), { kind: 'mode', id: 'solo', mode: 'solo' }, snapshot);
  assert.equal(state.contextualApps[0].ownerWorkspaceId, 'review');
  assert.equal(state.orchestration.focusWorkspace, 'review');
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.equal(comparison.matches.find((item) => item.workspaceId === 'coding' && item.role === 'assistant').supersededByWorkspaceId, 'review');
});

test('office workspaces without their primary document stay inactive', () => {
  const snapshot = fixture();
  const desiredState = {
    desiredStateId: 'OFFICE-IDLE', target: { kind: 'mode', id: 'wide', mode: 'wide' },
    workspaces: [{
      workspaceId: 'slides', label: 'slides_wide', displayRole: 'primary', runner: 'office_document',
      layout: [{ role: 'primary', grid: '1:2:1:0:1:1' }, { role: 'helper', grid: '1:2:0:0:1:1' }],
      windows: [
        { role: 'primary', appKey: 'powerpoint', appNames: ['Microsoft PowerPoint'], bundleIds: [], required: false, selector: {} },
        { role: 'helper', appKey: 'chatgpt', appNames: ['ChatGPT'], bundleIds: [], required: false, selector: {} }
      ]
    }]
  };
  const comparison = compareState(snapshot, desiredState, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.equal(comparison.converged, true);
  assert.ok(comparison.drifts.some((item) => item.code === 'workspace_inactive' && item.severity === 'warning'));
  assert.ok(!comparison.drifts.some((item) => item.code === 'space_missing'));
});

test('multi-window roles verify every object using the adapter geometry', () => {
  const snapshot = normalizeSnapshot({
    displays: [{ index: 1, uuid: 'DISPLAY-PRIMARY', frame: { x: 0, y: 0, w: 1200, h: 900 }, spaces: [1] }],
    spaces: [{ index: 1, uuid: 'SPACE-SUPPORT', display: 1, label: 'support_wide', type: 'float' }],
    windows: [
      { id: 20, app: 'Dia', display: 1, space: 1, frame: { x: 0, y: 0, w: 600, h: 450 }, 'can-move': true },
      { id: 21, app: 'Dia', display: 1, space: 1, frame: { x: 0, y: 450, w: 600, h: 450 }, 'can-move': true },
      { id: 22, app: 'Dia', display: 1, space: 1, frame: { x: 600, y: 0, w: 600, h: 900 }, 'can-move': true }
    ]
  });
  const desiredState = {
    desiredStateId: 'DIA', target: { kind: 'workspace', id: 'support', mode: 'wide' },
    workspaces: [{ workspaceId: 'support', label: 'support_wide', displayRole: 'primary', runner: 'gtd_support', layout: [{ role: 'dia', grid: '1:2:0:0:1:1' }], windows: [
      { role: 'dia', appKey: 'dia', appNames: ['Dia'], bundleIds: [], required: false, selector: {} }
    ] }]
  };
  const comparison = compareState(snapshot, desiredState, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.equal(comparison.converged, true);
  assert.deepEqual(comparison.matches[0].selectedWindowIds, [20, 21, 22]);
  assert.ok(!comparison.drifts.some((item) => item.code === 'window_match_ambiguous'));
  assert.ok(!comparison.drifts.some((item) => item.code === 'window_geometry_mismatch'));
  const single = structuredClone(snapshot);
  single.windows = [single.windows[0]];
  const singleComparison = compareState(single, desiredState, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.ok(singleComparison.drifts.some((item) => item.code === 'window_geometry_mismatch'));
});

test('independent ownership lets distinct selectors assign one app to different workspaces', () => {
  const snapshot = normalizeSnapshot({
    displays: [{ index: 1, uuid: 'DISPLAY-PRIMARY', frame: { x: 0, y: 0, w: 1200, h: 900 }, spaces: [1, 2] }],
    spaces: [
      { index: 1, uuid: 'SPACE-A', display: 1, label: 'a_wide', type: 'float' },
      { index: 2, uuid: 'SPACE-B', display: 1, label: 'b_wide', type: 'float' }
    ],
    windows: [
      { id: 31, app: 'Browser', title: 'Alpha', display: 1, space: 1, frame: { x: 0, y: 0, w: 1200, h: 900 }, 'can-move': true },
      { id: 32, app: 'Browser', title: 'Beta', display: 1, space: 2, frame: { x: 0, y: 0, w: 1200, h: 900 }, 'can-move': true }
    ]
  });
  const window = (role, title) => ({ role, appKey: 'browser', appNames: ['Browser'], bundleIds: [], required: true, ownership: 'independent', cardinality: 'one', selector: { title_include: title } });
  const desiredState = {
    desiredStateId: 'INDEPENDENT', target: { kind: 'mode', id: 'wide', mode: 'wide' },
    workspaces: [
      { workspaceId: 'a', label: 'a_wide', displayRole: 'primary', layout: [{ role: 'browser_a', grid: '1:1:0:0:1:1' }], windows: [window('browser_a', 'Alpha')] },
      { workspaceId: 'b', label: 'b_wide', displayRole: 'primary', layout: [{ role: 'browser_b', grid: '1:1:0:0:1:1' }], windows: [window('browser_b', 'Beta')] }
    ]
  };
  const comparison = compareState(snapshot, desiredState, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.equal(comparison.converged, true);
  assert.deepEqual(comparison.matches.map((item) => item.selectedWindowId), [31, 32]);
});

test('aggregate comparison reports actual Space order drift', () => {
  const snapshot = normalizeSnapshot({
    displays: [{ index: 1, uuid: 'DISPLAY-PRIMARY', frame: { x: 0, y: 0, w: 1200, h: 900 }, spaces: [1, 2] }],
    spaces: [
      { index: 1, uuid: 'SPACE-B', display: 1, label: 'b_wide', type: 'float' },
      { index: 2, uuid: 'SPACE-A', display: 1, label: 'a_wide', type: 'float' }
    ], windows: []
  });
  const desiredState = {
    desiredStateId: 'ORDER', target: { kind: 'mode', id: 'wide', mode: 'wide' },
    orchestration: { displayProfile: null, focusWorkspace: null, reconcile: true },
    workspaces: [
      { workspaceId: 'a', label: 'a_wide', displayRole: 'primary', runner: 'generic_layout', layout: [], windows: [] },
      { workspaceId: 'b', label: 'b_wide', displayRole: 'primary', runner: 'generic_layout', layout: [], windows: [] }
    ]
  };
  const comparison = compareState(snapshot, desiredState, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.ok(comparison.drifts.some((item) => item.code === 'space_order_mismatch'));
  assert.deepEqual(buildExecutionPlan(snapshot, desiredState, comparison).actions, [
    { type: 'order_spaces', mode: 'wide',spaces:[
      {workspaceId:'a',label:'a_wide',spaceUuid:'SPACE-A',displayUuid:'DISPLAY-PRIMARY'},
      {workspaceId:'b',label:'b_wide',spaceUuid:'SPACE-B',displayUuid:'DISPLAY-PRIMARY'}
    ] },
    { type: 'finalize_mode', mode: 'wide' },
    { type: 'verify', target: { kind: 'mode', id: 'wide', mode: 'wide' } }
  ]);
  assert.deepEqual(buildExecutionPlan(snapshot, desiredState, comparison).runnerCommands, [['finalize', 'wide']]);
});

test('aggregate execution runs only workspaces with change drift', () => {
  const snapshot = fixture({ helperX: 50 });
  const { config, runtime } = desired();
  config.modes.solo.postprocessors = [{ name: 'gtd_ai_expand_hermes_when_alone', afterCommand: 'spacewright_coding_solo' }];
  const state = buildDesiredState(config, runtime, { kind: 'mode', id: 'solo', mode: 'solo' });
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  const plan = buildExecutionPlan(snapshot, state, comparison, { createdAt: '2026-10-02T00:00:00.000Z' });
  assert.deepEqual(plan.runnerCommands, [['run', 'coding', 'solo'], ['postprocess', 'gtd_ai_expand_hermes_when_alone'], ['finalize', 'solo']]);
  assert.ok(!plan.runnerCommands.some((command) => command[1] === 'work_solo'));
});

test('Tall Sandbox leaves the colocated SmartGit companion with its selected main window', () => {
  const config = starterConfig();
  config.apps.smartgit = { name: 'SmartGit', match: { appNames: ['SmartGit'] } };
  config.workspaces.coding.windows.editor = { app: 'smartgit', required: true, selector: { non_empty_title: true } };
  config.workspaces.coding.variants.tall.layout = { type: 'window', role: 'editor' };
  config.modes.tall.displays[0].role = 'primary';
  const frame = { x: 0, y: 0, w: 900, h: 1200 };
  const smartGit = { app: 'SmartGit', pid: 100, title: '', display: 1, space: 2, frame,
    role: 'AXWindow', subrole: 'AXStandardWindow', 'can-move': true, 'can-resize': true };
  const machine = { displayBindings: { primary: 'DISPLAY-PRIMARY' } };
  const snapshot = normalizeSnapshot({
    displays: [{ index: 1, uuid: 'DISPLAY-PRIMARY', frame }],
    spaces: [{ index: 1, uuid: 'CODING', display: 1, label: 'coding_tall' },
      { index: 2, uuid: 'SOURCE', display: 1, label: '' }, { index: 3, uuid: 'OTHER', display: 1, label: '' }],
    windows: [
      { ...smartGit, id: 10, title: 'Repository' }, { ...smartGit, id: 11 },
      { ...smartGit, id: 12, pid: 101 }, { ...smartGit, id: 13, space: 3 }
    ]
  }, machine);
  const state = buildDesiredState(config, compileV2(config), { kind: 'mode', id: 'tall' }, snapshot);
  const plan = buildExecutionPlan(snapshot, state, compareState(snapshot, state, machine));
  assert.deepEqual(plan.selectedWindows.map(window => [window.id, window.workspaceId]),
    [[10, 'coding'], [12, '__sandbox'], [13, '__sandbox']]);
  assert.ok(plan.preconditions.windows.some(window => window.id === 11));
  assert.ok(!plan.actions.some(action => action.type === 'remove_empty_space' && action.spaceUuid === 'SOURCE'));
});

test('empty Sandbox and headless root surfaces become explicit finalization drift', () => {
  const snapshot = normalizeSnapshot({
    displays: [
      { index: 1, uuid: 'DISPLAY-PRIMARY', frame: { x: 0, y: 0, w: 1200, h: 900 }, spaces: [1] },
      { index: 2, uuid: 'DISPLAY-TASK', frame: { x: -1200, y: 0, w: 1200, h: 900 }, spaces: [2, 3, 4] }
    ],
    spaces: [
      { index: 1, uuid: 'SPACE-CODING', display: 1, label: 'coding_solo', type: 'float' },
      { index: 2, uuid: 'SPACE-SANDBOX', display: 2, label: 'sandbox_solo', type: 'bsp' },
      { index: 3, uuid: 'SPACE-HEADLESS', display: 2, label: '', type: 'float' },
      { index: 4, uuid: 'SPACE-OCCUPIED', display: 2, label: 'other', type: 'float' }
    ],
    windows: [
      { id: 10, app: 'Code', title: 'Project', role: 'AXWindow', subrole: 'AXStandardWindow', display: 1, space: 1, frame: { x: 0, y: 0, w: 1200, h: 900 }, 'can-move': true, 'can-resize': true, 'is-visible': true },
      { id: 11, app: 'ChatGPT', title: 'Chat', role: 'AXWindow', subrole: 'AXStandardWindow', display: 1, space: 1, frame: { x: 600, y: 0, w: 600, h: 900 }, 'can-move': true, 'can-resize': true, 'is-visible': true },
      { id: 12, app: 'IINA', title: '', role: '', subrole: '', display: 2, space: 3, frame: { x: -1200, y: 0, w: 540, h: 900 }, frameVerified: false, 'can-move': false, 'can-resize': false, 'is-visible': false, 'has-ax-reference': false },
      { id: 13, app: 'Other', title: 'Visible', role: 'AXWindow', subrole: 'AXStandardWindow', display: 2, space: 4, frame: { x: -600, y: 0, w: 600, h: 900 }, 'can-move': true, 'can-resize': true, 'is-visible': true }
    ]
  }, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  const config = starterConfig();
  config.settings = { ...(config.settings || {}), cleanupEmptySpaces: 'all' };
  const state = buildDesiredState(config, compileV2(config), { kind: 'mode', id: 'solo', mode: 'solo' });
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.deepEqual(comparison.drifts.filter((item) => item.code === 'empty_space_cleanup_required').map((item) => item.spaceIndex), [3, 2]);
  const plan = buildExecutionPlan(snapshot, state, comparison);
  assert.deepEqual(plan.runnerCommands, [['finalize', 'solo']]);
  assert.ok(plan.actions.some((action) => action.type === 'finalize_mode'));
});

test('managed cleanup preserves unrelated unlabeled Spaces and workspace targets never clean globally', () => {
  const snapshot = normalizeSnapshot({
    displays: [{ index: 1, uuid: 'DISPLAY-PRIMARY', frame: { x: 0, y: 0, w: 1200, h: 900 }, spaces: [1, 2, 3] }],
    spaces: [
      { index: 1, uuid: 'SPACE-CODING', display: 1, label: 'coding_solo', type: 'float' },
      { index: 2, uuid: 'SPACE-USER-EMPTY', display: 1, label: '', type: 'float' },
      { index: 3, uuid: 'SPACE-SANDBOX', display: 1, label: 'sandbox_solo', type: 'float' }
    ],
    windows: [
      { id: 10, app: 'Code', display: 1, space: 1, frame: { x: 0, y: 0, w: 1200, h: 900 }, 'can-move': true, 'can-resize': true, 'is-visible': true },
      { id: 11, app: 'ChatGPT', display: 1, space: 1, frame: { x: 600, y: 0, w: 600, h: 900 }, 'can-move': true, 'can-resize': true, 'is-visible': true }
    ]
  }, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  const config = starterConfig();
  const runtime = compileV2(config);
  const modeState = buildDesiredState(config, runtime, { kind: 'mode', id: 'solo', mode: 'solo' });
  const modeComparison = compareState(snapshot, modeState, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.deepEqual(modeComparison.drifts.filter((item) => item.code === 'empty_space_cleanup_required').map((item) => item.spaceIndex), [3]);
  const workspaceState = buildDesiredState(config, runtime, { kind: 'workspace', id: 'coding', mode: 'solo' });
  const workspaceComparison = compareState(snapshot, workspaceState, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.deepEqual(workspaceComparison.drifts.filter((item) => item.code === 'empty_space_cleanup_required'), []);
});

test('comparison recovers a uniquely identifiable unlabeled Space', () => {
  const snapshot = normalizeSnapshot({
    displays: [{ index: 1, uuid: 'DISPLAY-PRIMARY', frame: { x: 0, y: 0, w: 1200, h: 900 }, spaces: [1] }],
    spaces: [{ index: 1, uuid: 'SPACE-UNLABELED', display: 1, label: '', type: 'float' }],
    windows: [{ id: 10, app: 'Code', display: 1, space: 1, frame: { x: 0, y: 0, w: 1200, h: 900 }, 'can-move': true, 'can-resize': true }]
  });
  const { desired: state } = desired();
  const comparison = compareState(snapshot, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.ok(comparison.drifts.some((item) => item.code === 'space_label_missing' && item.spaceUuid === 'SPACE-UNLABELED'));
  assert.ok(!comparison.drifts.some((item) => item.code === 'space_missing'));
  assert.ok(buildExecutionPlan(snapshot, state, comparison).actions.some((action) => action.type === 'recover_space_label' && action.spaceIndex === 1));
});

for (const titles of [['Alpha','Beta'],['A','AB'],['<A "quoted">','B & C']]) test(`F3 capture proves global one-to-one selectors: ${titles}`,()=>{
  const snapshot=fixture();snapshot.windows[1]={...snapshot.windows[0],id:11,title:titles[1],frame:{x:600,y:0,w:600,h:900}};snapshot.windows[0].title=titles[0];
  const capture=captureWorkspace(snapshot,{workspaceId:'captured',mode:'solo'});
  for(const [index,role] of Object.values(capture.draft.workspace.windows).entries()) {
    const result=selectRole(snapshot.windows,{appNames:capture.draft.apps[role.app].match.appNames,selector:role.selector});
    assert.deepEqual(result.selected.map(w=>w.id),[snapshot.windows[index].id]);
    const rebuilt=[...snapshot.windows].reverse().map(w=>({...w,id:w.id+100,pid:w.pid+100}));
    assert.deepEqual(selectRole(rebuilt,{appNames:['Code'],selector:role.selector}).selected.map(w=>w.title),[titles[index]]);
  }
});
for(const scenario of ['same','empty','outside','incomplete'])test(`F3 capture refuses indistinguishable or incomplete windows: ${scenario}`,()=>{
  const snapshot=fixture();snapshot.windows[1]={...snapshot.windows[0],id:11};
  if(scenario==='empty')snapshot.windows.forEach(w=>w.title='');
  if(scenario==='outside')snapshot.windows[1].space=2;
  if(scenario==='incomplete')snapshot.completeness='partial';
  assert.throws(()=>captureWorkspace(snapshot,{workspaceId:'captured',mode:'solo'}),e=>e.code===(scenario==='incomplete'?'capture_incomplete':'capture_ambiguous'));
});

test('F3 AX types distinguish identical and empty titles without title conditions',()=>{
  for(const title of ['Same','']){
    const snapshot=fixture();snapshot.windows[0].title=title;snapshot.windows[1]={...snapshot.windows[0],id:11,subrole:'AXDialog'};
    const capture=captureWorkspace(snapshot,{workspaceId:'captured',mode:'solo'});
    assert.equal(capture.matching.length,2);assert.equal(capture.draft.workspace.windows.window_2.required,false);
    for(const [index,item] of capture.matching.entries()){
      assert.equal(item.selector.title_include,undefined);
      assert.deepEqual(selectRole(snapshot.windows,{appNames:['Code'],selector:item.selector}).selected.map(w=>w.id),[10+index]);
    }
  }
});
test('F3 invisible windows on another Space still participate in global identity checks',()=>{
  const snapshot=fixture();snapshot.windows[1]={...snapshot.windows[0],id:11,space:2,visible:false};
  assert.throws(()=>captureWorkspace(snapshot,{mode:'solo'}),e=>e.code==='capture_ambiguous');
});
for(const state of ['nativeFullscreen','minimized','sticky'])test(`F3 capture refuses unsupported ${state}`,()=>{
  const snapshot=fixture();snapshot.windows[1][state]=true;
  assert.throws(()=>captureWorkspace(snapshot,{mode:'solo'}),e=>e.code==='capture_unsupported');
});


test('adaptive canvas switches the whole group on a narrower usable display', () => {
  const config = starterConfig();
  const machine = { displayBindings: { primary: 'DISPLAY-PRIMARY' } };
  config.workspaces.coding.variants.solo.layout = { type: 'canvas', regions: [
    { role: 'editor', grid: '1:2:0:0:1:1', fit: { group: 'panels', minWidth: 550, fallbackGrid: '2:1:0:0:1:1' } },
    { role: 'assistant', grid: '1:2:1:0:1:1', fit: { group: 'panels', minWidth: 460, fallbackGrid: '2:1:0:1:1:1' } }
  ] };
  const runtime = compileV2(config);
  const planAt = width => {
    const snapshot = fixture({ helperX: 500 });
    snapshot.displays[0].frame.w = width;
    snapshot.windows[0].frame.x = 20;
    snapshot.windows[1].frame.x = 580;
    const state = buildDesiredState(config, runtime, { kind: 'workspace', id: 'coding', mode: 'solo' }, snapshot);
    return buildExecutionPlan(snapshot, state, compareState(snapshot, state, machine));
  };
  const grids = plan => plan.actions.filter(action => action.type === 'resize_window').map(action => action.grid);
  assert.deepEqual(grids(planAt(1200)), ['1:2:0:0:1:1', '1:2:1:0:1:1']);
  const compact = planAt(1000);
  assert.deepEqual(grids(compact), ['2:1:0:0:1:1', '2:1:0:1:1:1']);
  assert.ok(!compact.warnings.some(item => item.code === 'window_layout_overlap'));
  assert.ok(!planAt(500).executable, 'the required member prevents partial movement when neither group fits');
});


test('a bounded replan accepts a unique selected replacement from the same process and Space', () => {
  const old = { id: 10, workspaceId: 'coding', role: 'editor', app: 'Code', pid: 100, processFingerprint: 'code-process', space: 1 };
  const context = window => ({
    plan: { preconditions: { windows: [window] }, selectedWindows: [window],
      workspaces: [{ workspaceId: 'coding', windows: [{ role: 'editor', required: true }] }] },
    snapshot: { windows: [window], spaces: [{ uuid: 'A', index: 1 }, { uuid: 'B', index: 2 }] }
  });
  const replacement = { ...old, id: 20 };
  assert.doesNotThrow(() => assertReplanSelections(context(old), context(replacement)));
  assert.throws(() => assertReplanSelections(context(old), context({ ...replacement, processFingerprint: 'different-process' })), /selection or ownership/);
  assert.throws(() => assertReplanSelections(context(old), context({ ...replacement, space: 2 })), /selection or ownership/);
});

test('configured aspect ratio centers an exact resize inside the assigned grid', () => {
  const config = starterConfig();
  const machine = { displayBindings: { primary: 'DISPLAY-PRIMARY' } };
  config.workspaces.coding.variants.solo.layout = { type: 'canvas', regions: [
    { role: 'editor', grid: '1:1:0:0:1:1', fit: { minWidth: 400, aspectRatio: 1.6 } }
  ] };
  const snapshot = fixture();
  const state = buildDesiredState(config, compileV2(config), { kind: 'workspace', id: 'coding', mode: 'solo' }, snapshot);
  const plan = buildExecutionPlan(snapshot, state, compareState(snapshot, state, machine));
  assert.deepEqual(plan.actions.find(action => action.type === 'resize_window').geometry,
    { move_abs: '0:75', resize_abs: '1200:750' });
});


test('Tall + Sidecar collects Sandbox windows on the external display without resizing', () => {
  const fixtureState = fixture();
  const snapshot = { ...fixtureState, displays: [
    { index: 1, role: 'primary', uuid: 'MAIN', frame: { w: 1620, h: 2025 } },
    { index: 2, role: 'sidecar', uuid: 'IPAD', frame: { w: 1314, h: 985 } }
  ], windows: fixtureState.windows.map(window => ({ ...window, app: 'Finder' })) };
  const desired = { target: { mode: 'tall' }, workspaces: [
    { displayRole: 'primary', windows: [] }, { displayRole: 'sidecar', windows: [] }
  ] };
  const sandbox = sandboxWorkspace(snapshot, desired, {}, new Set(), { displayKinds: { IPAD: 'sidecar' } });
  assert.equal(sandbox.displayRole, 'primary');
  assert.deepEqual(sandbox.windows.map(window => window.windowId), [10, 11]);
  assert.deepEqual(sandbox.layout, []);
  const regular = sandboxWorkspace(snapshot, desired, {}, new Set());
  assert.equal(regular.displayRole, 'sidecar');
  assert.deepEqual(regular.layout.map(region => region.grid), ['1:2:0:0:1:1', '1:2:1:0:1:1']);
});


test('ambiguous workspace candidates are protected from Sandbox collection', () => {
  const config = starterConfig();
  const value = fixture({ helperX: 600 });
  value.windows.push({ ...value.windows[1], id: 12 });
  config.workspaces.coding.variants.solo.layout = { type: 'canvas', regions: [
    { role: 'editor', grid: '1:2:0:0:1:1' }, { role: 'assistant', grid: '1:2:1:0:1:1' }
  ] };
  const state = buildDesiredState(config, compileV2(config), { kind: 'mode', mode: 'solo' }, value);
  const comparison = compareState(value, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } });
  assert.deepEqual(comparison.drifts.find(item => item.code === 'window_match_ambiguous').candidateWindowIds, [11, 12]);
  assert.ok(!state.workspaces.some(workspace => workspace.workspaceId === '__sandbox'));
});

test('group fit accounts for each assigned window once and optional fit never moves an unfittable window', () => {
  const config = starterConfig();
  const value = fixture({ helperSpace: 2 });
  const machine = { displayBindings: { primary: 'DISPLAY-PRIMARY' } };
  config.workspaces.coding.windows.assistant.app = 'code';
  config.workspaces.coding.variants.solo.layout = { type: 'canvas', regions: [
    { role: 'editor', grid: '1:2:0:0:1:1', fit: { group: 'pair', minWidth: 500, fallbackGrid: '2:1:0:0:1:1' } },
    { role: 'assistant', grid: '1:2:1:0:1:1', fit: { group: 'pair', minWidth: 1300, fallbackGrid: '2:1:0:1:1:1' } }
  ] };
  const plan = () => {
    const state = buildDesiredState(config, compileV2(config), { kind: 'workspace', id: 'coding', mode: 'solo' }, value);
    return buildExecutionPlan(value, state, compareState(value, state, machine));
  };
  assert.equal(plan().executable, true);
  assert.ok(plan().actions.some(action => action.role === 'editor' && action.grid === '1:2:0:0:1:1'));
  config.workspaces.coding.windows.assistant.app = 'chatgpt';
  config.workspaces.coding.variants.solo.layout.regions[1].fit = { minWidth: 1300 };
  const optional = plan();
  assert.equal(optional.executable, true);
  assert.ok(optional.warnings.some(drift => drift.code === 'window_region_too_small'));
  assert.ok(!optional.actions.some(action => action.windowId === 11));
  assert.ok(!optional.selectedWindows.some(window => window.id === 11));
});

test('only the specified canvas role pairs allow overlapping', () => {
  const config = starterConfig(), value = fixture();
  const roles = ['editor', 'assistant'];
  const regions = roles.map(role => ({ role, grid: '1:1:0:0:1:1' }));
  config.workspaces.coding.variants.solo.layout = { type: 'canvas', regions };
  const overlaps = () => {
    const state = buildDesiredState(config, compileV2(config), { kind: 'workspace', id: 'coding', mode: 'solo' }, value);
    return compareState(value, state, { displayBindings: { primary: 'DISPLAY-PRIMARY' } }).drifts.filter(item => item.code === 'window_layout_overlap');
  };
  assert.equal(overlaps().length, 1);
  regions[0].overlapWith = ['assistant'];
  assert.equal(overlaps().length, 0);
  regions[0].overlapWith = ['unknown'];
  assert.equal(validateV2(config).valid, false);
});


test('a preferred title selects the meeting over the launcher without breaking ties', () => {
  const [launcher, meeting] = fixture().windows.map((window, i) => ({
    ...window, app: 'Zoom', space: i + 1, title: i === 0 ? 'Zoom Workplace' : 'Zoom Meeting'
  }));
  const role = { appNames: ['Zoom'], selector: { prefer_title: 'Zoom Meeting' } };
  assert.deepEqual(selectRole([launcher, meeting], role, { targetSpace: 1 }).selected.map(w => w.id), [meeting.id]);
  assert.equal(selectRole([launcher, meeting, { ...meeting, id: 77 }], role, { targetSpace: 1 }).ambiguous, true);
  assert.deepEqual(selectRole([launcher], role).selected.map(w => w.id), [launcher.id]);
});

test('an expansion uses the larger grid only when the extra region is free', () => {
  const config = starterConfig();
  const { coding } = config.workspaces;
  coding.variants.solo.layout = { type: 'canvas', regions: [
    { role: 'editor', grid: '2:2:0:1:1:1', expandWhenAbsent: { roles: ['assistant'], grid: '2:1:0:1:1:1' } },
    { role: 'assistant', grid: '2:2:1:1:1:1' }
  ] };
  assert.equal(validateV2(config).valid, true);
  const initial = fixture();
  const layoutGrid = snapshot => {
    const desired = buildDesiredState(config, compileV2(config), { kind:'workspace', id:'coding', mode:'solo' }, snapshot);
    const comparison = compareState(snapshot, desired, { displayBindings: { primary:'DISPLAY-PRIMARY' } });
    return comparison.drifts.find(item => item.code === 'window_geometry_mismatch' && item.role === 'editor')?.grid;
  };
  assert.equal(layoutGrid(initial), '2:2:0:1:1:1');
  const snapshot = { ...initial, windows: [initial.windows[0]] };
  assert.equal(layoutGrid(snapshot), '2:1:0:1:1:1');
  snapshot.windows.push({ ...initial.windows[1], app: 'Unmanaged', frame: { x:650, y:500, w:400, h:300 } });
  assert.equal(layoutGrid(snapshot), '2:2:0:1:1:1');
});
