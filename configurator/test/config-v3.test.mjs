import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  compileV3,
  compileSkhdV3,
  describeDisplays,
  hardwareFamilyFromModel,
  matchingSetups,
  migrateV2ToV3,
  projectSetupToV2,
  resolveV3,
  resolveModeTransition,
  setupBindingStatus,
  starterV3,
  topologyKey,
  validateV3
} from '../lib/config-v3.mjs';
import { compileV2, starterConfig } from '../lib/config-v2.mjs';
import { buildDesiredState, compareState, normalizeSnapshot } from '../lib/state-engine.mjs';
import { detectMacHardware } from '../lib/hardware-detection.mjs';

const snapshot = (displays) => ({ unavailable: false, displays });
const machine = (hardwareProfile, bindings, extra = {}) => ({
  version: 2,
  hardwareProfile,
  hardwareProfileConfirmed: true,
  displayBindings: bindings,
  displayKinds: {},
  topologySelections: {},
  ...extra
});

test('resolution selects the first matching override for the bound display without changing workspace identity', () => {
  const config = starterV3();
  const setup = config.hardwareProfiles.mac_mini.setups.wide_tall;
  setup.lanes[0].workspaceOrder = [];
  setup.lanes[1].workspaceOrder = ['coding'];
  config.workspaces.coding.configurations.compact = {
    ...structuredClone(config.workspaces.coding.configurations.wide),
    command: 'compact_coding',
    spaceLabel: 'compact_coding'
  };
  setup.workspaceSizeOverrides = { coding: [{ configuration: 'compact', maxWidth: 1300, maxHeight: 1800 }] };
  const local = machine('mac_mini', { wide: 'W', tall: 'T' }, { topologySelections: { 'external:tall+external:wide': 'wide_tall' } });
  const displays = [
    { index: 1, uuid: 'W', frame: { x: 0, y: 0, w: 2304, h: 1296 } },
    { index: 2, uuid: 'T', frame: { x: -1300, y: 0, w: 1300, h: 1800 } }
  ];
  const resolve = () => resolveV3(config, { machine: local, snapshot: snapshot(displays) });
  const compact = resolve();
  assert.equal(compact.setupId, 'wide_tall');
  assert.equal(compact.workspaceConfigurations.coding, 'compact');
  assert.equal(compileV3(config, compact).workspace_configurations.coding, 'compact');
  for (const frame of [{ w: 1301, h: 1800 }, { w: 1300, h: 1801 }]) {
    Object.assign(displays[1].frame, frame);
    const larger = resolve();
    assert.equal(larger.workspaceConfigurations.coding, 'wide');
    assert.equal(larger.topologyKey, compact.topologyKey);
    const identity = result => {
      const { command, spaceLabel } = result.v2.workspaces.coding.variants.wide;
      return { command, spaceLabel };
    };
    assert.deepEqual(identity(larger), identity(compact));
  }
  setup.workspaceSizeOverrides.coding.push({ configuration: 'compact', maxWidth: 1200, maxHeight: 1700 });
  assert.ok(validateV3(config).errors.some(error => error.includes('hidden by an earlier size override')));
  setup.workspaceSizeOverrides.coding = [{ configuration: 'unknown', maxWidth: 1300 }];
  assert.ok(validateV3(config).errors.some(error => error.includes('unknown configuration')));
});

