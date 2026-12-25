#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants, existsSync } from 'node:fs';
import { access, stat, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildExecutionPlan, captureWorkspace, compareState, layoutIssues, summarizeComparison } from './lib/state-engine.mjs';
import { validateV2 } from './lib/config-v2.mjs';
import { describeDisplays, resolveV3, topologyKey, validateV3 } from './lib/config-v3.mjs';
import { layoutProgress, isolatedResizeFailure, independentPlacement } from './lib/layout-progress.mjs';
import { confirmDesktopMutation } from './lib/pinned-executor.mjs';
import { checkSpaceMoves, needsSpaceMoveCompatibility, prepareSpaceMove } from './lib/yabai-space-move.mjs';
import { restoreWindow, sameWindowIdentity,recoveryCandidates } from './lib/recovery.mjs';
import { atomicText, buildIdentity, generationDocument, hash, stableRead, verifyRuntimeDocument, withConfigurationWrite } from './lib/config-store.mjs';
import { MISSION_CONTROL_ACTIVE, MISSION_CONTROL_EXIT, YABAI_QUERY_TIMEOUT_EXIT, discoveryFailure, desktopStateError, discoverDisplays, discoverSpaceMetadata, discoverFocusState, discoverState, readDesktopStatus, waitForDesktopReady } from './lib/discovery.mjs';
import { YABAI_MUTATION_TIMEOUT_EXIT, acquireExecution, runBounded, sleep, assertExecutionAllowed } from './lib/execution-coordinator.mjs';
import { durableJson, operationRecords, journalMutation } from './lib/operation-journal.mjs';
import { consumeBudget } from './lib/execution-budget.mjs';
import { detectMacHardware } from './lib/hardware-detection.mjs';
import { pendingServiceRecovery, planDesktop, preparedDisplayContext, resolvePlanContext } from './lib/live-plan.mjs';
import { rememberVerifiedLayout } from './lib/space-label-history.mjs';
import { assertReplanSelections, WINDOWS_CHANGED, WINDOWS_CHANGED_EXIT } from './lib/window-policy.mjs';
import { assertWorkspaceSpaceContinuity } from './lib/finalization-policy.mjs';
import { assertCurrentSpaceMetadata, assertNativeSpaceRoster, assertYabaiUnresponsive, createLabelCheckpoint, labelRecoveryPreview, recoverUnresponsiveYabai,
  recoverYabai, recoveryPreview } from './lib/yabai-recovery.mjs';
import { ADAPTIVE_MINIMUM_EXIT, adaptiveArea } from './lib/adaptive-layout.mjs';
import { sameAdaptiveWindowIdentity } from './lib/adaptive-observations.mjs';
import { AX_UNAVAILABLE_EXIT, optionalAxRecoveryWindows } from './lib/adapter-preparation.mjs';

const execFileAsync = promisify(execFile);
const command = process.argv[2] || 'help';
const positional = process.argv.slice(3).filter((value) => !value.startsWith('--'));
const flags = Object.fromEntries(process.argv.slice(3).filter((value) => value.startsWith('--')).map((value) => {
  const [key, ...rest] = value.slice(2).split('=');
  return [key, rest.length ? rest.join('=') : true];
}));
const packageRoot = resolve(flags['package-root'] || join(dirname(fileURLToPath(import.meta.url)), '..'));
const configRoot = resolve(flags['config-root'] || process.env.SPACEWRIGHT_CONFIG_ROOT || join(process.env.HOME, '.config', 'spacewright'));
const stateRoot = resolve(flags['state-root'] || process.env.SPACEWRIGHT_STATE_ROOT || join(process.env.HOME, '.local', 'state', 'spacewright'));
const v2ConfigFile = join(configRoot, 'config.v2.json');
const v3ConfigFile = join(configRoot, 'config.v3.json');
const machineFile = join(stateRoot, 'machine.json');
const labelCheckpointFile = join(stateRoot, 'yabai-label-checkpoint.json');
const executable = join(packageRoot, 'bin', 'spacewright');

async function readJson(path, fallback) {
  if (!existsSync(path)) return structuredClone(fallback);
  return JSON.parse(await readFile(path, 'utf8'));
}

async function atomicWrite(path, value) {
  await durableJson(path,value);
}

export async function discover(machineOverride = null, { deadline = executionDeadline } = {}) {
  return discoverState(machineOverride || await readJson(machineFile, { version: 1, displayBindings: {} }), { deadline: Math.min(deadline, executionDeadline), signal: cancellation.signal });
}

async function transitionProfile(mode) {
  const profile = mode === 'solo' ? 'solo' : `${mode}_left`;
  const name = mode === 'solo' ? 'display-solo-primary.fish' : `display-primary-plus-${mode}-left.fish`;
  const root = process.env.SPACEWRIGHT_DISPLAY_PROFILES_ROOT || join(configRoot, 'displayprofiles');
  const path = join(root, name);
  await access(path, constants.R_OK | constants.X_OK).catch(() => { throw new Error(`display profile is missing or not executable: ${name}`); });
  if(!(await stat(path)).isFile()) throw new Error(`display profile is not a regular executable file: ${name}`);
  return profile;
}

function currentDesktopStatus({ includeSpaces = false } = {}) {
  assertNotCancelled();
  return readDesktopStatus({ deadline: Math.min(executionDeadline, Date.now() + 1500), signal: cancellation.signal, includeSpaces });
}

async function assertCurrentDesktop(snapshot) {
  if (!snapshot.desktop) return;
  const issue = desktopStateError(await currentDesktopStatus(), snapshot.desktop.displayLayout);
  if (issue) throw issue;
}

async function context(target, waitForDesktop = false, recoverDiscovery) {
  const configFile = existsSync(v3ConfigFile) ? v3ConfigFile : v2ConfigFile;
  if (!existsSync(configFile)) throw new Error(`portable configuration not found under ${configRoot}; run “spacewright configure” first`);
  const { config: portableConfig, machine, source } = await stableRead(configFile, machineFile);
  if(portableConfig.version !== (configFile === v3ConfigFile ? 3 : 2)) throw new Error('active configuration version does not match its filename');
  const validation = portableConfig.version === 3 ? validateV3(portableConfig) : validateV2(portableConfig);
  if (!validation.valid) throw new Error(`configuration is invalid:\n${validation.errors.join('\n')}`);
  const readSnapshot = async () => {
    const snapshot = await discover(machine);
    return recoverDiscovery ? recoverDiscovery(snapshot, { configFile, source, machine }) : snapshot;
  };
  let snapshot = await readSnapshot();
  if (waitForDesktop && snapshot.desktop) {
    const status = await waitForDesktopReady(currentDesktopStatus, { delay: sleep });
    if (desktopStateError(snapshot.desktop, status.displayLayout) || snapshot.completeness !== 'complete') {
      snapshot = await readSnapshot();
    }
    const issue = desktopStateError(snapshot.desktop, status.displayLayout);
    if (issue) throw issue;
  }
  assertExpectedTopology(snapshot, machine);
  const hardware = portableConfig.version === 3 ? await detectMacHardware({ deadline: executionDeadline, signal: cancellation.signal }) : null;
  const resolved = resolvePlanContext(portableConfig, { machine, hardware, snapshot, target, displayTransition: flags['mode-transition'] });
  if (flags['expected-setup'] && (resolved.resolution?.setupId !== flags['expected-setup']
    || resolved.resolution.hardwareProfileId !== flags['expected-hardware-profile'])) {
    throw new Error('current display setup changed; invoke the shortcut again to replan');
  }
  return { ...resolved, portableConfig, configFile, source, hardware, savedMachine: machine };
}

function parseTarget(values = positional) {
  if (flags.profile) return { kind: 'profile', id: String(flags.profile) };
  const id = values[0];
  const mode = values[1];
  if (!id) throw new Error('target is required; use a workspace id plus mode, a mode name, or --profile=<id>');
  if (['auto', 'solo', 'wide', 'tall'].includes(id) && !mode) return { kind: 'mode', id, mode: id };
  return { kind: 'workspace', id, mode };
}

function assertExpectedTopology(snapshot, machine) {
  if (!flags['expected-topology']) return;
  if (snapshot.unavailable || snapshot.missingQueries?.includes('displays')) throw new Error(snapshot.message || 'display discovery is unavailable');
  if (topologyKey(describeDisplays(snapshot, machine)) !== flags['expected-topology']) {
    throw new Error('current display setup changed; invoke the shortcut again to replan');
  }
}

