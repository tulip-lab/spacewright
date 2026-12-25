#!/usr/bin/env node
import { needsSpaceMoveCompatibility, prepareSpaceMove } from './lib/yabai-space-move.mjs';
import { normalizeSnapshot } from './lib/state-engine.mjs';
import { selectRole, WINDOWS_CHANGED, WINDOWS_CHANGED_EXIT } from './lib/window-policy.mjs';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { YABAI_MUTATION_TIMEOUT_EXIT, acquireExecution, runBounded, sleep, verifyLease, processIdentity,assertExecutionAllowed } from './lib/execution-coordinator.mjs';
import { MISSION_CONTROL_ACTIVE, MISSION_CONTROL_EXIT, YABAI_QUERY_TIMEOUT_EXIT, desktopStateError, discoverFocusState, discoverState, readDesktopStatus, waitForDesktopReady } from './lib/discovery.mjs';
import { executePinnedWorkspace, executePinnedCleanup, executePinnedOrder, executePinnedFocus, confirmDesktopMutation, confirmPendingMutation } from './lib/pinned-executor.mjs';
import { durableJson, journalMutation, operationRoot } from './lib/operation-journal.mjs';
import { readJson } from './lib/execution-coordinator.mjs';
import { consumeBudget } from './lib/execution-budget.mjs';
import { ADAPTIVE_MINIMUM_EXIT } from './lib/adaptive-layout.mjs';
import { saveAdaptiveMinimum } from './lib/adaptive-observations.mjs';
import { preparationCommand,preparationDepartureCommand,verifyPreparation,axReferenceError,AX_UNAVAILABLE_EXIT } from './lib/adapter-preparation.mjs';
const [action, executable, ...args] = process.argv.slice(2);
const stateRoot = process.env.SPACEWRIGHT_STATE_ROOT;
try {
  if (action === 'select') {
    const value = JSON.parse(await readFile('/dev/stdin', 'utf8'));
    const role = value.plan.windows[value.index];
    const selected = selectRole(normalizeSnapshot({windows:value.windows}).windows, { ...role, allowNativeFullscreen:value.plan.preparation === true, appNames: role.app_names || [], bundleIds: role.bundle_ids || [] }, {used:value.used || [], targetSpace:value.targetSpace});
    if (selected.ambiguous) { if (role.required) throw new Error('required window match is ambiguous'); }
    else for (const window of selected.selected) process.stdout.write(`${window.id}\n`);
  } else if (action === 'verify') {
    await assertExecutionAllowed(stateRoot);
  } else if (action === 'budget') {
    await consumeBudget(stateRoot,executable);
  } else if (action === 'exec') {
    let deadline = Number(process.env.SPACEWRIGHT_EXECUTION_DEADLINE_MS) || Date.now() + 120000;
    const lease = await acquireExecution(stateRoot, { controller: 'direct', deadlineAt: new Date(deadline).toISOString() });
    deadline=Math.min(deadline,new Date(lease.owner.deadlineAt).getTime());
    if(process.env.SPACEWRIGHT_SUBSTEP_TIMEOUT_MS)deadline=Math.min(deadline,Date.now()+Number(process.env.SPACEWRIGHT_SUBSTEP_TIMEOUT_MS));
    const abort = new AbortController();
    for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => {void lease.cancel().catch(error=>process.stderr.write(`cancellation state write failed: ${error.message}\n`));abort.abort(Object.assign(new Error('cancelled'), { code: 'SPACEWRIGHT_CANCELLED' }));});
    try {
      const result = await runBounded(executable, args, { env: { ...process.env, ...lease.env }, deadline, signal: abort.signal,
        onChild: lease.trackChild, onOutput: (stream, value) => process[stream].write(value) });
      process.exitCode = result.code;
    } finally { await lease.release(); }
  } else if (['pinned-workspace','pinned-cleanup','pinned-finalize','pinned-postprocess','pinned-focus','prepare-operation'].includes(action)) {
    await assertExecutionAllowed(stateRoot);
    const envelope = JSON.parse(await readFile(process.env.SPACEWRIGHT_EXECUTION_ENVELOPE,'utf8'));
    const lease = await acquireExecution(stateRoot);
    const operationRunId=process.env.SPACEWRIGHT_OPERATION_RUN_ID || lease.owner.runId;
    const deadline = Number(lease.env.SPACEWRIGHT_EXECUTION_DEADLINE_MS);
    const abort = new AbortController();
    for(const sig of ['SIGTERM','SIGINT'])process.once(sig,()=>abort.abort(Object.assign(new Error('cancelled'),{code:'SPACEWRIGHT_CANCELLED'})));
    const createdFile=join(operationRoot(stateRoot,operationRunId),'created-spaces.json');
    const createdSpaces=await readJson(createdFile,{});
    const discover = gridScope => discoverState(envelope.machine, { deadline, signal: abort.signal, gridScope });
    const discoverFocus=()=>discoverFocusState(envelope.machine,{deadline,signal:abort.signal});
    const queryDesktop = (includeSpaces = false) => readDesktopStatus({ includeSpaces, deadline: Math.min(deadline, Date.now() + 1500), signal: abort.signal });
    const checkDesktop = async (includeSpaces = false) => {
      if (!envelope.desktop) return;
      const status = await queryDesktop(includeSpaces);
      const issue = desktopStateError(status, envelope.desktop.displayLayout);
      if (issue) throw issue;
      return status;
    };
    const prepareCleanup = () => envelope.desktop && waitForDesktopReady(queryDesktop, {
      expectedLayout: envelope.desktop.displayLayout, delay: sleep
    });
    const confirmOptions = { check: () => assertExecutionAllowed(stateRoot), poll: () => consumeBudget(stateRoot, 'confirmation') };
    const mutate=async(arguments_,intent,verify,backend='yabai')=>{
      await assertExecutionAllowed(stateRoot);
      const confirmsSpace = ['workspace_focus', 'resize_focus', 'resize_focus_restore',
        'preparation_focus_departure', 'preparation_focus_restore', 'remove_empty_space'].includes(intent.type);
      const discoverPostcondition = ['resize_window','move_window'].includes(intent.type)
        ? () => discover({ displayUuid: intent.targetDisplayUuid, spaceUuid: intent.spaceUuid })
        : () => discover({});
      const useAddition = intent.type === 'move_window' && needsSpaceMoveCompatibility && Boolean(envelope.desktop);
      if (useAddition && !Number.isSafeInteger(intent.expectedManagedId)) throw new Error('missing current yabai managed Space ID');
      const desktop = await checkDesktop(useAddition);
      const move = useAddition && await prepareSpaceMove(desktop, intent, { deadline, signal: abort.signal, requireNative: true });
      if (move) intent = { ...intent, backend: move.backend, managedId: move.managedId };
      const result=await journalMutation({stateRoot,runId:operationRunId,intent:{...intent,arguments:arguments_,attempted:true},
        run: async () => {
          if (move) {
            await assertExecutionAllowed(stateRoot);
            try { return await move.run(); }
            catch (error) {
              if (abort.signal.aborted || error.code !== 'SPACEWRIGHT_TIMEOUT' || Date.now() >= deadline) throw error;
              // A lost acknowledgement may still mean success. Observe the
              // exact destination before allowing any further operation.
              return { code: 0, acknowledgementUnknown: true };
            }
          }
          try {
            return await runBounded(backend, arguments_, {
              deadline: Math.min(deadline, Date.now() + 3000), signal: abort.signal, onChild: lease.trackChild
            });
          } catch (error) {
            if (backend === 'yabai' && error.code === 'SPACEWRIGHT_TIMEOUT' && !abort.signal.aborted && Date.now() < deadline) {
              throw Object.assign(new Error(`yabai did not acknowledge ${intent.type} before its command deadline`, { cause: error }),
                { code: 'SPACEWRIGHT_YABAI_MUTATION_TIMEOUT' });
            }
            throw error;
          }
        },
        verify:()=>confirmDesktopMutation(snapshot=>{
          if (snapshot.desktop) {
            const issue=desktopStateError(snapshot.desktop, envelope.desktop?.displayLayout);
            if (issue) throw issue;
          }
          return verify(snapshot);
        },confirmsSpace ? discoverFocus : discoverPostcondition,confirmOptions)});
      process.stderr.write(`[MUTATION] ${JSON.stringify({...intent,attempted:true,status:'verified_success'})}\n`);
      return result;
    };
    const moveNativePosition = (window, x, y, intent, verify) => {
      const helper = fileURLToPath(new URL('../bin/spacewright-ax-window-position', import.meta.url));
      const options = [window.pid, window.id, x, y].map(String);
      if (existsSync(helper)) return mutate(options, { ...intent, backend: 'native_ax' }, verify, helper);
      const source = fileURLToPath(new URL('../helpers/spacewright-ax-window-position.swift', import.meta.url));
      return mutate([source, ...options], { ...intent, backend: 'native_ax' }, verify, '/usr/bin/swift');
    };
    const retainSandboxGeometry = async receipt => {
      await assertExecutionAllowed(stateRoot);
      await checkDesktop();
      await durableJson(join(operationRoot(stateRoot, operationRunId), `sandbox-geometry-${receipt.identity.id}.json`),
        { type: 'sandbox_geometry_retained', ...receipt });
    };
    const dependencies={discover,discoverFocus,mutate,moveNativePosition,prepareCleanup,retryResize:()=>consumeBudget(stateRoot,'commandRetry'),
      retainSandboxGeometry,createdSpaces,registerCreated:spaces=>durableJson(createdFile,spaces)};
    dependencies.recordAdaptiveMinimum = async (receipt, frame) => {
      await assertExecutionAllowed(stateRoot);
      await checkDesktop();
      await assertExecutionAllowed(stateRoot);
      const observation = { ...receipt, configDigest: envelope.plan.configDigest };
      await saveAdaptiveMinimum(stateRoot, observation);
      await durableJson(join(operationRoot(stateRoot, operationRunId), `adaptive-minimum-${receipt.identity.id}.json`),
        { type: 'adaptive_minimum', ...observation, frame });
      return envelope.allowAdaptiveReplan;
    };
    if (envelope.allowAdaptiveReplan) dependencies.recordAdaptiveRetention = async receipt => {
      await assertExecutionAllowed(stateRoot);
      await checkDesktop();
      await assertExecutionAllowed(stateRoot);
      await durableJson(join(operationRoot(stateRoot, operationRunId), `adaptive-retention-${receipt.identity.id}.json`),
        { type: 'adaptive_retention', ...receipt });
    };
    if(action==='prepare-operation') {
      let preparation=envelope.plan.preparations[Number(executable)];
      if(!preparation)throw new Error('adapter preparation outside plan');
      await consumeBudget(stateRoot,preparation.budget);
      const phaseDeadline=Math.min(deadline,Date.now()+preparation.phaseLimitMs);
      let relation;
      const gridScope = preparation.type === 'outlook_native_bounds'
        ? { displayUuid: preparation.displayUuid, spaceUuid: preparation.spaceUuid } : {};
      const check=()=>{if(abort.signal.aborted)throw abort.signal.reason;if(Date.now()>=deadline)throw Object.assign(new Error('execution deadline exceeded'),{code:'SPACEWRIGHT_TIMEOUT'});if(Date.now()>=phaseDeadline)throw preparation.type==='observe_space'?axReferenceError(preparation):Object.assign(new Error('adapter deadline exceeded'),{code:'SPACEWRIGHT_TIMEOUT'});};
      const confirmFocus = (before, uuid) => {
        const space = before.spaces.find(s => s.uuid === uuid);
        const displayUuid = before.displays.find(d => d.index === space?.display)?.uuid;
        return after => {
          if (after.completeness !== 'complete') throw Object.assign(new Error(`focus confirmation discovery incomplete: ${after.message}`), { code: 'SPACEWRIGHT_FOCUS_PENDING' });
          const current = after.spaces.find(s => s.uuid === uuid);
          if (!displayUuid || after.displays.find(d => d.index === current?.display)?.uuid !== displayUuid) {
            throw new Error('preparation focus Space changed; replan required');
          }
          if (!current.focused) throw Object.assign(new Error('preparation focus did not settle'), { code: 'SPACEWRIGHT_FOCUS_PENDING' });
          return true;
        };
      };
      // The operation record stores the input incarnation and explicit output
      // incarnations before any new immutable layout plan can be issued.
      try {
        const before=await discover(gridScope);
        if (preparation.type === 'observe_space' && before.completeness === 'complete') {
          const target = before.spaces.find(space => space.uuid === preparation.spaceUuid);
          const focused = before.spaces.filter(space => space.focused && !space.ignoredDisplay);
          const visible = before.spaces.filter(space => space.display === target?.display && space.visible);
          // Restore the desktop that this observation actually changed. The
          // preview may predate a focus change made before the command ran.
          if (focused.length === 1) {
            preparation = { ...preparation, returnSpaceUuid: focused[0].uuid,
              returnDisplaySpaceUuid: visible.length === 1 ? visible[0].uuid : undefined };
          }
        }
        const departure=preparationDepartureCommand(preparation,before);
        if(departure)await mutate(departure[1],{type:'preparation_focus_departure',spaceUuid:preparation.departureSpaceUuid,reversible:false},confirmFocus(before,preparation.departureSpaceUuid));
        const [exe,arguments_]=preparationCommand(preparation,departure ? await discover(gridScope) : before);
        let commandExitCode;
        try {
          await checkDesktop();
          await journalMutation({stateRoot,runId:operationRunId,intent:{type:'adapter_preparation',preparation,windowId:null,identity:preparation.window,reversible:false},
            run:async()=>{const result=await runBounded(exe,arguments_,{deadline:phaseDeadline,signal:abort.signal,onChild:lease.trackChild});commandExitCode=result.code;return result;},
            verify:async()=>{relation=await verifyPreparation(preparation,{discover:()=>discoverState(envelope.machine,{deadline:phaseDeadline,signal:abort.signal,gridScope}),check,poll:()=>consumeBudget(stateRoot,'confirmation')});return relation;}});
        } catch(error) {
          if (!preparation.bestEffort || commandExitCode == null || commandExitCode === 130 || abort.signal.aborted
            || Date.now() >= deadline || commandExitCode === 124
              && !['outlook_native_bounds', 'observe_space'].includes(preparation.type)) throw error;
          relation={before:preparation.window,after:[],outcome:'optional_unavailable',requiresReplan:true};
        }
      } finally {
        if(preparation.type==='observe_space' && preparation.returnSpaceUuid) {
          const snapshot = await confirmPendingMutation(value => {
            if (value.completeness === 'complete') return value;
            throw Object.assign(new Error(`focus restoration discovery incomplete: ${value.message}`), { code: 'SPACEWRIGHT_FOCUS_PENDING' });
          }, discoverFocus, { check: () => assertExecutionAllowed(stateRoot), poll: () => consumeBudget(stateRoot, 'confirmation') });
          const previousOnDisplay = snapshot.spaces.find(s => s.uuid === preparation.returnDisplaySpaceUuid);
          if (preparation.returnDisplaySpaceUuid && (!previousOnDisplay
            || snapshot.displays.find(d => d.index === previousOnDisplay.display)?.uuid !== preparation.displayUuid)) {
            throw new Error('original visible Space changed display during observation');
          }
          if (previousOnDisplay && !previousOnDisplay.visible && previousOnDisplay.uuid !== preparation.returnSpaceUuid) {
            await mutate(['-m', 'space', '--focus', String(previousOnDisplay.index)],
              {type:'preparation_focus_restore',spaceUuid:previousOnDisplay.uuid,reversible:false},confirmFocus(snapshot,previousOnDisplay.uuid));
          }
          const current = previousOnDisplay && !previousOnDisplay.visible ? await discoverFocus() : snapshot;
          const space=current.spaces.find(s=>s.uuid===preparation.returnSpaceUuid);
          if(!space)throw new Error('original focus Space disappeared');
          if(!space.focused)await mutate(['-m','space','--focus',String(space.index)],{type:'preparation_focus_restore',spaceUuid:space.uuid,reversible:false},confirmFocus(current,space.uuid));
        }
      }
      if (relation?.outcome === 'optional_unavailable') {
        const method = preparation.type === 'observe_space' ? 'Space observation' : 'a bounded reopen';
        const detail = preparation.verifyOriginalSelection
          ? 'still does not match the required mail window selector after Space observation'
          : preparation.type === 'outlook_native_bounds'
          ? 'native window adjustment did not verify; the existing layout was kept'
          : preparation.adapter === 'gtd_support'
          ? 'is still unavailable to yabai after Space observation'
          : `is still unavailable to yabai after ${method}; its window layout was skipped`;
        process.stderr.write(`[WARN] ${preparation.window.app} ${detail}\n`);
      }
      process.stdout.write(`${JSON.stringify(relation)}\n`);
    } else if(action==='pinned-postprocess') {
      const hook=envelope.plan.fixedPostprocessors.find(h=>h.name===executable);
      if(!hook)throw new Error('postprocessor outside fixed plan');
      const snapshot=await discover({});
      if(snapshot.completeness!=='complete')throw new Error('incomplete postprocessor discovery');
      for(const object of hook.objects) {
        const window=snapshot.windows.find(w=>w.id===object.id);
        if(!window || window.app!==object.app || window.pid!==object.pid || window.bundleId!==object.bundleId || object.processFingerprint && window.processFingerprint!==object.processFingerprint)throw new Error('postprocessor object changed; replan required');
      }
      // Its final geometry and ownership are already part of workspace actions.
      // The final aggregate comparison validates those same postconditions.
    } else if (action === 'pinned-focus') {
      await executePinnedFocus(envelope.plan, executable, dependencies);
    } else if(action==='pinned-workspace') {
      await executePinnedWorkspace(envelope.plan,executable,dependencies);
      await durableJson(createdFile,createdSpaces);
    } else {
      await executePinnedCleanup(envelope.plan,dependencies);
      if(action==='pinned-finalize')await executePinnedOrder(envelope.plan,dependencies);
    }
  } else if (action === 'window-check') {
    if (!await verifyLease(stateRoot)) throw new Error('execution ownership is not valid');
    const envelope = JSON.parse(await readFile(process.env.SPACEWRIGHT_EXECUTION_ENVELOPE, 'utf8'));
    const expected = envelope.plan.selectedWindows.find((w) => w.id === Number(executable));
    const current = JSON.parse(await readFile('/dev/stdin', 'utf8'));
    if (!expected || current.id !== expected.id || current.app !== expected.app || Number(current.pid || 0) !== expected.pid || String(current['bundle-id'] || '') !== expected.bundleId) throw new Error(`planned window ${executable} identity changed; replan required`);
    if ((await processIdentity(expected.pid) || null) !== (expected.processFingerprint || null)) throw new Error('planned application process lifetime changed; replan required');
    const s = expected.selector;
    if (current['is-minimized'] || current['is-native-fullscreen'] || s.movable && !current['can-move'] || s.resizable && !current['can-resize'] || s.visible && current['is-visible'] === false
      || s.non_empty_title && !current.title || s.title_include && !String(current.title || '').includes(s.title_include)
      || s.title_exclude && String(current.title || '').includes(s.title_exclude) || s.role && current.role !== s.role || s.subrole && current.subrole !== s.subrole) throw new Error(`planned window ${executable} precondition changed; replan required`);
  } else throw new Error('unknown execution coordination action');
} catch (error) { process.stderr.write(`SpaceWright: ${error.message}\n`); process.exitCode = error.code === 'SPACEWRIGHT_ADAPTIVE_MINIMUM' ? ADAPTIVE_MINIMUM_EXIT : error.code === 'SPACEWRIGHT_AX_UNAVAILABLE' ? AX_UNAVAILABLE_EXIT : error.code === 'SPACEWRIGHT_YABAI_MUTATION_TIMEOUT' ? YABAI_MUTATION_TIMEOUT_EXIT : error.code === 'SPACEWRIGHT_YABAI_QUERY_TIMEOUT' ? YABAI_QUERY_TIMEOUT_EXIT : error.code === MISSION_CONTROL_ACTIVE ? MISSION_CONTROL_EXIT : error.code === WINDOWS_CHANGED ? WINDOWS_CHANGED_EXIT : error.code === 'SPACEWRIGHT_CANCELLED' ? 130 : error.code === 'SPACEWRIGHT_TIMEOUT' ? 124 : 1; }
