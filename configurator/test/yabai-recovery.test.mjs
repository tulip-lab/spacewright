import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createLabelCheckpoint, recoverUnresponsiveYabai, recoverYabai, recoveryPreview, assertServiceRecoveryInput } from '../lib/yabai-recovery.mjs';
import { starterConfig, compileV2 } from '../lib/config-v2.mjs';
import { buildDesiredState, compareState, buildExecutionPlan } from '../lib/state-engine.mjs';
import { executionCensus, isObservationOverlay, selectRole } from '../lib/window-policy.mjs';
import { validatePlanObjects, executePinnedCleanup, executePinnedWorkspace, confirmDesktopMutation, confirmPendingMutation } from '../lib/pinned-executor.mjs';
import { desktopStateError, waitForDesktopReady } from '../lib/discovery.mjs';
import { windowOccupiesSpace } from '../lib/finalization-policy.mjs';
import { axReferenceError, AX_UNAVAILABLE_EXIT } from '../lib/adapter-preparation.mjs';
import { sameWindowIdentity } from '../lib/recovery.mjs';

const snapshot = () => ({completeness:'complete',capturedAt:new Date().toISOString(),
  displays:[{index:1,uuid:'D',frame:{x:0,y:0,w:1200,h:1800}}],
  spaces:[{index:1,uuid:'A',label:'work',display:1,layout:'float',focused:true},
    {index:2,uuid:'B',label:'personal',display:1,layout:'float'}],
  windows:[{id:10,pid:100,processFingerprint:'process-100',app:'Dia',bundleId:'',space:1,
    role:'AXWindow',subrole:'AXStandardWindow',hasAxReference:false,frameVerified:true,
    frame:{x:4,y:35,w:1192,h:1700},movable:false,resizable:false}]});

test('cold recovery CLI saves a read-only preview, then restarts once and restores labels by UUID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spacewright-cold-yabai-'));
  const configRoot = join(root, 'config'), stateRoot = join(root, 'state'), fakeBin = join(root, 'bin');
  const fixtureFile = join(root, 'yabai.json');
  const executable = new URL('../../bin/spacewright', import.meta.url).pathname;
  const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, SPACEWRIGHT_CONFIG_ROOT: configRoot,
    SPACEWRIGHT_STATE_ROOT: stateRoot, SPACEWRIGHT_COLD_YABAI_FIXTURE: fixtureFile };
  const repair = async (...args) => JSON.parse((await promisify(execFile)(executable, ['repair-yabai', ...args], { env })).stdout);
  try {
    await Promise.all([mkdir(configRoot), mkdir(stateRoot), mkdir(fakeBin)]);
    await writeFile(join(configRoot, 'config.v2.json'), JSON.stringify(starterConfig()));
    await writeFile(fixtureFile, JSON.stringify({ ...snapshot(), windows: [], timedOut: false, commands: [] }));
    await writeFile(join(fakeBin, 'yabai'), `#!${process.execPath}
const fs = require('node:fs');
const path = process.env.SPACEWRIGHT_COLD_YABAI_FIXTURE;
const current = JSON.parse(fs.readFileSync(path, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === '--restart-service') {
  current.timedOut = false;
  current.spaces.forEach(space => { space.label = ''; space.index = 3 - space.index; });
} else if (args[1] === 'query') {
  if (current.timedOut) setTimeout(() => {}, 20000);
  else console.log(JSON.stringify(current[args[2].slice(2)]));
  return;
} else if (args[1] === 'space' && args[3] === '--label') {
  current.spaces.find(space => space.index === Number(args[2])).label = args[4];
} else process.exit(97);
current.commands.push(args);
fs.writeFileSync(path, JSON.stringify(current));
`, { mode: 0o755 });
    assert.equal((await repair('--save-checkpoint', '--dry-run')).mutates, false);
    assert.deepEqual(await readdir(stateRoot), []);
    const saved = await repair('--save-checkpoint');
    assert.equal(saved.desktopMutates, false);
    assert.equal(JSON.parse(await readFile(saved.path)).spaces.length, 2);
    await assert.rejects(repair('--unresponsive', '--dry-run'), /answered the display query/);
    const fixture = JSON.parse(await readFile(fixtureFile));
    fixture.timedOut = true;
    await writeFile(fixtureFile, JSON.stringify(fixture));
    const preview = await repair('--unresponsive', '--dry-run');
    assert.equal(preview.mutates, false);
    assert.equal(preview.spaces.length, 2);
    assert.deepEqual(JSON.parse(await readFile(fixtureFile)).commands, []);
    const result = await repair('--unresponsive');
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.restored, ['space_labels']);
    const current = JSON.parse(await readFile(fixtureFile));
    assert.deepEqual(current.commands, [['--restart-service'], ['-m', 'space', '2', '--label', 'work'],
      ['-m', 'space', '1', '--label', 'personal']]);
    assert.equal(JSON.parse(await readFile(result.checkpoint)).status, 'completed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cold recovery rejects changed ownership and resumes label restoration without restarting again', async () => {
  const live = snapshot();
  const checkpoint = createLabelCheckpoint(live, 'configuration');
  const commands = [];
  let saved;
  const dependencies = {
    configDigest: 'configuration',
    probe: async () => ({ code: 124, timedOut: true }), discover: async () => structuredClone(live),
    discoverSpaces: async () => structuredClone(live), check: async () => {}, consume: async () => {},
    persist: async value => { saved = value; },
    mutate: async (args, intent, verify) => {
      commands.push(args);
      if (args[0] === '--restart-service') {
        assert.equal(saved.status, 'restart_attempted');
        live.spaces[1].uuid = 'changed';
        for (const space of live.spaces) space.label = '';
      } else live.spaces.find(space => space.uuid === intent.spaceUuid).label = intent.label;
      assert.equal(await verify(), true);
    }
  };
  await assert.rejects(recoverUnresponsiveYabai({ ...dependencies, checkpoint }), /Space identity/);
  assert.deepEqual(commands, [['--restart-service']]);
  live.spaces[1].uuid = 'B';
  await assert.rejects(recoverUnresponsiveYabai({ ...dependencies, checkpoint: saved, configDigest: 'changed' }), /no compatible/);
  await recoverUnresponsiveYabai({ ...dependencies, checkpoint: saved });
  assert.deepEqual(live.spaces.map(space => space.label), ['work', 'personal']);
  assert.equal(commands.filter(args => args[0] === '--restart-service').length, 1);
});