async function livePlan(target = parseTarget(), frozen = null, snapshot = null, waitForDesktop = false, recoverDiscovery) {
  const value = frozen
    ? { ...frozen, snapshot: snapshot || await discover(frozen.machine) }
    : await context(target, waitForDesktop, recoverDiscovery);
  if (frozen && recoverDiscovery) value.snapshot = await recoverDiscovery(value.snapshot, {
    configFile: frozen.configFile, source: frozen.source, machine: frozen.savedMachine || frozen.machine
  });
  assertExpectedTopology(value.snapshot, value.machine);
  const displayProfile = flags['mode-transition'] && !value.displayPrepared ? await transitionProfile(target.mode) : null;
  const automatic = Boolean(value.resolution && (value.automatic || flags['expected-topology']));
  if (flags['recover-optional-ax'] && !value.resolution) throw new Error('--recover-optional-ax requires a confirmed v3 display setup');
  const planning = await planDesktop({ ...value, stateRoot, displayProfile,
    allowOptionalAxRecovery: automatic && !flags['no-reconcile'],
    allowSingleAxRecovery: flags['recover-optional-ax'] === true, automaticRecovery: !flags['no-reconcile'],
    signal: cancellation.signal });
  return { ...value, ...planning };
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printInspect(snapshot) {
  if (snapshot.unavailable) {
    console.error(`UNAVAILABLE  ${snapshot.message}`);
    return;
  }
  console.log(`snapshot=${snapshot.snapshotId}`);
  console.log(`displays=${snapshot.displays.length} spaces=${snapshot.spaces.length} windows=${snapshot.windows.length}`);
  for (const display of snapshot.displays) {
    console.log(`\nDISPLAY ${display.index} ${display.role || 'unbound'} ${display.uuid} ${display.frame.w}x${display.frame.h}`);
    for (const space of snapshot.spaces.filter((item) => item.display === display.index)) {
      const apps = snapshot.windows.filter((window) => window.space === space.index).map((window) => window.app);
      console.log(`  SPACE ${space.index} ${space.label || '(unlabeled)'} windows=${apps.length}${space.focused ? ' focused' : ''}`);
      for (const app of apps) console.log(`    ${app}`);
    }
  }
}

function printPlan(plan, comparison) {
  console.log(`plan=${plan.planId}`);
  console.log(`target=${plan.target.kind}:${plan.target.id}:${plan.target.mode}`);
  console.log(`snapshot=${plan.snapshotId}`);
  console.log(`status=${plan.executable ? 'executable' : 'blocked'} ${summarizeComparison(comparison)}`);
  for (const blocker of plan.blockers) console.log(`BLOCK   ${describeBlocker(blocker)}`);
  for (const warning of plan.warnings) {
    const details = warning.message || [warning.workspaceId, warning.role || warning.roles?.join(' / '),
      warning.rejectedReasons?.join(', ') || warning.reason].filter(Boolean).join(' ');
    console.log(`WARN    ${warning.code} ${details}`.trimEnd());
  }
  for (const item of comparison?.visibility || []) {
    if (item.visiblePercent === 0) console.log(`WARN    ${item.workspaceId}/${item.role} currently covered by ${item.coveringIds.join(', ')}`);
  }
  if (plan.optionalAxRecovery) {
    const apps = [...new Set(plan.optionalAxRecovery.windows.map(window => window.app))].join(', ');
    console.log(`RECOVER one guarded yabai restart if window references remain unavailable after observation: ${apps}`);
  }
  for (const layout of plan.adaptiveLayouts || []) {
    console.log(`LAYOUT  ${layout.workspaceId} ${layout.candidate || 'unavailable'} on ${layout.area.w}×${layout.area.h}`);
    for (const item of layout.rejected) console.log(item.needed ? `        ${item.id} needs ${item.needed.w}×${item.needed.h}` : `        ${item.id} blocked by ${item.message}`);
  }
  if (plan.executable && !plan.actions.length) console.log('OK      no changes required');
  for (const [index, action] of plan.actions.entries()) {
    const subject = action.workspaceId
      || action.mode
      || action.profile
      || (action.spaceIndex ? `space=${action.spaceIndex} display=${action.display}${action.label ? ` label=${action.label}` : ''}` : '');
    const retry = action.focusBeforeResize ? ' (focuses the hidden Space before resize)'
      : action.focusRetry === 'hidden_space_once' ? ' (may focus a hidden Space once to retry)' : '';
    console.log(`${String(index + 1).padStart(2, '0')}      ${action.type} ${subject} ${action.role || ''}`.trimEnd() + retry);
  }
  for (const step of plan.executionSteps || []) console.log(`RUN     spacewright ${step.command.join(' ')}`);
}

function describeBlocker(blocker) {
  if (blocker.message) return blocker.workspaceId && blocker.code?.startsWith('native_space_')
    ? blocker.workspaceId + ' ' + blocker.message : blocker.message;
  const subject = [blocker.workspaceId, blocker.role, blocker.appKey].filter(Boolean).join('/');
  const reasons = blocker.rejectedReasons?.length ? ` (${blocker.rejectedReasons.join(', ')})` : '';
  return `${blocker.code}${subject ? ` ${subject}` : ''}${reasons}`;
}

let executionLease = null;
async function acquireLock(runId) {
  const portableFile=existsSync(v3ConfigFile)?v3ConfigFile:v2ConfigFile;
  const budgets=existsSync(portableFile)?(await stableRead(portableFile,machineFile)).config.settings?.executionBudgets:undefined;
  executionLease = await acquireExecution(stateRoot, { runId, controller: 'state-cli', budgets, deadlineAt: new Date(executionDeadline).toISOString() });
  executionDeadline=Math.min(executionDeadline,new Date(executionLease.owner.deadlineAt).getTime());
  return executionLease.release;
}
async function runCommand(args, journal, journalFile, plannedStep, attempt = 0) {
  assertNotCancelled();
  const started = performance.now();
  const step = { ...plannedStep, attempt, status: 'running', command: ['spacewright', ...args], startedAt: new Date().toISOString() };
  journal.steps.push(step);
  if (plannedStep.action === 'display_profile') journal.effects.push({type:'display_profile',profile:args[1],attempted:true,reversible:false});
  await atomicWrite(journalFile, journal);
  const outputBuffers = {stdout:'',stderr:''};
  try {
    const result = await runBounded(executable, args, { deadline: executionDeadline, signal: cancellation.signal,
      env: { ...process.env, ...executionLease.env, SPACEWRIGHT_CONFIG_ROOT: configRoot, SPACEWRIGHT_STATE_ROOT: stateRoot,
        SPACEWRIGHT_EXECUTION_CONFIG: journal.effectiveConfigFile, SPACEWRIGHT_EXECUTION_ENVELOPE: journal.envelopeFile,
        SPACEWRIGHT_OPERATION_RUN_ID:journal.runId,
        SPACEWRIGHT_RUNTIME_GENERATION: journal.plan?.configDigest, WORKSPACE_DISABLE_YABAI_AUTO_RESTART: '1', WORKSPACE_SKIP_FINALIZATION: '1' },
      onChild: async (child) => { activeChild = child; await executionLease.trackChild(child); },
      onOutput: (stream, value) => {
        for (const line of value.split('\n').filter(Boolean)) journal.logs.push({ timestamp: new Date().toISOString(), stream, line });
        {
          outputBuffers[stream] += value;
          const lines = outputBuffers[stream].split('\n'); outputBuffers[stream] = lines.pop();
          for (const line of lines.filter((l) => l.startsWith('[MUTATION] '))) try { journal.effects.push(JSON.parse(line.slice(11))); } catch {}
        }
      }
    });
    step.status = result.code === 0 ? 'completed' : result.code === 124 ? 'timed_out' : result.code === 130 ? 'cancelled' : 'failed'; step.exitCode = result.code;
    return result.code;
  } catch (error) { step.status = error.code === 'SPACEWRIGHT_CANCELLED' ? 'cancelled' : error.code === 'SPACEWRIGHT_TIMEOUT' ? 'timed_out' : 'failed'; step.error = error.message; throw error; }
  finally {
    step.finishedAt = new Date().toISOString();
    step.durationMs = Math.round(performance.now() - started);
    journal.operations=await operationRecords(stateRoot,journal.runId);
    const operations=journal.operations.filter(r=>r.id);
    journal.effects=[...journal.effects.filter(e=>!operations.some(r=>r.windowId===e.windowId && r.type===e.type)),...operations];
    await atomicWrite(journalFile,journal);
  }
}

async function waitForDesktopStateToSettle(executionSteps) {
  if (executionSteps.some((step) => step.action === 'focus')) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
}

let activeChild = null;
let cancellationSignal = null;
const cancellation = new AbortController();
let executionDeadline = Number(process.env.SPACEWRIGHT_EXECUTION_DEADLINE_MS) || Date.now() + Number(flags['timeout-seconds'] || 120) * 1000;
function cancellationError() { return Object.assign(new Error(`operation cancelled by ${cancellationSignal || 'signal'}`), { code: 'SPACEWRIGHT_CANCELLED' }); }
function assertNotCancelled() {
  if (cancellationSignal) throw cancellationError();
  if (Date.now() >= executionDeadline) throw Object.assign(new Error('execution deadline exceeded'), { code: 'SPACEWRIGHT_TIMEOUT' });
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  cancellationSignal ||= signal;
  cancellation.abort(cancellationError());
  if(executionLease)void executionLease.cancel().catch(error=>process.stderr.write(`cancellation state write failed: ${error.message}\n`));
});

async function assertSavedConfiguration(initial, options) {
  assertNotCancelled();
  if ((existsSync(v3ConfigFile) ? v3ConfigFile : v2ConfigFile) !== initial.configFile) throw new Error('active configuration changed during execution; replan required');
  const currentConfig = await stableRead(initial.configFile, machineFile, options);
  if (currentConfig.source !== initial.source) throw new Error('configuration changed during execution; replan required');
  if (JSON.stringify(currentConfig.machine) !== JSON.stringify(initial.savedMachine || initial.machine)) throw new Error('machine generation changed during execution; replan required');
}

async function refreshAutoRuntime(initial) {
  const { portableConfig, savedMachine: machine, hardware, source } = initial;
  const path = join(configRoot, 'generated', 'runtime.json');
  // Use the same raw display fields as config-status, before snapshot normalization.
  const snapshot = await discoverDisplays({
    deadline: Math.min(executionDeadline, Date.now() + 5000), signal: cancellation.signal
  });
  if (snapshot.unavailable) throw new Error(snapshot.message);
  const inventory = displays => displays.map(({ uuid, index, frame, ...display }) =>
    [uuid, index, frame.x, frame.y, frame.w, frame.h, display.builtIn ?? display['is-built-in'] ?? false])
    .sort((a, b) => a[1] - b[1]);
  if (hash(inventory(snapshot.displays)) !== hash(inventory(initial.snapshot.displays))) {
    throw new Error('display configuration changed before Auto compilation; replan required');
  }
  const resolution = { machine, hardware, snapshot };
  const expected = generationDocument(portableConfig, resolution, source);
  const current = async () => {
    const runtime = await readJson(path, null).catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    return verifyRuntimeDocument(runtime, expected).ok;
  };
  if (await current()) {
    await assertSavedConfiguration(initial);
    return 'current';
  }
  return withConfigurationWrite(configRoot, async transaction => {
    await assertSavedConfiguration(initial, { ownedWrite: true });
    if (await current()) return 'current';
    const runtime = expected;
    await assertCurrentDesktop(initial.snapshot);
    await assertSavedConfiguration(initial, { ownedWrite: true });
    await assertExecutionAllowed(stateRoot, executionLease.env);
    assertNotCancelled();
    transaction.beginWrite();
    await atomicText(path, `${JSON.stringify(runtime, null, 2)}\n`);
    return 'refreshed';
  }, { trackWrites: true });
}

function assertLayoutContext(initial, snapshot, effects) {
  if (snapshot.desktop?.status === 'mission_control_active') throw desktopStateError(snapshot.desktop);
  if (snapshot.completeness !== 'complete') throw discoveryFailure(snapshot);
  if (initial.snapshot.desktop) {
    const issue = desktopStateError(snapshot.desktop, initial.snapshot.desktop.displayLayout);
    if (issue) throw issue;
  }
  assertExpectedTopology(snapshot, initial.machine);
  if (initial.resolution) {
    const connectedUuids = value => value.displays.filter(display => !display.ignored).map(display => display.uuid).sort();
    if (JSON.stringify(connectedUuids(initial.snapshot)) !== JSON.stringify(connectedUuids(snapshot))) {
      throw new Error('physical displays changed during execution; replan required');
    }
  }
  assertWorkspaceSpaceContinuity(initial.plan, snapshot, effects);
  for (const original of initial.plan.workspaces) {
    const beforeDisplay = initial.snapshot.displays.find((display) => display.role === original.displayRole);
    if (beforeDisplay && !snapshot.displays.some(display => display.uuid === beforeDisplay.uuid && JSON.stringify(display.frame) === JSON.stringify(beforeDisplay.frame))) {
      throw new Error('relevant display changed; replan required');
    }
  }
}

async function assertExecutionContext(initial,effects = [], beforeCleanup = false) {
  await assertSavedConfiguration(initial);
  const snapshot = await discover(initial.machine);
  assertLayoutContext(initial, snapshot, effects);
  const spaceLabelHints=Object.fromEntries(initial.plan.workspaces.filter(w=>w.targetSpace?.uuid).map(w=>[w.label,w.targetSpace.uuid]));
  const comparison = compareState(snapshot, initial.desired, initial.machine, {spaceLabelHints, displayPrepared: initial.displayPrepared,
    adaptiveMinimums: initial.activeMinimums, adaptiveRetentions: initial.adaptiveRetentions});
  const currentPlan = buildExecutionPlan(snapshot, initial.desired, comparison);
  const occupancyBlockers = currentPlan.blockers.filter(item => item.conflicts?.length
    && ['adaptive_window_retained', 'adaptive_space_move_blocked'].includes(item.code));
  if (occupancyBlockers.length) throw new Error(`${occupancyBlockers.map(describeBlocker).join('; ')}; replan required`);
  if (!sameSelection(currentPlan, initial.plan)) {
    throw Object.assign(new Error('planned windows or ownership changed; replan required'), { code: WINDOWS_CHANGED });
  }
  if (beforeCleanup && currentPlan.actions.some(a => ['move_window', 'ensure_space', 'move_space'].includes(a.type))) {
    throw new Error('unresolved window or Space placement before cleanup; replan required');
  }
  if(!currentPlan.executable)throw new Error(`execution preconditions changed: ${currentPlan.blockers.map(describeBlocker).join('; ')}; replan required`);
  return snapshot;
}

function sameSelection(a, b) {
  return JSON.stringify(a.selectedWindows) === JSON.stringify(b.selectedWindows);
}

