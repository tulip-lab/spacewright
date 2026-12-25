export function sameWindowIdentity(expected, current) {
  // yabai may refresh an app's display name (for example zoom.us -> Zoom)
  // after restarting. A matching process fingerprint is stronger evidence;
  // without it, retain the exact app-name guard.
  return Boolean(current && expected.id === current.id
    && (expected.app === current.app || expected.processFingerprint)
    && expected.pid === current.pid && (expected.bundleId || '') === (current.bundleId || '')
    && (expected.processFingerprint || null) === (current.processFingerprint || null));
}
export function recoveryCandidates(journal) {
  const candidates=new Map();
  for(const operation of journal.effects || []) {
    if(!operation.windowId || operation.status==='not_attempted' || operation.reversible===false)continue;
    const baseline=journal.layoutBefore || journal.before;
    const original=baseline?.windows.find(w=>w.id===operation.windowId), observed=operation.recoveryCandidate;
    const window=original && (!observed || sameWindowIdentity(original,observed))?original:observed;
    if(!window || candidates.has(window.id))continue;
    const spaceUuid=window===original?baseline.spaces.find(s=>s.index===window.space)?.uuid:operation.recoverySpaceUuid;
    candidates.set(window.id,{window,spaceUuid});
  }
  return [...candidates.values()];
}
export function recoveryTarget(window, spaceUuid, snapshot) {
  if (snapshot.completeness !== 'complete') throw new Error(snapshot.message || 'recovery discovery is incomplete');
  const current = snapshot.windows.find((w) => w.id === window.id);
  if (!sameWindowIdentity(window, current)) throw Object.assign(new Error(current ? 'window identity changed' : 'window no longer exists'), {code:'SPACEWRIGHT_RECOVERY_SKIP'});
  const space = snapshot.spaces.find((s) => s.uuid === spaceUuid);
  if (!space) throw Object.assign(new Error('original Space no longer exists'), {code:'SPACEWRIGHT_RECOVERY_SKIP'});
  return {current,space};
}
export async function restoreWindow(window, spaceUuid, {discover, run, prepareMove, confirmMove, beforeCommand = async () => {},afterCommand=async()=>{}}) {
  const commands = [['--space', null]];
  if (window.movable) commands.push(['--move', `abs:${Math.round(window.frame.x)}:${Math.round(window.frame.y)}`]);
  if (window.resizable) commands.push(['--resize', `abs:${Math.round(window.frame.w)}:${Math.round(window.frame.h)}`]);
  const attempted = [];
  try {
    for (const [operation, value] of commands) {
      const snapshot = await discover();
      const {space, current: before} = recoveryTarget(window, spaceUuid, snapshot);
      if (operation === '--space' && before.space === space.index && (space.display == null || before.display === space.display)) continue;
      if (operation !== '--space' && before.space !== space.index) throw new Error('recovery Space changed before geometry adjustment');
      const move = operation === '--space' && prepareMove ? await prepareMove(snapshot, space) : null;
      const args = ['-m','window',String(window.id),operation,value ?? String(space.index)];
      await beforeCommand(args, move);
      attempted.push(args);
      if (move) await move.run();
      else await run('yabai',args);
      if (operation === '--space' && confirmMove) {
        await confirmMove(after => {
          const { current, space: resolved } = recoveryTarget(window, spaceUuid, after);
          const display = state => state.displays.find(d => d.index === state.spaces.find(s => s.uuid === spaceUuid)?.display)?.uuid;
          if (!display(snapshot) || display(snapshot) !== display(after) || resolved.managedId !== space.managedId) {
            throw new Error('recovery target changed during confirmation');
          }
          return current.space === resolved.index && current.display === resolved.display;
        });
        await afterCommand(args, true);
        continue;
      }
      const {current,space:resolved}=recoveryTarget(window,spaceUuid,await discover());
      const expected=operation==='--space'?{space:resolved.index}:operation==='--move'?{x:Math.round(window.frame.x),y:Math.round(window.frame.y)}:{w:Math.round(window.frame.w),h:Math.round(window.frame.h)};
      const matches=Object.entries(expected).every(([k,v])=>k==='space'?current.space===v:Math.abs(current.frame[k]-v)<=2);
      await afterCommand(args,matches);
      if(!matches)throw new Error('restore command postcondition failed');
    }
    const {current,space} = recoveryTarget(window,spaceUuid,await discover());
    if (current.space !== space.index || Object.keys(window.frame).some((key) => Math.abs(current.frame[key]-window.frame[key])>2)) throw new Error('restore postcondition failed');
    return {status:'completed',windowId:window.id,attempted};
  } catch (error) { error.attempted = attempted; throw error; }
}