test('native window geometry is confirmed after asynchronous frame updates without reissuing a command',async()=>{
  let reads=0,polls=0;
  const pending=()=>Object.assign(new Error('geometry not settled'),{code:'SPACEWRIGHT_GEOMETRY_PENDING'});
  const options={check:async()=>{},poll:async()=>{polls++;},delay:async()=>{}};
  assert.equal(await confirmPendingMutation(value=>{if(value<3)throw pending();return true;},async()=>++reads,options),true);
  assert.equal(reads,3);assert.equal(polls,2);
  reads=0;polls=0;
  await assert.rejects(confirmPendingMutation(()=>{throw pending();},async()=>++reads,options),/not settled/);
  assert.equal(reads,5);assert.equal(polls,4);
  reads=0;
  await assert.rejects(confirmPendingMutation(()=>{throw new Error('identity changed');},async()=>++reads,options),/identity changed/);
  assert.equal(reads,1);
  await assert.rejects(confirmPendingMutation(()=>{throw pending();},async()=>1,{...options,poll:async()=>{throw new Error('budget exhausted');}}),/budget exhausted/);
});

test('mutation confirmation waits for complete and current observations', async () => {
  const complete = snapshot();
  const partial = { ...complete, completeness: 'partial', message: 'hotplug during discovery' };
  const fresh = { ...complete, windows: [{ ...complete.windows[0], space: 2 }] };
  let observations = [partial, complete, fresh];
  let called = 0;
  const options = { delay: async () => {}, check: async () => {}, poll: async () => {} };
  const confirmed = await confirmDesktopMutation(value => {
    called++;
    return value.windows[0].space === 2;
  }, async () => observations.shift(), options);
  assert.equal(confirmed, true);
  assert.equal(called, 2);
  await assert.rejects(confirmDesktopMutation(() => {
    assert.fail('partial discovery reached the verifier');
  }, async () => partial, options), /discovery incomplete/);
});

test('desktop readiness waits for two matching settled observations and reports blockers', async () => {
  const ready = { status: 'ready', displayLayout: ['A', 'B'] };
  const awake = { status: 'ready', displayLayout: ['B'] };
  const options = { delay: async () => {} };
  let observations = [{ status: 'mission_control_active' }, awake, { status: 'display_settling' }, ready, ready];
  assert.equal(await waitForDesktopReady(async () => observations.shift(), options), ready);
  assert.equal(observations.length, 0);
  for (const status of ['session_locked', 'session_unavailable', 'desktop_state_unknown', 'mission_control_active']) {
    await assert.rejects(waitForDesktopReady(async () => ({ status }), { ...options, samples: 2 }),
      { code: `SPACEWRIGHT_${status.toUpperCase()}` });
  }
  assert.equal(desktopStateError(ready, awake.displayLayout).code, 'SPACEWRIGHT_DISPLAY_CHANGED');
});