async function sampleReplan(target, initial, effects, { allowPreparation = false } = {}) {
  const sandboxWindowIds = initial.sandboxWindowIds || new Set(initial.plan.selectedWindows.filter(window => window.workspaceId === '__sandbox').map(window => window.id));
  const frozen = { ...initial, sandboxWindowIds };
  let previous;
  for (let sample = 0; sample < 5; sample++) {
    await assertSavedConfiguration(initial);
    const snapshot = await discover(initial.machine);
    assertLayoutContext(initial, snapshot, effects);
    const next = await livePlan(target, frozen, snapshot);
    assertReplanSelections(initial, next, effects);
    if (!next.plan.executable) throw new Error(`automatic replan is blocked: ${next.plan.blockers.map(describeBlocker).join('; ')}`);
    if (!allowPreparation && next.plan.preparations.some(preparation => !preparation.bestEffort)) {
      throw new Error('a required window needs preparation after layout started');
    }
    if (previous === next.plan.planId) return next;
    previous = next.plan.planId;
    await sleep(150);
  }
  throw new Error('window state did not stabilize during automatic replan');
}

async function runLayout(context, journal, journalFile, attempt, recoverWindowChanges, observeSnapshot) {
  const isolated = new Set();
  for (const step of context.plan.executionSteps) {
    if (isolated.size && !independentPlacement(context, step, isolated)) {
      journal.steps.push({ ...step, attempt, status: 'deferred', reason: 'prior_workspace_failure' });
      continue;
    }
    assertNotCancelled();
    try {
      const cleanup = ['cleanup_workspace', 'finalize_mode'].includes(step.action)
        && context.plan.actions.some(action => action.type === 'remove_empty_space');
      const snapshot = await assertExecutionContext(context, journal.effects, cleanup);
      observeSnapshot?.(snapshot);
    } catch (error) {
      if (isolated.size) throw error;
      if (error.code === MISSION_CONTROL_ACTIVE) return MISSION_CONTROL_EXIT;
      if (observeSnapshot && error.code === 'SPACEWRIGHT_YABAI_QUERY_TIMEOUT') return YABAI_QUERY_TIMEOUT_EXIT;
      if (!recoverWindowChanges || error.code !== WINDOWS_CHANGED) throw error;
      journal.logs.push({ timestamp: new Date().toISOString(), stream: 'system', line: error.message });
      return WINDOWS_CHANGED_EXIT;
    }
    const previous = new Set(journal.effects.map(effect => effect.id));
    const exitCode = await runCommand(step.command, journal, journalFile, step, attempt);
    assertNotCancelled();
    if (exitCode !== 0) {
      if (isolated.size && ![1, 124, 130].includes(exitCode)) return 1;
      if (exitCode !== 1 || !recoverWindowChanges || !isolatedResizeFailure(context, step,
        journal.effects.filter(effect => effect.id && !previous.has(effect.id)))) return exitCode;
      isolated.add(step.workspaceId);
    }
  }
  // Never finalize, clean up, change focus or report success on a partial run.
  if (isolated.size) return 1;
  await waitForDesktopStateToSettle(context.plan.executionSteps);
  return 0;
}

// A display command may change geometry, but cannot authorize a new set of
// physical displays, Spaces, windows, owners or workspaces.
function assertDisplayPhaseContinuity(initial, next) {
  if (JSON.stringify(next.plan.selectedWindows) !== JSON.stringify(initial.plan.selectedWindows)) throw new Error('planned windows or ownership changed during display preparation');
  const physical = snapshot => snapshot.displays.map(d => ({ uuid: d.uuid, builtIn: d.builtIn })).sort((a,b) => a.uuid.localeCompare(b.uuid));
  if (JSON.stringify(physical(initial.snapshot)) !== JSON.stringify(physical(next.snapshot))) throw new Error('physical display identities changed during display preparation');
  const spaceIdentity = (space, snapshot) => ({ uuid: space.uuid, label: space.label, layout: space.layout,
    displayUuid: snapshot.displays.find(d => d.index === space.display)?.uuid });
  if (initial.plan.scope === 'mode' && JSON.stringify(initial.snapshot.spaces.map(s => s.uuid).sort()) !== JSON.stringify(next.snapshot.spaces.map(s => s.uuid).sort())) throw new Error('Space census changed during display preparation');
  for (const original of initial.plan.preconditions.spaces) {
    const current = next.snapshot.spaces.find(s => s.uuid === original.uuid);
    if (!current || JSON.stringify(spaceIdentity(original, initial.snapshot)) !== JSON.stringify(spaceIdentity(current, next.snapshot))) throw new Error('planned Space disappeared or changed during display preparation');
  }
  for (const original of initial.plan.workspaces) {
    const current = next.plan.workspaces.find(w => w.workspaceId === original.workspaceId);
    if (!current || current.targetSpace?.uuid !== original.targetSpace?.uuid || current.targetDisplay?.uuid !== original.targetDisplay?.uuid) throw new Error('planned Space or target display changed during display preparation');
  }
  const census = value => value.plan.preconditions.windows.map(w => ({ id: w.id, app: w.app, pid: w.pid,
    processFingerprint: w.processFingerprint, bundleId: w.bundleId, movable: w.movable, resizable: w.resizable,
    minimized: w.minimized, nativeFullscreen: w.nativeFullscreen,
    spaceUuid: value.snapshot.spaces.find(s => s.index === w.space)?.uuid,
    displayUuid: value.snapshot.displays.find(d => d.index === w.display)?.uuid })).sort((a,b) => a.id-b.id);
  if (JSON.stringify(census(initial)) !== JSON.stringify(census(next))) throw new Error('window census or ownership changed during display preparation');
  const scope = value => value.desired.workspaces.map(({ layout, adaptiveLayout, ...workspace }) => workspace);
  if (JSON.stringify(scope(initial)) !== JSON.stringify(scope(next))
    || JSON.stringify(initial.desired.contextualApps) !== JSON.stringify(next.desired.contextualApps)
    || (!initial.resolution && next.plan.configDigest !== initial.plan.configDigest)) throw new Error('execution scope changed during display preparation');
}

async function replanAfterDisplay(initial, target) {
  const deadline = Math.min(executionDeadline, Date.now() + 5000);
  let previous = null, stableSamples = 0;
  while (Date.now() < deadline) {
    await assertSavedConfiguration(initial);
    const snapshot = await discover(initial.machine, { deadline });
    assertNotCancelled();
    if (initial.snapshot.desktop && desktopStateError(snapshot.desktop)) {
      previous = null;
      stableSamples = 0;
      await sleep(150);
      continue;
    }
    if (snapshot.completeness !== 'complete') throw new Error(snapshot.message);
    const signature = JSON.stringify(snapshot.displays.map(d => ({ uuid:d.uuid,index:d.index,frame:d.frame,gridGeometry:d.gridGeometry,builtIn:d.builtIn })).sort((a,b) => a.uuid.localeCompare(b.uuid)));
    stableSamples = signature === previous ? stableSamples + 1 : 1;
    previous = signature;
    if (stableSamples >= Math.max(2, initial.config.settings?.topologyStableSamples || 3)) {
      const hardware = initial.resolution ? await detectMacHardware({ deadline, signal: cancellation.signal }) : null;
      const prepared = preparedDisplayContext(initial, snapshot, hardware);
      const next = await livePlan(target, prepared, prepared.snapshot);
      assertDisplayPhaseContinuity(initial, next);
      if (!next.plan.executable) throw new Error(`layout after display preparation is blocked: ${next.plan.blockers.map(describeBlocker).join('; ')}`);
      await assertSavedConfiguration(initial);
      return next;
    }
    await sleep(Math.min(150, Math.max(0, deadline - Date.now())));
  }
  throw Object.assign(new Error('display state did not stabilize before the preparation deadline'), { code: 'SPACEWRIGHT_TIMEOUT' });
}

function serviceCheckpointFile(runId) {
  if (!/^[0-9]+-[a-f0-9]{8}$/.test(runId)) throw new Error('invalid recovery checkpoint id');
  return join(stateRoot, 'service-recovery', `${runId}.json`);
}

async function assertNoPendingServiceRecovery() {
  const pending = await pendingServiceRecovery(stateRoot);
  if (pending) throw Object.assign(new Error(pending.message), { code: pending.code });
}

async function probeYabai(onChild) {
  const deadline = Math.min(executionDeadline, Date.now() + 5000);
  try {
    return await runBounded('yabai', ['-m', 'query', '--displays'], { deadline, signal: cancellation.signal, onChild });
  } catch (error) {
    if (error.code !== 'SPACEWRIGHT_TIMEOUT' || deadline === executionDeadline || cancellation.signal.aborted) throw error;
    return { code: 124, timedOut: true, stderr: error.message };
  }
}

async function readRecoveryConfiguration() {
  const configFile = existsSync(v3ConfigFile) ? v3ConfigFile : v2ConfigFile;
  const config = await stableRead(configFile, machineFile);
  return { ...config, configFile, digest: hash(config.source) };
}

async function assertRecoveryConfiguration(baseline) {
  const current = await readRecoveryConfiguration();
  if (current.configFile !== baseline.configFile || current.digest !== baseline.digest
    || JSON.stringify(current.machine) !== JSON.stringify(baseline.machine)) {
    throw new Error('configuration changed during Space label recovery');
  }
}

async function rememberLayout(context, snapshot, receipts) {
  try { await rememberVerifiedLayout(stateRoot, snapshot, context.plan, receipts); }
  catch (error) { process.stderr.write(`[WARN] Verified layout observations unavailable: ${error.message}\n`); }
  let checkpoint;
  try { checkpoint = createLabelCheckpoint(snapshot, hash(context.source)); }
  catch { return; } // Topologies with no safe label snapshot cannot seed cold recovery.
  try { await saveLabelCheckpoint(checkpoint); }
  catch (error) { process.stderr.write(`[WARN] Space label checkpoint unavailable: ${error.message}\n`); }
}

function nativeCheckpointFile(layout) {
  return join(stateRoot, 'yabai-label-checkpoints', `${hash(layout)}.json`);
}

async function saveLabelCheckpoint(checkpoint) {
  await atomicWrite(labelCheckpointFile, checkpoint);
  if (checkpoint.nativeLayout) await atomicWrite(nativeCheckpointFile(checkpoint.nativeLayout), checkpoint);
}

async function checkAutomaticRecoverySetup(checkpoint, baseline) {
  const hardware = await detectMacHardware({ deadline: executionDeadline, signal: cancellation.signal });
  const displays = checkpoint.displays.map((display, index) => ({
    ...display, index: index + 1, builtIn: checkpoint.builtInDisplayUuids?.includes(display.uuid)
  }));
  resolveV3(baseline.config, { machine: baseline.machine, hardware, snapshot: { displays } });
}

