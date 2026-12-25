import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generationDocument } from '../lib/config-store.mjs';
import { describeDisplays, starterV3, topologyKey } from '../lib/config-v3.mjs';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));

async function fixture(t, { secondWorkspace = false, optionalSecond = false, cancelAfterArming = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'spacewright-auto-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, 'package');
  const configRoot = join(root, 'config'), stateRoot = join(root, 'state'), bin = join(root, 'bin');
  await Promise.all([mkdir(configRoot), mkdir(stateRoot), mkdir(bin), mkdir(packageRoot)]);
  await Promise.all(['bin', 'config', 'configurator', 'conf.d', 'lib', 'schemas'].map(name =>
    cp(join(repo, name), join(packageRoot, name), {
      recursive: true, filter: source => source !== join(repo, 'configurator', 'test')
    })));

  if (cancelAfterArming) {
    const coordinator = join(packageRoot, 'configurator/lib/execution-coordinator.mjs');
    const source = await readFile(coordinator, 'utf8');
    assert(source.includes('if (beforeExecute) await beforeExecute();'));
    // The fixture injects SIGTERM at the real worker gate, after durable intent
    // has been written and before the pipe authorizes the restart.
    await writeFile(coordinator, source.replace('if (beforeExecute) await beforeExecute();', `
      if (beforeExecute) await beforeExecute();
      if (executable === 'yabai' && args[0] === '--restart-service') {
        process.kill(process.pid, 'SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 80));
      }
    `));
  }

  const stateFile = join(root, 'fixture.json'), mutationsFile = join(root, 'mutations.jsonl');
  const config = starterV3();
  config.settings = { cleanupEmptySpaces: 'none' };
  const display = { id: 1, index: 1, uuid: 'TALL', frame: { x: 0, y: 0, w: 1200, h: 1800 }, spaces: [1, 2] };
  const desktop = { status: 'ready', displayUuids: ['TALL'], displayLayout: ['TALL:0.0:0.0:1200.0:1800.0:0.0'] };
  const machine = { version: 2, hardwareProfile: 'mac_mini', hardwareProfileConfirmed: true,
    displayBindings: { tall: display.uuid }, displayKinds: {}, topologySelections: {} };
  machine.topologySelections[topologyKey(describeDisplays({ displays: [display] }, machine))] = 'single_tall';
  const space = { index: 1, uuid: 'CODING', display: 1, label: 'coding_tall', type: 'float', windows: [10],
    'is-visible': true, 'has-focus': true };
  const personal = { index: 2, uuid: 'PERSONAL', display: 1, label: 'personal', type: 'float', windows: [], 'is-visible': false };
  const window = { id: 10, pid: process.pid, app: 'Code', title: 'Editor', display: 1, space: 1,
    role: 'AXWindow', subrole: 'AXStandardWindow', frame: { x: 0, y: 0, w: 900, h: 1000 },
    'has-ax-reference': true, 'can-move': true, 'can-resize': true };
  const state = { displays: [display], spaces: [space, personal], windows: [window], desktop, restarts: 0 };
  if (secondWorkspace) {
    config.apps.other = { name: 'Other', match: { appNames: ['Other'] } };
    config.workspaces.second = { ...structuredClone(config.workspaces.coding), name: 'Second', spaceLabel: 'second' };
    config.workspaces.second.windows.editor.app = 'other';
    if (optionalSecond) config.workspaces.second.windows.editor.required = false;
    config.workspaces.second.configurations.tall = {
      ...config.workspaces.second.configurations.tall, command: 'spacewright_second_tall', spaceLabel: 'second_tall'
    };
    const setup = config.hardwareProfiles.mac_mini.setups.single_tall;
    setup.lanes[0].workspaceOrder.push('second');
    setup.workspaceConfigurations.second = 'tall';
    Object.assign(personal, { label: 'second_tall', windows: [11], 'is-visible': true });
    state.windows.push({ ...window, id: 11, app: 'Other', space: 2 });
  }
  await writeFile(join(configRoot, 'config.v3.json'), JSON.stringify(config));
  await writeFile(join(stateRoot, 'machine.json'), JSON.stringify(machine));
  const save = () => writeFile(stateFile, JSON.stringify(state));
  await save();

  await writeFile(join(bin, 'sysctl'), '#!/bin/sh\nprintf "Macmini9,1\\n"\n', { mode: 0o755 });
  await writeFile(join(packageRoot, 'bin', 'spacewright-screen-geometry'), `#!${process.execPath}
const fs = require('fs');
const { join } = require('path');
const data = JSON.parse(fs.readFileSync(process.env.TEST_RECOVERY_STATE));
if (data.interruptWithMissionControl && fs.existsSync(process.env.TEST_RECOVERY_MUTATIONS)) {
  const runs = join(process.env.SPACEWRIGHT_STATE_ROOT, 'runs');
  if (fs.readdirSync(runs).filter(name => name.endsWith('.json')).some(name =>
    JSON.parse(fs.readFileSync(join(runs, name))).steps.some(step => step.workspaceId === 'coding' && step.status === 'completed'))) {
    data.desktop.status = 'mission_control_active';
  }
}
data.desktop.spaces = data.spaces.map(space => ({
  uuid: space.uuid, displayUuid: data.displays.find(display => display.index === space.display).uuid, type: 0
}));
const runs = join(process.env.SPACEWRIGHT_STATE_ROOT, 'runs');
const restartIntentExists = () => fs.existsSync(runs) && fs.readdirSync(runs).filter(name => name.endsWith('.operations'))
  .some(name => fs.readdirSync(join(runs, name)).filter(file => file.endsWith('.json'))
    .some(file => JSON.parse(fs.readFileSync(join(runs, name, file))).type === 'restart_yabai'));
if (data.extraNativeSpace || (data.changeAtCommandGate && restartIntentExists())) {
  data.desktop.spaces.push({ uuid: 'NEW', displayUuid: 'TALL', type: 0 });
}
const desktopFlag = process.env.TEST_RECOVERY_STATE + '.mission-control-observed';
if (data.desktop.status === 'mission_control_active' && data.dismissMissionControl && process.argv.includes('--desktop-state')) {
  if (fs.existsSync(desktopFlag)) data.desktop.status = 'ready';
  else fs.writeFileSync(desktopFlag, '1');
}
if (data.dismissMissionControl && fs.existsSync(desktopFlag) && !process.argv.includes('--desktop-state')) data.desktop.status = 'ready';
if (process.argv.includes('--desktop-state')) console.log(JSON.stringify(data.desktop));
else console.log(JSON.stringify({ desktop: data.desktop, displays: data.displays,
  windows: data.windows.map(w => ({ id: w.id, pid: w.pid, frame: w.frame })) }));
`, { mode: 0o755 });
  await writeFile(join(bin, 'yabai'), `#!${process.execPath}
const fs = require('fs');
const { join } = require('path');
const stateFile = process.env.TEST_RECOVERY_STATE;
const data = JSON.parse(fs.readFileSync(stateFile));
const args = process.argv.slice(2);
const runsDirectory = join(process.env.SPACEWRIGHT_STATE_ROOT, 'runs');
const restartIntentExists = () => fs.existsSync(runsDirectory)
  && fs.readdirSync(runsDirectory).filter(name => name.endsWith('.operations')).some(name =>
    fs.readdirSync(join(runsDirectory, name)).filter(file => file.endsWith('.json')).some(file =>
      JSON.parse(fs.readFileSync(join(runsDirectory, name, file))).type === 'restart_yabai'));
const save = () => {
  fs.writeFileSync(stateFile + '.' + process.pid, JSON.stringify(data));
  fs.renameSync(stateFile + '.' + process.pid, stateFile);
};
if (args[1] === 'query') {
  const kind = args[2].slice(2);
  let duringVerification = false;
  let afterFirstWorkspace = false;
  if (['verification', 'twice', 'mid-layout'].includes(data.failure)) {
    const dir = join(process.env.SPACEWRIGHT_STATE_ROOT, 'runs');
    const runs = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(fs.readFileSync(join(dir, name)))) : [];
    afterFirstWorkspace = runs.some(run => run.steps.some(step => step.workspaceId === 'coding' && step.status === 'completed'));
    duringVerification = data.failure !== 'mid-layout' && runs.some(run =>
      run.steps.length > 0 && run.steps.length === run.plan?.executionSteps.length
      && run.steps.every(step => step.status === 'completed'));
  }
  const transientMarker = stateFile + '.' + kind + '.timed-out';
  let transientTimeout = false;
  if (data.failure === 'transient' || (data.failure === 'mid-layout' && afterFirstWorkspace)) {
    if (!args[3] && !fs.existsSync(transientMarker)) {
      fs.writeFileSync(transientMarker, '1');
      transientTimeout = true;
    }
    if (args[4] === 'last' && fs.existsSync(transientMarker)) transientTimeout = true;
  }
  if (data.failure === 'final-census' && kind === 'displays' && fs.existsSync(stateFile + '.grid-read')) {
    if (!args[3] && !fs.existsSync(transientMarker)) {
      fs.writeFileSync(transientMarker, '1');
      transientTimeout = true;
    } else if (args[4] === 'last' && fs.existsSync(transientMarker)) {
      transientTimeout = true;
    }
  }
  const persistentTimeout = !data.restarts && (data.failure === 'preflight' || data.failure === 'twice' || duringVerification);
  const metadataAvailable = kind === 'spaces' && !data.metadataUnavailable && restartIntentExists()
    && (data.failure !== 'twice' || !data.restarts);
  if (!metadataAvailable && (persistentTimeout || transientTimeout || (data.failure === 'twice' && duringVerification))) {
    setTimeout(() => {}, 30000);
  } else if (args.length === 3) {
    console.log(JSON.stringify(data[kind]));
  } else {
    const index = args[4];
    console.log(JSON.stringify(index === 'last' ? data[kind].at(-1) : data[kind].find(item => item.index === Number(index)) || data[kind][0]));
  }
} else if (args[1] === 'config') {
  const marker = stateFile + '.grid-timeout';
  if (data.failure === 'final-census' && args.at(-1) === 'external_bar') fs.writeFileSync(stateFile + '.grid-read', '1');
  if (data.failure === 'grid-read' && args.at(-1) === 'external_bar' && !fs.existsSync(marker)) {
    fs.writeFileSync(marker, '1');
    setTimeout(() => {}, 30000);
  } else console.log(args.at(-1) === 'external_bar' ? 'off:0:0' : '0');
} else {
  if (args[0] === '--restart-service') {
    data.restarts++;
    for (const space of data.spaces) space.label = '';
  } else if (args[1] === 'space' && args[3] === '--label') {
    data.spaces.find(space => space.index === Number(args[2])).label = args[4];
  } else if (args[1] === 'space' && args[2] === '--focus') {
    if (!data.ineffectiveFocus) data.spaces.forEach(space => {
      space['has-focus'] = space.index === Number(args[3]);
      space['is-visible'] = space['has-focus'];
    });
  } else if (args[1] === 'window' && args[3] === '--grid') {
    const [rows, columns, x, y, w, h] = args[4].split(':').map(Number);
    const frame = data.displays[0].frame;
    data.windows.find(window => window.id === Number(args[2])).frame = {
      x: frame.x + x * frame.w / columns, y: frame.y + y * frame.h / rows,
      w: w * frame.w / columns, h: h * frame.h / rows
    };
    if (args[2] === '10' && data.dropSecondAx) Object.assign(data.windows[1], {
      'has-ax-reference': false, 'can-move': false, 'can-resize': false
    });
  } else {
    console.error('unexpected fake yabai command: ' + args.join(' '));
    process.exit(91);
  }
  fs.appendFileSync(process.env.TEST_RECOVERY_MUTATIONS, JSON.stringify(args) + '\\n');
  save();
  if (args[0] === '--restart-service' && data.restartReportsFailure) process.exitCode = 1;
  if (data.failure === 'mutation-timeout' && args[3] === '--grid' && args[2] === '10') setTimeout(() => {}, 30000);
}
`, { mode: 0o755 });

  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SPACEWRIGHT_CONFIG_ROOT: configRoot,
    SPACEWRIGHT_STATE_ROOT: stateRoot, SPACEWRIGHT_BANNER_DISABLE: '1',
    SPACEWRIGHT_MODE_TIMEOUT_SECONDS: '90', TEST_RECOVERY_STATE: stateFile, TEST_RECOVERY_MUTATIONS: mutationsFile };
  const run = async (...args) => JSON.parse((await exec(join(packageRoot, 'bin', 'spacewright'), [...args, '--json'],
    { env, maxBuffer: 4e6 })).stdout);
  const read = async file => JSON.parse(await readFile(file, 'utf8'));
  const mutations = async () => (await readFile(mutationsFile, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  })).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { state, save, run, read, mutations, stateRoot, stateFile, configRoot, packageRoot };
}