test('cleanup retains a focused, visible, fullscreen or unconfirmed Space', async () => {
  const live = snapshot();
  const action = { type: 'remove_empty_space', spaceUuid: 'B', label: 'personal', displayUuid: 'D' };
  const commands = [];
  for (const property of ['focused', 'visibleForCleanup', 'nativeFullscreen', 'occupancyUnknown']) {
    await executePinnedCleanup({ actions: [action] }, {
      discover: async () => ({ ...live, spaces: [live.spaces[0], { ...live.spaces[1], [property]: true }] }),
      mutate: async args => { commands.push(args); }
    });
  }
  assert.deepEqual(commands, []);
});

test('Space creation confirms its UUID from discovery without per-Space grid geometry', async () => {
  const live = snapshot();
  const [display] = live.displays;
  display.gridGeometry = { frame: display.frame, padding: { top: 4, bottom: 4, left: 4, right: 4 }, gap: 4 };
  const label = 'sandbox_wide';
  const plan = {
    scope: 'mode',
    workspaces: [{ workspaceId: '__sandbox', label, targetDisplay: display, spaceLayout: 'float' }],
    selectedWindows: [],
    actions: [{ type: 'ensure_space', workspaceId: '__sandbox' }]
  };
  const withGeometry = async () => structuredClone(live);
  const commands = [];
  const created = await executePinnedWorkspace(plan, '__sandbox', {
    discover: withGeometry,
    mutate: async (args, intent, verify) => {
      commands.push(intent.type);
      if (intent.type === 'ensure_space') live.spaces.push({ index: 3, uuid: 'NEW', label: '', display: 1 });
      if (intent.type === 'label') live.spaces.at(-1).label = label;
      if (intent.type === 'set_space_layout') live.spaces.at(-1).layout = 'float';
      const after = await withGeometry();
      delete after.displays[0].gridGeometry;
      assert.ok(await verify(after));
    }
  });
  assert.deepEqual(created, { __sandbox: 'NEW' });
  assert.deepEqual(commands, ['ensure_space', 'label', 'set_space_layout']);
});

for (const exhausted of [false, true]) test(`Sandbox retains verified bounds when ${exhausted
  ? 'the command retry budget is exhausted' : 'focused geometry is temporarily unreadable'}`, async () => {
  const live = snapshot();
  const workspaceId = '__sandbox';
  live.spaces[0].visible = true;
  live.spaces[1].visible = false;
  const actual = { x: 10, y: 100, w: 600, h: 400 };
  Object.assign(live.windows[0], { space: 2, display: 1, frame: actual, movable: true, resizable: true });
  const plan = {
    scope: 'mode',
    workspaces: [{ workspaceId, label: 'personal', targetSpace: live.spaces[1], targetDisplay: live.displays[0] }],
    selectedWindows: [{ ...live.windows[0], workspaceId, selector: { movable: true, resizable: true } }],
    actions: [{ type: 'resize_window', workspaceId, windowId: 10, grid: '1:1:0:0:1:1', focusRetry: 'hidden_space_once' }]
  };
  const commands = [], receipts = [];
  await executePinnedWorkspace(plan, workspaceId, {
    discover: async () => live.spaces[1].focused
      ? { completeness: 'partial', message: 'target grid query timed out' }
      : structuredClone(live),
    discoverFocus: async () => structuredClone(live),
    retryResize: async () => {
      if (exhausted) throw Object.assign(new Error('commandRetry execution budget exhausted'), {
        code: 'SPACEWRIGHT_EXECUTION_BUDGET_EXHAUSTED', budget: 'commandRetry'
      });
    },
    retainSandboxGeometry: async receipt => { receipts.push(receipt); },
    mutate: async (args, intent, verify) => {
      commands.push(intent.type);
      if (args[1] === 'space') {
        for (const space of live.spaces) space.focused = space.visible = space.index === Number(args[3]);
      }
      return verify(structuredClone(live));
    }
  });
  assert.deepEqual(commands, exhausted ? ['resize_window'] : ['resize_window', 'resize_focus', 'resize_focus_restore']);
  assert.equal(live.spaces[0].focused, true);
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0].frame, actual);
  assert.equal(receipts[0].spaceUuid, 'B');
});
function fixture() {
  let live = snapshot(), checkpoint;
  const commands = [], saves = [], consumed = [];
  const defaults = {top_padding:'4',bottom_padding:'4',left_padding:'4',right_padding:'4',window_gap:'4'};
  const settings = {A:{...defaults,left_padding:'16'},B:{...defaults,window_gap:'12'}};
  let external = 'all:12:0';
  const dependencies = {
    discover:async()=>structuredClone(live),check:async()=>{},delay:async()=>{},
    consume:async kind=>{consumed.push(kind);if(consumed.filter(k=>k==='serviceRecovery').length>1)throw new Error('serviceRecovery execution budget exhausted');},
    persist:async value=>{checkpoint=structuredClone(value);saves.push(checkpoint.status);},
    query:async args=>args[2]==='external_bar'?external:settings[live.spaces.find(s=>s.index===Number(args[3])).uuid][args[4]],
    mutate:async(args,intent,verify)=>{
      commands.push(args);
      if(args[0]==='--restart-service') {
        assert.equal(checkpoint.status,'restart_attempted');
        for(const s of live.spaces){s.label='';settings[s.uuid]={...defaults};s.index=3-s.index;}
        live.windows[0].space=2;live.windows[0].hasAxReference=true;external='off:0:0';
      } else if(args[1]==='space' && args[3]==='--label')live.spaces.find(s=>s.index===Number(args[2])).label=args[4];
      else if(args[1]==='config' && args[2]==='external_bar')external=args[3];
      else if(args[1]==='config')settings[live.spaces.find(s=>s.index===Number(args[3])).uuid][args[4]]=args[5];
      else if(args[1]==='space' && args[2]==='--focus')live.spaces.forEach(s=>s.focused=s.index===Number(args[3]));
      else throw new Error(`unplanned command ${args}`);
      assert.equal(await verify(),true);
    }
  };
  return {dependencies,commands,saves,consumed,settings,get live(){return live;},get checkpoint(){return checkpoint;}};
}