async function repairYabai(runId, machine, { resume, coldCheckpoint, expectedSnapshot, shouldRestart, beforeCommand = async () => {}, beforeRestart, waitForOverviewExit } = {}) {
  const checkpointFile = serviceCheckpointFile(resume || runId);
  const saved = resume ? await readJson(checkpointFile, null) : null;
  if (resume && !saved) throw new Error('yabai recovery checkpoint not found');
  const check = async () => { assertNotCancelled(); await assertExecutionAllowed(stateRoot, executionLease.env); await beforeCommand(); };
  const run = async (args, beforeExecute) => {
    await check();
    return runBounded('yabai', args, { env:{...process.env,...executionLease.env}, deadline:Math.min(executionDeadline,Date.now()+(beforeExecute ? 8500 : 5000)),
      signal:cancellation.signal, onChild:executionLease.trackChild, beforeExecute });
  };
  try {
    const operations = {
      discover: () => discover(machine), check,
      mutate:async (args, intent, verify) => {
        await check();
        return journalMutation({stateRoot,runId,intent:{...intent,arguments:args,attempted:true},run:()=>run(args),verify});
      },
      persist:value => atomicWrite(checkpointFile,value),
      consume:kind => consumeBudget(stateRoot,kind,{env:executionLease.env})
    };
    const cold = coldCheckpoint || (saved?.kind === 'cold_labels' ? saved : null);
    let result;
    if (cold) {
      if (resume && cold.status === 'saved') throw new Error('a cold recovery can only resume after restart was attempted');
      const baseline = await readRecoveryConfiguration();
      const coldCheck = async () => {
        await check();
        await assertRecoveryConfiguration(baseline);
      };
      result = await recoverUnresponsiveYabai({ ...operations, checkpoint: cold, configDigest: baseline.digest, check: coldCheck,
        discover: () => discover(baseline.machine),
        discoverSpaces: () => discoverFocusState(baseline.machine, {
          deadline: Math.min(executionDeadline, Date.now() + 3000), signal: cancellation.signal
        }),
        probe: async () => { await coldCheck(); return probeYabai(executionLease.trackChild); },
        mutate: async (...args) => { await coldCheck(); return operations.mutate(...args); },
        restart: async ({ armRestart, verifyRestart, checkpoint }) => {
          await coldCheck();
          const args = ['--restart-service'];
          let armed = false;
          try {
            await journalMutation({ stateRoot, runId, intent: { type: 'restart_yabai', arguments: args, attempted: true, reversible: false },
              run: () => run(args, async () => {
                await coldCheck();
                await beforeRestart?.();
                armed = true;
                await armRestart();
              }),
              verify: verifyRestart });
          } catch (error) {
            if (armed && error.commandNotReleased) await operations.persist(checkpoint);
            throw error;
          }
        }
      });
    } else {
      result = await recoverYabai({ ...operations, resume: saved, expectedSnapshot, shouldRestart, waitForOverviewExit,
        query:async args => { const result = await run(args); if(result.code) throw new Error(result.stderr || 'yabai settings query failed'); return result.stdout; }
      });
    }
    return result && { status:'completed', checkpointId:resume || runId, checkpoint:checkpointFile, ...result };
  } catch (error) {
    const pending = await readJson(checkpointFile, null).catch(() => ({ status: 'unknown' }));
    if (pending && !['saved', 'completed'].includes(pending.status)) {
      error.message += ` Recovery checkpoint: ${checkpointFile}; after resolving the cause, run spacewright repair-yabai --resume=${resume || runId}.`;
    }
    throw error;
  }
}

async function writeExecutionEnvelope(path, { plan, desired, machine, snapshot }, allowAdaptiveReplan = false) {
  await atomicWrite(path, { plan, desired, machine, allowAdaptiveReplan, ...(snapshot.desktop && { desktop: snapshot.desktop }) });
}

function stalePreview(expected, current, { includeSnapshot = !expected.planId, preconditionChanged = false } = {}) {
  const actual = { planId: current.plan.planId, configDigest: current.plan.configDigest, snapshotId: current.snapshot.snapshotId };
  const changed = Object.keys(actual).filter(key =>
    (key !== 'snapshotId' || includeSnapshot) && expected[key] && expected[key] !== actual[key]);
  if (preconditionChanged) changed.push('preconditions');
  if (!changed.length) return null;
  const labels = { planId: 'layout plan', configDigest: 'configuration', snapshotId: 'desktop snapshot', preconditions: 'layout preconditions' };
  const reviewed = Object.fromEntries(Object.keys(actual).filter(key => expected[key]).map(key => [key, expected[key]]));
  return { stale: true, exitCode: 75, expected: reviewed, actual, changed,
    reason: { code: 'plan_stale', message: `Preview expired: ${changed.map(key => labels[key]).join(', ')} changed. Preview again before running.` } };
}

function executionSummary(journal) {
  const comparison = journal.verification || journal.comparison;
  const drifts = comparison?.drifts || [];
  const selected = new Set(comparison?.matches.flatMap(match => match.selectedWindowIds || []));
  return {
    displays: journal.before?.displays.length,
    selectedWindows: selected.size,
    retainedWindows: new Set(comparison?.matches.flatMap(match => match.retainedWindowIds || [])).size,
    fullyPlaced: journal.status === 'completed' && journal.verification?.converged === true
      && !journal.layoutIssues.some(issue => ['skipped', 'occluded', 'constrained'].includes(issue.kind)),
    verified: journal.status === 'completed' && journal.verification?.converged === true,
    recovery: journal.serviceRecovery?.status,
    inactive: drifts.filter(item => item.code === 'workspace_inactive').map(item => item.workspaceId),
    unavailable: drifts.filter(item => item.code === 'optional_window_missing' && item.rejectedReasons?.length)
      .map(({ workspaceId, role, rejectedReasons }) => ({ workspaceId, role, reasons: rejectedReasons })),
    fallbacks: journal.layoutIssues.filter(issue => issue.kind === 'fallback').length,
    workspaces: journal.progress?.workspaces || [],
    skipped: journal.layoutIssues.filter(issue => issue.kind === 'skipped').length
  };
}

