export function layoutProgress(journal, plan, currentPlan) {
  const activePlan = journal.reconciliationPlan || plan;
  const focus = new Set(['workspace_focus', 'resize_focus', 'resize_focus_restore',
    'preparation_focus_departure', 'preparation_focus_restore']);
  const placements = new Set(['move_window', 'resize_window']);
  const describe = item => {
    const window = item.identity || journal.before?.windows.find(entry => entry.id === item.windowId)
      || journal.after?.windows.find(entry => entry.id === item.windowId);
    // Explicit ownership wins. A global action without an ID has no owner.
    const owner = item.workspaceId || item.identity?.workspaceId;
    const workspace = activePlan?.workspaces.find(entry => owner ? entry.workspaceId === owner
      : item.spaceUuid && entry.targetSpace?.uuid === item.spaceUuid);
    const workspaceId = owner || workspace?.workspaceId;
    return { type: item.type, ...(item.windowId != null && { windowId: item.windowId, app: window?.app }),
      ...(workspaceId && { workspaceId, spaceLabel: workspace?.label }),
      ...(item.spaceUuid && { spaceUuid: item.spaceUuid }), ...(item.focus && { focus: item.focus }) };
  };
  const confirmed = { placement: [], focus: [], other: [] };
  for (const effect of journal.effects.filter(item => item.status === 'verified_success')) {
    confirmed[placements.has(effect.type) ? 'placement' : focus.has(effect.type) ? 'focus' : 'other'].push(describe(effect));
  }
  const unconfirmed = journal.effects.filter(item => item.id && item.status !== 'verified_success')
    .map(item => ({ ...describe(item), status: item.status, exitCode: item.exitCode, reason: item.error, errorCode: item.errorCode }));
  const pending = (currentPlan?.actions || activePlan?.actions || [])
    .filter(item => currentPlan || !journal.effects.some(effect => effect.status === 'verified_success'
      && placements.has(item.type) && effect.type === item.type && effect.windowId === item.windowId)).map(describe);
  const drifts = (journal.verification || journal.comparison)?.drifts || [];
  const workspaces = (activePlan?.workspaces || []).map(({ workspaceId, label }) => {
    const belongs = item => item.workspaceId === workspaceId;
    const issues = drifts.filter(belongs);
    const steps = journal.steps.filter(belongs);
    const outstanding = pending.filter(belongs);
    const failures = unconfirmed.filter(belongs);
    const skips = journal.layoutIssues?.filter(i => belongs(i) && i.kind === 'skipped') || [];
    const verified = journal.verification && !issues.some(d => d.severity === 'change');
    const status = issues.some(d => d.code === 'workspace_inactive') ? 'inactive'
      : activePlan.blockers?.some(belongs) || issues.some(d => d.severity === 'blocker') ? 'blocked'
      : journal.status !== 'completed' && (steps.at(-1)?.status === 'failed' || failures.length && outstanding.length) ? 'failed'
      : journal.status !== 'completed' && outstanding.length ? 'pending'
      : skips.length && !activePlan.selectedWindows.some(belongs) ? 'skipped'
      : verified && skips.length ? 'verified_with_skips'
      : verified ? 'verified'
      : 'unverified';
    return { workspaceId, label, status, pending: outstanding.length, skipped: skips.length,
      durationMs: steps.reduce((total, step) => total + (step.durationMs || 0), 0),
      warnings: [...new Set(issues.filter(d => d.severity === 'warning').map(d => d.code))] };
  });
  return { confirmed, unconfirmed, pending, workspaces, pendingBasis: currentPlan ? 'live_verification' : 'planned_actions' };
}

// Only a measured geometry mismatch is local. A timeout, failed identity
// check, unknown move or missing verification can affect the entire plan.
export function isolatedResizeFailure({ plan }, step, effects) {
  if (plan.scope !== 'mode' || step.action !== 'workspace') return false;
  const errors = effects.filter(e => e.status !== 'verified_success');
  const last = errors.at(-1);
  if (!last || !errors.every(e => e.type === 'resize_window' && e.workspaceId === step.workspaceId
    && e.windowId === last.windowId && e.exitCode === 0 && e.errorCode === 'SPACEWRIGHT_GEOMETRY_PENDING')) return false;
  const ws = plan.workspaces.find(w => w.workspaceId === step.workspaceId);
  return Boolean(ws?.targetSpace && !ws.adaptiveLayout && ws.windows.some(w => w.role === last.role && w.required === false));
}

export function independentPlacement({ plan, comparison }, step, isolated) {
  const id = step.workspaceId;
  if (step.action !== 'workspace' || isolated.has(id)) return false;
  const target = plan.workspaces.find(w => w.workspaceId === id)?.targetSpace;
  if (!target?.uuid || plan.workspaces.some(w => isolated.has(w.workspaceId) && w.targetSpace?.uuid === target.uuid)) return false;
  if (plan.actions.some(a => a.workspaceId === id && !['move_window', 'resize_window', 'focus_workspace'].includes(a.type))) return false;
  if (comparison.matches.some(m => m.supersededByWorkspaceId && (m.workspaceId === id || m.supersededByWorkspaceId === id))) return false;
  const failed = plan.selectedWindows.filter(w => isolated.has(w.workspaceId));
  return !plan.selectedWindows.some(w => w.workspaceId === id && failed.some(old =>
    old.id === w.id || old.pid && old.pid === w.pid || old.app === w.app));
}