test('one service restart restores labels and settings by UUID after indexes change',async()=>{
  const f=fixture();
  const result=await recoverYabai(f.dependencies);
  assert.equal(result.status,'completed');
  assert.deepEqual(f.live.spaces.map(s=>[s.uuid,s.index,s.label]),[['A',2,'work'],['B',1,'personal']]);
  assert.equal(f.settings.A.left_padding,'16');assert.equal(f.settings.B.window_gap,'12');
  assert.deepEqual(f.saves.slice(0,2),['saved','restart_attempted']);
  assert.equal(f.commands.filter(a=>a[0]==='--restart-service').length,1);
  assert.deepEqual(f.consumed,['serviceRecovery']);
  assert.ok(f.commands.some(a=>a[2]==='2' && a[3]==='--label' && a[4]==='work'));
  assert.ok(!f.commands.some(a=>a[1]==='window' || a.includes('--destroy') || a.includes('--create')));
});

for (const scenario of ['dismissed', 'ownership changed', 'interrupted again']) {
  test(`Auto resumes interrupted Space metadata recovery at most once: ${scenario}`, async () => {
    const f = fixture();
    let waits = 0;
    f.dependencies.check = async () => {
      if (f.commands.length && (!waits || scenario === 'interrupted again')) {
        throw desktopStateError({ status: 'mission_control_active' });
      }
    };
    f.dependencies.waitForOverviewExit = async () => {
      waits++;
      if (scenario === 'ownership changed') f.live.windows[0].space = 1;
    };
    const attempt = recoverYabai(f.dependencies);
    if (scenario === 'dismissed') {
      assert.equal((await attempt).status, 'completed');
      assert.deepEqual(f.live.spaces.map(space => space.label), ['work', 'personal']);
    } else {
      await assert.rejects(attempt, scenario === 'interrupted again' ? /Mission Control/ : /ownership changed/);
      assert.equal(f.checkpoint.status, 'restart_attempted');
      assert.deepEqual(f.commands, [['--restart-service']]);
    }
    assert.equal(waits, 1);
    assert.equal(f.commands.filter(args => args[0] === '--restart-service').length, 1);
  });
}

test('conditional service recovery cancels if AX returns while checkpointing', async () => {
  const f = fixture();
  const persist = f.dependencies.persist;
  f.dependencies.persist = async value => {
    await persist(value);
    f.live.windows[0].hasAxReference = true;
  };
  assert.equal(await recoverYabai({
    ...f.dependencies, shouldRestart: current => current.windows[0].hasAxReference === false
  }), null);
  assert.deepEqual(f.saves, ['saved']);
  assert.deepEqual(f.consumed, []);
  assert.deepEqual(f.commands, []);
});

test('a refreshed app display name preserves recovery with the same process fingerprint',async()=>{
  const f=fixture(),mutate=f.dependencies.mutate;
  f.live.windows[0].app='zoom.us';
  f.dependencies.mutate=async(args,intent,verify)=>mutate(args,intent,async()=>{
    if(args[0]==='--restart-service')f.live.windows[0].app='Zoom';
    return verify();
  });
  assert.equal((await recoverYabai(f.dependencies)).status,'completed');
  assert.deepEqual(f.live.spaces.map(s=>s.label),['work','personal']);
});

