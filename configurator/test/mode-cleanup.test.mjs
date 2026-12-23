import test from 'node:test';
import assert from 'node:assert/strict';
import { compareState, buildExecutionPlan, normalizeSnapshot } from '../lib/state-engine.mjs';
import { executePinnedCleanup } from '../lib/pinned-executor.mjs';

function fixture({ policy = 'all', leadingHome = false } = {}) {
  const spaces = [
    ...(leadingHome ? [{uuid:'HOME',label:''}] : []),
    {uuid:'CODE',label:'code_tall'},
    {uuid:'BLANK-1',label:''},
    {uuid:'BLANK-2',label:''},
    {uuid:'MAIL',label:'mail_tall'},
    {uuid:'PERSONAL',label:'personal'}
  ].map((s,i)=>({...s,index:i+1,display:1,type:'float'}));
  spaces.push({uuid:'ONLY',label:'',index:spaces.length+1,display:2,type:'float'});
  const windows = ['CODE','MAIL'].map((uuid,i)=>({id:i+10,pid:i+100,processFingerprint:`process-${i}`,
    app:uuid,space:spaces.find(s=>s.uuid===uuid).index,display:1,role:'AXWindow',subrole:'AXStandardWindow',
    frame:{x:0,y:0,w:1000,h:900},'can-move':true,'can-resize':true}));
  const snapshot=normalizeSnapshot({displays:[
    {uuid:'PRIMARY',index:1,frame:{x:0,y:0,w:1000,h:1800}},
    {uuid:'SECONDARY',index:2,frame:{x:1000,y:0,w:1000,h:1800}}
  ],spaces,windows});
  const desired={desiredStateId:'cleanup',target:{kind:'mode',id:'tall',mode:'tall'},cleanupEmptySpaces:policy,
    workspaces:['code','mail'].map(id=>({workspaceId:id,label:`${id}_tall`,displayRole:'primary',
      runner:'generic_layout',windows:[],layout:[]}))};
  const machine={displayBindings:{primary:'PRIMARY'}};
  const plan=()=>buildExecutionPlan(snapshot,desired,compareState(snapshot,desired,machine));
  return {snapshot,desired,machine,plan};
}

test('all cleanup removes middle blank Spaces without reserving a false Home or rearranging correct workspaces',async()=>{
  const f=fixture(),plan=f.plan();
  const removals=plan.actions.filter(a=>a.type==='remove_empty_space');
  assert.deepEqual(removals.map(a=>a.spaceUuid),['BLANK-2','BLANK-1']);
  assert.deepEqual(plan.runnerCommands,[['finalize','tall']]);
  assert.equal(plan.actions.some(a=>a.type==='order_spaces'),false);
  const removed=[];
  await executePinnedCleanup(plan,{
    discover:async()=>({...f.snapshot,capturedAt:new Date().toISOString()}),
    mutate:async(args,intent,verify)=>{
      const space=f.snapshot.spaces.find(s=>s.index===Number(args[2]));
      assert.equal(space.uuid,intent.spaceUuid);
      removed.push(space.uuid);
      f.snapshot.spaces=f.snapshot.spaces.filter(s=>s.uuid!==space.uuid);
      for(const s of f.snapshot.spaces)if(s.index>space.index)s.index--;
      for(const w of f.snapshot.windows)if(w.space>space.index)w.space--;
      assert.equal(verify(f.snapshot),true);
    }
  });
  assert.deepEqual(removed,['BLANK-2','BLANK-1']);
  assert.deepEqual(f.snapshot.spaces.map(s=>s.uuid),['CODE','MAIL','PERSONAL','ONLY']);
  assert.equal(compareState(f.snapshot,f.desired,f.machine).converged,true);
});

test('all cleanup retains a genuine leading Home and the last Space on another display',()=>{
  const f=fixture({leadingHome:true});
  assert.deepEqual(f.plan().actions.filter(a=>a.type==='remove_empty_space').map(a=>a.spaceUuid),['BLANK-2','BLANK-1']);
});

test('all cleanup preserves an empty unlabeled Space reserved for label restoration',()=>{
  const f=fixture();
  f.snapshot.spaces.find(s=>s.uuid==='MAIL').label='';
  f.snapshot.windows.find(w=>w.app==='MAIL').space=1;
  const comparison=compareState(f.snapshot,f.desired,f.machine,{spaceLabelHints:{mail_tall:'MAIL'}});
  assert.ok(comparison.drifts.some(d=>d.code==='space_label_missing' && d.spaceUuid==='MAIL'));
  assert.ok(comparison.drifts.some(d=>d.code==='empty_space_reserved_for_label' && d.spaceUuid==='MAIL' && d.workspaceId==='mail'));
  assert.ok(!comparison.drifts.some(d=>d.code==='empty_space_cleanup_required' && d.spaceUuid==='MAIL'));
  const plan=buildExecutionPlan(f.snapshot,f.desired,comparison);
  assert.ok(!plan.actions.some(a=>a.type==='remove_empty_space' && a.spaceUuid==='MAIL'));
  assert.ok(plan.actions.some(a=>a.type==='remove_empty_space' && a.spaceUuid==='BLANK-1'));
});

