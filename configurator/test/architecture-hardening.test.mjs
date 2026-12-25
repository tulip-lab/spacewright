import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { starterConfig, compileV2 } from '../lib/config-v2.mjs';
import { starterV3, describeDisplays, topologyKey } from '../lib/config-v3.mjs';
import { normalizeSnapshot, buildDesiredState, compareState, buildExecutionPlan } from '../lib/state-engine.mjs';
import { selectRole } from '../lib/window-policy.mjs';
import { discoverState } from '../lib/discovery.mjs';
import { generationDocument, stableRead, withConfigurationWrite } from '../lib/config-store.mjs';
import { acquireExecution, processIdentity, runBounded, verifyLease } from '../lib/execution-coordinator.mjs';
import { runWebTask, cancelWebTask } from '../lib/task-coordinator.mjs';
const exec = promisify(execFile);
const root = new URL('../..', import.meta.url).pathname;
const fish = (code) => execFileSync('fish', ['--no-config', '-c', code], { cwd: root, encoding: 'utf8' }).trim();
const machine = { version: 1, displayBindings: { primary: 'D' } };
const raw = () => ({ displays: [{ index: 1, uuid: 'D', frame: { x: 0, y: 0, w: 1200, h: 900 }, 'is-built-in': true }], spaces: [{ index: 1, uuid: 'S', display: 1, label: 'coding_solo', type: 'float' }], windows: [{ id: 10, pid: 100, app: 'Code', title: 'Editor', display: 1, space: 1, frame: { x: 0, y: 0, w: 600, h: 900 }, 'can-move': true, 'can-resize': true, 'is-visible': true }] });
const baseConfig = starterConfig();
const plan = (value, config = baseConfig) => {
  const snapshot = normalizeSnapshot(value, machine);
  const desired = buildDesiredState(config, compileV2(config), {kind:'workspace',id:'coding',mode:'solo'}, snapshot);
  return buildExecutionPlan(snapshot, desired, compareState(snapshot, desired, machine));
};
async function fixture(config = starterConfig()) {
  const directory = await mkdtemp(join(tmpdir(), 'spacewright-hardening-'));
  const configRoot = join(directory,'config'), stateRoot = join(directory,'state'), fakeBin = join(directory,'bin');
  await Promise.all([mkdir(configRoot), mkdir(stateRoot), mkdir(fakeBin)]);
  const dataFile = join(directory,'data.json'), logFile = join(directory,'commands.jsonl');
  await writeFile(dataFile, JSON.stringify(raw()));
  await writeFile(join(configRoot,`config.v${config.version}.json`), `${JSON.stringify(config,null,2)}\n`);
  await writeFile(join(stateRoot,'machine.json'), JSON.stringify(machine));
  const mock = `#!${process.execPath}
const fs = require('fs');
const data = JSON.parse(fs.readFileSync(process.env.MOCK_DATA,'utf8'));
function save() {
 const pending=process.env.MOCK_DATA+'.'+process.pid;
 fs.writeFileSync(pending,JSON.stringify(data));
 fs.renameSync(pending,process.env.MOCK_DATA);
}
const args = process.argv.slice(2); const kind=args[1]; const command=args[3];
if(args[0]==='--restart-service') {
 fs.appendFileSync(process.env.MOCK_LOG,JSON.stringify(args)+'\\n');
 data.restartCount=(data.restartCount || 0)+1;data.spaces.forEach(s=>s.label='');
 if(!data.axRecoveryIneffective)for(const w of data.windows)Object.assign(w,{'has-ax-reference':true,'can-move':true,'can-resize':true,role:'AXWindow',title:'Recovered'});
 save();process.exit(0);
}
if(kind==='config') {
 const name=args[2]==='--space'?args[4]:args[2],key=args[2]==='--space'?args[3]+':'+name:name;
 data.settings ||= {};const value=data.settings[key] || (name==='external_bar'?'off:0:0':'4');
 const replacement=args[2]==='--space'?args[5]:args[3];
 if(replacement!=null){data.settings[key]=replacement;save();}else console.log(value);
 process.exit(0);
}
function removeSpace(index) {
 data.spaces=data.spaces.filter(s=>s.index!==index);
 const indexes=new Map(data.spaces.map((s,i)=>[s.index,i+1]));data.windows.forEach(w=>w.space=indexes.get(w.space));data.spaces.forEach(s=>s.index=indexes.get(s.index));
}
if(kind==='query') {
 const key=args[2].slice(2); let result=data[key];
 if (key==='windows' && data.driftAfterVerifiedWorkspace) {
  const runs = process.env.SPACEWRIGHT_STATE_ROOT + '/runs';
  if (fs.existsSync(runs) && fs.readdirSync(runs).filter(name => name.endsWith('.json')).some(name => {
   const journal = JSON.parse(fs.readFileSync(runs + '/' + name, 'utf8'));
   return journal.steps?.some(step => step.action === 'workspace' && step.status === 'completed');
  })) {
   data.windows[0].frame.w = 960;
   delete data.driftAfterVerifiedWorkspace;
   save();
  }
 }
 if (key==='windows' && data.moveAfterObservation) {
  const runs = process.env.SPACEWRIGHT_STATE_ROOT + '/runs';
  if (fs.existsSync(runs) && fs.readdirSync(runs).some(name => name.endsWith('.operations')
    && fs.existsSync(runs + '/' + name + '/adaptive-minimum-10.json'))) {
   data.windows[0].frame.x += 30;
   delete data.moveAfterObservation;
   save();
  }
 }
 if (key==='windows' && !args[3] && data.preflightBlip) {
  data.windowQueries=(data.windowQueries || 0)+1;
  if (data.windowQueries===2) result=[...result, data.preflightBlip];
  save();
 }
 if(key==='spaces' && !args[3] && data.pendingFocus) {
  if(data.pendingFocus.polls-- === 0) {
   data.spaces.forEach(s=>s['has-focus']=s.index===data.pendingFocus.index);
   delete data.pendingFocus;
  }
  save();
 }
 if(key==='spaces' && !args[3] && data.pendingRemoval) {
  if(data.pendingRemoval.polls-- === 0) {
   removeSpace(data.pendingRemoval.index);
   result=data.spaces;
   delete data.pendingRemoval;
  }
  save();
 }
 if(key==='spaces' && args[3]==='--space') result=args[4] ? data.spaces.find(s=>s.index===Number(args[4])) : data.spaces.find(s=>s['has-focus']);
 if(key==='windows' && args[3]==='--window') result=data.windows.find(w=>w.id===Number(args[4]));
 if(!result) process.exit(3); console.log(JSON.stringify(result)); process.exit(0);
}
fs.appendFileSync(process.env.MOCK_LOG,JSON.stringify(args)+'\\n');
if(data.delay)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,data.delay);
const resizeExitCode = command==='--resize' && data.resizeExitCodes?.[args[2]];
if(resizeExitCode)process.exit(resizeExitCode);
if(data.fail || data.failId===Number(args[2]) || command==='--grid' && data.failGridId===Number(args[2])) process.exit(7);
if(kind==='window') {
 const w=data.windows.find(w=>w.id===Number(args[2])); if(!w)process.exit(3);
if(!data.ineffective && data.ineffectiveWindowId!==w.id && (!data.resizeNeedsFocus || command!=='--grid' || data.spaces.some(s=>s.index===w.space && s['has-focus']))) {
 if(command==='--space') {w.space=Number(args[4]);w.display=data.spaces.find(s=>s.index===w.space).display;}
 if(command==='--grid' && data.ineffectiveGridId!==w.id) {const [rows,cols,x,y,width,height]=args[4].split(':').map(Number); const f=data.displays.find(d=>d.index===w.display).frame; w.frame={x:f.x+f.w*x/cols,y:f.y+f.h*y/rows,w:f.w*width/cols,h:f.h*height/rows};}
 if(command==='--grid' && data.gridMinimumWidths?.[w.id]) w.frame.w=Math.max(w.frame.w,data.gridMinimumWidths[w.id]);
 if(command==='--grid' && data.lateWindows) {data.windows.push(...data.lateWindows);delete data.lateWindows;}
 if(command==='--move') {const p=args[4].split(':').slice(1).map(Number);w.frame.x=p[0];w.frame.y=p[1];}
 if(command==='--resize') {const p=args[4].split(':').slice(1).map(Number);w.frame.w=Math.max(p[0],data.minimumWidths?.[w.id]||0);w.frame.h=p[1];}
 if(command==='--toggle' && args[4]==='native-fullscreen') w['is-native-fullscreen']=false;
 }
}
if(kind==='space' && command==='--label')data.spaces.find(s=>s.index===Number(args[2])).label=args[4];
if(kind==='space' && args[2]==='--create')data.spaces.push({index:Math.max(...data.spaces.map(s=>s.index))+1,uuid:'CREATED-'+data.spaces.length,display:Number(args[3]),label:'',type:'bsp'});
if(kind==='space' && command==='--layout')data.spaces.find(s=>s.index===Number(args[2])).type=args[4];
if(kind==='space' && args[2]==='--focus') {
 const index=data.spaces.find(s=>s.index===Number(args[3]) || s.label===args[3])?.index;
 if(data.delayFocusConfirmation)data.pendingFocus={index,polls:1};else data.spaces.forEach(s=>s['has-focus']=s.index===index);
 if(data.resizeNeedsFocus || data.trackVisibleSpaces) {
  const target=data.spaces.find(s=>s.index===index);
  for(const space of data.spaces.filter(s=>s.display===target.display))space['is-visible']=space.index===index;
 }
 if(data.axObservation && !data.axRequiresService)for(const w of data.windows.filter(w=>w.space===index && (!data.axObservedApp || w.app===data.axObservedApp)))Object.assign(w,{'has-ax-reference':true,'can-move':!data.axNeedsRefresh,'can-resize':true,role:'AXWindow',subrole:'AXStandardWindow',title:'Observed'});
}
if(kind==='space' && command==='--destroy') {
 if(data.delayCleanupConfirmation)data.pendingRemoval={index:Number(args[2]),polls:1};
 else removeSpace(Number(args[2]));
}
if(kind==='space' && command==='--move') {
 const old=new Map(data.spaces.map(s=>[s.uuid,s.index])),space=data.spaces.find(s=>s.index===Number(args[2]));data.spaces=data.spaces.filter(s=>s!==space);data.spaces.splice(Number(args[4])-1,0,space);
 const indexes=new Map(data.spaces.map((s,i)=>[old.get(s.uuid),i+1]));data.windows.forEach(w=>w.space=indexes.get(w.space));data.spaces.forEach(s=>s.index=indexes.get(s.index));
}
save();
`;
  await writeFile(join(fakeBin,'yabai'), mock, {mode:0o755});
  await writeFile(join(fakeBin,'open'), `#!${process.execPath}
const fs=require('fs'),d=JSON.parse(fs.readFileSync(process.env.MOCK_DATA,'utf8'));
fs.appendFileSync(process.env.MOCK_LOG,JSON.stringify(['open',...process.argv.slice(2)])+'\\n');
if(d.recoveryMode==='fail')process.exit(7);
if(d.recoveryMode==='timeout')process.exit(124);
if(d.recoveryMode!=='ineffective') { d.axNeedsRefresh=false;d.windows[0]['can-move']=true;if(d.recoveryMode==='replace')d.windows[0].id=20;if(d.recoveryMode==='reuse')d.windows[0].pid++; }
fs.writeFileSync(process.env.MOCK_DATA,JSON.stringify(d));
`,{mode:0o755});
  const env = {...process.env, HOME:directory,XDG_CONFIG_HOME:configRoot,XDG_CACHE_HOME:join(directory,'cache'),PATH:`${fakeBin}:${process.env.PATH}`,SPACEWRIGHT_CONFIG_ROOT:configRoot,SPACEWRIGHT_STATE_ROOT:stateRoot,MOCK_DATA:dataFile,MOCK_LOG:logFile};
  // The harness must outlive the backend deadline plus process-group cleanup;
  // otherwise durable multi-operation fixtures are killed as if they had hung.
  const cli = (args) => exec(join(root,'bin/spacewright'), args, {env, timeout:130000, maxBuffer:4000000});
  const setData = async (change) => {const data=JSON.parse(await readFile(dataFile,'utf8'));change(data);await writeFile(dataFile,JSON.stringify(data));};
  const commands = async () => (await readFile(logFile,'utf8').catch(()=>'' )).trim().split('\n').filter(Boolean).map(JSON.parse);
  return {directory,configRoot,stateRoot,dataFile,env,cli,setData,commands,close:()=>rm(directory,{recursive:true,force:true})};
}