test('renamed apps still require the same window, process, fingerprint and bundle',()=>{
  const saved=snapshot().windows[0],renamed={...saved,app:'New display name'};
  assert.equal(sameWindowIdentity(saved,renamed),true);
  for(const change of [{id:11},{pid:101},{processFingerprint:'replacement'},
    {processFingerprint:''},{bundleId:'another.app'}]) {
    assert.equal(sameWindowIdentity(saved,{...renamed,...change}),false);
  }
  for(const processFingerprint of [undefined,null,'']) {
    assert.equal(sameWindowIdentity({...saved,processFingerprint},{...renamed,processFingerprint}),false);
  }
});

test('new app windows after restart allow metadata restoration and remain available for replanning',async()=>{
  const f=fixture(),mutate=f.dependencies.mutate;
  f.dependencies.mutate=async(args,intent,verify)=>mutate(args,intent,async()=>{
    if(args[0]==='--restart-service')f.live.windows.push({...f.live.windows[0],id:11,app:'SmartGit',pid:101,processFingerprint:'process-101'});
    return verify();
  });
  assert.equal((await recoverYabai(f.dependencies)).status,'completed');
  assert.deepEqual(f.live.spaces.map(s=>s.label),['work','personal']);
  assert.ok(f.live.windows.some(w=>w.id===11));
  assert.ok(!f.commands.some(a=>a[1]==='window'));
});

test('a recovery checkpoint resumes with an additional app window without another restart',async()=>{
  const f=fixture(),mutate=f.dependencies.mutate;
  f.dependencies.mutate=async(args,...rest)=>{await mutate(args,...rest);if(args[0]==='--restart-service')throw new Error('interrupted');};
  await assert.rejects(recoverYabai(f.dependencies),/interrupted/);
  f.live.windows.push({...f.live.windows[0],id:11});
  f.dependencies.mutate=mutate;
  assert.equal((await recoverYabai({...f.dependencies,resume:structuredClone(f.checkpoint)})).status,'completed');
  assert.equal(f.commands.filter(a=>a[0]==='--restart-service').length,1);
});

test('windows disappearing after restart do not strand metadata restoration',async()=>{
  const f=fixture(),mutate=f.dependencies.mutate;
  f.dependencies.mutate=async(args,intent,verify)=>mutate(args,intent,async()=>{
    if(args[0]==='--restart-service')f.live.windows=[];
    return verify();
  });
  const result=await recoverYabai(f.dependencies);
  assert.equal(result.status,'completed');
  assert.deepEqual(result.disappearedWindows.map(w=>({id:w.id,app:w.app})),[{id:10,app:'Dia'}]);
  assert.equal(result.windows[0].id,10);
  assert.deepEqual(f.live.spaces.map(s=>s.label),['work','personal']);
  assert.equal(f.settings.A.left_padding,'16');assert.equal(f.settings.B.window_gap,'12');
  assert.ok(!f.commands.some(a=>a[1]==='window'));
});

test('interrupted recovery resumes after an old window closes without another restart',async()=>{
  const f=fixture(),mutate=f.dependencies.mutate;
  f.dependencies.mutate=async(args,...rest)=>{await mutate(args,...rest);if(args[0]==='--restart-service')throw new Error('interrupted');};
  await assert.rejects(recoverYabai(f.dependencies),/interrupted/);
  f.live.windows=[];f.dependencies.mutate=mutate;
  const result=await recoverYabai({...f.dependencies,resume:structuredClone(f.checkpoint)});
  assert.equal(result.status,'completed');assert.equal(result.disappearedWindows.length,1);
  assert.equal(f.commands.filter(a=>a[0]==='--restart-service').length,1);
});

test('a saved window disappearing before restart still stops recovery before mutation',async()=>{
  const f=fixture(),persist=f.dependencies.persist;
  f.dependencies.persist=async value=>{await persist(value);if(value.status==='saved')f.live.windows=[];};
  await assert.rejects(recoverYabai(f.dependencies),/window identities or ownership changed/);
  assert.deepEqual(f.commands,[]);
});

test('a disappeared ID reused during restoration is still rejected',async()=>{
  const f=fixture(),mutate=f.dependencies.mutate,saved=structuredClone(f.live.windows[0]);
  f.dependencies.mutate=async(args,intent,verify)=>mutate(args,intent,async()=>{
    if(args[0]==='--restart-service')f.live.windows=[];
    else f.live.windows=[{...saved,pid:101,space:2}];
    return verify();
  });
  await assert.rejects(recoverYabai(f.dependencies),/window identities or ownership changed/);
  assert.equal(f.checkpoint.status,'restoring');
  assert.equal(f.checkpoint.windows[0].pid,100);
  assert.ok(!f.commands.some(a=>a[1]==='window'));
});