for(const policy of ['managed','none'])test(`${policy} cleanup still preserves unlabeled user Spaces`,()=>{
  assert.deepEqual(fixture({policy}).plan().actions.filter(a=>a.type==='remove_empty_space'),[]);
});

test('an occupied middle blank Space is retained, including a minimized window',()=>{
  const f=fixture();
  f.snapshot.windows.push({...f.snapshot.windows[0],id:99,space:f.snapshot.spaces.find(s=>s.uuid==='BLANK-1').index,minimized:true});
  assert.deepEqual(f.plan().actions.filter(a=>a.type==='remove_empty_space').map(a=>a.spaceUuid),['BLANK-2']);
});

for (const policy of ['none', 'managed', 'all']) test(policy + ' keeps local cleanup independent of global cleanup', () => {
  const f = fixture({ policy });
  f.snapshot.spaces.find(s => s.uuid === 'BLANK-1').label = 'sandbox_wide';
  f.snapshot.spaces.find(s => s.uuid === 'PERSONAL').label = 'code_wide';
  f.desired.oppositeVariants = [{ workspaceId: 'code', mode: 'wide', label: 'code_wide' }];
  const removals = () => f.plan().actions.filter(a => a.type === 'remove_empty_space').map(a => a.label).sort();
  assert.deepEqual(removals(), { none: ['code_wide'], managed: ['code_wide', 'sandbox_wide'],
    all: ['', 'code_wide', 'sandbox_wide'] }[policy]);
  f.desired.target = { kind: 'workspace', id: 'code', mode: 'tall' };
  f.desired.workspaces = f.desired.workspaces.slice(0, 1);
  assert.deepEqual(removals(), ['code_wide']);
});

test('direct Fish cleanup rechecks exact identity and occupancy after focus and verifies removal', async () => {
  const { execFileSync } = await import('node:child_process');
  const output = execFileSync('fish', ['--no-config', '-c', `
    source lib/spacewright/common/workspace_finalize.fish
    function ws_jq; command jq $argv; end
    function spacewright_config_effective; echo '{}'; end
    function ws_query_displays
        if test "$scenario" = replaced; and test "$argv[2]" != initial
            echo '[{"index":1,"uuid":"replacement"}]'
        else
            echo '[{"index":1,"uuid":"D"}]'
        end
    end
    function ws_query_spaces
        set -l spaces '[{"uuid":"H","index":1,"display":1,"label":"","windows":[]},{"uuid":"S","index":2,"display":1,"label":"sandbox_tall","windows":[]}]'
        if test "$argv[2]" = after-focus-S
            switch "$scenario"
                case renamed
                    echo $spaces | jq -c '.[1].label="personal"'; return
                case moved
                    echo $spaces | jq -c '.[1].display=2'; return
                case last
                    echo $spaces | jq -c '.[1:]'; return
                case unknown
                    echo $spaces | jq -c '.[1].windows=[99]'; return
                case duplicate
                    echo $spaces | jq -c '.+[.[1]]'; return
                case renumber
                    echo $spaces | jq -c '.[1].index=3'; return
            end
        end
        if test "$argv[2]" = confirm-S; and test "$scenario" != ineffective
            echo $spaces | jq -c '.[:1]'; return
        end
        echo $spaces
    end
    function ws_query_windows
        if test "$scenario" = occupied; and test "$argv[2]" = after-focus-S
            echo '[{"id":1,"space":2,"app":"Editor"}]'
        else
            echo '[]'
        end
    end
    function ws_focus_space; set -g focused $argv[1]; end
    function ws_yabai; set -ga removed $argv[3]; end
    for name in stable renamed moved replaced last unknown occupied duplicate renumber ineffective
        set -g scenario $name
        set -g removed
        set -g focused
        workspace_cleanup_empty_spaces --policy managed --focus-uuid S --home-uuid H
        echo "$name|$status|$focused|$removed"
    end
  `], { cwd: new URL('../..', import.meta.url), encoding: 'utf8' });
  assert.deepEqual(output.trim().split('\n'), [
    'stable|0|1|2', 'renamed|0|1|', 'moved|0|1|', 'replaced|0||', 'last|0|1|',
    'unknown|0|1|', 'occupied|0|1|', 'duplicate|0|1|', 'renumber|0|1|3', 'ineffective|1|1|2'
  ]);
});