test('auto mode retains its one replan after a transient preflight window disappears', async () => {
  const config = starterV3();
  config.apps.chat = { name: 'Chat', match: { appNames: ['Fixture Chat'] } };
  config.workspaces.coding.windows.helper = { app: 'chat', required: false };
  config.workspaces.coding.configurations.tall = {
    layout: { type: 'canvas', regions: [{ role: 'editor', grid: '1:2:0:0:1:1' }, { role: 'helper', grid: '1:2:1:0:1:1' }] },
    runtime: { runner: 'primary_helper' }
  };
  const f = await fixture(config);
  try {
    f.env.SPACEWRIGHT_BANNER_DISABLE = '1';
    await writeFile(join(f.directory, 'bin', 'sysctl'), '#!/bin/sh\necho Macmini9,1\n', { mode: 0o755 });
    await writeFile(join(f.stateRoot, 'machine.json'), JSON.stringify({
      version: 2, hardwareProfile: 'mac_mini', hardwareProfileConfirmed: true, displayBindings: { tall: 'D' },
      topologySelections: { 'external:tall': 'single_tall' }
    }));
    await f.setData(data => {
      Object.assign(data.displays[0], { 'is-built-in': false, frame: { x: 0, y: 0, w: 900, h: 1200 } });
      Object.assign(data.spaces[0], { label: 'coding_tall', 'has-focus': true, 'is-visible': true });
      data.preflightBlip = { ...data.windows[0], id: 20, pid: 200, app: 'Transient' };
      data.lateWindows = [
        { ...data.windows[0], id: 21, pid: 201, app: 'Fixture Chat', title: 'Chat' },
        { ...data.windows[0], id: 22, pid: 202, app: 'Unrelated', title: 'Unrelated' }
      ];
    });
    const output = await f.cli(['mode', 'auto']);
    const result = JSON.parse(output.stdout.replace(/\nSPACEWRIGHT_VERIFIED\n$/, ''));
    assert.equal(result.status, 'completed');
    assert.equal(result.summary.verified, true);
    assert.equal(result.summary.selectedWindows, 2);
    assert.match(output.stderr, /Verified · 1 display · 2 selected windows/);
    assert.equal(result.verification.converged, true);
    assert.deepEqual(result.plan.selectedWindows.map(window => window.id), [10, 21]);
    const journal = JSON.parse(await readFile(result.journal, 'utf8'));
    assert.equal(journal.steps.filter(step => step.type === 'reconciliation').length, 1);
    assert.equal(journal.steps.find(step => step.type === 'reconciliation').reason, 'window_state_changed');
    const commands = await f.commands();
    assert.equal(commands.filter(args => args[1] === 'window' && args[2] === '10').length, 1);
    assert.ok(commands.some(args => args[1] === 'window' && args[2] === '21'));
    assert.ok(!commands.some(args => args[1] === 'window' && args[2] === '22'));
  } finally { await f.close(); }
});

test('Auto, workspace and apply enforce reviewed arguments before any desktop mutation', async () => {
  const f = await fixture(starterV3());
  try {
    f.env.SPACEWRIGHT_BANNER_DISABLE = '1';
    await writeFile(join(f.directory, 'bin', 'sysctl'), '#!/bin/sh\necho Macmini9,1\n', { mode: 0o755 });
    await writeFile(join(f.stateRoot, 'machine.json'), JSON.stringify({
      version: 2, hardwareProfile: 'mac_mini', hardwareProfileConfirmed: true,
      displayBindings: { wide: 'D' }, topologySelections: { 'external:wide': 'single_wide' }
    }));
    await f.setData(data => {
      data.displays[0]['is-built-in'] = false;
      data.spaces[0].label = 'coding_wide';
      data.spaces[0]['has-focus'] = true;
      data.windows[0].pid = process.pid;
    });
    for (const target of [['mode', 'auto'], ['workspace', 'coding'], ['apply', 'auto']]) {
      for (const invalid of ['--no-reconclie', '--expected-config-digest', '--no-reconcile=false']) {
        await assert.rejects(f.cli([...target, invalid]), /unsupported|requires a value|does not accept a value/);
      }
      const options = ['--no-reconcile', '--json'];
      const { plan } = JSON.parse((await f.cli([...target, ...options, '--dry-run'])).stdout);
      assert.equal(plan.recovery.automaticAttempts, 0);
      assert.ok(plan.actions.length > 0);
      for (const [kind, key] of [['plan-id', 'planId'], ['config-digest', 'configDigest'], ['snapshot-id', 'snapshotId']]) {
        await assert.rejects(f.cli([...target, ...options, `--expected-${kind}=stale`]), error => {
          const result = JSON.parse(error.stdout);
          assert.equal(error.code, 75, JSON.stringify({ target, kind, reason: result.reason, stderr: error.stderr }));
          assert.equal(result.status, 'stale');
          assert.deepEqual(result.changed, [key]);
          assert.equal(result.actual[key], plan[key]);
          assert.equal(result.plan.recovery.automaticAttempts, 0);
          assert.match(result.reason.message, /Preview expired/);
          return true;
        });
      }
      assert.deepEqual(await f.commands(), []);
    }
    const target = ['workspace', 'coding', '--json', '--no-reconcile'];
    const { plan } = JSON.parse((await f.cli([...target, '--dry-run'])).stdout);
    const result = JSON.parse((await f.cli([...target, `--expected-plan-id=${plan.planId}`,
      `--expected-config-digest=${plan.configDigest}`, `--expected-snapshot-id=${plan.snapshotId}`])).stdout);
    assert.equal(result.status, 'completed');
    assert.ok((await f.commands()).some(args => args[3] === '--grid'));
  } finally { await f.close(); }
});

for (const [app, observeRestoresAx, scope] of [
  ['Calendar', false, 'auto'], ['Calendar', true, 'auto'], ['Reminders', false, 'auto'], ['Reminders', true, 'auto'],
  ['Calendar', false, 'workspace'], ['Calendar', true, 'workspace'], ['Calendar', false, 'workspace_default'],
  ['Calendar', false, 'auto_opt_in']
]) {
  const role = app.toLowerCase();
  const mode = scope.startsWith('auto');
  const explicit = ['workspace', 'auto_opt_in'].includes(scope);
  const includeNotes = scope === 'auto';
  const restart = !observeRestoresAx && (includeNotes || explicit);
  const expectedCalendarSpace = restart || observeRestoresAx && !includeNotes ? 4 : 3;
  test(`Wide + Sidecar with stranded ${app} verifies ${scope} (observation recovers AX: ${observeRestoresAx})`, async () => {
    const config = starterV3();
    for (const app of ['Notes', 'Calendar', 'Reminders', 'Terminal']) {
      config.apps[app.toLowerCase()] = { name: app, match: { appNames: [app] } };
    }
    const coding = config.workspaces.coding;
    coding.windows.notes = { app: 'notes', required: false };
    coding.configurations.wide.layout = { type: 'canvas', regions: [
      { role: 'notes', grid: '1:2:0:0:1:1' }, { role: 'editor', grid: '1:2:1:0:1:1' }
    ] };
    config.workspaces.control = { name: 'Control', spaceLabel: 'control', defaultConfiguration: 'ipad',
      windows: { terminal: { app: 'terminal', required: true } },
      configurations: { ipad: { layout: { type: 'window', role: 'terminal' } } } };
    config.workspaces.calendar = { name: 'Calendar', spaceLabel: 'calendar', defaultConfiguration: 'ipad',
      windows: { reminders: { app: 'reminders', required: role !== 'reminders' }, calendar: { app: 'calendar', required: role !== 'calendar' } },
      configurations: { ipad: { layout: { type: 'canvas', regions: [
        { role: 'calendar', grid: '1:2:0:0:1:1' }, { role: 'reminders', grid: '1:2:1:0:1:1' }
      ] } } } };
    const setup = config.hardwareProfiles.mac_mini.setups.wide_sidecar;
    setup.lanes[1].workspaceOrder = ['control', 'calendar'];
    Object.assign(setup.workspaceConfigurations, { control: 'ipad', calendar: 'ipad' });
    const f = await fixture(config);
    try {
      f.env.SPACEWRIGHT_BANNER_DISABLE = '1';
      await writeFile(join(f.directory, 'bin', 'sysctl'), '#!/bin/sh\necho Macmini9,1\n', { mode: 0o755 });
      await writeFile(join(f.stateRoot, 'machine.json'), JSON.stringify({
        version: 2, hardwareProfile: 'mac_mini', hardwareProfileConfirmed: true, displayBindings: { wide: 'D', sidecar: 'IPAD' },
        displayKinds: { IPAD: 'sidecar' }, topologySelections: { 'external:wide+sidecar:wide': 'wide_sidecar' }
      }));
      await f.setData(data => {
        data.axObservation = observeRestoresAx;
        if (observeRestoresAx) data.axObservedApp = includeNotes ? 'Notes' : app;
        data.resizeNeedsFocus = true;
        data.displays[0]['is-built-in'] = false;
        data.displays.push({ index: 2, uuid: 'IPAD', frame: { x: 1200, y: 0, w: 900, h: 700 } });
        Object.assign(data.spaces[0], { label: 'coding_wide', 'has-focus': true, 'is-visible': true });
        data.spaces.push(
          { index: 2, uuid: 'OTHER-WIDE', display: 1, label: 'personal', type: 'float' },
          { index: 3, uuid: 'CONTROL', display: 2, label: 'control_ipad', type: 'float', 'is-visible': false },
          { index: 4, uuid: 'CALENDAR', display: 2, label: 'calendar_ipad', type: 'float', 'is-visible': true }
        );
        const editor = data.windows[0];
        editor.frame.x = 600;
        const missing = { title: '', role: '', 'has-ax-reference': false, 'can-move': false, 'can-resize': false };
        data.windows.push(
          ...(includeNotes ? [{ ...editor, ...missing, id: 11, pid: process.pid, app: 'Notes', frame: { x: 0, y: 450, w: 600, h: 450 } }] : []),
          { ...editor, ...missing, id: 12, pid: process.ppid, app, space: 3, display: 2, frame: { x: 1200, y: 0, w: 450, h: 700 } },
          { ...editor, id: 13, pid: 103, app: app === 'Calendar' ? 'Reminders' : 'Calendar', space: 4, display: 2, frame: { x: 1650, y: 0, w: 450, h: 700 } },
          { ...editor, id: 14, pid: 104, app: 'Terminal', space: 3, display: 2, frame: { x: 1200, y: 0, w: 900, h: 700 } }
        );
      });
      const args = [...(mode ? ['mode', 'auto'] : ['workspace', 'calendar']), ...(explicit ? ['--recover-optional-ax'] : []), '--json'];
      const preview = JSON.parse((await f.cli([...args, '--dry-run'])).stdout);
      assert.deepEqual((preview.plan.optionalAxRecovery?.windows || []).map(window => window.app).sort(),
        includeNotes ? [app, 'Notes'].sort() : explicit ? [app] : []);
      assert.ok(preview.plan.preparations.some(item => item.spaceUuid === 'CONTROL' && item.role === role));
      assert.ok(preview.comparison.drifts.some(d => d.code === 'optional_windows_unavailable' && d.role === role));
      assert.ok(!preview.comparison.drifts.some(d => d.code === 'optional_window_missing' && d.role === role));
      assert.deepEqual(await f.commands(), []);
      const result = JSON.parse((await f.cli(args)).stdout);
      assert.equal(result.status, 'completed');
      assert.equal(result.verification.converged, true);
      const journal = JSON.parse(await readFile(result.journal, 'utf8'));
      assert.equal(journal.serviceRecovery?.status, restart ? 'completed' : undefined);
      assert.equal((await f.commands()).filter(args => args[0] === '--restart-service').length, restart ? 1 : 0);
      if (includeNotes) {
        const notes = journal.after.windows.find(window => window.id === 11);
        assert.equal(notes.space, 1);
        assert.deepEqual(notes.frame, { x: 0, y: 0, w: 600, h: 900 });
      }
      const recovered = journal.after.windows.find(window => window.id === 12);
      assert.equal(recovered.space, expectedCalendarSpace);
      if (expectedCalendarSpace === 4) assert.deepEqual(recovered.frame, { x: role === 'calendar' ? 1200 : 1650, y: 0, w: 450, h: 700 });
      assert.deepEqual(result.layoutIssues.filter(issue => issue.kind === 'skipped').map(issue => issue.role),
        expectedCalendarSpace === 3 ? [role] : []);
      if (!mode) assert.ok(!(await f.commands()).some(args => args[1] === 'window' && ['10', '14'].includes(args[2])));
    } finally { await f.close(); }
  });
}