test('Auto restores an unresponsive service before planning and after layout without replaying verified resizes', { concurrency: true }, async t => {
  await Promise.all(['preflight', 'verification'].map(stage => t.test(stage, async t => {
    const f = await fixture(t);
    await f.run('repair-yabai', '--save-checkpoint');
    assert.equal((await readdir(join(f.stateRoot, 'yabai-label-checkpoints'))).length, 1);
    f.state.failure = stage;
    await f.save();

    const result = await f.run('mode', 'auto', '--recover-unresponsive-yabai');
    const run = await f.read(result.journal);
    const commands = await f.mutations();
    assert.equal(run.status, 'completed');
    assert.equal(run.serviceRecovery.status, 'completed');
    assert.equal(run.serviceRecovery.stage, stage);
    assert.equal(run.verification.converged, true);
    assert.equal((await f.read(f.stateFile)).restarts, 1);
    assert.equal(commands.filter(args => args[3] === '--grid').length, 1);
    assert.equal(commands.filter(args => args[3] === '--label').length, 2);
    const resize = commands.findIndex(args => args[3] === '--grid');
    const restart = commands.findIndex(args => args[0] === '--restart-service');
    assert.equal(restart < resize, stage === 'preflight');
    assert(run.operations.some(operation => operation.type === 'restart_yabai' && operation.status === 'verified_success'));
  })));
});

