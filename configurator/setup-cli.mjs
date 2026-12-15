#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  confirmDisplaySetup,
  currentDisplayBindings,
  describeDisplays,
  confirmedSetupFor,
  resolveV3,
  resolveSetupDisplayBindings, resolveWorkspaceConfigurations,
  matchingSetups,
  selectHardwareProfile,
  setupBindingStatus,
  topologyKey,
  validateV3
} from './lib/config-v3.mjs';
import { generationDocument, withConfigurationWrite, stableRead,atomicText } from './lib/config-store.mjs';
import { detectMacHardware } from './lib/hardware-detection.mjs';
import { discoverDisplays } from './lib/discovery.mjs';
import { writeTransitionRecord } from './lib/transition-history.mjs';

const command = process.argv[2] || 'status';
const positional = process.argv.slice(3).filter((value) => !value.startsWith('--'));
const flags = Object.fromEntries(process.argv.slice(3).filter((value) => value.startsWith('--')).map((value) => {
  const [key, ...rest] = value.slice(2).split('=');
  return [key, rest.length ? rest.join('=') : true];
}));
const configRoot = resolve(flags['config-root'] || process.env.SPACEWRIGHT_CONFIG_ROOT || join(process.env.HOME, '.config', 'spacewright'));
const stateRoot = resolve(flags['state-root'] || process.env.SPACEWRIGHT_STATE_ROOT || join(process.env.HOME, '.local', 'state', 'spacewright'));
const configFile = resolve(flags.config || join(configRoot, 'config.v3.json'));
const machineFile = join(stateRoot, 'machine.json');
const runtimeFile = resolve(flags.runtime || join(configRoot, 'generated', 'runtime.json'));
const startedAt = Date.now();
const issue = (code, message) => ({ code, message });

async function atomicWrite(path, value) {
  await atomicText(path,`${JSON.stringify(value,null,2)}\n`);
}

async function detectHardware() {
  return detectMacHardware({ modelIdentifier: String(flags.model || ''), allowSystemProfiler: !flags.model });
}

async function detectDisplays() {
  if (flags.snapshot === '-') {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    return JSON.parse(input);
  }
  if (flags.snapshot) return JSON.parse(await readFile(resolve(flags.snapshot), 'utf8'));
  let snapshot = await discoverDisplays({ deadline: Date.now() + 5000 });
  if (command === 'shortcut' && positional[0] === 'mode:auto' && !flags['dry-run']
    && snapshot.code === 'SPACEWRIGHT_TIMEOUT') {
    snapshot = await discoverDisplays({ deadline: Date.now() + 2000 });
  }
  if (!snapshot.unavailable) return snapshot;
  const code = snapshot.code === 'SPACEWRIGHT_TIMEOUT' ? 'display_query_timeout' : 'display_query_failed';
  const message = code === 'display_query_timeout'
    ? `yabai did not return the display list before the discovery deadline. Check the yabai service. ${snapshot.message}`
    : `yabai display query failed: ${snapshot.message.trim()}`;
  return { ...snapshot, issue: issue(code, message) };
}

async function inspect() {
  if (!existsSync(configFile)) throw Object.assign(new Error(`v3 configuration not found at ${configFile}; run spacewright configure`), { code: 'configuration_missing' });
  const [document, hardware, snapshot] = await Promise.all([
    stableRead(configFile,machineFile).catch(error => {
      if (error instanceof SyntaxError) throw Object.assign(new Error('SpaceWright configuration or machine state contains invalid JSON'), { code: 'configuration_invalid' });
      throw error;
    }),
    detectHardware(),
    detectDisplays()
  ]);
  const {config,machine}=document;
  const validation = validateV3(config);
  if (!validation.valid) throw Object.assign(new Error(`configuration is invalid:\n${validation.errors.join('\n')}`), { code: 'configuration_invalid' });
  const selectedHardware = selectHardwareProfile(config, machine, hardware);
  const key = topologyKey(describeDisplays(snapshot, machine));
  const confirmedSetup = confirmedSetupFor(snapshot, machine);
  const displayBindings = resolveSetupDisplayBindings(config, selectedHardware.id, confirmedSetup, snapshot, machine);
  const displays = describeDisplays(snapshot, machine, { includeIgnored: true, displayBindings });
  const setupCandidates = selectedHardware.id ? matchingSetups(config, selectedHardware.id, snapshot, machine) : [];
  return {
    config,
    source: document.source,
    machine,
    hardware,
    snapshot,
    displays,
    displayBindings,
    topologyKey: key,
    selectedHardware,
    setupCandidates,
    confirmedSetup
  };
}