for (const setupId of ['single_wide', 'single_tall', 'wide_tall', 'wide_sidecar', 'tall_sidecar']) {
  test(`Auto verifies window frames, Spaces and repeat execution on ${setupId}`, async () => {
    const config = starterV3();
    const setup = config.hardwareProfiles.mac_mini.setups[setupId];
    config.apps.calendar = { name: 'Calendar', match: { appNames: ['Calendar'] } };
    config.apps.reminders = { name: 'Reminders', match: { appNames: ['Reminders'] } };
    config.workspaces.calendar = {
      name: 'Calendar', spaceLabel: 'calendar', defaultConfiguration: 'panel',
      windows: { calendar: { app: 'calendar', required: true }, reminders: { app: 'reminders', required: true } },
      configurations: { panel: { layout: { type: 'canvas', regions: [
        { role: 'calendar', grid: '1:2:0:0:1:1' }, { role: 'reminders', grid: '1:2:1:0:1:1' }
      ] } } }
    };
    setup.lanes.at(-1).workspaceOrder.push('calendar');
    setup.workspaceConfigurations.calendar = 'panel';
    const aiApps = setupId === 'tall_sidecar' ? ['Hermes', 'Obsidian', 'ChatGPT', 'Notes'] : [];
    if (aiApps.length) {
      const roles = aiApps.map(app => app.toLowerCase());
      for (const [index, role] of roles.entries()) config.apps[role] = { name: aiApps[index], match: { appNames: [aiApps[index]] } };
      config.workspaces.ai = {
        name: 'AI', spaceLabel: 'gtd_ai', defaultConfiguration: 'panel',
        windows: Object.fromEntries(roles.map(role => [role, { app: role, required: true }])),
        configurations: { panel: { layout: { type: 'canvas', regions: roles.map((role, index) => ({
          role, grid: `2:2:${index % 2}:${Math.floor(index / 2)}:1:1`
        })) } } }
      };
      setup.lanes[0].workspaceOrder.push('ai');
      setup.workspaceConfigurations.ai = 'panel';
    }
    const machine = { version: 2, hardwareProfile: 'mac_mini', hardwareProfileConfirmed: true,
      displayBindings: {}, displayKinds: {}, topologySelections: {} };
    const frames = {
      wide: { x: 0, y: 0, w: 2304, h: 1296 },
      tall: { x: -1278, y: 0, w: 1278, h: 1704 },
      sidecar: { x: 2304, y: 0, w: 1024, h: 768 }
    };
    const displays = setup.match.displays.map(({ role, kind }, index) => {
      const uuid = `DISPLAY-${role}`;
      machine.displayBindings[role] = uuid;
      if (kind === 'sidecar') machine.displayKinds[uuid] = kind;
      return { index: index + 1, uuid, frame: frames[role] };
    });
    machine.topologySelections[topologyKey(describeDisplays({ displays }, machine))] = setupId;
    const f = await fixture(config);
    try {
      f.env.SPACEWRIGHT_BANNER_DISABLE = '1';
      await writeFile(join(f.directory, 'bin', 'sysctl'), '#!/bin/sh\necho Macmini9,1\n', { mode: 0o755 });
      await writeFile(join(f.stateRoot, 'machine.json'), JSON.stringify(machine));
      await f.setData(data => {
        data.displays = displays;
        Object.assign(data.spaces[0], { label: `coding_${setup.compatibilityMode}`, 'has-focus': true, 'is-visible': true });
        data.spaces.push({ index: 2, uuid: 'CALENDAR', display: displays.length, label: 'calendar_panel', type: 'float', 'is-visible': displays.length > 1 });
        const editor = data.windows[0];
        editor.frame = { ...displays[0].frame, w: displays[0].frame.w / 2 };
        data.windows.push({ ...editor, id: 11, app: 'Calendar' }, { ...editor, id: 12, app: 'Reminders' });
        if (aiApps.length) {
          data.trackVisibleSpaces = true;
          data.spaces.push({ index: 3, uuid: 'AI', display: 1, label: 'gtd_ai_panel', type: 'float', 'is-visible': false });
          data.windows.push(...aiApps.map((app, index) => ({ ...editor, id: 20 + index, app })));
        }
      });
      const parse = output => JSON.parse(output.stdout);
      const preview = parse(await f.cli(['mode', 'auto', '--dry-run', '--json']));
      assert.equal(preview.plan.executable, true);
      assert.deepEqual(await f.commands(), []);
      const applied = parse(await f.cli(['mode', 'auto', '--json']));
      assert.equal(applied.verification.converged, true);
      const journal = JSON.parse(await readFile(applied.journal, 'utf8'));
      assert.deepEqual(applied.timingsMs, journal.timingsMs);
      for (const phase of ['preflight', 'layout', 'verification']) assert.ok(Number.isInteger(applied.timingsMs[phase]));
      assert.ok(journal.steps.every(step => Number.isInteger(step.durationMs)));
      const [editor, calendar, reminders, ...aiWindows] = journal.after.windows;
      const panel = displays.at(-1).frame;
      assert.equal(editor.space, 1);
      assert.equal(journal.after.spaces.find(space => space.focused)?.uuid, 'S');
      assert.deepEqual(editor.frame, displays[0].frame);
      assert.equal(calendar.space, 2);
      assert.equal(reminders.space, 2);
      assert.deepEqual(calendar.frame, { ...panel, w: panel.w / 2 });
      assert.deepEqual(reminders.frame, { ...panel, x: panel.x + panel.w / 2, w: panel.w / 2 });
      const tall = displays[0].frame;
      assert.deepEqual(aiWindows.map(window => window.app), aiApps);
      for (const [index, window] of aiWindows.entries()) {
        assert.equal(window.space, 3);
        assert.equal(window.display, 1);
        assert.deepEqual(window.frame, {
          x: tall.x + index % 2 * tall.w / 2, y: tall.y + Math.floor(index / 2) * tall.h / 2,
          w: tall.w / 2, h: tall.h / 2
        });
      }
      const previousCommands = await f.commands();
      const repeated = parse(await f.cli(['mode', 'auto', '--json']));
      assert.equal(repeated.noop, true);
      assert.deepEqual(Object.keys(repeated.timingsMs), ['preflight']);
      assert.deepEqual(await f.commands(), previousCommands);
    } finally { await f.close(); }
  });
}

for (const scenario of ['observe', 'restart', 'still unavailable', 'partial observe', 'partial restart']) {
  test(`GTD Support handles AX-less Dia windows: ${scenario}`, async () => {
    const partial = scenario.startsWith('partial');
    const observes = scenario.endsWith('observe');
    const pending = partial ? [22] : [21, 22];
    const config = starterV3();
    config.apps.dia = { name: 'Dia', match: { appNames: ['Dia'] } };
    config.workspaces.support = {
      name: 'Support', spaceLabel: 'support', defaultConfiguration: 'wide',
      windows: { dia: { app: 'dia', required: false, selector: { movable: true, non_empty_title: true } } },
      configurations: { wide: {
        activation: observes ? { type: 'windowPresent', role: 'dia' } : { type: 'always' },
        layout: { type: 'canvas', regions: [{ role: 'dia', grid: '1:2:0:0:1:1' }] },
        runtime: { runner: 'gtd_support', runnerOptions: { mode: 'wide' } }
      } }
    };
    config.hardwareProfiles.mac_mini.setups.single_wide.lanes[0].workspaceOrder.push('support');
    const f = await fixture(config);
    const args = ['workspace', 'support'];
    const result = output => JSON.parse(output.replace(/\nSPACEWRIGHT_VERIFIED\n$/, ''));
    try {
      f.env.SPACEWRIGHT_BANNER_DISABLE = '1';
      await writeFile(join(f.directory, 'bin', 'sysctl'), '#!/bin/sh\necho Macmini9,1\n', { mode: 0o755 });
      await writeFile(join(f.stateRoot, 'machine.json'), JSON.stringify({
        version: 2, hardwareProfile: 'mac_mini', hardwareProfileConfirmed: true, displayBindings: { wide: 'D' },
        topologySelections: { 'external:wide': 'single_wide' }
      }));
      await f.setData(data => {
        data.displays[0]['is-built-in'] = false;
        Object.assign(data.spaces[0], { label: 'coding_wide', 'has-focus': true, 'is-visible': true });
        data.spaces.push({ index: 2, uuid: 'ORIGIN', display: 1, label: 'other', type: 'float', 'is-visible': false });
        const dia = { ...data.windows[0], pid: process.pid, app: 'Dia', title: '', space: 2,
          'has-ax-reference': false, 'can-move': false, 'can-resize': false };
        data.windows.push({ ...dia, id: 21, ...(partial ? {
          title: 'Browser', 'has-ax-reference': true, 'can-move': true, 'can-resize': true
        } : {}) }, { ...dia, id: 22 });
        data.resizeNeedsFocus = true;
        data.axObservedApp = 'Dia';
      });
      const preview = result((await f.cli([...args, '--dry-run', '--json'])).stdout);
      assert.equal(preview.plan.executable, true);
      assert.equal(preview.plan.preparations.length, 1);
      assert.deepEqual(preview.plan.preparations[0].windows.map(window => window.id), pending);
      assert.equal(preview.plan.preparations[0].spaceUuid, 'ORIGIN');
      const aggregate = result((await f.cli(['mode', 'auto', '--dry-run', '--json'])).stdout);
      assert.ok(aggregate.plan.warnings.some(warning => warning.code === 'dia_window_unavailable'));
      assert.deepEqual(aggregate.plan.optionalAxRecovery.windows.map(window => window.id), pending);
      assert.deepEqual(await f.commands(), []);
      if (!partial) await assert.rejects(f.cli(args), /yabai cannot access 2 Dia window/);
      else assert.deepEqual(aggregate.plan.selectedWindows.filter(window => window.role === 'dia').map(window => window.id), [21]);
      assert.equal((await f.commands()).some(command => command[0] === '--restart-service' || command[1] === 'window'), false);
      await f.setData(data => {
        data.axObservation = observes;
        data.axRecoveryIneffective = scenario === 'still unavailable';
        data.resizeNeedsFocus = false;
      });
      const applied = result((await f.cli(['mode', 'auto'])).stdout);
      assert.equal(applied.status, 'completed');
      assert.equal(applied.verification.converged, true);
      const journal = JSON.parse(await readFile(applied.journal, 'utf8'));
      const transition = JSON.parse((await f.cli(['transition-history'])).stdout).transitions[0];
      assert.equal(journal.transitionRunId, transition.runId);
      assert.equal(transition.execution.runId, journal.runId);
      assert.deepEqual(transition.execution.timingsMs, journal.timingsMs);
      assert.ok(Number.isInteger(journal.timingsMs.preparation));
      assert.equal(Object.hasOwn(journal.timingsMs, 'service_recovery'), !observes);
      assert.equal((await f.commands()).filter(command => command[0] === '--restart-service').length, observes ? 0 : 1);
      assert.equal(journal.serviceRecovery?.status, observes ? undefined : 'completed');
      assert.equal(journal.after.spaces.find(space => space.focused).uuid, 'S');
      const dia = journal.after.windows.filter(window => window.app === 'Dia');
      const destination = journal.after.spaces.find(space => space.label === (scenario === 'still unavailable' ? 'other' : 'support_wide'));
      assert.deepEqual(dia.map(window => window.id), [21, 22]);
      assert.ok(dia.every(window => window.space === destination.index));
      assert.equal(applied.layoutIssues.some(issue => issue.role === 'dia' && issue.kind === 'skipped'), scenario === 'still unavailable');
    } finally { await f.close(); }
  });
}

test('auto mode leaves an untitled Dia surface in place and lays out the titled window', async () => {
  const config = starterV3();
  config.settings = { cleanupEmptySpaces: 'all' };
  config.apps.dia = { name: 'Dia', match: { appNames: ['Dia'] } };
  config.workspaces.support = {
    name: 'Support', spaceLabel: 'support', defaultConfiguration: 'wide',
    windows: { dia: { app: 'dia', required: false, selector: { non_empty_title: true } } },
    configurations: { wide: {
      layout: { type: 'canvas', regions: [{ role: 'dia', grid: '1:2:0:0:1:1' }] },
      runtime: { runner: 'gtd_support', runnerOptions: { mode: 'wide' } }
    } }
  };
  config.hardwareProfiles.mac_mini.setups.single_wide.lanes[0].workspaceOrder.push('support');
  const f = await fixture(config);
  try {
    f.env.SPACEWRIGHT_BANNER_DISABLE = '1';
    await writeFile(join(f.directory, 'bin', 'sysctl'), '#!/bin/sh\necho Macmini9,1\n', { mode: 0o755 });
    await writeFile(join(f.stateRoot, 'machine.json'), JSON.stringify({
      version: 2, hardwareProfile: 'mac_mini', hardwareProfileConfirmed: true, displayBindings: { wide: 'D' },
      topologySelections: { 'external:wide': 'single_wide' }
    }));
    await f.setData(data => {
      data.displays[0]['is-built-in'] = false;
      Object.assign(data.spaces[0], { label: 'coding_wide', 'has-focus': true, 'is-visible': true });
      data.spaces.push({ index: 2, uuid: 'SUPPORT', display: 1, label: 'support_wide', type: 'float' });
      data.spaces.push({ index: 3, uuid: 'UNTITLED', display: 1, label: '', type: 'float' });
      const dia = { ...data.windows[0], pid: 101, app: 'Dia', role: 'AXWindow', subrole: 'AXStandardWindow', 'has-ax-reference': true };
      data.windows.push({ ...dia, id: 21, title: 'Browser', space: 2, frame: { x: 50, y: 0, w: 800, h: 540 } });
      data.windows.push({ ...dia, id: 22, title: '', space: 3, frame: { x: 15, y: 87, w: 928, h: 544 } });
      data.ineffectiveWindowId = 22;
    });
    const preview = JSON.parse((await f.cli(['mode', 'auto', '--dry-run', '--json'])).stdout);
    assert.ok(preview.plan.warnings.some(warning => warning.code === 'untitled_support_window_retained' && warning.windowIds.includes(22)));
    assert.equal(preview.plan.actions.find(action => action.type === 'resize_window' && action.windowId === 21)?.grid, '1:2:0:0:1:1');
    assert.ok(!preview.plan.selectedWindows.some(window => window.id === 22));
    assert.ok(!preview.plan.actions.some(action => action.spaceUuid === 'UNTITLED'));
    assert.deepEqual(await f.commands(), []);

    const output = await f.cli(['mode', 'auto']);
    const result = JSON.parse(output.stdout.replace(/\nSPACEWRIGHT_VERIFIED\n$/, ''));
    assert.equal(result.status, 'completed');
    assert.ok(result.layoutIssues.some(issue => issue.kind === 'skipped' && /untitled Dia/.test(issue.message)));
    const data = JSON.parse(await readFile(f.dataFile, 'utf8'));
    assert.deepEqual(data.windows.find(window => window.id === 21).frame, { x: 0, y: 0, w: 600, h: 900 });
    assert.deepEqual(data.windows.find(window => window.id === 22).frame, { x: 15, y: 87, w: 928, h: 544 });
    assert.equal(data.windows.find(window => window.id === 22).space, 3);
    assert.ok(!((await f.commands()).some(args => args[1] === 'window' && args[2] === '22')));

    await f.setData(next => { next.windows.find(window => window.id === 22).title = 'Loaded tab'; });
    const after = JSON.parse((await f.cli(['mode', 'auto', '--dry-run', '--json'])).stdout);
    assert.ok(after.plan.selectedWindows.some(window => window.workspaceId === 'support' && window.id === 22));
  } finally { await f.close(); }
});