test('Auto cannot restart for a dry run or when the native layout differs from the saved checkpoint', { concurrency: true }, async t => {
  await Promise.all(['dry run', 'different layout', 'different Space roster', 'without opt-in'].map(scenario => t.test(scenario, async t => {
    const f = await fixture(t);
    await f.run('repair-yabai', '--save-checkpoint');
    f.state.failure = 'preflight';
    if (scenario === 'different layout') f.state.desktop.displayLayout[0] = 'TALL:0.0:0.0:1440.0:2160.0:0.0';
    if (scenario === 'different Space roster') f.state.extraNativeSpace = true;
    await f.save();
    const stateEntries = await readdir(f.stateRoot);
    const options = scenario === 'without opt-in' ? [] : ['--recover-unresponsive-yabai'];
    if (scenario === 'dry run') options.push('--dry-run');
    const error = scenario === 'dry run' ? /live yabai discovery unavailable/
      : scenario === 'without opt-in' ? /did not return the display list/
        : scenario === 'different Space roster' ? /live Space roster differs/ : /no verified Space label checkpoint/;
    await assert.rejects(f.run('mode', 'auto', ...options), error);
    assert.deepEqual(await f.mutations(), []);
    if (scenario === 'dry run') assert.deepEqual(await readdir(f.stateRoot), stateEntries);
  })));
});