async function applyPlan(target) {
  let phaseStarted = performance.now();
  const runId = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const build = await buildIdentity(packageRoot);
  const releaseLock = await acquireLock(runId);
  const journalFile = join(stateRoot,'runs',`${runId}.json`);
  const parentRunId = process.env.SPACEWRIGHT_TRANSITION_RUN_ID;
  const transitionRunId = /^\d+-\d+-[a-f0-9]{8}$/.test(parentRunId || '') ? parentRunId : undefined;
  const timingsMs = {};
  const reference = { runId, transitionRunId, journal: journalFile, timingsMs };
  const journal = {formatVersion:2,runId,transitionRunId,...build,status:'preflight',phase:'preflight',createdAt:new Date().toISOString(),target,steps:[],logs:[],effects:[],exitCode:0,timingsMs};
  const finishPhase = () => {
    const phase = journal.phase.startsWith('display_') ? 'display' : journal.phase;
    const now = performance.now();
    timingsMs[phase] = (timingsMs[phase] || 0) + Math.round(now - phaseStarted);
    phaseStarted = now;
  };
  const enterPhase = phase => {
    if (journal.phase === phase) return;
    finishPhase();
    journal.phase = phase;
  };
  const allowSingle = flags['recover-optional-ax'] === true;
  const autoRecoveryEnabled = flags['recover-unresponsive-yabai'] === true;
  const retryDiscovery = !flags['no-reconcile'] && target.kind === 'mode'
    && (target.id === 'auto' || Boolean(flags['expected-setup'] && flags['expected-topology']))
    && !flags['mode-transition'] && !['expected-plan-id', 'expected-config-digest', 'expected-snapshot-id'].some(key => Object.hasOwn(flags, key));
  let serviceRestarted = false;
  let verificationCheckpoint;
  let checkpointEffects = new Set();
  let restartedDuringVerification = false;
  const changedSpaceMetadata = new Set(['ensure_space', 'label', 'set_space_layout',
    'recover_space_label', 'move_space', 'remove_empty_space', 'display_profile']);
  const recoveryFor = (stage, interrupted = false) => retryDiscovery ? async (snapshot, origin) => {
    if (!snapshot.queryTimeouts?.length && !interrupted) return snapshot;
    if (snapshot.completeness === 'complete') return snapshot;
    if (!autoRecoveryEnabled || !['displays', 'spaces', 'windows'].every(query => snapshot.queryTimeouts?.includes(query))) {
      const retry = await discover(origin.machine, { deadline: Date.now() + 2500 });
      if (retry.completeness !== 'complete') throw discoveryFailure(retry);
      return retry;
    }
    assertNotCancelled();
    const probe = await probeYabai(executionLease.trackChild);
    if (probe.code === 0) {
      // An intermittent interruption needs fresh observations, not a restart.
      const retry = await discover(origin.machine);
      if (retry.completeness === 'complete') return retry;
      throw new Error(retry.message || 'yabai discovery remains incomplete after retry');
    }
    assertYabaiUnresponsive(probe);
    if (serviceRestarted) throw new Error('yabai stopped responding after this Auto run used its one service restart');
    const baseline = await readRecoveryConfiguration();
    if (baseline.configFile !== origin.configFile || baseline.source !== origin.source
      || JSON.stringify(baseline.machine) !== JSON.stringify(origin.machine)) {
      throw new Error('configuration changed during Auto recovery; replan required');
    }
    if (baseline.config.version !== 3) throw new Error('Auto recovery requires a confirmed v3 setup');
    const readSpaceRoster = () => currentDesktopStatus({ includeSpaces: true });
    const native = await waitForDesktopReady(readSpaceRoster, { delay: sleep });
    if (stage === 'verification' && journal.effects.some(effect => changedSpaceMetadata.has(effect.type) && !checkpointEffects.has(effect.id))) {
      throw new Error('Auto changed Space metadata before yabai stopped responding; safe verification recovery requires a fresh checkpoint');
    }
    const checkpoint = stage === 'preflight'
      ? await readJson(nativeCheckpointFile(native.displayLayout), null) : verificationCheckpoint;
    if (!checkpoint?.nativeLayout || JSON.stringify(checkpoint.nativeLayout) !== JSON.stringify(native.displayLayout)) {
      throw new Error('no verified Space label checkpoint for the current display layout; save one while yabai is responsive');
    }
    labelRecoveryPreview(checkpoint, baseline.digest);
    assertNativeSpaceRoster(checkpoint, native);
    await checkAutomaticRecoverySetup(checkpoint, baseline);
    const beforeCommand = async () => {
      const issue = desktopStateError(await currentDesktopStatus(), checkpoint.nativeLayout);
      if (issue) throw issue;
      await assertRecoveryConfiguration(baseline);
    };
    journal.serviceRecovery = { status: 'running', stage, checkpointId: runId, checkpoint: serviceCheckpointFile(runId) };
    enterPhase('service_recovery');
    await atomicWrite(journalFile, journal);
    process.stderr.write(`==> Recover unresponsive yabai during ${stage} (at most one service restart)\n`);
    const beforeRestart = async () => {
      const [spaces, current] = await Promise.all([
        discoverSpaceMetadata({ deadline: Math.min(executionDeadline, Date.now() + 2000), signal: cancellation.signal })
          .catch(error => {
            assertNotCancelled();
            throw new Error('cannot verify current yabai Space labels and layout before an automatic restart', { cause: error });
          }),
        readSpaceRoster()
      ]);
      assertCurrentSpaceMetadata(checkpoint, spaces);
      const issue = desktopStateError(current, checkpoint.nativeLayout);
      if (issue) throw issue;
      assertNativeSpaceRoster(checkpoint, current);
      await assertRecoveryConfiguration(baseline);
    };
    try {
      const recovery = await repairYabai(runId, baseline.machine, { coldCheckpoint: checkpoint, beforeCommand, beforeRestart });
      serviceRestarted = true;
      restartedDuringVerification = stage === 'verification';
      journal.serviceRecovery = { ...recovery, stage };
    } catch (error) {
      if (error.code !== 'SPACEWRIGHT_YABAI_RESPONSIVE') throw error;
      journal.serviceRecovery = { status: 'skipped', stage, reason: 'yabai responded before restart' };
    }
    journal.operations = await operationRecords(stateRoot, runId);
    journal.effects = [...journal.effects, ...journal.operations.filter(effect => effect.id && !journal.effects.some(old => old.id === effect.id))];
    enterPhase(stage);
    await atomicWrite(journalFile, journal);
    const fresh = await discover(baseline.machine);
    if (fresh.completeness !== 'complete') throw new Error(fresh.message || 'yabai discovery remains incomplete after recovery');
    const issue = desktopStateError(fresh.desktop, native.displayLayout);
    if (issue) throw issue;
    await assertRecoveryConfiguration(baseline);
    return fresh;
  } : undefined;
  let failedPhase, remainingPlan;
  const finishRun = () => {
    finishPhase();
    if (failedPhase) journal.phase = failedPhase;
    journal.finishedAt = new Date().toISOString();
    if (journal.status === 'stale') return;
    journal.layoutIssues = layoutIssues(journal.verification || journal.comparison);
    for (const change of journal.windowChanges || []) {
      if (!journal.layoutIssues.some(issue => issue.workspaceId === change.workspaceId && issue.role === change.role)) {
        journal.layoutIssues.push({ kind: 'skipped', ...change,
          message: `${change.workspaceId}: ${change.app} window ${change.windowId} lost its Accessibility reference` });
      }
    }
    journal.progress = layoutProgress(journal, journal.plan, remainingPlan);
    const progress = journal.progress.confirmed;
    journal.layoutOutcome = journal.status !== 'completed'
      ? progress.placement.length || progress.other.length || progress.focus.length ? 'partial' : 'unverified'
      : journal.layoutIssues.some(issue => issue.kind === 'skipped') ? 'verified_with_skips'
        : journal.layoutIssues.length ? 'verified_with_warnings' : 'verified';
  };
  const terminal = () => ({
    ...reference, status: journal.status, phase: journal.phase, exitCode: journal.exitCode, error: journal.error,
    summary: executionSummary(journal),
    errorCode: journal.errorCode, layoutOutcome: journal.layoutOutcome, layoutIssues: journal.layoutIssues,
    progress: journal.progress, ...(journal.interruptions && { interruptions: journal.interruptions }),
    ...(journal.windowChange && { windowChange: journal.windowChange }),
    ...(journal.windowChanges && { windowChanges: journal.windowChanges })
  });
  try {
    await assertNoPendingServiceRecovery();
    await executionLease.trackJournal(journalFile);
    await atomicWrite(journalFile,journal);
    assertNotCancelled();
    let initial = await livePlan(target, null, null, true, recoveryFor('preflight'));
    assertNotCancelled();
    journal.plan=initial.plan;
    journal.configSourceSha256 = hash(initial.source);
    journal.setupId = initial.resolution?.setupId || null;
    journal.before=initial.snapshot;
    journal.comparison=initial.comparison;
    await atomicWrite(journalFile,journal);
    await assertSavedConfiguration(initial);
    if (initial.snapshot.completeness !== 'complete') throw new Error(initial.snapshot.message);
    const expected = {
      planId: flags['expected-plan-id'],
      configDigest: flags['expected-config-digest'],
      snapshotId: flags['expected-snapshot-id']
    };
    const reviewedPlan = Boolean(expected.planId || expected.configDigest || expected.snapshotId);
    const allowReconciliation = !reviewedPlan && !flags['no-reconcile'] && initial.plan.recovery.automaticAttempts > 0;
    const refreshWindows = ['mode', 'workspace'].includes(target.kind)
      && Boolean(initial.resolution && (initial.automatic || flags['expected-topology']))
      && allowReconciliation;
    if (refreshWindows) {
      initial.contextSnapshot = initial.snapshot;
      initial.sandboxWindowIds = new Set(initial.plan.selectedWindows.filter(window => window.workspaceId === '__sandbox').map(window => window.id));
    }
    const expired = stalePreview(expected, initial);
    if (expired) {
      journal.status = 'stale'; journal.exitCode = 75; finishRun();
      journal.preview = expired;
      await atomicWrite(journalFile, journal);
      return { ...reference, ...expired, phase: journal.phase, status: journal.status, plan: initial.plan, comparison: initial.comparison };
    }
    if (!initial.plan.executable) throw new Error(`plan ${initial.plan.planId} is blocked: ${initial.plan.blockers.map(describeBlocker).join(', ')}`);
    if (target.kind === 'mode' && initial.resolution && !flags['mode-transition']
      && (initial.automatic || flags['expected-topology'])) {
      journal.compiledRuntime = await refreshAutoRuntime(initial);
    }
    if (!initial.plan.actions.length) {
      journal.status = 'completed';
      journal.noop = true;
      journal.plan = initial.plan;
      journal.after = initial.snapshot;
      journal.verification = initial.comparison;
      finishRun();
      await atomicWrite(journalFile,journal);
      await rememberLayout(initial, initial.snapshot);
      return { ...terminal(), noop: true, plan: initial.plan, comparison: initial.comparison };
    }
    Object.assign(journal, {
      target: initial.plan.target,
      effectiveConfigFile: join(stateRoot, 'execution-context', `${runId}.runtime.json`),
      envelopeFile: join(stateRoot, 'execution-context', `${runId}.envelope.json`)
    });
    await atomicWrite(journal.effectiveConfigFile, initial.runtime);
    await writeExecutionEnvelope(journal.envelopeFile, initial);
    await executionLease.trackJournal(journalFile);
    await atomicWrite(journalFile, journal);
    let automaticReplanUsed = false;
    const preflight = await livePlan(target, refreshWindows ? initial : null, null, false, recoveryFor('preflight'));
    assertNotCancelled();
    const preflightStale = stalePreview(initial.plan, preflight, {
      includeSnapshot: Boolean(expected.snapshotId && !expected.planId),
      preconditionChanged: preflight.plan.preconditionDigest !== initial.plan.preconditionDigest
    });
    if (preflightStale) {
      if (refreshWindows && preflight.plan.configDigest === initial.plan.configDigest) {
        const next = await sampleReplan(target, initial, journal.effects, { allowPreparation: true });
        // A transient census that returns to the pinned plan did not use the
        // one replacement allowed for the run.
        if (next.plan.planId !== initial.plan.planId) {
          await consumeBudget(stateRoot, 'reconciliation', { env: executionLease.env });
          automaticReplanUsed = true;
          journal.planRelations = [{ phase: 'preflight_replan', fromPlanId: initial.plan.planId, toPlanId: next.plan.planId }];
        }
        initial = next;
        journal.plan = next.plan;
        journal.layoutBefore = next.snapshot;
        await writeExecutionEnvelope(journal.envelopeFile, next);
      } else {
        journal.status = 'stale'; journal.exitCode = 75; finishRun();
        journal.preflight = preflightStale.actual;
        journal.preview = preflightStale;
        journal.logs.push({ timestamp: journal.finishedAt, stream: 'system', line: 'preflight state changed after planning; no mutation was attempted' });
        await atomicWrite(journalFile, journal);
        return { ...reference, ...preflightStale, phase: journal.phase, status: journal.status, plan: initial.plan };
      }
    }
    journal.status = 'running';
    await atomicWrite(journalFile, journal);
    const displayStep = initial.plan.executionSteps.find(step => step.action === 'display_profile');
    if (displayStep) {
      await assertExecutionContext(initial, journal.effects);
      if(flags['mode-transition']) await transitionProfile(target.mode);
      await assertSavedConfiguration(initial);
      await assertExecutionAllowed(stateRoot, executionLease.env);
      assertNotCancelled();
      await assertCurrentDesktop(initial.snapshot);
      journal.displayPlan = initial.plan;
      enterPhase('display_started');
      process.stderr.write('==> Display profile started\n');
      journal.exitCode = await runCommand(displayStep.command, journal, journalFile, displayStep);
      assertNotCancelled();
      if (journal.exitCode !== 0) throw Object.assign(new Error(`display preparation command failed (${journal.exitCode}); layout was not attempted`), { code: journal.exitCode === 124 ? 'SPACEWRIGHT_TIMEOUT' : journal.exitCode === 130 ? 'SPACEWRIGHT_CANCELLED' : undefined });
      enterPhase('display_completed');
      process.stderr.write('==> Display profile completed; replan layout\n');
      await atomicWrite(journalFile, journal);
      const next = await replanAfterDisplay(initial, target);
      (journal.planRelations ||= []).push({ phase:'display',fromPlanId:initial.plan.planId,toPlanId:next.plan.planId,beforeSnapshotId:initial.snapshot.snapshotId,afterSnapshotId:next.snapshot.snapshotId });
      enterPhase('layout');
      if (next.plan.configDigest !== initial.plan.configDigest) {
        await atomicWrite(journal.effectiveConfigFile, next.runtime);
        journal.workspaceConfigurations = next.resolution.workspaceConfigurations;
      }
      initial = next; journal.plan = next.plan; journal.layoutBefore = next.snapshot;
      await writeExecutionEnvelope(journal.envelopeFile, next);
      await atomicWrite(journalFile, journal);
    }
    let serviceRecovered = serviceRestarted;
    for(let phase=0;initial.plan.preparations.length;phase++) {
      enterPhase('preparation');
      if(phase>=4)throw new Error('adapter preparation did not satisfy layout prerequisites');
      journal.preparationPlan ||= initial.plan;
      (journal.preparationPlans ||= []).push(initial.plan);
      const { preparations, optionalAxRecovery } = initial.plan;
      const observing=preparations.some(p=>p.type==='observe_space');
      journal.exitCode=await runCommand(['prepare-adapters'],journal,journalFile,{type:'preparation',action:'prepare_adapters',planId:initial.plan.planId});
      assertNotCancelled();
      let recovery = null;
      const requiredRecovery = observing && journal.exitCode === AX_UNAVAILABLE_EXIT;
      let observed = null;
      let optionalWindows = [];
      if (!reviewedPlan && !serviceRecovered && journal.exitCode === 0 && optionalAxRecovery) {
        observed = await discover(initial.machine);
        assertExpectedTopology(observed, initial.machine);
        optionalWindows = optionalAxRecoveryWindows(preparations, observed, { allowSingle });
        if (optionalWindows.length) {
          try {
            recoveryPreview(observed);
          } catch (error) {
            journal.serviceRecovery = { status: 'skipped', reason: error.message, windows: optionalWindows };
            optionalWindows = [];
          }
        }
      }
      if (!serviceRecovered && (requiredRecovery || optionalWindows.length)) {
        await assertSavedConfiguration(initial);
        if (requiredRecovery && !preparations.some(p=>p.type==='observe_space' && p.fallback?.type==='restart_yabai')) throw new Error('service recovery was not declared in the plan');
        process.stderr.write('==> Recover yabai window references (at most one service restart)\n');
        journal.serviceRecovery = {checkpointId:runId,checkpoint:serviceCheckpointFile(runId),status:'running'};
        if (optionalWindows.length) journal.serviceRecovery.windows = optionalWindows;
        enterPhase('service_recovery');
        await atomicWrite(journalFile,journal);
        recovery = await repairYabai(runId, initial.machine, {
          expectedSnapshot: observed || initial.snapshot,
          shouldRestart: requiredRecovery ? undefined : snapshot => optionalAxRecoveryWindows(preparations, snapshot, { allowSingle }).length > 0,
          waitForOverviewExit: retryDiscovery && allowReconciliation && initial.snapshot.desktop ? async () => {
            journal.serviceRecovery.interruption = MISSION_CONTROL_ACTIVE;
            await atomicWrite(journalFile, journal);
            process.stderr.write('==> Waiting for Mission Control to close before restoring Space settings\n');
            await waitForDesktopReady(currentDesktopStatus, {
              delay: sleep, samples: 20, expectedLayout: initial.snapshot.desktop.displayLayout
            });
            await assertSavedConfiguration(initial);
          } : undefined,
          beforeCommand: async () => {
            await assertSavedConfiguration(initial);
            await assertCurrentDesktop(initial.snapshot);
          }
        });
        enterPhase('preparation');
        observed = null;
        if (recovery) {
          serviceRecovered = true; serviceRestarted = true; journal.serviceRecovery.status = 'completed'; journal.exitCode = 0;
          journal.operations = await operationRecords(stateRoot,runId);
          journal.effects = [...journal.effects,...journal.operations.filter(r=>r.id && !journal.effects.some(e=>e.id===r.id))];
        } else {
          journal.serviceRecovery.status = 'skipped';
          journal.serviceRecovery.reason = 'optional window references no longer qualify for service recovery';
        }
      }
      if(journal.exitCode!==0) {
        const detail = journal.exitCode === AX_UNAVAILABLE_EXIT
          ? 'yabai window references remain unavailable after bounded recovery; check Accessibility permission and the affected apps, then run spacewright repair-yabai'
          : [...journal.logs].reverse().find(l=>l.stream==='stderr' && l.line.startsWith('SpaceWright:'))?.line || 'explicit adapter preparation failed';
        throw Object.assign(new Error(`${detail}; layout was not attempted`),{code:journal.exitCode===124?'SPACEWRIGHT_TIMEOUT':journal.exitCode===130?'SPACEWRIGHT_CANCELLED':undefined});
      }
      initial.attemptedOptionalWindows ||= new Set();
      for(const preparation of preparations.filter(p=>p.bestEffort)) initial.attemptedOptionalWindows.add(`${preparation.workspaceId}:${preparation.role}:${preparation.type}`);
      await assertSavedConfiguration(initial);
      const next=await livePlan(target,initial,observed);
      if(!next.plan.executable)throw new Error(next.plan.blockers.map(describeBlocker).join('; '));
      if (reviewedPlan && initial.plan.adaptiveLayouts?.some(layout => {
        const current = next.plan.adaptiveLayouts?.find(item => item.workspaceId === layout.workspaceId);
        return !current || current.candidate !== layout.candidate || JSON.stringify(current.regions) !== JSON.stringify(layout.regions);
      })) throw new Error('adaptive layout changed during preparation; preview the current layout again');
      for (const preparation of preparations.filter(item => item.verifyOriginalSelection)) {
        const match = next.plan.selectedWindows.find(window => window.workspaceId === preparation.workspaceId && window.role === preparation.role);
        if (!sameWindowIdentity(preparation.window, match)) throw new Error('Thunderbird primary window changed during title observation; invoke Auto again');
      }
      if(!recovery && next.plan.preparations.some(p=>!p.bestEffort)
        && (!observing || next.plan.preparations.some(p=>p.type==='observe_space' && !p.bestEffort)))
        throw new Error('adapter preparation did not satisfy layout prerequisites');
      (journal.planRelations ||= []).push({phase:recovery?'service_recovery':'preparation',fromPlanId:initial.plan.planId,toPlanId:next.plan.planId,before:initial.plan.selectedWindows,after:next.plan.selectedWindows});
      initial=next;journal.plan=next.plan;journal.layoutBefore=next.snapshot;
      await writeExecutionEnvelope(journal.envelopeFile, next);
      await atomicWrite(journalFile,journal);
    }
    const observeLayout = retryDiscovery ? snapshot => {
      if (!autoRecoveryEnabled || serviceRestarted) return;
      verificationCheckpoint = null;
      try {
        verificationCheckpoint = createLabelCheckpoint(snapshot, hash(initial.source));
        checkpointEffects = new Set(journal.effects.filter(effect => effect.id && effect.status === 'verified_success').map(effect => effect.id));
      } catch {} // A later safe observation can seed recovery again.
    } : undefined;
    const verifyLayout = async (interrupted = false) => {
      const recovery = journal.exitCode === 0 || interrupted ? recoveryFor('verification', interrupted) : undefined;
      let retried = false;
      const verified = await livePlan(target, initial, null, false, recovery && (async (snapshot, origin) => {
        retried = snapshot.queryTimeouts?.length > 0 && snapshot.completeness !== 'complete';
        return recovery(snapshot, origin);
      }));
      if (interrupted || retried || restartedDuringVerification) {
        await assertSavedConfiguration(initial);
        assertLayoutContext(initial, verified.snapshot, journal.effects);
        if (!sameSelection(verified.plan, initial.plan)) throw new Error('planned windows or ownership changed after yabai recovery; replan required');
        if (!verified.plan.executable || (interrupted && verified.plan.preparations.length)) {
          throw new Error('remaining layout is blocked after yabai recovery; replan required');
        }
      }
      return verified;
    };
    enterPhase('layout');
    if (initial.plan.actions.some(action => action.adaptive || action.observeGridMinimum)) {
      await writeExecutionEnvelope(journal.envelopeFile, initial, allowReconciliation && !automaticReplanUsed);
    }
    journal.exitCode = await runLayout(initial, journal, journalFile, 0, refreshWindows && !automaticReplanUsed, observeLayout);
    initial.sandboxGeometryRetained = journal.operations?.filter(item => item.type === 'sandbox_geometry_retained');
    assertNotCancelled();
    if (journal.exitCode !== 0) failedPhase = journal.phase;
    enterPhase('verification');
    const replanMinimum = journal.exitCode === ADAPTIVE_MINIMUM_EXIT && allowReconciliation && !automaticReplanUsed;
    const adaptiveEvidence = replanMinimum ? journal.operations.filter(item =>
      ['adaptive_minimum', 'adaptive_retention'].includes(item.type)) : [];
    if (replanMinimum) {
      initial.activeMinimums = [...adaptiveEvidence.filter(item => item.type === 'adaptive_minimum'), ...initial.activeMinimums];
      initial.adaptiveRetentions = adaptiveEvidence.filter(item => item.type === 'adaptive_retention');
    }
    if (replanMinimum && !initial.sandboxWindowIds) {
      initial.sandboxWindowIds = new Set(initial.plan.selectedWindows.filter(window => window.workspaceId === '__sandbox').map(window => window.id));
    }
    const layoutInterrupted = retryDiscovery && [YABAI_QUERY_TIMEOUT_EXIT, YABAI_MUTATION_TIMEOUT_EXIT].includes(journal.exitCode);
    let verification;
    let missionControlInterrupted = journal.exitCode === MISSION_CONTROL_EXIT;
    if (!missionControlInterrupted) {
      verification = await verifyLayout(layoutInterrupted);
      missionControlInterrupted = verification.snapshot.desktop?.status === 'mission_control_active';
    }
    if (missionControlInterrupted) {
      const interruption = { code: MISSION_CONTROL_ACTIVE, phase: failedPhase || journal.phase, status: 'waiting' };
      (journal.interruptions ||= []).push(interruption);
      await atomicWrite(journalFile, journal);
      try {
        if (!allowReconciliation || automaticReplanUsed || !initial.snapshot.desktop) {
          throw desktopStateError({ status: 'mission_control_active' });
        }
        await waitForDesktopReady(currentDesktopStatus, { delay: sleep, expectedLayout: initial.snapshot.desktop.displayLayout });
        verification = await sampleReplan(target, initial, journal.effects);
        interruption.status = 'desktop_ready';
        journal.exitCode = 0;
        failedPhase = undefined;
      } catch (error) {
        interruption.status = 'stopped';
        interruption.reason = error.message;
        throw error;
      }
    }
    remainingPlan = verification.plan;
    if (layoutInterrupted && (verification.comparison.converged || (allowReconciliation && !automaticReplanUsed))) {
      journal.exitCode = 0;
      failedPhase = undefined;
    }
    assertNotCancelled();
    journal.after = verification.snapshot;
    journal.verification = verification.comparison;
    const windowChange = journal.exitCode === WINDOWS_CHANGED_EXIT || journal.exitCode === 0 && !sameSelection(verification.plan, initial.plan);
    const recoverWindowChange = refreshWindows && windowChange;
    if (reviewedPlan && journal.exitCode === 0 && (windowChange || !verification.comparison.converged)) {
      throw new Error('reviewed layout changed after execution; preview the current layout again');
    }
    const reconcileGeometry = journal.exitCode === 0 && !windowChange && !verification.comparison.converged
      && verification.plan.executable && verification.plan.actions.length;
    if (replanMinimum) {
      await assertSavedConfiguration(initial);
      assertLayoutContext(initial, verification.snapshot, journal.effects);
      if (!adaptiveEvidence.length || adaptiveEvidence.some(observation => {
        const workspace = verification.plan.workspaces.find(item => item.workspaceId === observation.workspaceId);
        return !workspace?.targetDisplay || JSON.stringify(adaptiveArea(workspace.targetDisplay)) !== JSON.stringify(observation.area);
      })) throw new Error('usable display area changed while adapting to the observed size');
      for (const observation of adaptiveEvidence) {
        const window = verification.snapshot.windows.find(item => item.id === observation.identity.id);
        const space = verification.snapshot.spaces.find(item => item.index === window?.space);
        const display = verification.snapshot.displays.find(item => item.index === window?.display);
        if (!sameAdaptiveWindowIdentity(observation.identity, window) || !window.frameVerified
          || space?.uuid !== observation.spaceUuid || display?.uuid !== observation.displayUuid
          || JSON.stringify(window.frame) !== JSON.stringify(observation.frame)) {
          throw new Error('observed window or its position changed while adapting; run the layout again');
        }
      }
      if (!verification.plan.executable) throw new Error(verification.plan.blockers.map(describeBlocker).join('; '));
      if (verification.plan.preparations.length || verification.plan.selectedWindows.some(window =>
        !initial.plan.selectedWindows.some(old => old.workspaceId === window.workspaceId && old.role === window.role && sameWindowIdentity(old, window)))
        || initial.plan.selectedWindows.some(old => !verification.plan.selectedWindows.some(window => window.id === old.id)
          && !verification.comparison.matches.some(match => match.workspaceId === old.workspaceId && match.role === old.role
            && match.retainedWindowIds?.includes(old.id)
            && sameWindowIdentity(old, verification.snapshot.windows.find(window => window.id === old.id))))) {
        throw new Error('planned windows or ownership changed while adapting to the observed size');
      }
    }
    if (allowReconciliation && !automaticReplanUsed && (replanMinimum || recoverWindowChange || reconcileGeometry)) {
      enterPhase('reconciliation');
      await consumeBudget(stateRoot, 'reconciliation', { env: executionLease.env });
      const next = recoverWindowChange && !missionControlInterrupted ? await sampleReplan(target, initial, journal.effects) : verification;
      const reconciliation = { type: 'reconciliation', status: 'running', startedAt: new Date().toISOString(),
        reason: replanMinimum ? adaptiveEvidence[0].type === 'adaptive_minimum' ? 'observed_window_minimum' : 'unconfirmed_optional_resize'
          : missionControlInterrupted ? 'mission_control_interrupted' : layoutInterrupted ? 'yabai_interrupted' : recoverWindowChange ? 'window_state_changed' : 'remaining_layout', remaining: next.comparison.counts, planId: next.plan.planId };
      if (recoverWindowChange) {
        const lostAx = initial.plan.selectedWindows.filter(window => !next.plan.selectedWindows.some(current => current.id === window.id)
          && next.snapshot.windows.some(current => current.id === window.id && current.hasAxReference === false));
        if (lostAx.length) journal.windowChanges = lostAx.map(window => ({
          windowId: window.id, app: window.app, workspaceId: window.workspaceId, role: window.role, reason: 'ax_unavailable'
        }));
      }
      journal.steps.push(reconciliation);
      journal.reconciliationPlan = next.plan;
      (journal.planRelations ||= []).push({phase:'reconciliation',fromPlanId:initial.plan.planId,toPlanId:next.plan.planId});
      await writeExecutionEnvelope(journal.envelopeFile, next);
      await atomicWrite(journalFile, journal);
      failedPhase = undefined;
      journal.exitCode = await runLayout(next, journal, journalFile, 1, false, observeLayout);
      if (journal.exitCode !== 0) failedPhase = journal.phase;
      if (journal.exitCode === MISSION_CONTROL_EXIT) {
        (journal.interruptions ||= []).push({ code: MISSION_CONTROL_ACTIVE, phase: failedPhase, status: 'stopped' });
        throw desktopStateError({ status: 'mission_control_active' });
      }
      initial = next;
      initial.sandboxGeometryRetained = journal.operations?.filter(item => item.type === 'sandbox_geometry_retained');
      enterPhase('verification');
      const reconciliationInterrupted = retryDiscovery && [YABAI_QUERY_TIMEOUT_EXIT, YABAI_MUTATION_TIMEOUT_EXIT].includes(journal.exitCode);
      verification = await verifyLayout(reconciliationInterrupted);
      remainingPlan = verification.plan;
      if (verification.snapshot.desktop?.status === 'mission_control_active') {
        (journal.interruptions ||= []).push({ code: MISSION_CONTROL_ACTIVE, phase: journal.phase, status: 'stopped' });
        throw desktopStateError(verification.snapshot.desktop);
      }
      if (missionControlInterrupted) journal.interruptions[0].status = journal.exitCode === 0 && verification.comparison.converged ? 'resumed' : 'stopped';
      if (reconciliationInterrupted && verification.comparison.converged) {
        journal.exitCode = 0;
        failedPhase = undefined;
      }
      assertNotCancelled();
      journal.after = verification.snapshot;
      journal.verification = verification.comparison;
      reconciliation.status = journal.exitCode === 0 && verification.comparison.converged
        && sameSelection(verification.plan, initial.plan) ? 'completed' : 'failed';
      reconciliation.exitCode = reconciliation.status === 'completed' ? 0 : journal.exitCode || 1;
      reconciliation.finishedAt = new Date().toISOString();
    }
    journal.status = journal.exitCode === 0 && journal.verification.converged && sameSelection(verification.plan, initial.plan) ? 'completed' : 'failed';
    if (journal.status === 'failed' && journal.exitCode === 0) journal.exitCode = 1;
    if (journal.exitCode === 124) journal.status = 'timed_out';
    if (journal.exitCode === 130) journal.status = 'cancelled';
    if (journal.status !== 'completed') journal.error = [...journal.logs].reverse().find(l=>l.stream==='stderr' && l.line.startsWith('SpaceWright:'))?.line
      || (!sameSelection(verification.plan, initial.plan) ? 'selected windows changed during final verification'
        : `layout verification did not converge: ${journal.verification.drifts.filter(d=>d.severity!=='warning').map(d=>d.code).join(', ')}`);
    if (journal.status !== 'completed') {
      const failure = journal.effects.findLast(item => item.errorCode === 'SPACEWRIGHT_FOCUS_PENDING');
      if (failure && journal.exitCode === 1) journal.errorCode = failure.errorCode;
    }
    finishRun();
    await atomicWrite(journalFile, journal);
    if (journal.status === 'completed') await rememberLayout(initial, journal.after, initial.sandboxGeometryRetained);
    return { ...terminal(), plan: initial.plan, verification: journal.verification };
  } catch (error) {
    const status = error.code === 'SPACEWRIGHT_CANCELLED' ? 'cancelled' : error.code === 'SPACEWRIGHT_TIMEOUT' ? 'timed_out' : 'failed';
    const exitCode = status === 'cancelled' ? 130 : status === 'timed_out' ? 124 : 1;
    if (journal && journalFile) {
      const interruptedStep = [...journal.steps].reverse().find((step) => step.status === 'running');
      if (interruptedStep) interruptedStep.status = status;
      journal.status = status; journal.exitCode = exitCode; finishRun();
      journal.error = error.message; journal.errorCode = error.code;
      if (error.windowChange) journal.windowChange = error.windowChange;
      if (journal.serviceRecovery?.status === 'running') {
        journal.serviceRecovery.status = 'failed';
        journal.operations = await operationRecords(stateRoot, runId).catch(() => journal.operations);
      }
      journal.logs.push({ timestamp: journal.finishedAt, stream: 'system', line: error.message });
      try { await atomicWrite(journalFile, journal); }
      catch (writeError) { process.stderr.write(`terminal journal write failed: ${writeError.message}; run=${runId} status=${status}\n`); }
    }
    if (status === 'failed' && !journal) throw error;
    return terminal();

  } finally {
    await releaseLock();
    if (journal?.effectiveConfigFile) await rm(journal.effectiveConfigFile,{force:true});
    if (journal?.envelopeFile) await rm(journal.envelopeFile,{force:true});
  }
}