for (const scenario of ['workspace', 'mode', 'ineffective', 'no retry budget']) {
  test(`hidden Space resize recovery handles ${scenario}`, async () => {
    const config = starterConfig();
    config.modes.solo.displays[0].workspaceOrder = ['coding'];
    config.settings = {cleanupEmptySpaces: 'none'};
    if (scenario === 'no retry budget') config.settings.executionBudgets = {commandRetry: 0};
    const f = await fixture(config);
    try {
      await f.setData(data => {
        data.resizeNeedsFocus = true;
        data.ineffective = scenario === 'ineffective';
        data.spaces[0]['is-visible'] = false;
        data.spaces.push({index: 2, uuid: 'VISIBLE', display: 1, label: 'personal', type: 'float',
          'is-visible': true, 'has-focus': scenario !== 'mode'});
        if (scenario === 'mode') {
          data.displays.push({index: 2, uuid: 'OTHER-DISPLAY', frame: {x: 1200, y: 0, w: 1000, h: 900}});
          data.spaces.push({index: 3, uuid: 'FOCUSED', display: 2, label: 'reference', type: 'float',
            'is-visible': true, 'has-focus': true});
        }
      });
      const target = scenario === 'mode' ? ['solo'] : ['coding', 'solo'];
      const preview = JSON.parse((await f.cli(['apply', ...target, '--dry-run', '--json'])).stdout);
      assert.equal(preview.plan.actions.find(action => action.type === 'resize_window').focusRetry, 'hidden_space_once');
      assert.deepEqual(await f.commands(), []);

      const failed = scenario === 'ineffective' || scenario === 'no retry budget';
      const attempt = f.cli(['apply', ...target, '--json']);
      const output = failed ? await attempt.then(() => assert.fail('expected the layout to fail'), error => error) : await attempt;
      const result = JSON.parse(output.stdout);
      assert.equal(result.status, failed ? 'failed' : 'completed');
      const journal = JSON.parse(await readFile(result.journal, 'utf8'));
      const focuses = (await f.commands()).filter(args => args[1] === 'space' && args[2] === '--focus').map(args => args[3]);
      const resizes = (await f.commands()).filter(args => args[1] === 'window' && args[3] === '--grid');
      if (scenario === 'no retry budget') {
        assert.match(result.error, /commandRetry execution budget exhausted/);
        assert.deepEqual(focuses, []);
        assert.equal(resizes.length, 1);
        return;
      }
      assert.equal(resizes.length, 2);
      assert.equal(journal.operations.filter(op => op.type === 'resize_focus' && op.status === 'verified_success').length, 1);
      if (scenario === 'ineffective') {
        assert.match(result.error, /window geometry postcondition failed/);
        assert.deepEqual(focuses, ['1', '2']);
      } else {
        assert.equal(journal.verification.converged, true);
        if (scenario === 'mode') assert.deepEqual(focuses, ['1', '2', '3']);
        else assert.ok(focuses.every(index => index === '1' || index === 'coding_solo'));
      }
    } finally {
      await f.close();
    }
  });
}

for(const ineffective of [false,true])test(`persistent AX loss uses at most one service recovery (${ineffective?'ineffective':'recovered'})`,async()=>{
  const f=await fixture();
  try {
    await f.setData(data=>{
      data.axObservation=true;data.axRequiresService=true;data.axRecoveryIneffective=ineffective;
      data.spaces[0]['has-focus']=true;
      data.spaces.push({index:2,uuid:'AX-SPACE',display:1,label:'original',type:'float'});
      Object.assign(data.windows[0],{space:2,title:'',role:'','has-ax-reference':false,'can-move':false,'can-resize':false});
    });
    const preview=JSON.parse((await f.cli(['apply','coding','solo','--dry-run','--json'])).stdout);
    assert.equal(preview.plan.preparations[0].fallback.type,'restart_yabai');
    assert.equal((await f.commands()).length,0);
    let output;
    try {output=await f.cli(['apply','coding','solo','--json']);}
    catch(error){if(!ineffective)throw error;output=error;}
    const result=JSON.parse(output.stdout);
    assert.equal(result.status,ineffective?'failed':'completed');
    const commands=await f.commands();
    assert.equal(commands.filter(a=>a[0]==='--restart-service').length,1);
    const journal=JSON.parse(await readFile(result.journal,'utf8'));
    assert.equal(journal.serviceRecovery.status,'completed');
    assert.ok(journal.planRelations.some(r=>r.phase==='service_recovery'));
    const checkpoint=JSON.parse(await readFile(journal.serviceRecovery.checkpoint,'utf8'));
    assert.equal(checkpoint.status,'completed');
    const data=JSON.parse(await readFile(f.dataFile,'utf8'));
    assert.equal(data.spaces.find(s=>s.uuid==='AX-SPACE').label,'original');
    if(ineffective) {
      assert.match(result.error,/window references remain unavailable/);
      assert.ok(!commands.some(a=>a[1]==='window' || a.includes('--create')));
    }else assert.equal(journal.verification.converged,true);
  }finally{await f.close();}
});

test('unfinished service restoration blocks apply and a fresh repair before any desktop mutation',async()=>{
  const f=await fixture();
  try {
    await mkdir(join(f.stateRoot,'service-recovery'));
    await writeFile(join(f.stateRoot,'service-recovery','123456-1234abcd.json'),JSON.stringify({status:'restoring'}));
    for (const args of [['plan','coding','solo'],['apply','coding','solo','--dry-run']]) {
      await assert.rejects(f.cli([...args, '--json']), error => {
        const { plan, comparison } = JSON.parse(error.stdout);
        assert.equal(plan.executable, false);
        assert.equal(comparison.converged, false);
        const blocker = plan.blockers.find(item => item.code === 'unfinished_yabai_recovery');
        assert.equal(blocker.checkpointId, '123456-1234abcd');
        assert.match(blocker.message, /repair-yabai --resume=123456-1234abcd/);
        return true;
      });
    }
    assert.deepEqual((await readdir(f.stateRoot)).sort(), ['machine.json', 'service-recovery']);
    for(const args of [['apply','coding','solo','--json'],['repair-yabai']]) {
      await assert.rejects(f.cli(args),error=>{
        assert.match(error.stderr,/repair-yabai --resume=123456-1234abcd/);return true;
      });
    }
    assert.deepEqual(await f.commands(),[]);
  }finally{await f.close();}
});
test('zero service recovery budget prevents the restart after failed AX observation',async()=>{
  const config=starterConfig();config.settings={executionBudgets:{serviceRecovery:0}};
  const f=await fixture(config);
  try {
    await f.setData(data=>{
      data.axRequiresService=true;data.spaces[0]['has-focus']=true;
      data.spaces.push({index:2,uuid:'AX-SPACE',display:1,label:'original',type:'float'});
      Object.assign(data.windows[0],{space:2,title:'',role:'','has-ax-reference':false,'can-move':false,'can-resize':false});
    });
    await assert.rejects(f.cli(['apply','coding','solo','--json']),error=>{
      assert.match(error.stderr,/serviceRecovery execution budget exhausted/);return true;
    });
    const commands=await f.commands();
    assert.ok(!commands.some(a=>a[0]==='--restart-service' || a[1]==='window'));
  }finally{await f.close();}
});

test('Space AX observation restores focus and replans optional windows before fixed layout',async()=>{
  const config=starterConfig();
  config.workspaces.coding.variants.solo.layout={type:'canvas',regions:[{role:'editor',grid:'1:2:0:0:1:1'},{role:'assistant',grid:'1:2:1:0:1:1'}]};
  const f=await fixture(config);
  try {
    await f.setData(data=>{
      data.axObservation=true;data.spaces[0]['has-focus']=true;
      data.spaces.push({index:2,uuid:'AX-SPACE',display:1,label:'',type:'float'});
      Object.assign(data.windows[0],{space:2,title:'',role:'','has-ax-reference':false,'can-move':false,'can-resize':false});
      data.windows.push({...data.windows[0],id:11,app:'ChatGPT'});
    });
    const {stdout}=await exec(join(root,'bin/spacewright'),['apply','coding','solo','--json'],{env:f.env,timeout:30000,maxBuffer:4000000});
    const result=JSON.parse(stdout);assert.equal(result.status,'completed');
    const journal=JSON.parse(await readFile(result.journal,'utf8'));
    assert.equal(journal.preparationPlan.preparations[0].type,'observe_space');
    assert.equal(journal.planRelations.length,1);
    assert.deepEqual(journal.plan.selectedWindows.map(w=>w.id),[10,11]);
    assert.equal(journal.after.spaces.find(s=>s.focused).uuid,'S');
    const commands=await f.commands();
    assert.deepEqual(commands.slice(0,2),[['-m','space','--focus','2'],['-m','space','--focus','1']]);
    assert.ok(commands.slice(2).some(a=>a[1]==='window' && a[2]==='11' && a[3]==='--grid'));
    assert.ok(!commands.some(a=>a[0]==='open' || a.includes('--restart-service')));
  }finally{await f.close();}
});

for (const [app, recovers] of [['Reminders', true], ['Reminders', false], ['Notes', true]]) test(`Tall observes optional ${app} once when AX ${recovers ? 'returns' : 'stays unavailable'}`, async () => {
  const role = app.toLowerCase();
  const config = starterConfig();
  config.apps[role] = { name: app, match: { appNames: [app] } };
  config.workspaces.coding.windows[role] = { app: role, required: false, selector: { movable: true } };
  config.workspaces.coding.variants.tall.layout = { type: 'canvas', regions: [
    { role: 'editor', grid: '2:1:0:1:1:1' }, { role, grid: '2:2:1:0:1:1' }
  ] };
  config.modes.tall.displays[0].role = 'primary';
  const f = await fixture(config);
  try {
    await f.setData(data => {
      data.axObservation = recovers;
      data.displays[0].frame = { x: 0, y: 0, w: 900, h: 1200 };
      Object.assign(data.spaces[0], { label: '', 'has-focus': true });
      data.spaces.push({ index: 2, uuid: 'TARGET', display: 1, label: 'coding_tall', type: 'float' });
      Object.assign(data.windows[0], { space: 2, frame: { x: 0, y: 600, w: 900, h: 600 } });
      data.windows.push({ ...data.windows[0], id: 11, pid: 101, app, title: '', role: '',
        frame: { x: 0, y: 600, w: 450, h: 600 }, 'has-ax-reference': false, 'can-move': false, 'can-resize': false });
    });
    const preview = JSON.parse((await f.cli(['apply', 'tall', '--dry-run', '--json'])).stdout);
    assert.deepEqual(preview.plan.preparations.map(p => [p.type, p.role, p.bestEffort]), [['observe_space', role, true]]);
    assert.deepEqual(await f.commands(), []);
    const result = JSON.parse((await f.cli(['apply', 'tall', '--json'])).stdout);
    assert.equal(result.status, 'completed');
    assert.equal(result.verification.converged, true);
    assert.equal(result.plan.selectedWindows.some(w => w.id === 11), recovers);
    assert.deepEqual((await f.commands()).filter(a => a[2] === '--focus'), [['-m', 'space', '--focus', '2'], ['-m', 'space', '--focus', '1']]);
    assert.ok(!(await f.commands()).some(a => a.includes('--restart-service')));
    const data = JSON.parse(await readFile(f.dataFile, 'utf8'));
    const window = data.windows.find(w => w.id === 11);
    assert.equal(window.space, 2);
    assert.deepEqual(window.frame, { x: recovers ? 450 : 0, y: recovers ? 0 : 600, w: 450, h: 600 });
  } finally { await f.close(); }
});