test('Auto continues after a transient service interruption without issuing a restart', async t => {
  const f = await fixture(t);
  f.state.failure = 'transient';
  await f.save();
  const result = await f.run('apply', 'auto', '--recover-unresponsive-yabai');
  const run = await f.read(result.journal);
  assert.equal(run.status, 'completed');
  assert.equal(run.verification.converged, true);
  assert.equal((await f.read(f.stateFile)).restarts, 0);
  assert.equal((await f.mutations()).filter(args => args[3] === '--grid').length, 1);
});

test('Auto cannot restart a second time when the service fails again during verification', async t => {
  const f = await fixture(t);
  await f.run('repair-yabai', '--save-checkpoint');
  f.state.failure = 'twice';
  await f.save();
  await assert.rejects(f.run('mode', 'auto', '--recover-unresponsive-yabai'), error => {
    assert.match(error.stderr, /used its one service restart/);
    return true;
  });
  const commands = await f.mutations();
  assert.equal(commands.filter(args => args[0] === '--restart-service').length, 1);
  assert.equal(commands.filter(args => args[3] === '--grid').length, 1);
});

test('the normal Auto shortcut resumes a partially completed layout without restarting or replaying a resize', async t => {
  const f = await fixture(t, { secondWorkspace: true });
  f.state.failure = 'mid-layout';
  await f.save();
  const result = await f.run('mode', 'auto');
  const run = await f.read(result.journal);
  assert.equal(run.status, 'completed');
  assert.equal(run.verification.converged, true);
  assert(run.steps.some(step => step.reason === 'yabai_interrupted'));
  assert.equal(run.operations.filter(op => op.windowId === 10 && op.type === 'resize_window' && op.status === 'verified_success').length, 1);
  const commands = await f.mutations();
  assert.deepEqual(commands.filter(args => args[3] === '--grid').map(args => args[2]), ['10', '11']);
  assert.equal(commands.some(args => args[0] === '--restart-service'), false);
});