async function recoveryCommand(exe, args) {
  assertNotCancelled();
  const result = await runBounded(exe, args, { deadline: Math.min(executionDeadline, Date.now() + 3000), signal: cancellation.signal,
    onChild: async (child) => { activeChild = child; await executionLease.trackChild(child); } });
  if (result.code) throw new Error(result.stderr || `recovery command failed (${result.code})`);
}

async function recoveryMoveCheck(snapshot, candidates) {
  // A vanished original Space is an explicit skip. No backend check
  // or mutation is needed when every recovery target has disappeared.
  if (!candidates.some(c => snapshot.spaces.some(s => s.uuid === c.spaceUuid))) return [];
  if (snapshot.completeness !== 'complete') throw discoveryFailure(snapshot);
  if (!snapshot.desktop || !needsSpaceMoveCompatibility) return [];
  const moves = [];
  for (const { window, spaceUuid } of candidates) {
    const current = snapshot.windows.find(w => w.id === window.id);
    const space = snapshot.spaces.find(s => s.uuid === spaceUuid);
    if (!sameWindowIdentity(window, current) || !space || current.space === space.index && current.display === space.display) continue;
    moves.push({ windowId: window.id, spaceUuid, targetDisplayUuid: snapshot.displays.find(d => d.index === space.display)?.uuid });
  }
  return checkSpaceMoves(snapshot, moves, () => currentDesktopStatus({ includeSpaces: true }),
    { deadline: Math.min(executionDeadline, Date.now() + 2000), signal: cancellation.signal });
}