for(const recovery of ['refresh','fullscreen'])test(`AX observation can precede a separate ${recovery} preparation without layout in between`,async()=>{
  const config=starterConfig();config.workspaces.coding.variants.solo.runtime={runner:'primary_helper'};
  const f=await fixture(config);
  try {
    await f.setData(data=>{
      data.axObservation=true;data.axNeedsRefresh=recovery==='refresh';
      data.spaces[0]['has-focus']=true;
      data.spaces.push({index:2,uuid:'AX-SPACE',display:1,label:'',type:'float'});
      Object.assign(data.windows[0],{space:2,title:'',role:'','has-ax-reference':false,'can-move':false,'is-native-fullscreen':recovery==='fullscreen'});
    });
    const {stdout}=await exec(join(root,'bin/spacewright'),['apply','coding','solo','--json'],{env:f.env,timeout:30000,maxBuffer:4000000});
    const result=JSON.parse(stdout);assert.equal(result.status,'completed');
    const journal=JSON.parse(await readFile(result.journal,'utf8'));
    assert.equal(journal.planRelations.length,2);
    assert.deepEqual(journal.preparationPlans.map(p=>p.preparations[0].type),['observe_space',recovery==='refresh'?'refresh_app':'native_fullscreen']);
    assert.equal(journal.operations.filter(o=>o.type==='adapter_preparation').length,2);
    const commands=await f.commands(),recoveryIndex=commands.findIndex(a=>a[0]==='open' || a[3]==='--toggle');
    assert.ok(recoveryIndex>=2);assert.ok(!commands.slice(0,recoveryIndex).some(a=>a[1]==='window' && a[3]!=='--toggle'));
  }finally{await f.close();}
});

test('per-Space partial discovery fails closed and prevents empty Space destruction', () => {
  const output=fish(`
    source lib/spacewright/common/ws_core.fish
    source lib/spacewright/common/workspace_finalize.fish
    set -gx WORKSPACE_DISABLE_YABAI_AUTO_RESTART 1
    function ws_query_spaces; echo '[{"index":1,"uuid":"S1","display":1,"label":""},{"index":2,"uuid":"S2","display":1,"label":"sandbox_solo"}]'; end
    function spacewright_config_effective; echo '{}'; end
    function ws_yabai
      if test "$argv[2]" = space; echo MUTATED; return 0; end
      if test "$argv[5]" = 1; echo '[]'; return 0; end
      return 1
    end
    set -l windows (ws_query_windows workspace_plan all)
    echo discovery_status=$status
    echo windows_count=(count $windows)
    workspace_cleanup_empty_spaces --policy managed
    echo cleanup_status=$status
  `);
  assert.match(output,/discovery_status=1/);assert.match(output,/windows_count=0/);assert.match(output,/cleanup_status=1/);assert.doesNotMatch(output,/MUTATED/);
});

test('window operation reports command failure, timeout and identity-bound cache hit', () => {
  const output=fish(`
    source lib/spacewright/common/ws_core.fish
    source lib/spacewright/common/ws_window.fish
    set -gx SPACEWRIGHT_STATE_ROOT (mktemp -d)
    set -gx SPACEWRIGHT_RUNTIME_GENERATION G
    set -g fail 7
    function ws_yabai
      if test "$argv[2]" = query; echo '{"id":10,"pid":100,"app":"Code","space":1}'; return 0; end
      return $fail
    end
    ws_window 10 --grid 1:1:0:0:1:1; echo failed=$status
    set fail 142
    ws_window 10 --grid 1:1:0:0:1:1; echo timeout=$status
    set fail 0
    ws_window 10 --grid 1:1:0:0:1:1; echo cached=$status
    set -gx SPACEWRIGHT_RUNTIME_GENERATION G2
    ws_window 10 --grid 1:1:0:0:1:1; echo new_generation=$status
    functions -e ws_yabai
    function ws_yabai; return 142; end
    ws_window 10 --space 2; echo query_timeout=$status
    rm -rf "$SPACEWRIGHT_STATE_ROOT"
  `);
  assert.match(output,/failed=4/);assert.match(output,/timeout=124/);assert.match(output,/cached=124/);assert.match(output,/new_generation=0/);assert.match(output,/query_timeout=124/);
});

test('selection rejects minimized, native fullscreen, mismatched bundle and required ambiguity', () => {
  const windows=normalizeSnapshot({windows:[...raw().windows,{...raw().windows[0],id:11,'is-minimized':true},{...raw().windows[0],id:12,'is-native-fullscreen':true},{...raw().windows[0],id:13,'bundle-id':'wrong'}]}).windows;
  const role={appNames:['Code'],bundleIds:['correct'],cardinality:'many'};
  assert.deepEqual(selectRole(windows,role).selected.map(w=>w.id),[10]);
  assert.equal(selectRole([...windows.slice(0,1),{...windows[0],id:99}],{...role,cardinality:'one'}).ambiguous,true);
});

test('target preconditions ignore unrelated title/frame but invalidate selected identity, Space and config', () => {
  const original=raw();original.windows.push({...structuredClone(original.windows[0]),id:99,app:'Unrelated'});
  const before=plan(original);const unrelated=structuredClone(original);unrelated.windows[1].title='Changed';unrelated.windows[1].frame.x=300;
  assert.equal(plan(unrelated).planId,before.planId);assert.notEqual(normalizeSnapshot(original).snapshotId,normalizeSnapshot(unrelated).snapshotId);
  for (const change of [(v)=>v.windows[0].pid++, (v)=>v.spaces[0].uuid='NEW', (v)=>v.displays[0].frame.w=1600]) {
    const v=structuredClone(original);change(v);assert.notEqual(plan(v).planId,before.planId);
  }
  const config=starterConfig();config.metadata.name='changed';assert.notEqual(plan(original,config).planId,before.planId);
  const partial=plan({...original,completeness:'partial',missingQueries:['windows:space:2']});assert.equal(partial.executable,false);
  assert.equal(before.scope,'workspace');assert.ok(!before.runnerCommands.some(c=>['finalize','order','postprocess'].includes(c[0])));
});