for(const fault of ['moved','fullscreen','reused_id','partial'])test(`an additional window does not bypass ${fault} recovery protection`,async()=>{
  const f=fixture(),mutate=f.dependencies.mutate;
  f.dependencies.mutate=async(args,intent,verify)=>mutate(args,intent,async()=>{
    if(args[0]==='--restart-service') {
      f.live.windows.push({...f.live.windows[0],id:11,nativeFullscreen:fault==='fullscreen'});
      if(fault==='moved')f.live.windows[0].space=1;
      if(fault==='reused_id')f.live.windows[0].pid++;
      if(fault==='partial'){f.live.windows.shift();f.live.completeness='partial';}
    }
    return verify();
  });
  await assert.rejects(recoverYabai(f.dependencies),fault==='partial'
    ? /yabai did not become available after restart/ : /changed|fullscreen/);
  assert.deepEqual(f.commands,[['--restart-service']]);
});

test('an interrupted restart has a durable checkpoint that resumes without another restart',async()=>{
  const f=fixture(),mutate=f.dependencies.mutate;
  f.dependencies.mutate=async(args,...rest)=>{await mutate(args,...rest);if(args[0]==='--restart-service')throw new Error('interrupted');};
  await assert.rejects(recoverYabai(f.dependencies),/interrupted/);
  assert.equal(f.checkpoint.status,'restart_attempted');
  const saved=structuredClone(f.checkpoint);f.dependencies.mutate=mutate;
  await recoverYabai({...f.dependencies,resume:saved});
  assert.equal(f.commands.filter(a=>a[0]==='--restart-service').length,1);
  assert.deepEqual(f.live.spaces.map(s=>s.label),['work','personal']);
});

for(const fault of ['partial','duplicate_label','bsp','fullscreen'])test(`unsafe ${fault} discovery never restarts yabai`,async()=>{
  const f=fixture();
  if(fault==='partial')f.live.completeness='partial';
  if(fault==='duplicate_label')f.live.spaces[1].label='work';
  if(fault==='bsp')f.live.spaces[1].layout='bsp';
  if(fault==='fullscreen')f.live.windows[0].nativeFullscreen=true;
  await assert.rejects(recoverYabai(f.dependencies));assert.deepEqual(f.commands,[]);
});

for(const fault of ['space','display','window','label'])test(`changed ${fault} identity after restart stops before label or layout mutations`,async()=>{
  const f=fixture(),mutate=f.dependencies.mutate;
  f.dependencies.mutate=async(args,intent,verify)=>mutate(args,intent,async()=>{
    if(args[0]==='--restart-service') {
      if(fault==='space')f.live.spaces[0].uuid='REUSED';
      if(fault==='display')f.live.displays[0].frame.w++;
      if(fault==='window')f.live.windows[0].pid++;
      if(fault==='label')f.live.spaces[1].label='foreign';
    }
    return verify();
  });
  await assert.rejects(recoverYabai(f.dependencies),/changed/);
  assert.deepEqual(f.commands,[['--restart-service']]);
  assert.equal(f.checkpoint.status,'restart_attempted');
});

for(const fault of ['checkpoint','budget','cancel'])test(`${fault} failure blocks service mutation`,async()=>{
  const f=fixture();
  if(fault==='checkpoint')f.dependencies.persist=async()=>{throw new Error('disk unavailable');};
  if(fault==='budget')f.dependencies.consume=async()=>{throw new Error('serviceRecovery execution budget exhausted');};
  if(fault==='cancel')f.dependencies.check=async()=>{if(f.checkpoint)throw Object.assign(new Error('cancelled'),{code:'SPACEWRIGHT_CANCELLED'});};
  await assert.rejects(recoverYabai(f.dependencies));assert.deepEqual(f.commands,[]);
});

test('dry-run preview explicitly declares service effects without running any command',()=>{
  const result=recoveryPreview(snapshot());assert.equal(result.mutates,false);
  assert.equal(result.maxAttempts,1);assert.ok(result.sideEffects.includes('reload_yabairc'));
});
test('automatic recovery rejects changes since the failed observation before restarting',async()=>{
  for (const change of [f=>f.live.windows[0].pid++,f=>f.live.spaces[0].label='changed',f=>f.live.displays[0].uuid='changed']) {
    const f=fixture(),expected=structuredClone(f.live);change(f);
    await assert.rejects(recoverYabai({...f.dependencies,expectedSnapshot:expected}),/changed/);
    assert.deepEqual(f.commands,[]);
  }
  const before=snapshot(),after=structuredClone(before);after.windows[0].hasAxReference=true;after.windows[0].movable=true;
  assert.doesNotThrow(()=>assertServiceRecoveryInput(before,after));
});