async function restoreRun(runId) {
  if (!/^[0-9]+-[a-f0-9]{8}$/.test(runId)) throw new Error('invalid run id; expected the id printed by “spacewright apply”');
  const journalFile = join(stateRoot, 'runs', `${runId}.json`);
  const journal = await readJson(journalFile, null);
  if (!journal?.before) throw new Error(`run ${runId} has no recovery snapshot`);
  const candidates=recoveryCandidates(journal);
  const recoverableWindowIds = new Set(candidates.map(c=>c.window.id));
  if (flags['dry-run']) {
    const current = await discover();
    if (current.unavailable) throw new Error(current.message);
    const blockers = await recoveryMoveCheck(current, candidates);
    if (blockers.length) process.exitCode = 1;
    const currentIds = new Set(candidates.filter(({window:w})=>sameWindowIdentity(w,current.windows.find(c=>c.id===w.id))).map(c=>c.window.id));
    return { dryRun: true, mutates: false, blockers, executable: !blockers.length, runId, snapshotId: current.snapshotId, windowIds: [...recoverableWindowIds].filter((id) => currentIds.has(id)), missingWindowIds: [...recoverableWindowIds].filter((id) => !currentIds.has(id)) };
  }
  const recoveryId = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const releaseLock = await acquireLock(recoveryId);
  const recoveryFile = join(stateRoot, 'runs', `${recoveryId}.json`);
  const result = { runId, recoveryId, status: 'running', restored: [], skipped: [], failed: [], nonrecoverable: (journal.effects || []).filter((e) => !e.windowId) };
  const recoveryJournal = { formatVersion: 2, runId: recoveryId, kind: 'recovery', sourceRunId: runId, status: 'running', createdAt: new Date().toISOString(), steps: [], result };
  try {
    assertNotCancelled();
    await executionLease.trackJournal(recoveryFile);
    await atomicWrite(recoveryFile, recoveryJournal);
    const current = await discover();
    assertNotCancelled();
    if (current.unavailable) throw new Error(current.message);
    const blockers = await recoveryMoveCheck(current, candidates);
    if (blockers.length) throw new Error(blockers.map(describeBlocker).join('; '));
    const currentSpacesByUuid = new Map(current.spaces.map((space) => [space.uuid, space]));
    const currentWindows = new Map(current.windows.map((window) => [window.id, window]));
    for (const {window,spaceUuid} of candidates) {
      assertNotCancelled();
      const step = { windowId: window.id, status: 'running', startedAt: new Date().toISOString() };
      recoveryJournal.steps.push(step);
      await atomicWrite(recoveryFile, recoveryJournal);
      if (!currentWindows.has(window.id)) { step.status = 'skipped'; step.reason = 'window no longer exists'; result.skipped.push({ windowId: window.id, reason: step.reason }); await atomicWrite(recoveryFile, recoveryJournal); continue; }
      const liveWindow = currentWindows.get(window.id);
      if (!sameWindowIdentity(window,liveWindow)) {
        step.status = 'skipped'; step.reason = 'window identity changed'; result.skipped.push({ windowId: window.id, reason: step.reason }); continue;
      }
      const beforeSpace = {uuid:spaceUuid};
      const targetSpace = beforeSpace ? currentSpacesByUuid.get(beforeSpace.uuid) : null;
      if (!targetSpace) { step.status = 'skipped'; step.reason = 'original Space no longer exists'; result.skipped.push({ windowId: window.id, reason: step.reason }); await atomicWrite(recoveryFile, recoveryJournal); continue; }
      try {
        const restored = await restoreWindow(window, beforeSpace.uuid, { discover, run: recoveryCommand,
          prepareMove: async (snapshot, space) => {
            if (!needsSpaceMoveCompatibility || !snapshot.desktop) return null;
            const desktop = await currentDesktopStatus({ includeSpaces: true });
            const issue = desktopStateError(desktop, snapshot.desktop.displayLayout);
            if (issue) throw issue;
            const targetDisplayUuid = snapshot.displays.find(display => display.index === space.display)?.uuid;
            if (!Number.isSafeInteger(space.managedId)) throw new Error('missing current yabai managed Space ID');
            return prepareSpaceMove(desktop, { spaceUuid, targetDisplayUuid, windowId: window.id, expectedManagedId: space.managedId },
              { deadline: executionDeadline, signal: cancellation.signal, requireNative: true });
          },
          confirmMove: verify => confirmDesktopMutation(snapshot => {
            const issue = current.desktop && desktopStateError(snapshot.desktop, current.desktop.displayLayout);
            if (issue) throw issue;
            return verify(snapshot);
          }, discover, { check: assertNotCancelled, poll: () => consumeBudget(stateRoot, 'confirmation', { env: executionLease.env }) }),
          beforeCommand: async (args, move) => {
            step.commands ||= [];
            step.commands.push({ args, status: 'attempted_unknown', identity: window, spaceUuid,
              ...(move && { backend: move.backend, managedId: move.managedId }) });
            await atomicWrite(recoveryFile, recoveryJournal);
            assertNotCancelled();
          },
          afterCommand:async(args,verified)=>{const command=step.commands.at(-1);command.exitCode=0;command.status=verified?'verified_success':'failed';await atomicWrite(recoveryFile,recoveryJournal);} });
        step.attempted = restored.attempted;
        step.status = 'completed'; result.restored.push(window.id);
      } catch (error) {
        if (['SPACEWRIGHT_CANCELLED','SPACEWRIGHT_TIMEOUT'].includes(error.code)) throw error;
        if (error.code === 'SPACEWRIGHT_RECOVERY_SKIP') { step.status = 'skipped'; step.reason = error.message; result.skipped.push({windowId:window.id,reason:error.message}); continue; }
        step.status = 'failed'; step.error = error.message; result.failed.push({ windowId: window.id, error: error.message });
        const command = step.commands?.at(-1);
        if (command?.status === 'attempted_unknown' && command.args[3] === '--space') {
          step.finishedAt = new Date().toISOString();
          for (const pending of candidates.slice(recoveryJournal.steps.length)) {
            result.skipped.push({ windowId: pending.window.id, reason: 'earlier move unconfirmed' });
          }
          break;
        }
      }
      step.finishedAt = new Date().toISOString();
      await atomicWrite(recoveryFile, recoveryJournal);
    }
    result.status = result.failed.length || result.skipped.length ? (result.restored.length ? 'partial' : result.failed.length ? 'failed' : 'skipped') : 'completed';
    recoveryJournal.status = result.status; recoveryJournal.finishedAt = new Date().toISOString();
    await atomicWrite(recoveryFile, recoveryJournal);
    return result;
  } catch (error) {
    recoveryJournal.status = error.code === 'SPACEWRIGHT_CANCELLED' ? 'cancelled' : error.code === 'SPACEWRIGHT_TIMEOUT' ? 'timed_out' : 'failed';
    recoveryJournal.finishedAt = new Date().toISOString();
    recoveryJournal.error = error.message;
    const interruptedStep = [...recoveryJournal.steps].reverse().find((step) => step.status === 'running');
    if (interruptedStep) { interruptedStep.status = recoveryJournal.status; interruptedStep.finishedAt = recoveryJournal.finishedAt; }
    result.status = recoveryJournal.status;
    try{await atomicWrite(recoveryFile,recoveryJournal);}
    catch(writeError){process.stderr.write(`terminal recovery journal unavailable: ${writeError.message}; run=${recoveryId} status=${result.status} lastWindow=${interruptedStep?.windowId || 'none'}\n`);}
    result.error = error.message;
    return result;
  } finally { await releaseLock(); }
}