test('configuration guard rejects interrupted saves and serializes independent writers', async () => {
  const dir=await mkdtemp(join(tmpdir(),'spacewright-config-guard-'));const path=join(dir,'config.v2.json');await writeFile(path,JSON.stringify(starterConfig()));
  try {
    await assert.rejects(withConfigurationWrite(dir,async()=>{await assert.rejects(withConfigurationWrite(dir,async()=>{}),/active or incomplete/);throw new Error('interrupted');}),/interrupted/);
    await assert.rejects(stableRead(path),/incomplete or in progress/);
    const config=starterConfig();const a=generationDocument(config,null);config.metadata.name='new';const b=generationDocument(config,null);assert.notEqual(a.generated.generation_id,b.generated.generation_id);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('unknown live lock owners are never reclaimed and copied tokens cannot bypass ancestry', async () => {
  const dir=await mkdtemp(join(tmpdir(),'spacewright-lease-'));
  try {
    const lease=await acquireExecution(dir,{controller:'test'}, {inherit:false});
    assert.equal(await verifyLease(dir,lease.env),true);
    assert.equal(await verifyLease(dir,lease.env,process.ppid),false);
    await assert.rejects(acquireExecution(dir,{}, {inherit:false}),/unrecognized live owner/);
    assert.equal(await verifyLease(dir,{SPACEWRIGHT_EXECUTION_TOKEN:'fake',SPACEWRIGHT_EXECUTION_RUN_ID:lease.owner.runId}),false);
    const unknown=join(dir,'execution.lock','owner.json');await writeFile(unknown,JSON.stringify({pid:process.pid,runId:'unknown'}));
    await assert.rejects(acquireExecution(dir,{}, {inherit:false}),/unrecognized live owner/);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('cancel escalates an unresponsive process group within a bounded grace period', async () => {
  const abort=new AbortController();const started=Date.now();
  const pending=runBounded(process.execPath,['-e',"process.on('SIGTERM',()=>{}); setInterval(()=>{},100)"],{signal:abort.signal,deadline:Date.now()+5000});
  setTimeout(()=>abort.abort(Object.assign(new Error('cancelled'),{code:'SPACEWRIGHT_CANCELLED'})),150);
  await assert.rejects(pending,/cancelled/);assert.ok(Date.now()-started<3500);
});

test('web tasks reject unverified zero exits and finish despite activity-log failures', async () => {
  const task={id:'x',status:'queued',logs:[]};
  await runWebTask(task,[[]],{executable:'/usr/bin/true',env:process.env,append:(t,l)=>t.logs.push(l),activity:async()=>{throw new Error('log unavailable');}});
  assert.equal(task.status,'failed');assert.ok(task.finishedAt);assert.match(task.loggingError,/log unavailable/);
  const cancelled={id:'y',status:'queued',logs:[]};cancelWebTask(cancelled);await runWebTask(cancelled,[[]],{executable:'/usr/bin/true',env:process.env,append:()=>{},activity:async()=>{}});assert.equal(cancelled.status,'cancelled');assert.ok(cancelled.finishedAt);
});

test('real Fish backend consumes pinned identities, dry-run is inert and a second apply is a noop', async () => {
  const f=await fixture();try {
    const preview=JSON.parse((await f.cli(['apply','coding','solo','--dry-run','--json'])).stdout);assert.equal(preview.mutates,false);assert.deepEqual(await f.commands(),[]);
    const applied=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);assert.equal(applied.status,'completed');assert.equal(applied.verification.converged,true);
    const journal=JSON.parse(await readFile(applied.journal,'utf8'));assert.deepEqual(journal.plan.selectedWindows.map(w=>w.id),[10]);assert.ok(journal.effects.some(e=>e.windowId===10));
    const count=(await f.commands()).length;assert.ok(count>0);
    const again=JSON.parse((await f.cli(['run','coding','solo','--json'])).stdout);assert.equal(again.noop,true);assert.equal((await f.commands()).length,count);
    assert.deepEqual(again.summary.workspaces.map(w => w.status), ['verified']);
    assert.deepEqual(again.progress.pending, []);
    const recovered=JSON.parse((await f.cli(['recover',applied.runId,'--json'])).stdout);assert.equal(recovered.status,'completed');assert.deepEqual(recovered.restored,[10]);
  } finally {await f.close();}
});

test('many-role execution operates every planned object and validates each grid', async () => {
  const config=starterConfig();config.workspaces.coding.windows.editor.cardinality='many';const f=await fixture(config);
  try {
    await f.setData(d=>d.windows.push({...d.windows[0],id:11,pid:101}));
    const applied=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);assert.equal(applied.status,'completed');
    assert.deepEqual(applied.plan.selectedWindows.map(w=>w.id),[10,11]);assert.deepEqual((await f.commands()).filter(a=>a[3]==='--grid').map(a=>Number(a[2])),[10,11]);
  } finally {await f.close();}
});

for (const scenario of ['fail','ineffective']) test(`apply journals ${scenario} as failure instead of declaring completion`,async()=>{
  const f=await fixture();try {await f.setData(d=>d[scenario]=true);await assert.rejects(f.cli(['apply','coding','solo','--json']),error=>{const result=JSON.parse(error.stdout);assert.equal(result.status,'failed');return true;});const files=(await readdir(join(f.stateRoot,'runs'))).filter(n=>/^\d+-[a-f0-9]{8}\.json$/.test(n));assert.equal(JSON.parse(await readFile(join(f.stateRoot,'runs',files[0]),'utf8')).status,'failed');}finally{await f.close();}
});

for (const scenario of ['identity','missing-window','missing-space','reordered-space','already-on-space','ineffective']) test(`recovery verifies ${scenario}`,async()=>{
  const f=await fixture();try {
    const applied=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);
    await f.setData(d=>{if(scenario==='identity')d.windows[0].pid++;if(scenario==='missing-window')d.windows=[];if(scenario==='missing-space')d.spaces=[];if(scenario==='reordered-space'){
      d.spaces[0].index=3;
      d.spaces.push({index:1,uuid:'OTHER',display:1,label:'other',type:'float'});
    }
    if(scenario==='already-on-space'){d.spaces[0].index=3;d.windows[0].space=3;}if(scenario==='ineffective')d.ineffective=true;});
    let result;try{result=JSON.parse((await f.cli(['recover',applied.runId,'--json'])).stdout);}catch(error){result=JSON.parse(error.stdout);}
    assert.equal(result.status,['reordered-space','already-on-space'].includes(scenario)?'completed':scenario==='ineffective'?'failed':'skipped');
    if(scenario==='reordered-space')assert.equal((await f.commands()).filter(a=>a[3]==='--space'&&a[4]==='3').length,1);
    if(scenario==='already-on-space')assert.equal((await f.commands()).filter(a=>a[3]==='--space').length,0);
  }finally{await f.close();}
});

test('v3 generation includes topology, bindings, hardware, and rejects unavailable context', async () => {
  const config=starterV3();
  const context={machine:{version:2,hardwareProfile:'mac_mini',hardwareProfileConfirmed:true,displayBindings:{tall:'T'},topologySelections:{'external:tall':'single_tall'}},hardware:{family:'mac_mini',modelIdentifier:'Macmini9,1'},snapshot:{unavailable:false,displays:[{index:1,uuid:'T',frame:{x:0,y:0,w:1200,h:1920},builtIn:false}]}};
  const first=generationDocument(config,context);
  const moved=structuredClone(context);moved.snapshot.displays[0].frame.x=1200;assert.notEqual(generationDocument(config,moved).generated.generation_id,first.generated.generation_id);
  const bound=structuredClone(context);bound.machine.displayBindings.tall='OLD';assert.notEqual(generationDocument(config,bound).generated.generation_id,first.generated.generation_id);
  const replacement=structuredClone(context);replacement.snapshot.displays[0].uuid='NEW';assert.notEqual(generationDocument(config,replacement).generated.generation_id,first.generated.generation_id);
  const hardware=structuredClone(context);hardware.hardware.modelIdentifier='Macmini10,1';assert.notEqual(generationDocument(config,hardware).generated.generation_id,first.generated.generation_id);
  const unavailable=structuredClone(context);unavailable.snapshot.unavailable=true;assert.throws(()=>generationDocument(config,unavailable),/unavailable/);
});

test('concurrent apply and direct run share one mutation owner', async () => {
  const f=await fixture();try{
    await f.setData(d=>d.delay=900);
    const first=f.cli(['apply','coding','solo','--json']);
    const deadline=Date.now()+5000;
    while(!(await f.commands()).length && Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
    assert.ok((await f.commands()).length);
    await assert.rejects(f.cli(['run','coding','solo','--json']),/live owner|another mutation|active/);
    assert.equal(JSON.parse((await first).stdout).status,'completed');
    assert.equal((await f.commands()).filter(a=>a[1]==='window').length,1);
  }finally{await f.close();}
});

test('total deadline stops discovery without a mutation', async () => {
  const f=await fixture();try{
    await assert.rejects(f.cli(['apply','coding','solo','--timeout-seconds=0.001','--json']),error=>{assert.equal(error.code,124);assert.equal(JSON.parse(error.stdout).status,'timed_out');return true;});
    assert.deepEqual(await f.commands(),[]);
  }finally{await f.close();}
});

test('Office multi-document placement shares the planner and verifier geometry', async()=>{
  const config=starterConfig();
  config.workspaces.coding.windows={primary:{app:'code',required:true,cardinality:'many'}};
  config.workspaces.coding.variants={wide:{layout:{type:'window',role:'primary'},runtime:{runner:'office_document'}}};
  for(const mode of ['solo','tall'])for(const display of config.modes[mode].displays)display.workspaceOrder=[];
  config.modes.wide.displays=[{role:'primary',workspaceOrder:['coding']}];config.shortcuts=[];
  const f=await fixture(config);try{
    await f.setData(d=>{d.spaces[0].label='coding_wide';d.windows.push({...structuredClone(d.windows[0]),id:11,pid:101});});
    const applied=JSON.parse((await f.cli(['apply','coding','wide','--json'])).stdout);
    assert.equal(applied.status,'completed');assert.deepEqual(applied.plan.selectedWindows.map(w=>w.id),[10,11]);
    assert.deepEqual((await f.commands()).filter(a=>a[3]==='--grid').map(a=>a[4]),['1:2:1:0:1:1']);
  }finally{await f.close();}
});

test('direct public display/finalize/postprocessor dry-runs never call the backend',()=>{
 const output=fish(`source conf.d/spacewright.fish
 function ws_yabai; echo MUTATED; return 99; end
 display_apply_solo --dry-run
 workspace_finalize_mode solo --dry-run
 workspace_reconcile_primary_fixed_spaces --dry-run
 gtd_ai_expand_hermes_when_alone --dry-run`);
 assert.doesNotMatch(output,/MUTATED/);assert.equal(output.split('\n').filter(l=>l.startsWith('dry_run=')).length,4);
});

test('recovery reports partial failure and records nonrecoverable effects',async()=>{
 const f=await fixture();try{
  const config=JSON.parse(await readFile(join(f.configRoot,'config.v2.json'),'utf8'));config.workspaces.coding.windows.editor.cardinality='many';await writeFile(join(f.configRoot,'config.v2.json'),`${JSON.stringify(config,null,2)}\n`);
  await f.setData(d=>d.windows.push({...structuredClone(d.windows[0]),id:11,pid:101}));
  const applied=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);
  const journal=JSON.parse(await readFile(applied.journal,'utf8'));journal.effects.push({type:'space_destroy',reversible:false});await writeFile(applied.journal,JSON.stringify(journal));
  await f.setData(d=>d.failId=11);
  await assert.rejects(f.cli(['recover',applied.runId,'--json']), error => {
    const result = JSON.parse(error.stdout);
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.restored, [10]);
    assert.equal(result.failed[0].windowId, 11);
    assert.ok(result.nonrecoverable.some(effect => effect.type === 'space_destroy'));
    assert.ok(result.nonrecoverable.some(effect => effect.type === 'workspace_focus'));
    return true;
  });
 }finally{await f.close();}
});

for(const scenario of ['replace','reuse','fail','ineffective','timeout'])test(`explicit app preparation records ${scenario} and replans before layout`,async()=>{
 const config=starterConfig();config.workspaces.coding.variants.solo.runtime={runner:'office_document'};
 const f=await fixture(config);try{
  await f.setData(d=>{d.windows[0]['can-move']=false;d.recoveryMode=scenario;});
  const preview=JSON.parse((await f.cli(['apply','coding','solo','--dry-run','--json'])).stdout);
  assert.equal(preview.plan.preparations[0].type,'refresh_app');assert.deepEqual(await f.commands(),[]);
  let applied;try{applied=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);}catch(e){applied=JSON.parse(e.stdout);}
  const journal=JSON.parse(await readFile(applied.journal,'utf8'));
  if(['replace','reuse'].includes(scenario)) {
   assert.equal(applied.status,'completed');assert.equal(journal.planRelations.length,1);
   const expected=scenario==='replace'?20:10;assert.deepEqual(journal.plan.selectedWindows.map(w=>w.id),[expected]);
   const operation=journal.operations.find(r=>r.type==='adapter_preparation');assert.equal(operation.status,'verified_success');
   assert.equal(operation.postcondition.after[0].id,expected);
   if(scenario==='reuse')assert.equal(operation.postcondition.after[0].pid,101);
   const count=(await f.commands()).length;const again=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);assert.equal(again.noop,true);assert.equal((await f.commands()).length,count);
  } else {
   if(scenario==='ineffective')assert.ok(['failed','timed_out'].includes(applied.status));
   else assert.equal(applied.status,scenario==='timeout'?'timed_out':'failed');
   assert.ok(!(await f.commands()).some(a=>a[1]==='window'));
  }
 }finally{await f.close();}
});
for(const recovered of [true,false])test(`single-tall mode completes when optional Outlook ${recovered?'recovers':'stays unavailable'}`,async()=>{
 const config=starterV3();
 config.apps.outlook={name:'Outlook',match:{appNames:['Microsoft Outlook']}};
 config.workspaces.coding.windows={primary:{app:'code',required:true},helper:{app:'outlook',required:false}};
 for(const id of Object.keys(config.workspaces.coding.configurations))config.workspaces.coding.configurations[id]={
  layout:{type:'canvas',regions:[{role:'primary',grid:'1:2:0:0:1:1'},{role:'helper',grid:'1:2:1:0:1:1'}]},
  runtime:{runner:'primary_helper',primaryAloneLayout:[{role:'primary',grid:'1:1:0:0:1:1'}]}
 };
 const f=await fixture(config);try{
  f.env.SPACEWRIGHT_BANNER_DISABLE='1';
  await writeFile(join(f.directory,'bin','sysctl'),'#!/bin/sh\necho Macmini9,1\n',{mode:0o755});
  await writeFile(join(f.stateRoot,'machine.json'),JSON.stringify({
   version:2,hardwareProfile:'mac_mini',hardwareProfileConfirmed:true,displayBindings:{tall:'D'},
   topologySelections:{'external:tall':'single_tall'}
  }));
  await f.setData(d=>{
   d.displays[0]['is-built-in']=false;
   d.displays[0].frame={x:0,y:0,w:900,h:1200};
   d.spaces[0].label='coding_tall';
   d.spaces[0]['has-focus']=recovered;
   d.spaces.push({index:2,uuid:'OUTLOOK-SPACE',display:1,label:'',type:'float','has-focus':!recovered});
   d.delayFocusConfirmation=!recovered;
   d.windows[0].frame={x:0,y:0,w:450,h:600};
   d.windows.push({...structuredClone(d.windows[0]),id:11,pid:101,app:'Microsoft Outlook',title:'',role:'',subrole:'',space:2,
    frame:{x:600,y:0,w:600,h:900},'has-ax-reference':false,'can-move':false,'can-resize':false});
   d.windows.push({...structuredClone(d.windows[0]),id:12,pid:102,app:'Dia',title:'Diagram',space:2,'can-move':false});
  });
  await writeFile(join(f.directory,'bin','osascript'),`#!${process.execPath}\nconst fs=require('fs');const d=JSON.parse(fs.readFileSync(process.env.MOCK_DATA,'utf8'));fs.appendFileSync(process.env.MOCK_LOG,JSON.stringify(['osascript'])+'\\n');${recovered?"Object.assign(d.windows.find(w=>w.id===11),{'has-ax-reference':true,'can-move':true,'can-resize':true,title:'Inbox',role:'AXWindow'});":""}fs.writeFileSync(process.env.MOCK_DATA,JSON.stringify(d));\n`,{mode:0o755});
  const preview=JSON.parse((await f.cli(['mode','auto','--dry-run','--json'])).stdout);
  assert.equal(preview.plan.target.mode,'tall');
  assert.equal(preview.plan.preparations.length,1);
  assert.deepEqual(await f.commands(),[]);
  const output=await f.cli(['mode','auto']);
  assert.match(output.stdout,/^SPACEWRIGHT_VERIFIED$/m);
  const applied=JSON.parse(output.stdout.replace(/\nSPACEWRIGHT_VERIFIED\n$/,''));
  assert.equal(applied.status,'completed');
  assert.equal(applied.verification.converged,true);
  const commands=await f.commands();
  assert.equal(commands.filter(args=>args[0]==='osascript').length,1);
  assert.ok(!commands.some(args=>args[0]==='--restart-service'));
  const journal=JSON.parse(await readFile(applied.journal,'utf8'));
  const data=JSON.parse(await readFile(f.dataFile,'utf8'));
  assert.deepEqual(journal.preparationPlans.flatMap(p=>p.preparations.map(a=>a.type)), recovered?['refresh_app']:['refresh_app','observe_space']);
  if(recovered)assert.ok(journal.plan.selectedWindows.some(w=>w.role==='helper' && w.id===11));
  else {
   assert.match(output.stderr,/\[WARN\].*Microsoft Outlook.*Outlook was skipped/);
   assert.ok(journal.logs.some(entry=>/\[WARN\].*Microsoft Outlook.*Space observation/.test(entry.line)));
   assert.ok(journal.operations.some(op=>op.type==='preparation_focus_departure' && op.status==='verified_success'));
   assert.ok(applied.verification.drifts.some(d=>d.code==='outlook_window_unavailable' && d.severity==='warning'));
   assert.ok(applied.layoutIssues.some(issue=>issue.workspaceId==='coding' && issue.kind==='skipped' && /Outlook/.test(issue.message)));
   const status=JSON.parse(await readFile(join(f.stateRoot,'mode-transition','status.json'),'utf8'));
   assert.match(status.phase,/skipped/);
   assert.deepEqual(status.layoutIssues,applied.layoutIssues);
   assert.ok(!commands.some(args=>args[1]==='window' && args[2]==='11'));
   assert.deepEqual(data.windows.find(w=>w.id===10).frame,{x:0,y:0,w:900,h:1200});
   assert.equal(data.windows.find(w=>w.id===11).space,2);
  }
  assert.equal(data.spaces.find(s=>s['has-focus']).uuid,recovered?'S':'OUTLOOK-SPACE');
  assert.equal(data.windows.find(w=>w.id===12).space,2);
 }finally{await f.close();}
});
for(const recovered of [true,false])test(`running optional Outlook without a window ${recovered?'opens and joins mail layout':'warns after one reopen'}`,async()=>{
 const config=starterConfig();
 config.apps.outlook={name:'Outlook',match:{appNames:['Microsoft Outlook']}};
 config.workspaces.coding.windows={primary:{app:'code',required:true},helper:{app:'outlook',required:false}};
 for(const mode of ['solo','wide','tall'])config.workspaces.coding.variants[mode]={
  layout:{type:'canvas',regions:[{role:'primary',grid:'1:2:0:0:1:1'},{role:'helper',grid:'1:2:1:0:1:1'}]},
  runtime:{runner:'primary_helper',primaryAloneLayout:[{role:'primary',grid:'1:1:0:0:1:1'}]}
 };
 const f=await fixture(config);try{
  await writeFile(join(f.directory,'bin','pgrep'),`#!${process.execPath}\nconsole.log('650');\n`,{mode:0o755});
  await writeFile(join(f.directory,'bin','osascript'),`#!${process.execPath}\nconst fs=require('fs'),d=JSON.parse(fs.readFileSync(process.env.MOCK_DATA,'utf8'));fs.appendFileSync(process.env.MOCK_LOG,JSON.stringify(['osascript'])+'\\n');${recovered?"d.windows.push({...structuredClone(d.windows[0]),id:11,pid:101,app:'Microsoft Outlook',title:'Inbox',role:'AXWindow',frame:{x:600,y:0,w:600,h:900}});":''}fs.writeFileSync(process.env.MOCK_DATA,JSON.stringify(d));\n`,{mode:0o755});
  const preview=JSON.parse((await f.cli(['apply','coding','solo','--dry-run','--json'])).stdout);
  assert.equal(preview.plan.preparations[0].window.id,null);
  assert.deepEqual(await f.commands(),[]);
  const applied=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);
  assert.equal(applied.status,'completed');
  assert.equal(applied.verification.converged,true);
  assert.equal((await f.commands()).filter(args=>args[0]==='osascript').length,1);
  if(recovered)assert.ok(applied.plan.selectedWindows.some(w=>w.role==='helper' && w.id===11));
  else assert.ok(applied.plan.warnings.some(w=>w.code==='outlook_window_unavailable'));
 }finally{await f.close();}
});
test('native fullscreen preparation is acknowledged before an immutable replacement plan',async()=>{
 const f=await fixture();try{
  await f.setData(d=>d.windows[0]['is-native-fullscreen']=true);
  const applied=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);assert.equal(applied.status,'completed');
  const journal=JSON.parse(await readFile(applied.journal,'utf8'));assert.equal(journal.preparationPlan.preparations[0].type,'native_fullscreen');assert.equal(journal.planRelations.length,1);
  assert.equal(journal.operations.filter(r=>r.type==='adapter_preparation')[0].status,'verified_success');
 }finally{await f.close();}
});