for (const dismiss of [false, true]) test(`Auto ${dismiss ? 'resumes' : 'stops'} after Mission Control interrupts two workspaces`, async t => {
  const f = await fixture(t, { secondWorkspace: true });
  Object.assign(f.state, { interruptWithMissionControl: true, dismissMissionControl: dismiss });
  await f.save();
  const result = await f.run('mode', 'auto').catch(error => JSON.parse(error.stdout));
  const journal = await f.read(result.journal);
  assert.equal(result.status, dismiss ? 'completed' : 'failed', result.error);
  assert.equal(journal.layoutOutcome, dismiss ? 'verified' : 'partial');
  assert.equal(journal.interruptions[0].status, dismiss ? 'resumed' : 'stopped');
  assert.equal(result.progress.confirmed.placement[0].app, 'Code');
  if (!dismiss) {
    assert.equal(result.errorCode, 'SPACEWRIGHT_MISSION_CONTROL_ACTIVE');
    assert.ok(result.progress.pending.some(item => item.windowId === 11 && item.app === 'Other'));
  }
  const commands = await f.mutations();
  assert.deepEqual(commands.filter(args => args[3] === '--grid').map(args => args[2]), dismiss ? ['10', '11'] : ['10']);
  assert.equal(commands.some(args => args[0] === '--restart-service'), false);
});

test('acknowledged Space focus is reported separately from confirmed placement', async t => {
  const f = await fixture(t);
  Object.assign(f.state.spaces[0], { 'has-focus': false, 'is-visible': false });
  Object.assign(f.state.spaces[1], { 'has-focus': true, 'is-visible': true });
  f.state.ineffectiveFocus = true;
  await f.save();
  const result = await f.run('workspace', 'coding').catch(error => JSON.parse(error.stdout));
  assert.equal(result.status, 'failed');
  assert.equal(result.layoutOutcome, 'partial');
  assert.equal(result.errorCode, 'SPACEWRIGHT_FOCUS_PENDING');
  assert.match(result.error, /expected coding_tall, observed personal/);
  assert.deepEqual(result.progress.confirmed.placement.map(item => item.windowId), [10]);
  const focus = result.progress.unconfirmed.find(item => item.type === 'workspace_focus');
  assert.equal(focus.exitCode, 0);
  assert.equal(focus.focus.actual.label, 'personal');
  assert.ok(result.progress.pending.some(item => item.type === 'focus_workspace'));
});