async function main() {
  if (command === 'inspect') {
    const snapshot = await discover();
    flags.json ? print(snapshot) : printInspect(snapshot);
    if (snapshot.unavailable) process.exitCode = 1;
    return;
  }
  if (command === 'plan' || command === 'verify') {
    const result = await livePlan();
    if (flags.json) print(command === 'plan' ? { snapshot: result.snapshot, desired: result.desired, comparison: result.comparison, plan: result.plan } : result.comparison);
    else if (command === 'plan') printPlan(result.plan, result.comparison);
    else console.log(`${result.comparison.converged ? 'OK' : 'DRIFT'}    ${summarizeComparison(result.comparison)}`);
    if (command === 'verify' && !result.comparison.converged) process.exitCode = 1;
    if (command === 'plan' && !result.plan.executable) process.exitCode = 1;
    return;
  }
  if (command === 'capture') {
    const machine = await readJson(machineFile, { displayBindings: {} });
    const snapshot = await discover(machine);
    if (snapshot.unavailable) throw new Error(snapshot.message);
    const config = await readJson(existsSync(v3ConfigFile) ? v3ConfigFile : v2ConfigFile, null);
    print(captureWorkspace(snapshot, { workspaceId: positional[0], mode: positional[1] || flags.mode || 'wide', spaceIndex: flags['space-index'], spaceUuid: flags['space-uuid'], name: flags.name, spaceLabel: flags.label }, config, machine));
    return;
  }
  if (command === 'event') {
    const event = positional[0];
    if (event !== 'wake') throw new Error('event must be “wake”');
    const session = await readJson(join(stateRoot, 'configurator.json'), null);
    if (!Number.isInteger(session?.pid)) throw new Error('the configurator service is not running; start “spacewright configure” first');
    try { process.kill(session.pid, 0); } catch { throw new Error('the saved configurator session is stale; restart “spacewright configure”'); }
    const { stdout: processCommand } = await execFileAsync('ps', ['-p', String(session.pid), '-o', 'command='], { timeout: 2000 });
    if (!processCommand.includes('configurator/server.mjs')) throw new Error('the saved configurator PID belongs to another process; restart “spacewright configure”');
    if (flags['dry-run']) { console.log(`dry_run=event\nevent=${event}\npid=${session.pid}`); return; }
    process.kill(session.pid, 'SIGUSR1');
    console.log(`OK      ${event} event delivered to configurator pid ${session.pid}`);
    return;
  }
  if (command === 'apply') {
    const switches = new Set(['json', 'dry-run', 'no-reconcile', 'mode-transition', 'verified-marker', 'recover-unresponsive-yabai', 'recover-optional-ax']);
    const values = new Set(['config-root', 'state-root', 'package-root', 'profile', 'timeout-seconds',
      'expected-plan-id', 'expected-config-digest', 'expected-snapshot-id', 'expected-setup', 'expected-hardware-profile', 'expected-topology']);
    for (const [name, value] of Object.entries(flags)) {
      if (!(switches.has(name) || values.has(name))) throw new Error(`unsupported apply option --${name}`);
      if (switches.has(name) && value !== true) throw new Error(`--${name} does not accept a value`);
      if (values.has(name) && (value === true || !value.trim())) throw new Error(`--${name} requires a value`);
    }
    if (flags['timeout-seconds'] && (!Number.isFinite(Number(flags['timeout-seconds'])) || Number(flags['timeout-seconds']) <= 0)) {
      throw new Error('--timeout-seconds must be a positive number');
    }
    if (positional.length > (flags.profile ? 0 : 2)) throw new Error('unexpected apply arguments');
    const target = parseTarget();
    if (flags['recover-optional-ax'] && (target.kind === 'profile' || flags['mode-transition']
      || flags['no-reconcile'] || flags['recover-unresponsive-yabai']
      || ['expected-plan-id', 'expected-config-digest', 'expected-snapshot-id'].some(key => Object.hasOwn(flags, key)))) {
      throw new Error('--recover-optional-ax requires an unpinned run on the current display setup with reconciliation enabled');
    }
    if (Object.hasOwn(flags, 'recover-unresponsive-yabai') && (flags['recover-unresponsive-yabai'] !== true
      || target.kind !== 'mode' || target.id !== 'auto' || flags['mode-transition'] || flags['no-reconcile']
      || ['expected-plan-id', 'expected-config-digest', 'expected-snapshot-id'].some(key => Object.hasOwn(flags, key)))) {
      throw new Error('--recover-unresponsive-yabai requires an unpinned Auto run with reconciliation enabled');
    }
    if (flags['dry-run']) {
      const started = performance.now();
      const result = await livePlan(target);
      const timingsMs = { preflight: Math.round(performance.now() - started) };
      flags.json ? print({ dryRun: true, mutates: false, timingsMs, snapshot: result.snapshot, desired: result.desired, comparison: result.comparison, layoutIssues: layoutIssues(result.comparison), plan: result.plan }) : printPlan(result.plan, result.comparison);
      if (!result.plan.executable) process.exitCode = 1;
      return;
    }
    const result = await applyPlan(target);
    if (result.error || result.reason?.code === 'plan_stale') process.stderr.write(`[ERROR] ${result.error || result.reason.message}\n`);
    if (result.noop || result.status === 'completed') {
      for (const issue of result.layoutIssues) process.stderr.write(`[WARN] ${issue.message}\n`);
    }
    const label = result.status === 'completed' ? 'OK' : result.status === 'stale' ? 'STALE' : result.layoutOutcome === 'partial' ? 'PARTIAL' : 'FAIL';
    flags.json ? print(result) : console.log(result.noop ? 'OK      target is already converged' : `${label}    run=${result.runId} journal=${result.journal}`);
    if (flags['verified-marker'] && (result.noop || result.status === 'completed')) console.log('SPACEWRIGHT_VERIFIED');
    if (!result.noop && result.status !== 'completed') process.exitCode = result.exitCode || 1;
    return;
  }
  if (command === 'recover') {
    const result = await restoreRun(positional[0]);
    const label = result.status === 'completed' ? 'OK' : String(result.status || 'DRY RUN').toUpperCase();
    flags.json ? print(result) : console.log(result.dryRun ? `DRY RUN window candidates=${result.windowIds.length} missing=${result.missingWindowIds.length}` : `${label}    restored=${result.restored.length} skipped=${result.skipped.length} failed=${result.failed.length}`);
    if (!flags.json && result.error) console.error(result.error);
    if (!flags.json) for (const blocker of result.blockers || []) console.error('BLOCK   ' + describeBlocker(blocker));
    if (!result.dryRun && result.status === 'cancelled') process.exitCode = 130;
    else if (!result.dryRun && result.status === 'timed_out') process.exitCode = 124;
    else if (!result.dryRun && result.status !== 'completed') process.exitCode = 1;
    return;
  }
  if (command === 'repair-yabai') {
    const cold = flags.unresponsive === true;
    const save = flags['save-checkpoint'] === true;
    const allowed = new Set(['package-root', 'config-root', 'state-root', 'timeout-seconds', 'json', 'dry-run', 'resume', 'unresponsive', 'save-checkpoint']);
    const unknown = Object.keys(flags).find(flag => !allowed.has(flag));
    if (unknown) throw new Error(`unknown repair-yabai option: --${unknown}`);
    if (positional.length || ['unresponsive', 'save-checkpoint', 'dry-run'].some(flag => Object.hasOwn(flags, flag) && flags[flag] !== true)
      || (Object.hasOwn(flags, 'resume') && !/^[0-9]+-[a-f0-9]{8}$/.test(flags.resume))
      || [cold, save, Boolean(flags.resume)].filter(Boolean).length > 1) {
      throw new Error('use one repair-yabai action: --unresponsive, --save-checkpoint or --resume=ID');
    }
    const machine = await readJson(machineFile, {version:1,displayBindings:{}});
    const saveCheckpoint = async () => {
      const baseline = await readRecoveryConfiguration();
      const validation = baseline.configFile === v3ConfigFile ? validateV3(baseline.config) : validateV2(baseline.config);
      if (!validation.valid) throw new Error(`configuration is invalid:\n${validation.errors.join('\n')}`);
      const checkpoint = createLabelCheckpoint(await discover(baseline.machine), baseline.digest);
      await assertRecoveryConfiguration(baseline);
      if (!flags['dry-run']) await saveLabelCheckpoint(checkpoint);
      const preview = labelRecoveryPreview(checkpoint, baseline.digest);
      print({ action: 'save_space_label_checkpoint', path: labelCheckpointFile, capturedAt: preview.capturedAt,
        spaces: preview.spaces, dryRun: Boolean(flags['dry-run']), mutates: !flags['dry-run'], desktopMutates: false });
    };
    if (flags['dry-run']) {
      if (flags.resume) {
        const path = serviceCheckpointFile(flags.resume);
        const checkpoint = await readJson(path,null);
        if (!checkpoint) throw new Error('yabai recovery checkpoint not found');
        if (checkpoint.kind === 'cold_labels') {
          if (checkpoint.status === 'saved') throw new Error('a cold recovery can only resume after restart was attempted');
          const { spaces, capturedAt } = labelRecoveryPreview(checkpoint, (await readRecoveryConfiguration()).digest);
          print({ dryRun: true, mutates: false, action: 'restore_yabai_checkpoint', checkpoint: path, spaces, capturedAt,
            sideEffects: ['restore_verified_space_labels'] });
        } else print({ dryRun: true, mutates: false, action: 'restore_yabai_checkpoint', checkpoint: path, spaces: checkpoint.spaces });
      } else if (save) {
        await assertNoPendingServiceRecovery();
        await saveCheckpoint();
      }
      else if (cold) {
        await assertNoPendingServiceRecovery();
        const preview = labelRecoveryPreview(await readJson(labelCheckpointFile, null), (await readRecoveryConfiguration()).digest);
        assertYabaiUnresponsive(await probeYabai());
        print(preview);
      } else print(recoveryPreview(await discover(machine)));
      return;
    }
    const runId = `${Date.now()}-${randomBytes(4).toString('hex')}`;
    const release = await acquireLock(runId);
    try {
      if (!flags.resume) await assertNoPendingServiceRecovery();
      if (save) await saveCheckpoint();
      else {
        const coldCheckpoint = cold ? await readJson(labelCheckpointFile, null) : undefined;
        if (cold && !coldCheckpoint) throw new Error('no verified Space label checkpoint; save one while yabai is responsive');
        print(await repairYabai(runId, machine, { resume: flags.resume, coldCheckpoint }));
      }
    }
    finally { await release(); }
    return;
  }
  console.log([
    'usage: state-cli.mjs <command>', '',
    'commands:',
    '  inspect [--json]                         discover displays, Spaces, and windows',
    '  plan <workspace> <mode> [--json]         compare live state and print an exact plan',
    '  plan <solo|wide|tall> [--json]           plan an aggregate mode',
    '  verify <target> [mode] [--json]          return nonzero while drift remains',
    '  capture [id] [mode] [--space-index=N]    print an unsaved workspace draft',
    '  event wake [--dry-run]                   deliver a wake event to the configurator',
    '  apply <target> [mode] [--dry-run]        execute, verify, and journal a plan',
    '  recover <run-id> [--dry-run]             best-effort restore window Spaces and frames',
    '  repair-yabai [--dry-run] [--resume=ID|--unresponsive|--save-checkpoint]   recover yabai or save verified Space labels'
  ].join('\n'));
}

main().catch((error) => { console.error(`spacewright: ${error.message}`); process.exitCode = error.code==='SPACEWRIGHT_CANCELLED'?130:error.code==='SPACEWRIGHT_TIMEOUT'?124:1; });