test('mode execution creates a recorded Sandbox UUID and converges without collecting new objects',async()=>{
 const f=await fixture();try{
  await f.setData(d=>{d.spaces.push({index:2,uuid:'OPPOSITE',display:1,label:'coding_wide',type:'float'},{index:3,uuid:'USER',display:1,label:'personal',type:'float'});d.windows.push({...d.windows[0],id:99,pid:101,app:'Other',space:3});});
  const preview=JSON.parse((await f.cli(['apply','solo','--dry-run','--json'])).stdout);assert.deepEqual(preview.plan.selectedWindows.map(w=>w.id),[10,99]);assert.deepEqual(await f.commands(),[]);
  const applied=JSON.parse((await f.cli(['apply','solo','--json'])).stdout);assert.equal(applied.status,'completed');
  const journal=JSON.parse(await readFile(applied.journal,'utf8'));const created=journal.operations.find(r=>r.type==='ensure_space');assert.match(created.postcondition.createdSpaceUuid,/CREATED/);
  const data=JSON.parse(await readFile(f.dataFile,'utf8'));assert.ok(data.spaces.some(s=>s.uuid==='USER'));assert.ok(!data.spaces.some(s=>s.uuid==='OPPOSITE'));assert.equal(data.spaces.find(s=>s.index===data.windows.find(w=>w.id===99).space).label,'sandbox_solo');
  const count=(await f.commands()).length;const again=JSON.parse((await f.cli(['apply','solo','--json'])).stdout);assert.equal(again.noop,true);assert.equal((await f.commands()).length,count);
 }finally{await f.close();}
});
for (const scenario of ['verified frame', 'off-screen frame', 'failed command']) {
  test(`Sandbox grid fallback handles ${scenario}`, async () => {
    const f = await fixture();
    try {
      const frame = { x: scenario === 'off-screen frame' ? -100 : 320, y: 80, w: 750, h: 750 };
      await f.setData(data => {
        data.spaces.push({ index: 2, uuid: 'SANDBOX', display: 1, label: 'sandbox_solo', type: 'float' });
        data.windows.push({ ...data.windows[0], id: 99, pid: process.pid, app: 'Fixed-size utility', space: 2, frame });
        data[scenario === 'failed command' ? 'failGridId' : 'ineffectiveGridId'] = 99;
      });
      const args = ['apply', 'solo', '--json'];
      if (scenario !== 'verified frame') {
        await assert.rejects(f.cli(args), error => {
          assert.equal(JSON.parse(error.stdout).status, 'failed');
          return true;
        });
        return;
      }
      const result = JSON.parse((await f.cli(args)).stdout);
      assert.equal(result.status, 'completed');
      assert.ok(result.layoutIssues.some(issue => /Fixed-size utility kept its current size/.test(issue.message)));
      const journal = JSON.parse(await readFile(result.journal, 'utf8'));
      const retained = journal.operations.find(operation => operation.type === 'sandbox_geometry_retained');
      assert.equal(retained.spaceUuid, 'SANDBOX');
      assert.deepEqual(retained.frame, frame);
      assert.equal(journal.verification.converged, true);
      assert.deepEqual(journal.after.windows.find(window => window.id === 99).frame, frame);
      const resizeCalls = async () => (await f.commands()).filter(args => args[2] === '99' && args[3] === '--grid').length;
      assert.equal(await resizeCalls(), 1);
      const repeated = JSON.parse((await f.cli(args)).stdout);
      assert.equal(repeated.noop, true);
      assert.equal(await resizeCalls(), 1);
      await f.setData(data => { data.displays[0].frame.w += 40; });
      const changed = JSON.parse((await f.cli([...args, '--dry-run'])).stdout);
      assert.ok(changed.plan.actions.some(action => action.type === 'resize_window' && action.windowId === 99));
      assert.equal(await resizeCalls(), 1);
    } finally { await f.close(); }
  });
}

test('workspace execution cleans only its empty opposite UUID and has no global finalization effects',async()=>{
 const f=await fixture();try{
  await f.setData(d=>{
    d.delayCleanupConfirmation = true;
    d.delayFocusConfirmation = true;
    d.spaces.push({index:2,uuid:'OPPOSITE',display:1,label:'coding_wide',type:'float'},{index:3,uuid:'OTHER',display:1,label:'gtd_other',type:'float'},{index:4,uuid:'USER',display:1,label:'personal',type:'float','has-focus':true});
  });
  const applied=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);assert.equal(applied.status,'completed');
  const journal = JSON.parse(await readFile(applied.journal, 'utf8'));
  assert.ok(journal.operations.some(op => op.type === 'remove_empty_space' && op.spaceUuid === 'OPPOSITE' && op.status === 'verified_success'));
  assert.ok(journal.operations.some(op => op.type === 'workspace_focus' && op.spaceUuid === 'S' && op.status === 'verified_success'));
  const commands=await f.commands();assert.equal(commands.filter(a=>a[3]==='--destroy').length,1);assert.ok(!commands.some(a=>a[3]==='--move' || a[2]==='--create'));
  assert.deepEqual(commands.filter(a => a[2] === '--focus'), [['-m', 'space', '--focus', '1']]);
  const data=JSON.parse(await readFile(f.dataFile,'utf8'));assert.deepEqual(data.spaces.map(s=>s.uuid),['S','OTHER','USER']);
  const count=commands.length;const again=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);assert.equal(again.noop,true);assert.equal((await f.commands()).length,count);
 }finally{await f.close();}
});
test('completed label history keeps fixed candidate preference during unlabeled-Space execution',async()=>{
 const f=await fixture();try{
  await f.setData(d=>{d.spaces[0].label='';d.spaces.push({index:2,uuid:'OTHER',display:1,label:'',type:'float'});d.windows.push({...d.windows[0],id:20,pid:101,space:2});});
  await mkdir(join(f.stateRoot,'runs'),{recursive:true});
  await writeFile(join(f.stateRoot,'runs','100-aaaaaaaa.json'),JSON.stringify({status:'completed',after:{spaces:[{index:1,uuid:'S',label:'coding_solo'},{index:2,uuid:'OTHER',label:''}]}}));
  const applied=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);
  assert.equal(applied.status,'completed');assert.deepEqual(applied.plan.selectedWindows.map(w=>w.id),[10]);
  assert.ok(!(await f.commands()).some(a=>a[1]==='window' && a[2]==='20'));
  const again=JSON.parse((await f.cli(['apply','coding','solo','--json'])).stdout);
  assert.equal(again.noop,true);const noopFiles=(await readdir(join(f.stateRoot,'runs'))).filter(n=>n.endsWith('.json')).sort();
  const journal=JSON.parse(await readFile(join(f.stateRoot,'runs',noopFiles.at(-1)),'utf8'));
  assert.equal(journal.after.spaces.find(s=>s.uuid==='S').label,'coding_solo');
 }finally{await f.close();}
});


test('reconciliation validates late empty-Space cleanup against its own plan',async()=>{
  const config=starterConfig();
  config.workspaces.coding.variants.solo.activation={type:'windowPresent',role:'editor'};
  config.workspaces.chat={name:'Chat',spaceLabel:'chat',windows:{primary:{app:'chatgpt',required:true,selector:{movable:true}}},variants:{solo:{layout:{type:'window',role:'primary'}}}};
  config.modes.solo.displays[0].workspaceOrder.push('chat');
  const f=await fixture(config);
  try {
    await f.setData(data=>{
      data.windows[0].app='ChatGPT';
      data.spaces.push({index:2,uuid:'CHAT',display:1,label:'chat_solo',type:'float'});
    });
    const output=await f.cli(['apply','solo','--json']);
    const result=JSON.parse(output.stdout);
    assert.equal(result.status,'completed');
    const journal=JSON.parse(await readFile(result.journal,'utf8'));
    const reconciliation=journal.steps.find(step=>step.type==='reconciliation');
    assert.equal(reconciliation.status,'completed');
    assert.ok(reconciliation.finishedAt);
    assert.ok(journal.planRelations.some(relation=>relation.phase==='reconciliation' && relation.toPlanId===journal.reconciliationPlan.planId));
    assert.ok(journal.effects.some(effect=>effect.type==='remove_empty_space' && effect.spaceUuid==='S' && effect.status==='verified_success'));
    assert.equal(journal.verification.converged,true);
  } finally {await f.close();}
});

test('a clamped canvas grid uses one replan and remembers a fallback only on the same usable display', async t => {
  const config = starterConfig();
  config.workspaces.coding.variants.solo.layout = { type: 'canvas', regions: [
    { role: 'editor', grid: '1:2:0:0:1:1', fit: { minWidth: 500, fallbackGrid: '1:1:0:0:1:1' } }
  ] };
  const f = await fixture(config);
  t.after(f.close);
  await f.setData(data => {
    Object.assign(data.spaces[0], { 'has-focus': true, 'is-visible': true });
    Object.assign(data.windows[0], { pid: process.pid, frame: { x: 0, y: 0, w: 1000, h: 450 } });
    data.gridMinimumWidths = { 10: 680 };
  });
  const apply = async (...args) => JSON.parse((await f.cli(['apply', 'coding', 'solo', '--json', ...args])).stdout);
  const preview = await apply('--dry-run');
  assert.equal(preview.plan.actions.find(action => action.type === 'resize_window').grid, '1:2:0:0:1:1');
  const result = await apply();
  const journal = JSON.parse(await readFile(result.journal, 'utf8'));
  assert.equal(journal.verification.converged, true);
  assert.equal(result.summary.fallbacks, 1);
  assert.deepEqual(journal.steps.filter(step => step.reason === 'observed_window_minimum').map(step => step.status), ['completed']);
  assert.equal(journal.operations.find(item => item.type === 'adaptive_minimum').evidence.minWidth.operation, 'grid');
  assert.equal((await apply()).noop, true);
  assert.deepEqual((await f.commands()).filter(args => args[3] === '--grid').map(args => args[4]), ['1:2:0:0:1:1', '1:1:0:0:1:1']);
  await f.setData(data => { data.displays[0].frame.w = 1600; });
  assert.equal((await apply('--dry-run')).plan.actions.find(action => action.type === 'resize_window').grid, '1:2:0:0:1:1');
  await f.setData(data => {
    data.windows[0].frame.h = 450;
    data.gridMinimumWidths[10] = 900;
  });
  const pinned = await apply('--dry-run');
  await assert.rejects(apply(`--expected-plan-id=${pinned.plan.planId}`), error => {
    assert.match(JSON.parse(error.stdout).error, /preview or run the layout again/);
    return true;
  });
  assert.equal((await f.commands()).filter(args => args[3] === '--grid').length, 3);
  assert.equal((await apply('--dry-run')).plan.actions.find(action => action.type === 'resize_window').grid, '1:1:0:0:1:1');
});