const overlay = (id=20,title='Computer Use') => ({id,pid:200,app:'ChatGPT',bundleId:'com.openai.codex',
  title,role:'AXWindow',subrole:'AXSystemDialog',hasAxReference:true,frameVerified:true,
  frame:{x:10,y:10,w:360,h:264},resizable:false,space:1});
const tooltip = () => ({...overlay(30),title:'',role:'AXHelpTag',subrole:'',movable:true,
  frame:{x:911,y:867,w:57,h:21}});
test('hover tooltips can churn without invalidating a mode, but remain occupied and explicitly selectable',()=>{
  const value=snapshot(),hint=tooltip();
  const plan={scope:'mode',preconditions:{windows:executionCensus([...value.windows,hint])},selectedWindows:[]};
  validatePlanObjects(plan,value);
  validatePlanObjects(plan,{...value,windows:[...value.windows,{...hint,id:31}]});
  assert.equal(windowOccupiesSpace(hint),true);
  assert.deepEqual(selectRole([hint],{appNames:['ChatGPT'],selector:{movable:true}}).selected,[]);
  assert.deepEqual(selectRole([hint],{appNames:['ChatGPT'],selector:{role:'AXHelpTag'}}).selected,[hint]);
  assert.deepEqual(selectRole([hint],{appNames:['ChatGPT'],windowId:30}).selected,[hint]);
  assert.deepEqual(executionCensus([hint],[30]),[hint]);
  const selectedPlan={...plan,preconditions:{windows:[...value.windows,hint]},selectedWindows:[hint]};
  assert.throws(()=>validatePlanObjects(selectedPlan,value),/census changed/);
});
test('unverified or interactive help-tag lookalikes still invalidate the mode',()=>{
  const value=snapshot(),plan={scope:'mode',preconditions:{windows:value.windows},selectedWindows:[]};
  for(const change of [{role:'AXWindow',subrole:'AXSystemDialog'},{subrole:'AXDialog'},
    {hasAxReference:false},{frameVerified:false},{resizable:true},{nativeFullscreen:true},
    {frame:{x:0,y:0,w:601,h:21}},{frame:{x:0,y:0,w:57,h:201}},{frame:{x:0,y:0,w:0,h:21}}]) {
    assert.throws(()=>validatePlanObjects(plan,{...value,windows:[...value.windows,{...tooltip(),...change}]}),/census changed/);
  }
});
test('known observation overlays can appear and disappear without invalidating an aggregate layout',()=>{
  const value=snapshot();value.windows[0].hasAxReference=true;
  const plan={scope:'mode',preconditions:{windows:executionCensus(value.windows)},selectedWindows:[]};
  validatePlanObjects(plan,{...value,windows:[...value.windows,overlay(),overlay(21,'Computer Use Controls')]});
  assert.deepEqual(executionCensus([overlay()]),[]);
  assert.equal(windowOccupiesSpace(overlay()),true);
  assert.equal(executionCensus([overlay()],[20]).length,1);
  assert.equal(selectRole([{...overlay(),movable:true}],{appNames:['ChatGPT'],selector:{movable:true}}).selected.length,0);
  assert.equal(selectRole([{...overlay(),movable:true}],{appNames:['ChatGPT'],windowId:20,selector:{movable:true}}).selected.length,1);
  validatePlanObjects(plan,value);
});
test('permission prompts, ordinary dialogs and changed overlay fingerprints still invalidate the census',()=>{
  const value=snapshot(),plan={scope:'mode',preconditions:{windows:value.windows},selectedWindows:[]};
  for(const change of [{title:'Allow Accessibility Access?'},{app:'Dia'},{bundleId:'other.app'},
    {resizable:true},{subrole:'AXDialog'},{hasAxReference:false},{frameVerified:false},
    {frame:{x:0,y:0,w:1200,h:900}}]) {
    const window={...overlay(),...change};assert.equal(isObservationOverlay(window),false);
    assert.throws(()=>validatePlanObjects(plan,{...value,windows:[...value.windows,window]}),/census changed/);
  }
});
test('AX diagnostics name affected apps and windows and use a distinct recovery exit',()=>{
  const error=axReferenceError({windows:[{id:25370,app:'Dia'}]});
  assert.equal(error.code,'SPACEWRIGHT_AX_UNAVAILABLE');assert.equal(AX_UNAVAILABLE_EXIT,76);
  assert.match(error.message,/Dia \(25370\)/);assert.match(error.message,/repair-yabai/);
});
test('an app minimum size reports the exact window and requested/actual geometry',async()=>{
  const value=snapshot(),config=starterConfig(),machine={displayBindings:{primary:'D'}};
  value.displays[0].frame.h=800;value.spaces[0].label='coding_solo';value.spaces[0].windows=[10];value.spaces[1].windows=[];
  Object.assign(value.windows[0],{app:'Code',movable:true,resizable:true,hasAxReference:true});
  config.workspaces.coding.variants.solo.layout={type:'canvas',regions:[{role:'editor',grid:'2:1:0:0:1:1'}]};
  const desired=buildDesiredState(config,compileV2(config),{kind:'workspace',id:'coding',mode:'solo'},value);
  const plan=buildExecutionPlan(value,desired,compareState(value,desired,machine));
  await assert.rejects(executePinnedWorkspace(plan,'coding',{
    discover:async()=>value,
    mutate:async(args,intent,verify)=>{
      assert.equal(args[3],'--grid');value.windows[0].frame={x:0,y:0,w:1200,h:620};return verify(value);
    }
  }),/Code \(10\).*expected.*actual.*minimum window size/);
});