for (const optionalSecond of [false, true]) test(`Auto explains Accessibility loss for a ${optionalSecond ? 'safe optional' : 'required'} window`, async t => {
  const f = await fixture(t, { secondWorkspace: true, optionalSecond });
  f.state.dropSecondAx = true;
  await f.save();
  const result = await f.run('mode', 'auto').catch(error => JSON.parse(error.stdout));
  assert.equal(result.status, optionalSecond ? 'completed' : 'failed', result.error);
  assert.equal(result.layoutOutcome, optionalSecond ? 'verified_with_skips' : 'partial');
  const change = optionalSecond ? result.windowChanges[0] : result.windowChange;
  assert.equal(change.app, 'Other');
  assert.equal(change.windowId, 11);
  assert.equal(change.reason, 'ax_unavailable');
  assert.deepEqual((await f.mutations()).filter(args => args[3] === '--grid').map(args => args[2]), ['10']);
});

test('the recovery checkpoint distinguishes a rejected command from an issued restart with an unknown result', { concurrency: true }, async t => {
  await Promise.all(['before release', 'after release'].map(scenario => t.test(scenario, async t => {
    const f = await fixture(t);
    await f.run('repair-yabai', '--save-checkpoint');
    Object.assign(f.state, {
      failure: 'preflight',
      changeAtCommandGate: scenario === 'before release',
      restartReportsFailure: scenario === 'after release'
    });
    await f.save();
    await assert.rejects(f.run('mode', 'auto', '--recover-unresponsive-yabai'),
      scenario === 'before release' ? /live Space roster differs/ : /Recovery checkpoint/);
    const recoveryRoot = join(f.stateRoot, 'service-recovery');
    const pending = await readdir(recoveryRoot).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const commands = await f.mutations();
    if (scenario === 'before release') {
      assert.deepEqual(commands, []);
      assert.deepEqual(pending, []);
    } else {
      assert.deepEqual(commands, [['--restart-service']]);
      assert.equal(pending.length, 1);
      assert.equal((await f.read(join(recoveryRoot, pending[0]))).status, 'restart_attempted');
    }
  })));
});

test('Auto verifies timed-out mutation effects and retries grid metadata and census reads', { concurrency: true }, async t => {
  await Promise.all(['mutation-timeout', 'grid-read', 'final-census'].map(failure => t.test(failure, async t => {
    const f = await fixture(t, { secondWorkspace: failure === 'mutation-timeout' });
    f.state.failure = failure;
    await f.save();
    const result = await f.run('mode', 'auto');
    const run = await f.read(result.journal);
    assert.equal(run.status, 'completed');
    assert.equal(run.verification.converged, true);
    const commands = await f.mutations();
    assert.deepEqual(commands.filter(args => args[3] === '--grid').map(args => args[2]),
      failure === 'mutation-timeout' ? ['10', '11'] : ['10']);
    assert.equal(commands.some(args => args[0] === '--restart-service'), false);
  })));
});

test('Auto requires current yabai labels and layout even when the native Space roster matches', { concurrency: true }, async t => {
  await Promise.all(['missing', 'label changed', 'layout changed'].map(scenario => t.test(scenario, async t => {
    const f = await fixture(t);
    await f.run('repair-yabai', '--save-checkpoint');
    f.state.failure = 'preflight';
    if (scenario === 'missing') f.state.metadataUnavailable = true;
    if (scenario === 'label changed') f.state.spaces[1].label = 'renamed';
    if (scenario === 'layout changed') f.state.spaces[1].type = 'bsp';
    await f.save();
    await assert.rejects(f.run('apply', 'auto', '--recover-unresponsive-yabai'),
      scenario === 'missing' ? /cannot verify current yabai Space labels and layout/ : /layout or ownership do not match/);
    assert.deepEqual(await f.mutations(), []);
  })));
});

test('cancellation after writing restart intent leaves a saved checkpoint and never releases the command', async t => {
  const f = await fixture(t, { cancelAfterArming: true });
  await f.run('repair-yabai', '--save-checkpoint');
  f.state.failure = 'preflight';
  await f.save();
  await assert.rejects(f.run('apply', 'auto', '--recover-unresponsive-yabai'), error => {
    const result = JSON.parse(error.stdout);
    assert.equal(result.status, 'cancelled');
    assert.doesNotMatch(result.error, /--resume/);
    return true;
  });
  const root = join(f.stateRoot, 'service-recovery');
  const entries = await readdir(root);
  assert.equal(entries.length, 1);
  assert.equal((await f.read(join(root, entries[0]))).status, 'saved');
  assert.deepEqual(await f.mutations(), []);
});