test('adaptive apply observes a partial resize, replans once, and reuses the verified minimum', async t => {
  const config = starterConfig();
  config.modes.solo.displays = [{ role: 'primary', workspaceOrder: ['coding'] }];
  const editor = { weight: 1, slots: [{ weight: 1, roles: ['editor'] }] };
  const assistant = { weight: 1, slots: [{ weight: 1, roles: ['assistant'] }] };
  config.workspaces.coding.variants.solo.layout = { type: 'adaptive',
    candidates: [{ id: 'columns', direction: 'columns', lanes: [editor, assistant] }] };
  const f = await fixture(config);
  t.after(f.close);
  await f.setData(data => {
    data.spaces[0]['has-focus'] = true;
    data.spaces[0]['is-visible'] = true;
    data.windows[0].pid = process.pid;
    data.windows[0].frame.w = 1000;
    data.windows[0].frame.h = 450;
    data.windows.push({ ...data.windows[0], id: 20,
      app: config.apps[config.workspaces.coding.windows.assistant.app].match.appNames[0] });
    data.minimumWidths = { 10: 750 };
  });
  const plan = JSON.parse((await f.cli(['apply', 'solo', '--dry-run', '--json'])).stdout);
  assert.equal(plan.plan.adaptiveLayouts[0].regions[0].frame.w, 600);
  const run = JSON.parse((await f.cli(['apply', 'solo', '--json'])).stdout);
  assert.equal(run.status, 'completed');
  const journal = JSON.parse(await readFile(run.journal, 'utf8'));
  assert.deepEqual(journal.steps.filter(step => step.reason === 'observed_window_minimum').map(step => step.status), ['completed']);
  assert.equal(journal.reconciliationPlan.adaptiveLayouts[0].regions[0].frame.w, 750);
  const commands = await f.commands();
  assert.equal(commands.filter(args => args[2] === '10' && args[3] === '--resize').length, 1);
  const again = JSON.parse((await f.cli(['apply', 'solo', '--json'])).stdout);
  assert.equal(again.noop, true);
  assert.deepEqual(await f.commands(), commands);

  // A display geometry change expires the observation. A digest-pinned
  // preview then retains its reviewed commands even if the resize is clamped.
  await f.setData(data => {
    data.displays[0].frame.w = 1100;
    data.windows[0].frame.w = 1000;
    data.windows[0].frame.h = 450;
  });
  const preview = JSON.parse((await f.cli(['apply', 'solo', '--dry-run', '--json'])).stdout);
  assert.equal(preview.plan.adaptiveLayouts[0].regions[0].frame.w, 550);
  let result;
  await assert.rejects(f.cli(['apply', 'solo', '--json', `--expected-plan-id=${preview.plan.planId}`]), error => {
    result = JSON.parse(error.stdout);
    return true;
  });
  const pinned = JSON.parse(await readFile(result.journal, 'utf8'));
  assert.equal(result.status, 'failed');
  assert.ok(!pinned.steps.some(step => step.type === 'reconciliation'));
  assert.ok(pinned.operations.some(operation => operation.type === 'adaptive_minimum'));
  assert.match(result.error, /preview or run the layout again/);
  const current = JSON.parse((await f.cli(['apply', 'solo', '--dry-run', '--json'])).stdout);
  assert.equal(current.plan.adaptiveLayouts[0].regions[0].frame.w, 750);
  await f.setData(data => { data.windows[0].pid = process.ppid; });
  const replaced = JSON.parse((await f.cli(['apply', 'solo', '--dry-run', '--json'])).stdout);
  assert.equal(replaced.plan.adaptiveLayouts[0].regions[0].frame.w, 550);
  await f.setData(data => { data.windows[0].pid = process.pid; });
  config.workspaces.coding.variants.solo.layout.candidates[0].id = 'reviewed_columns';
  await writeFile(join(f.configRoot, 'config.v2.json'), JSON.stringify(config));
  const edited = JSON.parse((await f.cli(['apply', 'solo', '--dry-run', '--json'])).stdout);
  assert.equal(edited.plan.adaptiveLayouts[0].candidate, 'reviewed_columns');
  assert.equal(edited.plan.adaptiveLayouts[0].regions[0].frame.w, 550);
});

async function adaptiveFixture(t, updateConfig = () => {}) {
  const config = starterConfig();
  config.modes.solo.displays = [{ role: 'primary', workspaceOrder: ['coding'] }];
  const lanes = ['editor', 'assistant'].map(role => ({ weight: 1, slots: [{ weight: 1, roles: [role] }] }));
  config.workspaces.coding.variants.solo.layout = { type: 'adaptive', candidates: [
    { id: 'columns', direction: 'columns', lanes }, { id: 'rows', direction: 'rows', lanes }
  ] };
  updateConfig(config);
  const f = await fixture(config);
  t.after(f.close);
  await f.setData(data => {
    Object.assign(data.spaces[0], { 'has-focus': true, 'is-visible': true });
    Object.assign(data.windows[0], { pid: process.pid, frame: { x: 0, y: 0, w: 1000, h: 450 } });
    data.windows.push({ ...data.windows[0], id: 20, app: config.apps[config.workspaces.coding.windows.assistant.app].match.appNames[0] });
    data.minimumWidths = { 10: 750, 20: 650 };
  });
  return f;
}

test('a second size refusal preserves both observations and a new run chooses rows', async t => {
  const f = await adaptiveFixture(t);
  let first;
  await assert.rejects(f.cli(['apply', 'solo', '--json']), error => {
    first = JSON.parse(error.stdout);
    return first.status === 'failed';
  });
  const journal = JSON.parse(await readFile(first.journal, 'utf8'));
  assert.equal(journal.steps.filter(step => step.type === 'reconciliation').length, 1);
  const indexPath = join(f.stateRoot, 'adaptive-minimums.json');
  const index = await readFile(indexPath, 'utf8');
  const observations = JSON.parse(index).observations;
  assert.deepEqual(observations.map(item => item.minimum.minWidth).sort(), [650, 750]);
  for (const observation of observations) {
    assert.equal(observation.spaceUuid, 'S');
    assert.equal(observation.displayUuid, 'D');
    assert.match(observation.identity.processHash, /^[a-f0-9]{64}$/);
    assert.equal(observation.identity.processFingerprint, undefined);
    assert.equal(observation.evidence.minWidth.exitCode, 0);
    assert.equal(observation.evidence.minWidth.observed, observation.minimum.minWidth);
  }
  await assert.rejects(readFile(join(f.stateRoot, 'verified-layout.json')), { code: 'ENOENT' });
  const attempts = (await f.commands()).filter(args => args[3] === '--resize');
  assert.deepEqual(attempts.map(args => args.slice(2)), [['10', '--resize', 'abs:600:900'], ['20', '--resize', 'abs:450:900']]);

  const preview = JSON.parse((await f.cli(['apply', 'solo', '--dry-run', '--json'])).stdout);
  assert.equal(preview.plan.adaptiveLayouts[0].candidate, 'rows');
  assert.equal(await readFile(indexPath, 'utf8'), index);
  const second = JSON.parse((await f.cli(['apply', 'solo', '--json'])).stdout);
  assert.equal(second.status, 'completed');
  assert.equal(second.plan.adaptiveLayouts[0].candidate, 'rows');
  const commands = await f.commands();
  assert.deepEqual(commands.filter(args => args[3] === '--resize').slice(2).map(args => args[4]),
    ['abs:1200:450', 'abs:1200:450']);
  const third = JSON.parse((await f.cli(['apply', 'solo', '--json'])).stdout);
  assert.equal(third.noop, true);
  assert.deepEqual(await f.commands(), commands);
});

for (const [exitCode, status] of [[124, 'timed_out'], [130, 'cancelled']]) {
  test(`a ${status} resize after reconciliation preserves the first size observation`, async t => {
    const f = await adaptiveFixture(t);
    await f.setData(data => { data.resizeExitCodes = { 20: exitCode }; });
    await assert.rejects(f.cli(['apply', 'solo', '--json']), error => {
      assert.equal(error.code, exitCode);
      assert.equal(JSON.parse(error.stdout).status, status);
      return true;
    });
    const preview = JSON.parse((await f.cli(['apply', 'solo', '--dry-run', '--json'])).stdout);
    assert.equal(preview.plan.adaptiveLayouts[0].regions[0].frame.w, 750);
    assert.deepEqual((await f.commands()).filter(args => args[3] === '--resize').map(args => args[4]), ['abs:600:900', 'abs:450:900']);
    await assert.rejects(readFile(join(f.stateRoot, 'verified-layout.json')), { code: 'ENOENT' });
  });
}

test('no-reconcile persists a confirmed size without changing the original plan', async t => {
  const f = await adaptiveFixture(t);
  await assert.rejects(f.cli(['apply', 'solo', '--no-reconcile', '--json']), asyncError => {
    assert.match(JSON.parse(asyncError.stdout).error, /observed application size constraint/);
    return true;
  });
  assert.deepEqual((await f.commands()).filter(args => args[3] === '--resize').map(args => args[4]), ['abs:600:900']);
  const preview = JSON.parse((await f.cli(['apply', 'solo', '--dry-run', '--json'])).stdout);
  assert.equal(preview.plan.adaptiveLayouts[0].regions[0].frame.w, 750);
});

test('a reviewed plan stops when a verified window drifts before final verification', async t => {
  const f = await adaptiveFixture(t);
  await f.setData(data => {
    data.windows.pop();
    delete data.minimumWidths;
    data.driftAfterVerifiedWorkspace = true;
  });
  const args = ['apply', 'coding', 'solo', '--json'];
  const preview = JSON.parse((await f.cli([...args, '--dry-run'])).stdout);
  let result;
  await assert.rejects(f.cli([...args, `--expected-plan-id=${preview.plan.planId}`,
    `--expected-config-digest=${preview.plan.configDigest}`, `--expected-snapshot-id=${preview.plan.snapshotId}`]), error => {
    result = JSON.parse(error.stdout);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /preview the current layout again/);
    return true;
  });
  const journal = JSON.parse(await readFile(result.journal, 'utf8'));
  assert.equal(journal.verification.converged, false);
  assert.equal(journal.steps.some(step => step.type === 'reconciliation'), false);
  assert.deepEqual((await f.commands()).filter(args => args[3] === '--resize').map(args => args[4]), ['abs:1200:900']);
});

test('adaptive reconciliation stops when the observed window moves after confirmation', async t => {
  const f = await adaptiveFixture(t);
  await f.setData(data => { data.moveAfterObservation = true; });
  await assert.rejects(f.cli(['apply', 'solo', '--json']), error => {
    assert.match(JSON.parse(error.stdout).error, /observed window or its position changed/);
    return true;
  });
  assert.deepEqual((await f.commands()).filter(args => args[3] === '--resize').map(args => args[4]), ['abs:600:900']);
  const preview = JSON.parse((await f.cli(['apply', 'solo', '--dry-run', '--json'])).stdout);
  assert.equal(preview.plan.adaptiveLayouts[0].regions[0].frame.w, 750);
});

for (const required of [true, false]) {
  test(`an acknowledged but unchanged resize for a ${required ? 'required' : 'safely retained optional'} window supplies no minimum`, async t => {
    const f = await adaptiveFixture(t, config => { config.workspaces.coding.windows.editor.required = required; });
    await f.setData(data => {
      data.windows.pop();
      data.windows[0].frame.w = 1200;
      data.ineffectiveWindowId = 10;
    });
    const run = f.cli(['apply', 'solo', '--json']);
    if (required) {
      await assert.rejects(run, error => {
        assert.match(JSON.parse(error.stdout).error, /window remained unchanged.*size refusal unconfirmed/);
        return true;
      });
    } else {
      const result = JSON.parse((await run).stdout);
      assert.equal(result.status, 'completed');
      const journal = JSON.parse(await readFile(result.journal, 'utf8'));
      assert.deepEqual(journal.reconciliationPlan.adaptiveLayouts[0].retained, ['editor']);
      assert.ok(journal.verification.drifts.some(drift => /size refusal unconfirmed/.test(drift.message)));
    }
    assert.deepEqual((await f.commands()).filter(args => args[3] === '--resize').map(args => args[4]), ['abs:1200:900']);
    await assert.rejects(readFile(join(f.stateRoot, 'adaptive-minimums.json')), { code: 'ENOENT' });
  });
}

test('Auto continues independent placements after an optional size mismatch and defers cleanup', async () => {
  const config = starterV3();
  config.apps.reader = { name: 'Reader', match: { appNames: ['Reader'] } };
  config.workspaces.reader = structuredClone(config.workspaces.coding);
  Object.assign(config.workspaces.reader, { name: 'Reader', spaceLabel: 'reader' });
  config.workspaces.reader.windows.editor.app = 'reader';
  config.workspaces.coding.windows.editor.required = false;
  const setup = config.hardwareProfiles.mac_mini.setups.single_wide;
  setup.lanes[0].workspaceOrder.push('reader');
  setup.workspaceConfigurations.reader = 'wide';
  config.settings = { cleanupEmptySpaces: 'all' };
  const f = await fixture(config);
  try {
    f.env.SPACEWRIGHT_BANNER_DISABLE = '1';
    await writeFile(join(f.directory, 'bin', 'sysctl'), '#!/bin/sh\necho Macmini9,1\n', { mode: 0o755 });
    await writeFile(join(f.stateRoot, 'machine.json'), JSON.stringify({
      version: 2, hardwareProfile: 'mac_mini', hardwareProfileConfirmed: true,
      displayBindings: { wide: 'D' }, topologySelections: { 'external:wide': 'single_wide' }
    }));
    await f.setData(data => {
      data.displays[0]['is-built-in'] = false;
      Object.assign(data.spaces[0], { label: 'coding_wide', 'has-focus': true, 'is-visible': true });
      data.spaces.push({ uuid: 'READER', index: 2, display: 1, type: 'float', label: 'reader_wide', 'is-visible': false },
        { uuid: 'EMPTY', index: 3, display: 1, type: 'float', label: '', 'is-visible': false });
      data.windows.push({ ...data.windows[0], id: 12, app: 'Reader', pid: 102, space: 2 });
      data.ineffectiveWindowId = 10;
    });
    const args = ['mode', 'auto', '--json'];
    const preview = JSON.parse((await f.cli([...args, '--dry-run'])).stdout);
    assert.ok(preview.plan.actions.some(a => a.type === 'remove_empty_space'));
    await assert.rejects(f.cli(args), error => {
      const result = JSON.parse(error.stdout);
      assert.equal(result.layoutOutcome, 'partial', error.stderr);
      assert.deepEqual(result.summary.workspaces.map(w => w.status), ['failed', 'verified']);
      assert.ok(result.progress.pending.some(a => a.type === 'remove_empty_space'));
      return true;
    });
    const commands = await f.commands();
    assert.ok(commands.some(a => a[2] === '12' && a[3] === '--grid'));
    assert.ok(!commands.some(a => a.includes('--destroy')));
  } finally { await f.close(); }
});