test('v3 schema is valid JSON and starter validates', async () => {
  const schema = JSON.parse(await readFile(new URL('../../schemas/spacewright-v3.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.properties.version.const, 3);
  const result = validateV3(starterV3());
  assert.equal(result.valid, true, result.errors.join('\n'));
  const malformed = starterV3();
  malformed.hardwareProfiles.mac_mini.setups.single_tall.match.displays = {};
  assert.match(validateV3(malformed).errors.join('\n'), /must be array/);
});

test('hardware family uses model identity rather than display presence', () => {
  assert.equal(hardwareFamilyFromModel('MacBookPro18,3'), 'macbook');
  assert.equal(hardwareFamilyFromModel('Macmini9,1'), 'mac_mini');
  assert.equal(hardwareFamilyFromModel('Mac14,8'), 'other');
  assert.equal(hardwareFamilyFromModel('Mac16,10', 'Mac mini'), 'mac_mini');
});

test('generic Apple model identifiers use the system product name', async () => {
  const hardware = await detectMacHardware({ modelIdentifier: 'Mac16,10', productName: 'Mac mini', allowSystemProfiler: false });
  assert.equal(hardware.family, 'mac_mini');
  assert.equal(hardware.productName, 'Mac mini');
});

test('Mac mini single tall resolves only after confirmation', () => {
  const config = starterV3();
  const displays = snapshot([{ index: 1, uuid: 'TALL', frame: { w: 1200, h: 1920 }, builtIn: false }]);
  const local = machine('mac_mini', { tall: 'TALL' });
  assert.deepEqual(matchingSetups(config, 'mac_mini', displays, local), ['single_tall']);
  assert.throws(() => resolveV3(config, { machine: local, snapshot: displays }), /requires confirmation/);
  local.topologySelections['external:tall'] = 'single_tall';
  const resolved = resolveV3(config, { machine: local, snapshot: displays });
  assert.equal(resolved.setupId, 'single_tall');
  assert.equal(resolved.v2.workspaces.coding.variants.tall.command, 'spacewright_coding_tall');
  const runtime = compileV3(config, resolved);
  assert.equal(runtime.source_version, 3);
  assert.equal(runtime.active_hardware_profile, 'mac_mini');
  assert.equal(runtime.active_setup, 'single_tall');
});

test('a confirmed setup resolves a new external display without changing its saved binding', () => {
  const config = starterV3();
  const displays = snapshot([{ index: 1, uuid: 'NEW-TALL', frame: { w: 1200, h: 1920 }, builtIn: false }]);
  const local = machine('mac_mini', { tall: 'OLD-TALL' }, {
    topologySelections: { 'external:tall': 'single_tall' }
  });
  assert.deepEqual(setupBindingStatus(config, 'mac_mini', 'single_tall', displays, local), {
    ready: false,
    missingRoles: ['tall']
  });
  const resolved = resolveV3(config, { machine: local, snapshot: displays });
  assert.deepEqual(resolved.displayBindings, { tall: 'NEW-TALL' });
  assert.equal(resolved.bindingStatus.ready, true);
  assert.deepEqual(local.displayBindings, { tall: 'OLD-TALL' });
  assert.throws(() => resolveModeTransition(config, { machine: local, snapshot: displays, mode: 'tall' }), /missing required physical bindings/);
});

test('replacement matching preserves a connected preference when two screens share an orientation', () => {
  const config = starterV3();
  config.hardwareProfiles.mac_mini.setups.wide_tall.match.allowAdditionalDisplays = true;
  const topology = 'external:tall+external:wide+external:wide';
  const displays = snapshot([
    { index: 3, uuid: 'PREFERRED-WIDE', frame: { w: 1920, h: 1080 } },
    { index: 1, uuid: 'OTHER-WIDE', frame: { w: 2560, h: 1440 } },
    { index: 2, uuid: 'NEW-TALL', frame: { w: 1080, h: 1920 } }
  ]);
  const local = machine('mac_mini', {}, {
    topologySelections: { [topology]: 'wide_tall' },
    topologyBindings: { [topology]: { wide: 'PREFERRED-WIDE', tall: 'OLD-TALL' } }
  });
  assert.deepEqual(resolveV3(config, { machine: local, snapshot: displays }).displayBindings, {
    wide: 'PREFERRED-WIDE', tall: 'NEW-TALL'
  });
  local.topologyBindings[topology].wide = 'OLD-WIDE';
  assert.throws(() => resolveV3(config, { machine: local, snapshot: displays }), /renewed role binding/);
});

test('Mac mini wide plus tall and external plus Sidecar are distinct topologies', () => {
  const config = starterV3();
  const wideTall = snapshot([
    { index: 1, uuid: 'WIDE', frame: { w: 1920, h: 1080 }, builtIn: false },
    { index: 2, uuid: 'TALL', frame: { w: 1080, h: 1920 }, builtIn: false }
  ]);
  const local = machine('mac_mini', { wide: 'WIDE', tall: 'TALL' });
  assert.equal(topologyKey(describeDisplays(wideTall, local)), 'external:tall+external:wide');
  assert.deepEqual(matchingSetups(config, 'mac_mini', wideTall, local), ['wide_tall']);

  const sidecar = snapshot([
    { index: 1, uuid: 'WIDE', frame: { w: 1920, h: 1080 }, builtIn: false },
    { index: 2, uuid: 'IPAD', frame: { w: 1024, h: 1366 }, builtIn: false }
  ]);
  const withSidecar = machine('mac_mini', { wide: 'WIDE', sidecar: 'IPAD' }, { displayKinds: { IPAD: 'sidecar' } });
  assert.deepEqual(matchingSetups(config, 'mac_mini', sidecar, withSidecar), ['wide_sidecar']);
});

test('MacBook profiles distinguish built-in plus Sidecar topologies', () => {
  const config = starterV3();
  const displays = snapshot([
    { index: 1, uuid: 'BUILTIN', frame: { w: 1728, h: 1117 }, builtIn: true },
    { index: 2, uuid: 'IPAD', frame: { w: 1024, h: 1366 }, builtIn: false }
  ]);
  const local = machine('macbook', { built_in: 'BUILTIN', sidecar: 'IPAD' }, { displayKinds: { IPAD: 'sidecar' } });
  assert.deepEqual(matchingSetups(config, 'macbook', displays, local), ['built_in_sidecar']);
});

test('ambiguous and unavailable observations fail closed', () => {
  const config = starterV3();
  const local = machine('mac_mini', { wide: 'WIDE' });
  assert.throws(() => resolveV3(config, { machine: local, snapshot: { unavailable: true, message: 'query failed', displays: [] } }), /query failed/);
  config.hardwareProfiles.mac_mini.setups.copy = structuredClone(config.hardwareProfiles.mac_mini.setups.single_wide);
  const displays = snapshot([{ index: 1, uuid: 'WIDE', frame: { w: 1920, h: 1080 }, builtIn: false }]);
  assert.throws(() => resolveV3(config, { machine: local, snapshot: displays, requireConfirmation: false }), /ambiguous/);
});

test('v2 migration preserves variants as named configurations', () => {
  const source = starterConfig();
  const migrated = migrateV2ToV3(source);
  assert.equal(migrated.version, 3);
  assert.deepEqual(Object.keys(migrated.workspaces.coding.configurations).sort(), ['mac_mini_single_tall', 'solo', 'tall', 'wide']);
  assert.equal(migrated.hardwareProfiles.macbook.setups.wide.workspaceConfigurations.coding, 'wide');
  assert.ok(migrated.hardwareProfiles.macbook.setups.built_in_wide_sidecar);
  assert.equal(validateV3(migrated).valid, true, validateV3(migrated).errors.join('\n'));
});

test('v2 migration places every workspace in every hardware setup', () => {
  const source = starterConfig();
  source.modes.tall.displays[0].workspaceOrder = [];
  const migrated = migrateV2ToV3(source);
  const expected = Object.keys(source.workspaces).sort();
  for (const profile of Object.values(migrated.hardwareProfiles)) {
    for (const setup of Object.values(profile.setups)) {
      const placed = setup.lanes.flatMap((lane) => lane.workspaceOrder);
      assert.deepEqual([...placed].sort(), expected);
      assert.equal(new Set(placed).size, expected.length);
      assert.deepEqual(Object.keys(setup.workspaceConfigurations).sort(), expected);
    }
  }
  assert.equal(migrated.hardwareProfiles.mac_mini.setups.single_tall.workspaceConfigurations.coding, 'mac_mini_single_tall');
  assert.equal(migrated.workspaces.coding.configurations.mac_mini_single_tall.runtime.displayRole, 'task');
  assert.equal(validateV3(migrated).valid, true, validateV3(migrated).errors.join('\n'));
});

test('setup projection selects workspace configuration explicitly', () => {
  const config = starterV3();
  const projected = projectSetupToV2(config, 'mac_mini', 'single_wide');
  assert.ok(projected.workspaces.coding.variants.wide);
  assert.equal(projected.workspaces.coding.variants.wide.spaceLabel, 'coding_wide');
  assert.deepEqual(projected.modes.wide.displays[0].workspaceOrder, ['coding']);
});

test('setup projection merges shared selectors into explicit runtime windows', () => {
  const config = starterV3();
  const configurationId = config.hardwareProfiles.mac_mini.setups.single_wide.workspaceConfigurations.coding;
  config.workspaces.coding.windows.editor.selector = { movable: true, title_exclude: 'Write:' };
  config.workspaces.coding.configurations[configurationId].runtime = {
    windows: [{ role: 'editor', app_key: 'code', required: true, selector: { visible: true } }]
  };
  const projected = projectSetupToV2(config, 'mac_mini', 'single_wide');
  const editor = projected.workspaces.coding.variants.wide.runtime.windows.find(({ role }) => role === 'editor');
  assert.deepEqual(editor.selector, { movable: true, title_exclude: 'Write:', visible: true });
});

test('v3 shortcuts keep workspace selection hardware-aware', () => {
  const config = starterV3();
  config.shortcuts.push({ id: 'coding', keys: { modifiers: ['alt'], key: '1' }, action: { type: 'activateWorkspace', workspace: 'coding' } });
  const displays = snapshot([{ index: 1, uuid: 'TALL', frame: { w: 1200, h: 1920 }, builtIn: false }]);
  const local = machine('mac_mini', { tall: 'TALL' }, { topologySelections: { 'external:tall': 'single_tall' } });
  const fragment = compileSkhdV3(config, { machine: local, snapshot: displays });
  assert.match(fragment, /spacewright workspace coding'/);
  assert.doesNotMatch(fragment, /workspace coding tall/);
});

for (const scenario of ['built_in','sidecar','wide','tall','wide_sidecar','tall_sidecar','omit-kind','additional','missing','wrong-binding','duplicate','disconnected','ambiguous','ambiguous-topology','bad-key','extra-kind']) test(`R1 transition confirmed topology: ${scenario}`, () => {
  const config = starterV3();
  let setupId = 'built_in', mode = 'solo';
  const displays = [{index:1,uuid:'INTERNAL',builtIn:true,frame:{w:1200,h:900}}];
  const bindings = {built_in:'INTERNAL'};
  if (['wide','tall','wide_sidecar','tall_sidecar'].includes(scenario)) {
    mode = scenario.startsWith('wide') ? 'wide' : 'tall'; setupId += `_${mode}`;
    displays.push({index:2,uuid:'EXTERNAL',frame:{w:mode === 'wide' ? 900 : 1600,h:mode === 'wide' ? 1600 : 900}});
    bindings[mode] = 'EXTERNAL';
  }
  if (scenario.includes('sidecar')) {
    setupId += '_sidecar'; displays.push({index:3,uuid:'SIDECAR',frame:{w:1000,h:800}}); bindings.sidecar='SIDECAR';
  }
  const setup = config.hardwareProfiles.macbook.setups[setupId];
  if (scenario === 'omit-kind') delete setup.match.displays[0].kind;
  if (scenario === 'additional' || scenario === 'extra-kind') {
    setup.match.allowAdditionalDisplays=true;displays.push({index:2,uuid:'EXTRA',frame:{w:1000,h:800}});
  }
  const target = describeDisplays({displays},{displayBindings:bindings,displayKinds:{SIDECAR:'sidecar'}}).map(d => ({...d,orientation:d.uuid === 'EXTERNAL' ? mode : d.orientation}));
  const key = topologyKey(target);
  const local = {hardwareProfile:'macbook',hardwareProfileConfirmed:true,displayBindings:bindings,displayKinds:{SIDECAR:'sidecar'},topologySelections:{[key]:setupId}};
  if (scenario === 'missing') local.topologySelections={};
  if (scenario === 'wrong-binding') local.displayBindings.built_in='MISSING';
  if (scenario === 'duplicate') {setup.match.displays.push({role:'sidecar'});setup.lanes.push({role:'sidecar',workspaceOrder:[]});local.displayBindings.sidecar='INTERNAL';}
  if (scenario === 'disconnected') displays.length=0;
  if (scenario === 'ambiguous') {config.hardwareProfiles.macbook.setups.other=structuredClone(setup);local.topologySelections['built_in:tall']='other';}
  if (scenario === 'ambiguous-topology') local.topologySelections['built_in:tall']=setupId;
  if (scenario === 'bad-key') local.topologySelections={'built_in:undefined':setupId};
  if (scenario === 'extra-kind') local.topologySelections={'built_in:wide+sidecar:wide':setupId};
  const resolve = () => resolveModeTransition(config,{machine:local,snapshot:{displays},mode});
  if (['missing','wrong-binding','duplicate','disconnected','ambiguous','ambiguous-topology','bad-key','extra-kind'].includes(scenario)) assert.throws(resolve,/ambiguous|binding/);
  else {assert.equal(resolve().setupId,setupId);assert.equal(resolve().topologyKey,key);}
});

for (const mode of ['wide','tall']) test(`R1 physical role aliases resolve both before and after ${mode} transition`, () => {
  const config=starterV3();
  config.hardwareProfiles.mac_mini.setups={single_wide:config.hardwareProfiles.mac_mini.setups.single_wide,single_tall:config.hardwareProfiles.mac_mini.setups.single_tall};
  const local={hardwareProfile:'mac_mini',hardwareProfileConfirmed:true,displayBindings:{wide:'EXTERNAL',tall:'EXTERNAL'},topologySelections:{'external:wide':'single_wide','external:tall':'single_tall'}};
  const snapshot={displays:[{index:1,uuid:'EXTERNAL',frame:{w:mode==='wide'?900:1600,h:mode==='wide'?1600:900}}]};
  assert.equal(resolveModeTransition(config,{machine:local,snapshot,mode}).setupId,`single_${mode}`);
  snapshot.displays[0].frame={w:mode==='wide'?1600:900,h:mode==='wide'?900:1600};
  assert.equal(resolveV3(config,{machine:local,snapshot}).setupId,`single_${mode}`);
});

test('explicit rotation uses the destination topology bindings for the same physical display', () => {
  const config = starterV3();
  const snapshot = { displays: [{ index: 1, uuid: 'EXTERNAL', frame: { w: 1600, h: 900 } }] };
  const local = machine('mac_mini', { tall: 'OTHER-DISPLAY' }, {
    topologySelections: { 'external:wide': 'single_wide', 'external:tall': 'single_tall' },
    topologyBindings: { 'external:wide': { wide: 'EXTERNAL' }, 'external:tall': { tall: 'EXTERNAL' } }
  });
  assert.deepEqual(resolveV3(config, { machine: local, snapshot }).displayBindings, { wide: 'EXTERNAL' });
  const target = resolveModeTransition(config, { machine: local, snapshot, mode: 'tall' });
  assert.equal(target.setupId, 'single_tall');
  assert.deepEqual(target.displayBindings, { tall: 'EXTERNAL' });
});

test('setup readiness checks lane roles even when match requirements have no role', () => {
  const config=starterV3();
  config.hardwareProfiles.mac_mini.setups.single_wide.match.displays[0]={kind:'external',orientation:'wide'};
  const snapshot={displays:[{uuid:'W',index:1,frame:{w:1920,h:1080}}]};
  assert.deepEqual(setupBindingStatus(config,'mac_mini','single_wide',snapshot,{}),{ready:false,missingRoles:['wide']});
  assert.equal(setupBindingStatus(config,'mac_mini','single_wide',snapshot,{displayBindings:{wide:'W'}}).ready,true);
});

test('v3 lanes override migrated runtime display roles for compiled execution and ordering', () => {
  const config=starterV3();
  config.displayRoles.primary={name:'Legacy primary',portableMatch:{}};
  config.workspaces.coding.configurations.wide.runtime={runner:'generic_layout',displayRole:'primary',windows:[{role:'editor',app_key:'code',required:true}]};
  const context={machine:machine('mac_mini',{wide:'WIDE'},{topologySelections:{'external:wide':'single_wide'}}),snapshot:snapshot([{uuid:'WIDE',index:1,frame:{w:2304,h:1296}}])};
  const runtime=compileV3(config,context);
  const workspace=Object.values(runtime.workspaces).find(w=>w.ui?.workspace_id==='coding' && w.ui.mode==='wide');
  assert.equal(workspace.display_role,'wide__wide');
  assert.equal(runtime.display_roles[workspace.display_role].base_role,'wide');
  assert.equal(config.workspaces.coding.configurations.wide.runtime.displayRole,'primary');
});


test('the same confirmed Sidecar can rotate and retain its own lane', () => {
  const config = starterV3();
  const wide = { index: 1, uuid: 'WIDE', frame: { w: 1920, h: 1080 } };
  const sidecar = { index: 2, uuid: 'IPAD', frame: { w: 768, h: 1024 } };
  const local = machine('mac_mini', {}, {
    displayKinds: { IPAD: 'sidecar', OTHER: 'sidecar' },
    topologySelections: { 'external:wide+sidecar:wide': 'wide_sidecar' },
    topologyBindings: { 'external:wide+sidecar:wide': { wide: 'WIDE', sidecar: 'IPAD' } }
  });
  const resolved = resolveV3(config, { machine: local, snapshot: snapshot([wide, sidecar]) });
  assert.equal(resolved.setupId, 'wide_sidecar');
  assert.equal(resolved.topologyKey, 'external:wide+sidecar:tall');
  assert.equal(resolved.displayBindings.sidecar, 'IPAD');
  assert.throws(() => resolveV3(config, { machine: local, snapshot: snapshot([wide, { ...sidecar, uuid: 'OTHER' }]) }), /confirmation/);
});

test('v3 canvas checks app minimums against usable grid bounds before a resize', () => {
  const config = starterV3();
  const variant = config.workspaces.coding.configurations.laptop;
  config.apps.code.minimumWindowSize = { minWidth: 680, minHeight: 503 };
  variant.layout = { type: 'canvas', regions: [{ role: 'editor', grid: '1:2:0:0:1:1' }] };
  const local = { displayBindings: { primary: 'D' } };
  const snapshot = normalizeSnapshot({
    displays: [{ index: 1, uuid: 'D', frame: { x: -1278, y: 0, w: 1278, h: 1704 },
      gridGeometry: { frame: { x: -1278, y: 31, w: 1278, h: 1673 },
        padding: { left: 4, right: 4, top: 4, bottom: 4 }, gap: 4 } }],
    spaces: [{ index: 1, uuid: 'S', display: 1, label: variant.spaceLabel, type: 'float' }],
    windows: [{ id: 10, app: 'Code', display: 1, space: 1, 'can-move': true, 'can-resize': true,
      frame: { x: -1274, y: 35, w: 680, h: 814 } }]
  }, local);
  const inspect = () => {
    const v2 = projectSetupToV2(config, 'macbook', 'built_in');
    const desired = buildDesiredState(v2, compileV2(v2), { kind: 'workspace', id: 'coding', mode: 'solo' });
    local.displayBindings = { [desired.workspaces[0].displayRole]: 'D' };
    return compareState(snapshot, desired, local);
  };
  const problem = inspect().drifts.find(item => item.code === 'window_region_too_small');
  assert.equal(problem.severity, 'blocker');
  assert.equal(problem.expected.w, 633);
  assert.equal(variant.layout.regions[0].fit, undefined);
  config.workspaces.coding.windows.editor.required = false;
  const optional = inspect();
  assert.equal(optional.drifts.find(item => item.code === 'window_region_too_small').severity, 'warning');
  assert.deepEqual(optional.matches.find(item => item.role === 'editor').retainedWindowIds, [10]);
  assert.ok(!optional.drifts.some(item => item.code === 'window_geometry_mismatch'));
});

test('v3 expands shared app minimums and reports only enabled unplaced roles by configuration', () => {
  const config = starterV3();
  const workspace = config.workspaces.coding;
  config.apps.code.minimumWindowSize = { minWidth: 600, minHeight: 400 };
  workspace.windows.disabled = { app: 'code', required: false };
  workspace.windows.native = { app: 'code', required: false };
  const layout = { type: 'canvas', regions: [
    { role: 'editor', grid: '1:1:0:0:1:1', fit: { minimumFrom: 'code', minWidth: 640 } }
  ] };
  workspace.configurations.laptop.layout = layout;
  workspace.configurations.laptop.runtime = { windows: [
    { role: 'editor', app_key: 'code', required: true },
    { role: 'native', app_key: 'code', required: false }
  ] };
  const warnings = validateV3(config).warnings.filter(message => message.includes('configurations.laptop'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /native/);
  assert.match(warnings[0], /macbook.built_in, macbook.built_in_sidecar, other.default/);
  workspace.configurations.laptop.nativeWindowRoles = ['native'];
  const v2 = projectSetupToV2(config, 'macbook', 'built_in');
  assert.deepEqual(v2.workspaces.coding.variants.solo.layout.regions[0].fit, { minWidth: 640, minHeight: 400 });
  assert.equal(v2.apps.code.minimumWindowSize, undefined);
  assert.ok(!validateV3(config).warnings.some(message => message.includes('configurations.laptop')));
  layout.regions[0].fit.minimumFrom = 'missing';
  assert.ok(validateV3(config).errors.some(message => message.includes('app without minimumWindowSize')));
});

test('settled display profiles project the same declared size variant as Auto and reject policy changes', async () => {
  const { preparedDisplayContext, resolvePlanContext } = await import('../lib/live-plan.mjs');
  const config = starterV3();
  const setup = config.hardwareProfiles.mac_mini.setups.wide_tall;
  setup.lanes[0].workspaceOrder = [];
  setup.lanes[1].workspaceOrder = ['coding'];
  config.workspaces.coding.configurations.compact = { layout: { type: 'canvas',
    regions: [{ role: 'editor', grid: '2:1:0:0:1:1', fit: { minWidth: 400, growWithin: '1:1:0:0:1:1' } }] } };
  setup.workspaceSizeOverrides = { coding: [{ configuration: 'compact', maxWidth: 1200 }] };
  const savedMachine = machine('mac_mini', { wide: 'W', tall: 'T' }, {
    topologySelections: { 'external:tall+external:wide': 'wide_tall' } });
  const screen = snapshot([{ index: 1, uuid: 'W', frame: { x: 0, y: 0, w: 1920, h: 1080 } },
    { index: 2, uuid: 'T', frame: { x: -1080, y: 0, w: 1080, h: 1440 } }]);
  const initial = { portableConfig: config, savedMachine, ...resolvePlanContext(config, {
    machine: savedMachine, snapshot: screen, displayTransition: true, target: { kind: 'mode', id: 'wide', mode: 'wide' }
  }) };
  const auto = resolvePlanContext(config, { machine: savedMachine, snapshot: screen, target: { kind: 'mode', id: 'auto' } });
  const prepared = preparedDisplayContext(initial, screen, {});
  assert.notDeepEqual(prepared.runtime, initial.runtime);
  assert.deepEqual(prepared.config, auto.config);
  assert.deepEqual(prepared.runtime, auto.runtime);
  config.workspaces.coding.configurations.compact.activation = {type: 'windowPresent', role: 'editor'};
  assert.throws(() => preparedDisplayContext(initial, screen, {}), /scope changed/);
});

test('all-workspace shortcut fragments keep a single binding across confirmed setups', () => {
  const config = starterV3();
  config.workspaces.agenda = structuredClone(config.workspaces.coding);
  config.workspaces.agenda.spaceLabel = 'agenda';
  config.shortcuts = [{ id: 'agenda', keys: { modifiers: ['alt'], key: 'd' },
    action: { type: 'activateWorkspace', workspace: 'agenda' } }];
  const resolution = { v2: projectSetupToV2(config, 'mac_mini', 'wide_tall') };
  assert.doesNotMatch(compileSkhdV3(config, resolution), /workspace agenda/);
  config.settings = { ...config.settings, allWorkspaceShortcuts: true };
  assert.match(compileSkhdV3(config, resolution), /workspace agenda/);
});

test('display preparation reuses only the same confirmed Sidecar after rotation', async () => {
  const { preparedDisplayContext, resolvePlanContext } = await import('../lib/live-plan.mjs');
  const config = starterV3();
  const savedMachine = machine('mac_mini', { wide: 'W', sidecar: 'S' }, {
    topologySelections: { 'external:wide+sidecar:wide': 'wide_sidecar' },
    displayKinds: { S: 'sidecar', X: 'sidecar' }
  });
  const screen = snapshot([{ index: 1, uuid: 'W', frame: { x: 0, y: 0, w: 1920, h: 1080 } },
    { index: 2, uuid: 'S', frame: { x: -1194, y: 0, w: 1194, h: 834 } }]);
  const initial = { portableConfig: config, savedMachine, ...resolvePlanContext(config, {
    machine: savedMachine, snapshot: screen, displayTransition: true, target: { kind: 'mode', id: 'wide', mode: 'wide' }
  }) };
  screen.displays[1].frame = { x: -834, y: 0, w: 834, h: 1194 };
  assert.equal(preparedDisplayContext(initial, screen, {}).resolution.topologyKey, 'external:wide+sidecar:tall');
  screen.displays[1].uuid = 'X';
  assert.throws(() => preparedDisplayContext(initial, screen, {}), /confirmation/);
});