test('live Auto refreshes stale runtime once and previews leave it untouched', async t => {
  const f = await fixture(t);
  const path = join(f.configRoot, 'generated', 'runtime.json');
  await f.run('mode', 'auto', '--dry-run');
  await assert.rejects(stat(path), { code: 'ENOENT' });
  const first = await f.run('mode', 'auto');
  assert.equal((await f.read(first.journal)).compiledRuntime, 'refreshed');
  assert.equal((await f.run('config-status')).current, true);
  const previous = await readFile(path, 'utf8');
  const data = await f.read(f.stateFile);
  data.displays[0].frame.w -= 100;
  data.desktop.displayLayout = ['TALL:0.0:0.0:1100.0:1800.0:0.0'];
  await writeFile(f.stateFile, JSON.stringify(data));
  await f.run('mode', 'auto', '--recover-unresponsive-yabai', '--dry-run');
  assert.equal(await readFile(path, 'utf8'), previous);
  const changed = await f.run('mode', 'auto', '--recover-unresponsive-yabai');
  assert.equal((await f.read(changed.journal)).compiledRuntime, 'refreshed');
  assert.equal((await f.run('config-status')).current, true);
  assert.notEqual(await readFile(path, 'utf8'), previous);
  const before = await stat(path);
  const unchanged = await f.run('apply', 'auto');
  assert.equal((await f.read(unchanged.journal)).compiledRuntime, 'current');
  assert.equal((await stat(path)).ino, before.ino);
});

test('Auto replaces a verified wide runtime after switching to a confirmed tall setup', async t => {
  const f = await fixture(t);
  const machineFile = join(f.stateRoot, 'machine.json');
  const machine = await f.read(machineFile);
  machine.displayBindings.wide = 'TALL';
  machine.topologySelections['external:wide'] = 'single_wide';
  await writeFile(machineFile, JSON.stringify(machine));
  const source = await readFile(join(f.configRoot, 'config.v3.json'), 'utf8');
  const wide = generationDocument(JSON.parse(source), {
    machine, hardware: { modelIdentifier: 'Macmini9,1', family: 'mac_mini', productName: 'Mac mini' },
    snapshot: { displays: [{ ...f.state.displays[0], frame: { x: 0, y: 0, w: 1800, h: 1200 } }] }
  }, source);
  assert.equal(wide.active_setup, 'single_wide');
  const path = join(f.configRoot, 'generated', 'runtime.json');
  await mkdir(join(f.configRoot, 'generated'));
  await writeFile(path, JSON.stringify(wide));
  await f.run('mode', 'auto', '--recover-unresponsive-yabai');
  assert.equal((await f.read(path)).active_setup, 'single_tall');
  assert.equal((await f.run('config-status')).current, true);
  assert.deepEqual(await f.read(machineFile), machine);
});

test('Auto compile failure preserves the previous runtime and stops before layout', async t => {
  const f = await fixture(t);
  const path = join(f.configRoot, 'generated', 'runtime.json');
  await mkdir(join(f.configRoot, 'generated'));
  await writeFile(path, '{"active_setup":"single_wide"}');
  const module = join(f.packageRoot, 'configurator/lib/config-store.mjs');
  const src = await readFile(module, 'utf8');
  await writeFile(module, src.replace('const runtime = config.version === 3 ?', "throw new Error('fixture compile failure'); const runtime = config.version === 3 ?"));
  await assert.rejects(f.run('mode', 'auto', '--recover-unresponsive-yabai'), /fixture compile failure/);
  assert.equal(await readFile(path, 'utf8'), '{"active_setup":"single_wide"}');
  await assert.rejects(stat(join(f.configRoot, '.configuration-write')), { code: 'ENOENT' });
  assert.deepEqual(await f.mutations(), []);
});