for (const staleAX of [false, true]) test(`grid position correction uses ${staleAX ? 'a fresh AX reference' : 'one absolute move'} and confirms the entire frame`, async () => {
  const value = snapshot();
  const config = starterConfig();
  const machine = { displayBindings: { primary: 'D' } };
  value.spaces[0] = { ...value.spaces[0], label: 'coding_solo', visible: true, windows: [10] };
  value.spaces[1].windows = [];
  value.displays[0].frame = { x: -1200, y: 100, w: 1200, h: 800 };
  Object.assign(value.windows[0], { app: 'Code', display: 1, movable: true, resizable: true, hasAxReference: true,
    ...(staleAX && { axFrameUnavailable: true }) });
  config.workspaces.coding.variants.solo.layout = { type: 'canvas', regions: [{ role: 'editor', grid: '2:1:0:0:1:1' }] };
  const desired = buildDesiredState(config, compileV2(config), { kind: 'workspace', id: 'coding', mode: 'solo' }, value);
  const plan = buildExecutionPlan(value, desired, compareState(value, desired, machine));
  const commands = [];
  let retries = 0;
  await executePinnedWorkspace(plan, 'coding', {
    discover: async () => value,
    retryResize: async () => { retries++; },
    moveNativePosition: async (window, x, y, intent, verify) => {
      assert.equal(staleAX, true);
      assert.equal(intent.positionCorrection, true);
      assert.equal(intent.targetDisplayUuid, 'D');
      assert.equal(intent.spaceUuid, 'A');
      commands.push(['native_ax', window.pid, window.id, x, y]);
      Object.assign(value.windows[0].frame, { x, y });
      return verify(value);
    },
    mutate: async (args, intent, verify) => {
      commands.push(args.slice(3));
      if (args[3] === '--grid') {
        value.windows[0].frame = { x: -1100, y: 125, w: 1200, h: 400 };
        assert.equal(intent.positionCorrection, undefined);
      } else {
        assert.equal(intent.positionCorrection, true);
        Object.assign(value.windows[0].frame, { x: -1200, y: 100 });
      }
      return verify(value);
    }
  });
  assert.deepEqual(commands, [['--grid', '2:1:0:0:1:1'],
    staleAX ? ['native_ax', 100, 10, -1200, 100] : ['--move', 'abs:-1200:100']]);
  assert.equal(retries, 1);
});
for(const target of [{kind:'mode',id:'solo',mode:'solo'},{kind:'workspace',id:'coding',mode:'solo'}])test(`observation overlay churn preserves the ${target.kind} plan digest and app selection`,()=>{
  const value=snapshot(),config=starterConfig();
  value.spaces[0].label='coding_solo';value.windows[0].app='Code';value.windows[0].movable=true;value.windows[0].resizable=true;
  config.modes.solo.displays=[{role:'primary',workspaceOrder:['coding']}];
  const machine={displayBindings:{primary:'D'}};
  const make=raw=>{
    const normalized=structuredClone(raw);
    for(const space of normalized.spaces)space.windows=normalized.windows.filter(w=>w.space===space.index).map(w=>w.id);
    const desired=buildDesiredState(config,compileV2(config),target,normalized);
    const comparison=compareState(normalized,desired,machine);
    return buildExecutionPlan(normalized,desired,comparison);
  };
  const before=make(value);value.windows.push({...overlay(),movable:true},{...overlay(21,'Computer Use Controls'),movable:true});
  value.windows.push(tooltip());
  const after=make(value);
  assert.equal(after.planId,before.planId);assert.deepEqual(after.selectedWindows,before.selectedWindows);
});