function print(value) { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }

async function showInfo(title, detail) {
  const helper = new URL('../bin/spacewright-setup-info', import.meta.url).pathname;
  if (!existsSync(helper)) throw new Error('setup display helper is missing; reinstall SpaceWright (use setup status for JSON)');
  const child = spawn(helper, [title, detail], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
}

function readinessIssue(value, bindingStatus) {
  if (value.snapshot.unavailable) return value.snapshot.issue || issue('display_query_failed', value.snapshot.message || 'Display discovery is unavailable.');
  if (!value.displays.some(display => !display.ignored)) return issue('no_usable_displays', 'yabai reported no usable displays.');
  if (!value.machine.hardwareProfileConfirmed || !value.selectedHardware.id) return issue('hardware_unconfirmed', 'The hardware profile has not been confirmed. Run spacewright configure --view=hardware.');
  if (!value.confirmedSetup || !value.setupCandidates.includes(value.confirmedSetup)) return issue('setup_unconfirmed', 'The current hardware/display setup has not been confirmed. To confirm the current setup, run spacewright configure --view=hardware.');
  if (!bindingStatus.ready) return issue('display_roles_unbound', `Display roles require confirmation: ${bindingStatus.missingRoles.join(', ')}. Run spacewright configure --view=hardware.`);
  return null;
}

async function shortcutFailure(reason, status = {}) {
  const workspace = positional[0] === 'mode:auto' ? undefined : positional[0].slice('workspace:'.length);
  const phase = reason.message.split('\n')[0];
  const finishedAt = Date.now();
  const result = {
    ...status, ready: false, reason, status: 'failed', stage: 'setup_preflight',
    scope: workspace ? 'workspace' : 'mode', workspace, mode: workspace ? undefined : 'auto',
    targetLabel: workspace || 'Auto', phase, startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(), durationMs: finishedAt - startedAt
  };
  if (flags.json) print({ ...result, dryRun: Boolean(flags['dry-run']) });
  process.stderr.write(`spacewright: ${reason.message}\n`);
  if (!flags['dry-run']) {
    const runId = `${startedAt}-${process.pid}-${randomBytes(4).toString('hex')}`;
    const { ready, scope, targetLabel, mode, phase, stage, durationMs, startedAt: start, finishedAt: finish } = result;
    try {
      await writeTransitionRecord(stateRoot, { schemaVersion: 1, runId, status: 'failed', ready, scope,
        workspace, targetLabel, mode, phase, stage, durationMs, startedAt: start, finishedAt: finish, reason: { code: reason.code, message: phase } });
    } catch (error) { process.stderr.write(`spacewright: setup preflight history unavailable: ${error.message}\n`); }
    if (!flags.json && process.env.SPACEWRIGHT_BANNER_DISABLE !== '1') await showInfo(result.targetLabel, phase).catch(() => {});
  }
  process.exitCode = 1;
}

async function persistSetup(value, next) {
  // Compile and validate the complete candidate before publishing either file.
  const runtime = generationDocument(value.config, { machine: next, hardware: value.hardware, snapshot: value.snapshot }, value.source);
  const checkCurrent = async (ownedWrite = false) => {
    const current = await stableRead(configFile, machineFile, { ownedWrite });
    if (current.source !== value.source || JSON.stringify(current.machine) !== JSON.stringify(value.machine)) throw new Error('configuration changed during setup activation');
  };
  if (flags['dry-run']) {
    await checkCurrent();
    return runtime;
  }
  await withConfigurationWrite(dirname(configFile), async transaction => {
    await checkCurrent(true);
    transaction.beginWrite();
    await atomicWrite(machineFile, next);
    await atomicWrite(runtimeFile, runtime);
  }, { trackWrites: true });
  return runtime;
}

function validateOptions() {
  const valued = ['config-root', 'state-root', 'config', 'runtime', 'snapshot', 'model'];
  for (const [key, value] of Object.entries(flags)) {
    if ((key === 'dry-run' || key === 'json' && command === 'shortcut') && value === true) continue;
    if (!valued.includes(key)) throw new Error(`unknown option or invalid flag: --${key}`);
    if (value === true || !value) throw new Error(`--${key} requires a value (--${key}=value)`);
  }
  const maximum = command === 'confirm' ? 2 : ['ignore-display', 'include-display', 'shortcut'].includes(command) ? 1 : 0;
  if (positional.length > maximum) throw new Error(`unexpected positional argument for ${command}`);
  if (command === 'shortcut' && !/^(mode:auto|workspace:[a-z][a-z0-9_]*)$/.test(positional[0] || '')) throw new Error('invalid automatic shortcut target');
}

let optionsValidated = false;
try {
  validateOptions();
  optionsValidated = true;
  const value = await inspect();
  if (value.snapshot.unavailable && ['confirm', 'activate', 'ignore-display', 'include-display'].includes(command)) {
    throw new Error(value.snapshot.issue?.message || value.snapshot.message || 'Display discovery is unavailable.');
  }
  if (['detect', 'status', 'show', 'shortcut'].includes(command)) {
    const { confirmedSetup } = value;
    const setup = confirmedSetup ? value.config.hardwareProfiles?.[value.selectedHardware.id]?.setups?.[confirmedSetup] : null;
    const bindingStatus = confirmedSetup && value.selectedHardware.id
      ? setupBindingStatus(value.config, value.selectedHardware.id, confirmedSetup, value.snapshot, value.machine, value.displayBindings)
      : { ready: false, missingRoles: [] };
    let generated;
    try { generated = JSON.parse(await readFile(runtimeFile, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    const reason = readinessIssue(value, bindingStatus);
    const ready = !reason;
    const status = {
      mutates: false,
      hardware: value.hardware,
      hardwareSelection: value.selectedHardware,
      topologyKey: value.topologyKey,
      displays: value.displays,
      setupCandidates: value.setupCandidates,
      confirmedSetup,
      activeSetup: value.machine.activeSetup || null,
      executionSetup: ready ? confirmedSetup : null,
      generatedSetup: generated?.active_setup || null,
      hardwareProfileName: value.config.hardwareProfiles[value.selectedHardware.id]?.name || value.hardware.productName,
      setupName: setup?.name || null,
      displayBindings: value.displayBindings,
      compatibilityMode: setup?.compatibilityMode || null,
      workspaceConfigurations: setup ? resolveWorkspaceConfigurations(value.config, setup, value.displays, value.displayBindings) : {},
      bindingStatus,
      workspaceDisplayRoles: setup?.lanes.map(lane => lane.role) || [],
      ready,
      reason
    };
    if (command === 'shortcut' && !ready) await shortcutFailure(reason, status);
    else if (command !== 'show') print(status);
    else {
      const title = `${status.hardwareProfileName || 'Mac'} · ${status.setupName || status.topologyKey}`;
      const lines = status.displays.map(d => {
        const roles = Object.entries(status.displayBindings).filter(([, uuid]) => uuid === d.uuid).map(([role]) => role);
        return `${d.ignored ? 'ignored' : roles.join(' / ') || 'unassigned'}: ${d.kind} · ${d.orientation} · ${d.frame.w}×${d.frame.h}`;
      });
      const detail = `${status.reason?.message || 'Ready'}\n${lines.join('\n')}`;
      process.stdout.write(`${title}\n${detail}\n`);
      if (!flags['dry-run']) {
        await showInfo(title, detail);
      }
    }
  } else if (command === 'confirm') {
    const hardwareProfileId = positional[0] || value.selectedHardware.id;
    const setupId = positional[1] || (value.setupCandidates.length === 1 ? value.setupCandidates[0] : null);
    if (!hardwareProfileId || !value.config.hardwareProfiles[hardwareProfileId]) throw new Error('confirm requires a valid hardware profile id');
    if (!setupId || !value.config.hardwareProfiles[hardwareProfileId].setups[setupId]) throw new Error(`confirm requires one matching setup id; candidates: ${value.setupCandidates.join(', ') || 'none'}`);
    let next;
    try { next = confirmDisplaySetup(value.config, { ...value, hardwareProfileId, setupId }); }
    catch (error) { throw new Error(`${error.message}; candidates: ${value.setupCandidates.join(', ') || 'none'}`); }
    const displayBindings = currentDisplayBindings(value.snapshot, next);
    const runtime = await persistSetup(value, next);
    print({ confirmed: !flags['dry-run'], dryRun: Boolean(flags['dry-run']), mutates: !flags['dry-run'], action: 'confirm', path: machineFile, runtimePath: runtimeFile, hardwareProfile: hardwareProfileId, setup: setupId, compatibilityMode: runtime.modes[`work_${value.config.hardwareProfiles[hardwareProfileId].setups[setupId].compatibilityMode}`].display_mode, topologyKey: value.topologyKey, displayBindings });
  } else if (command === 'ignore-display' || command === 'include-display') {
    const uuid = positional[0];
    if (!uuid || !value.displays.some(display => display.uuid === uuid)) throw new Error('a connected display UUID is required');
    if (value.snapshot.unavailable) throw new Error('display discovery is unavailable');
    const displayKinds = { ...(value.machine.displayKinds || {}) };
    if (command === 'ignore-display') displayKinds[uuid] = 'ignored';
    else delete displayKinds[uuid];
    const next = { ...value.machine, displayKinds };
    const resolved = resolveV3(value.config, { machine: next, hardware: value.hardware, snapshot: value.snapshot });
    next.activeSetup = resolved.setupId;
    await persistSetup(value, next);
    print({ dryRun: Boolean(flags['dry-run']), mutates: !flags['dry-run'], action: command, uuid, setup: resolved.setupId, topologyKey: resolved.topologyKey });
  } else if (command === 'activate') {
    const hardwareProfileId = value.machine.hardwareProfile;
    const setupId = confirmedSetupFor(value.snapshot, value.machine);
    if (!value.machine.hardwareProfileConfirmed || !hardwareProfileId) throw new Error('hardware profile has not been confirmed; run “spacewright setup confirm”');
    if (!setupId || !value.setupCandidates.includes(setupId)) throw new Error(`current topology “${value.topologyKey}” has not been confirmed; run “spacewright setup confirm”`);
    const bindingStatus = setupBindingStatus(value.config, hardwareProfileId, setupId, value.snapshot, value.machine, value.displayBindings);
    if (!bindingStatus.ready) throw new Error(`current display roles require confirmation: ${bindingStatus.missingRoles.join(', ')}`);
    const next = { ...value.machine, activeSetup: setupId };
    const runtime = await persistSetup(value, next);
    print({ activated: !flags['dry-run'], dryRun: Boolean(flags['dry-run']), mutates: !flags['dry-run'], action: 'activate', displayBindings: value.displayBindings, hardwareProfile: hardwareProfileId, setup: setupId, compatibilityMode: value.config.hardwareProfiles[hardwareProfileId].setups[setupId].compatibilityMode, runtimePath: runtimeFile, sourceVersion: runtime.source_version });
  } else {
    throw new Error('usage: setup-cli.mjs <detect|status|confirm|activate|ignore-display|include-display> [hardware-profile|display-uuid] [setup] [--config=path] [--snapshot=path] [--model=id]');
  }
} catch (error) {
  if (command === 'shortcut' && optionsValidated) await shortcutFailure(issue(error.code || 'setup_preflight_failed', error.message));
  else {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
