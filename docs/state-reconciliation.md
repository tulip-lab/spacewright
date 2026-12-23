# State discovery and reconciliation

SpaceWright treats a workspace change as a state transition instead of a blind
script invocation:

```text
Discover -> Compare -> Plan -> Apply -> Verify
                                      |
                                      +-> one bounded retry when enabled
```

## Read-only discovery

`spacewright inspect [--json]` queries displays, Spaces, and windows once and
normalizes the result into a versioned snapshot. Physical display UUIDs are
resolved to portable roles through the machine-state file. Query failure
produces a `partial` or `unavailable` snapshot with missing query ranges; it is never interpreted as a solo topology.
If a display or Space collection is truncated, indexed fallback first queries
the last object, reads every index through that endpoint, and confirms the
endpoint again. Missing samples, duplicate identities, invalid indices and a
changed endpoint leave discovery incomplete.
Independent yabai collections are queried concurrently. Read-only queries use
direct child processes with deadlines; mutating commands retain the execution
coordinator. Process lifetimes are sampled in bounded batches and checked again
before selected-window mutations.

Window titles are available to the matching engine but the normal human
overview prints application names only. JSON output is intended for local
diagnosis and may include titles returned by yabai.

A window without a yabai AX reference has unknown capabilities, title and AX
role; it is not evidence that its optional app is absent. Apply plans a bounded
visit to each affected Space, restores the original focus, then rediscovers and
replans before layout. Space UUIDs and window/process identities are checked
before and after the visit. If AX references remain unavailable, diagnostics
name the affected apps and window IDs. The preview declares a fallback that
allows one yabai restart before layout, sharing the lease's `serviceRecovery`
budget and total deadline. A zero service-recovery budget disables it. This
fallback requires complete discovery, exclusively float Spaces and no native
fullscreen windows; it refuses ambiguous labels or changed identities.

Before restarting, it durably saves display/Space/window identities, Space
labels, per-Space padding and gaps, external-bar settings and focus under
`service-recovery/RUN_ID.json` in the state root. Restart reloads the user's
`yabairc`, including its rules and signals. Labels and settings are restored by
fresh UUID lookup, never cached Space indexes. A new immutable plan is required
before any window layout. Persistent AX failure stops without a second restart.
Other errors, cancellation and total-deadline expiry never trigger recovery.
A real native window with missing AX information still occupies its Space for cleanup.
Most optional roles report an unavailable window without requesting Space
observation or a yabai restart. Other available roles can still be arranged.
When the required Thunderbird window in a `primary_helper` workspace only
fails its title requirement, a unique standard window already on the labeled
mail Space can get one bounded observation. The existing selector must then
match the same window. Compose exclusions and ambiguity checks still apply.
The blocker reports candidate rejection reasons if observation cannot help.

For the Outlook helper in an active `primary_helper` mail workspace, an AX-less
window already in the labeled mail Space reserves its mail region. Layout first
tries Outlook's AppleScript bounds interface in place, avoiding a Space switch.
The script confirms the exact main-window ID before resizing; an unrelated
controllable Outlook window elsewhere cannot replace that candidate. If the
bounds cannot be verified, the current mail arrangement is held while other
workspaces continue. Outlook outside the destination can still get one bounded
reopen followed by observation. A stopped optional app is never launched.
Required windows retain the bounded observation and recovery path.
Optional Calendar, Notes and Reminders can receive one bounded Space visit when a
matching window lacks an AX reference. A unique Calendar window can also be
observed in another managed Space on the same display after a topology change.
Coding Control on Sidecar can also observe one verified Cyberduck window left
in another managed Space, including on the primary display.
An optional visit restores the previously visible Space on the observed display
and then restores the original focus.
In Auto, identifiable Calendar, Notes, Reminders or Sidecar Cyberduck windows
that still lack AX access after observation can use guarded service recovery
when at least two distinct app processes are affected. The preview lists these
windows and the conditional restart. Immediately before restart, recovery
checks the original windows and looks again for usable alternatives. Auto
continues arranging available roles when the recovery budget is disabled or
the desktop fails the recovery preflight. If references are still missing
after recovery, Auto reports the affected optional roles as skipped.
GTD Support leaves untitled optional Dia windows in place, even when the role
requires a title. They remain visible to Space-occupancy checks and are
excluded from Sandbox. Once titled, they can participate in the normal layout.
For the multi-window Dia role, SpaceWright observes verified AX-less windows
on each eligible source Space, including when another Dia window is already
selectable. An observed group must have one identified process, match the
expected display, and remain on its original Space. Auto can use one guarded
restart for references that remain unavailable after observation. The normal
title and capability selectors then decide which windows to arrange. The
result identifies any Dia windows still skipped. An explicit GTD Support
shortcut reports failure if no Dia window can be selected and references are
still unavailable. Required multi-window roles retain bounded AX observation
and recovery. The Outlook mail helper follows the bounded reopen path above.

Preparation and layout share the active-workspace and shared-app ownership rules.
An inactive workspace cannot take recovery away from an active owner; a role
whose ownership was superseded cannot force recovery of its old app surfaces.
A unique selectable window on the target Space uses the same preference during
preparation and layout. Leaving a Space for observation requires fresh identity
validation before revisiting it.


`spacewright repair-yabai --dry-run` previews the same guarded recovery without
changing the desktop. `spacewright repair-yabai` explicitly runs it. If restart
or restoration is interrupted, the error reports the saved checkpoint and
`spacewright repair-yabai --resume=RUN_ID` restores it without another restart.
Unfinished restoration blocks subsequent apply runs until it is resolved;
changing Space ownership, window identity or display topology stops restoration.

Completed apply runs save a local Space label checkpoint when the desktop is
eligible for recovery. To seed it before the next layout, run
`spacewright repair-yabai --save-checkpoint`. Add `--dry-run` to preview the
checkpoint without saving it.

When yabai times out before a fresh snapshot is possible, use
`spacewright repair-yabai --unresponsive --dry-run` to inspect the saved labels.
The live command explicitly restarts the timed-out service once. It verifies
the current configuration, displays, Space UUIDs, ownership and layout before
restoring labels. This path restores Space labels only. A mismatched desktop
stops restoration, and the reported `--resume=RUN_ID` command retries label
restoration after the desktop matches the checkpoint again.

Auto retries a timed-out read during setup, layout or verification, including
grid metadata and the final display and Space census. If a layout command
times out before acknowledgement, Auto checks the current configuration,
display and Space identities, and window assignment. One reconciliation pass
applies the actions still needed in the new snapshot.

Opt in to one guarded restart with
`spacewright mode auto --recover-unresponsive-yabai` or
`spacewright apply auto --recover-unresponsive-yabai`. A dry run stays
read-only. Successful verification and `spacewright repair-yabai --save-checkpoint`
save a checkpoint for the exact native display layout. Before restart, the
macOS display and Space rosters must match the checkpoint, and all observed
Spaces must be ordinary desktops. A separate, bounded yabai Space query must
also verify the current labels, display indexes and float layout before the
automatic restart. If yabai cannot answer that query, Auto stops. The manual
`repair-yabai --unresponsive` procedure remains available for an unresponsive
service. The current configuration and confirmed setup must also match.
This path restores Space labels and reloads yabairc.
Auto keeps its verified operation records and can use a newer checkpoint
from the last complete in-run observation. Space metadata changes since
that observation require a fresh verification.

The restart intent becomes pending at command release. If the launcher
proves it never released the command, the intent returns to saved. An
unknown outcome keeps the recovery pending for explicit resume.


In guarded recovery, a saved window disappearing after restart no longer blocks
metadata restoration. Recovery records its ID, app and observation time in
`disappearedWindows`, retaining the original saved identity to detect ID reuse.
Every surviving saved window must still have the same process identity and Space
UUID. Missing windows before restart, incomplete discovery, reused IDs and changed
Space ownership still fail closed. This applies to existing interrupted checkpoints
as well; no manual checkpoint editing is needed. Restoration never moves or recreates
these windows, and layout uses a fresh discovery and plan afterward.
Recovery is not a guarantee against external application or yabai defects.
Observation may be followed by one app-recovery phase when the newly available
metadata requires it. Each phase records its predecessor and successor plan;
layout starts only after both phases finish. The same lease, total deadline
and execution budgets apply throughout.

## Desired state and comparison

`spacewright plan TARGET [MODE]` supports one workspace, an aggregate mode, or
`--profile=ID`. It compiles the current v2 configuration, then compares exact
Space labels, display bindings, window selectors, Space membership, and
pixel geometry with the fresh snapshot. Grid verification uses the usable macOS
display frame plus the target Space's yabai padding and edge gaps, keyed by
Space UUID. New Spaces use yabai's global defaults. The rounding tolerance is
two points. `settings.tallTopPercent` is applied to the same grids in planning,
execution and verification; 50/50 cannot satisfy a configured 49/51 split.
A canvas region can set `expandWhenAbsent` with other role names and an
alternate grid. The larger region is available when those roles have no
assigned windows and no live window in the target Space occupies the extra
area. The same rule applies to preview and verification.
Canvas regions can declare `fit.minWidth` and `fit.minHeight` in macOS points.
If the requested region is too small, planning uses `fit.fallbackGrid` when it
meets both minimums. The preview reports the fallback and any overlap it
causes. If neither region fits, optional windows stay where they are and
required windows block layout. A command that first changes display geometry evaluates the
minimums after the display settles. Use `fit.group` on related canvas regions
to switch all selected members to their respective `fallbackGrid` when any
member does not fit or the group's regions would overlap. If neither plan works,
optional members stay in place and required members block the plan.
`fit.aspectRatio` optionally centers a proportional window inside its grid
region before checking minimums, such as a video window with a fixed shape.
Set minimums from observed application limits.
A region can explicitly allow layering with named canvas roles using
`overlapWith`. Other intersecting role pairs still report overlap. A
single-window selector can use `prefer_title` to narrow a tie before considering
the target Space. Equal candidates stay in place, including during Sandbox
collection.
Adjoining Tall rows share transformed boundaries, including a middle row that
crosses the midpoint. This permits a three-row canvas without gaps or overlap
when the split percentage changes. Detached centered overlays keep their
historical geometry. A layout region must still be large enough for its app's
minimum window size. On a folding display, keep the configured physical panel
boundary when adjusting regions; a minimum-size failure must not be solved by
replacing the two panels with three equal rows. Two Sandbox windows on a
portrait display stack vertically, and Tall mode preserves the configured
top/bottom ratio instead of narrowing both windows into side-by-side columns.
Native window frames are read from WindowServer by unique ID and owner PID,
because yabai's AX event cache can retain old coordinates after a display
change even when a geometry command has actually succeeded. Missing or reused
native objects stop verification rather than falling back to cached frames.

Drift is classified as:

- `blocker`: execution must fail closed, such as an unavailable snapshot,
  disconnected display binding, duplicate Space label, missing required
  window, or ambiguous required match;
- `change`: Space creation/movement, window movement, geometry, or ordering is
  required;
- `warning`: an optional window is missing or ambiguous.

Selectors support application aliases, optional bundle identifiers, movable,
visible and non-empty-title constraints, title include/exclude rules, and AX
role/subrole. Standard yabai snapshots do not expose bundle IDs, so portable
application-name matching remains the fallback unless a richer discovery
source supplies a bundle ID.

For aggregate modes, workspace order also defines final ownership of shared
applications by default: the last active workspace that declares an app owns
its window. A role may instead set `ownership: "independent"` when selectors
assign distinct windows from one application to different workspaces.
Earlier declarations remain visible in diagnostics as superseded matches, but
do not produce contradictory movement or missing-window drift. Office document
workspaces migrated from the Office adapters declare
`activation: { "type": "windowPresent", "role": "primary" }`; an inactive
workspace does not require an empty Space. Other variants default to always
active. Window roles default to `cardinality: "one"`; adaptive roles such as
GTD Support's Dia role use `"many"`, select every eligible window, and verify
Space membership and the same per-object adapter geometry used for execution.

`contextualApps` is the closed exception for a single shared assistant window.
The reconciler maps the pre-transition focused Space label back to a workspace
id, uses that workspace when it is eligible, and otherwise uses the configured
fallback. When `focusOwner` is true, the selected owner becomes the mode's
final focus, which also makes later verification resolve the same ownership.

Space ordering is compared explicitly per display lane. A converged aggregate
plan is a true no-op; ordering is applied only when the discovered order is
wrong or Space creation/movement requires a final reorder.

When yabai has restarted and labels are gone, comparison can recover a Space
identity from its uniquely matching owned windows and expected display. The
plan reports `recover_space_label` instead of creating a duplicate Space. If
the evidence points to zero or several candidate Spaces, discovery remains
conservative and leaves normal creation/recovery to the bounded runner.

## Execution, journals, and recovery

`spacewright apply --dry-run` follows the same discovery and planning path but
performs no mutation. Without that flag, `spacewright apply` acquires the
execution lock, computes an immutable plan, and performs a second preflight
discovery. If target-relevant preconditions, configuration digest, or plan changed, the run is
journaled as `stale` and no mutation is attempted. The lock serializes CLI,
Web, and automation mutations. Lock recovery is conservative: a newly created
ownerless lock receives a grace period, live owners are checked by process lifetime and lease ancestry, and stale locks are quarantined atomically before they
are removed.

Only workspaces with change drift are invoked. Single-workspace execution never
collects Sandbox, globally orders or finalizes other workspaces. An aggregate-mode workspace batch or
detected empty-Space/order drift ends with one closed mode finalization step;
Sandbox objects and geometry are already pinned in the plan before execution. A
preflight census change that settles back to the same plan leaves the
automatic replan available for later changes during the run.
For an aggregate plan with more hidden resize operations than its retry budget,
the plan can focus each affected Space once before resizing and restore focus
after all that Space's resizes. Known batch focus uses confirmation rather than
consuming per-window resize retries.
With an external display and Sidecar, Sandbox collects extra windows on the
external display and preserves their sizes. Sidecar hosts its assigned
workspaces, and an unknown minimum window size cannot prevent their arrangement.
On other setups, Sandbox tiles windows when their apps honor the grid. If a
grid command succeeds but its resize does not take effect, Auto can retain
that window's verified frame on the destination Space and report a warning.
The same window must still be on the pinned Space and within the display at
final verification. Later runs can reuse the observed frame while the window
instance, Space UUID, display bounds, grid and expected frame all match.
Verified Space labels and accepted Sandbox frames are recorded in a compact
local index. Older completed journals seed the index when first used.

Planning and final verification query full desktop geometry. During pinned
execution, geometry checks read the affected Space's grid settings while
focus, occupancy and ordering checks use current object identities. This
keeps per-operation display and object validation in place.
An unrelated window can open or close while a pinned workspace runs. Each
layout command resolves its selected window and destination Space again.
A changed selected identity or ownership invalidates the plan. A window opened
during Auto can join a configured role only through bounded replanning. The
Sandbox set is limited to the windows from the original plan. Before destroying
a listed Space, the executor checks fresh occupancy and verifies that another
Space will remain on that display. The final step only consumes listed cleanup
and ordering objects. Explicit focus
orchestration is applied last. The executor resolves the planned Space UUID
for final focus and checks that it is focused and visible. It also confirms
Space removal by UUID. Both operations can poll within the existing
confirmation budget while yabai settles. Each command is issued at most once
per attempt. Closed postprocessors retain their anchors and
fixed object lists. Public Fish wrappers dispatch the fixed backend. Output, the plan,
before/after snapshots, exact per-command lifecycle, package version, source
commit when available, configuration hash, resolved setup and verification are
written to:

```text
$SPACEWRIGHT_STATE_ROOT/runs/<run-id>.json
```

Tiny unselected, non-resizable `AXDialog` helpers with verified native bounds
(at most 100×40 points) are retained in discovery and fresh Space-occupancy
checks but excluded from the layout object census. Recreating one while moving
its parent does not invalidate the plan. Selected objects and new windows that change selection still require
unchanged identities or a new plan.

After execution, SpaceWright discovers state again. If executable drift remains
and reconciliation is enabled, it performs one retry and verifies once more.
It never loops indefinitely.

The reconciliation pass retains its own plan, plan relation, and terminal step
status. Its checks use that same plan, including cleanup actions that only became
possible after the first pass moved windows. A newly appearing target Space is
accepted only with a successful, verified creation record matching its UUID and
physical display; failed or incomplete attempts do not authorize it.

Controller and executor boundaries use the same window census and process
identity check. Census errors identify added, removed, and reused window IDs and
application names without recording window titles in the error message.


An empty managed Sandbox is reported as `empty_space_cleanup_required` instead
of being hidden behind the Fish backend. With the explicit `all` cleanup
policy, a safe empty unlabeled Space can also be reported. The default
`managed` policy preserves unlabeled user Spaces, `none` disables cleanup, and
a single-workspace target never runs global cleanup. A generic headless surface
must have no title or AX role, be invisible and non-movable/non-resizable, and
have no AX reference. This keeps the cleanup rule narrow while covering
background root surfaces left by apps such as media players.

Under `all`, Home is preserved only when the first Space on the primary display
is unlabeled. An empty unlabeled Space after a named workspace is eligible for
cleanup; it is not promoted to Home. Cleanup keeps occupied Spaces, custom
labels and at least one Space per display, and rechecks each planned UUID before
deletion. Removing empty gaps preserves the configured workspace order. The
order check compares active workspaces, so inactive workspaces do not reserve
blank numbered slots and unrelated occupied user Spaces are not moved.

`spacewright recover RUN_ID --dry-run` lists the still-present candidate
windows without changing them. Recovery without that flag is explicit and
best-effort. It restores the
original Space and absolute frame only for objects with issued window operations
recorded by that run. Each operation checks application, PID, available process
lifetime and bundle identity; original Space UUIDs are resolved to current
indices. Rediscovery verifies both membership and frame after restoration. It does
not undo application launches, recreate deleted Spaces, reverse displayplacer
changes, or restore windows that no longer exist. When preparation occurred, the recovery
baseline uses the verified snapshot immediately before layout, including the
recovered window capabilities. Recovery itself receives a
journal before discovery begins. SIGINT and SIGTERM stop further preflight or
recovery work, terminate the active child process group, and persist a
cancelled journal with an interrupted step when one had started.

## Workspace capture

`spacewright capture [ID] [MODE]` converts the focused or selected Space into an
unsaved canvas-layout draft. The Web configurator exposes the same operation as
**Capture into editor**. Capture requires complete discovery and supported,
visible AX windows. Each role must uniquely identify its original window in
the global snapshot, including other Spaces. AX role/subrole conditions are
preferred; distinct literal title conditions are added when needed. Titles such
as `A` and `AB` may require a literal exclusion. Indistinguishable windows return
`capture_ambiguous` (HTTP 422, CLI nonzero) without a successful draft. Window IDs
and process identities are never persisted in the portable draft.

The v2 editor checks alias mapping, full configuration validity, captured role
identity and related mode ownership on a copy before replacing the draft. A
bound display lane is required. Conflicts leave the original draft and dirty
state intact. Generated conditions appear in the capture preview; document title
changes can require edits in Advanced role settings. The local HTTP capture
preview expires after five minutes. v3 projection editors reject capture merge;
CLI portable capture remains available. Saving is a separate validated action.

## Profiles and topology events

Profiles may declare only closed orchestration fields:

```json
{
  "name": "Research",
  "mode": "wide",
  "workspaces": ["research", "reading"],
  "displayConfig": { "profile": "wide_left" },
  "focusBehaviour": { "workspace": "research" },
  "settings": { "reconcile": true }
}
```

A requested display profile is an explicit orchestration action, even when the
workspace comparison is otherwise converged. The requested workspace is
focused after display and workspace actions so later mutation cannot steal the
final focus. A focus-only mismatch is represented as ordinary change drift and
therefore remains visible in plans and verification.

Apply executes a requested display profile once, before adapter preparation and
layout. It then waits up to five seconds (within the same execution deadline)
for stable display geometry and creates a new layout plan. Both plans and their
relationship are recorded in the run journal. Reconciliation does not repeat
the display command.

This phase permits geometry and display-index changes for the same physical
displays. It preserves the configuration, machine bindings, selected window
identities and ownership, Space identities, and execution scope. Physical
display replacement, changed hardware/setup selection, incomplete discovery,
or an unstable display state stops layout and leaves the attempted display
action in the journal. A failed display action is not automatically rolled back.

Topological automation uses stable sampling and a cooldown. The optional root
settings are `eventAutomationEnabled`, `cleanupEmptySpaces` (`managed`, `all`,
or `none`), `tallTopPercent` (35–65), `topologyStableSamples` (1–12), and
`topologyCooldownSeconds` (0–600). Automation is serialized through the same
task queue and execution lock as manual runs.

A wake hook can deliver a closed event to a running configurator:

```fish
spacewright event wake --dry-run
spacewright event wake
```

Only enabled matching rules run, and only when event automation is enabled.

## Preconditions and terminal outcomes

The full snapshot remains diagnostic. The plan digest includes relevant
configuration, ownership/eligible candidates, selected-window identity and
frame, target Space identity and display geometry. Unrelated title or frame
changes do not invalidate a workspace preview. Optional ambiguous roles are
skipped instead of selecting an arbitrary candidate. Minimized/native fullscreen
windows are excluded from immutable layout selection. Observed fullscreen or
unmovable complex-app candidates may instead produce an explicit preparation
phase. Successful preparation records its new window identities and a new plan;
it cannot alter an existing layout plan's selected objects.

All established journals finish as completed, failed, stale, cancelled or
timed out. A completed apply requires fresh convergence and unchanged selected
identities. Interactive and Web controllers require this verification result,
not merely a zero exit code. One total deadline covers discovery, backend
commands and a single optional reconciliation. Service recovery is disabled
inside pinned window execution; the pre-layout AX recovery and retained adapters
share the service-recovery allowance per lease. Read-only confirmation polling, retries and app/service recovery consume atomic
lease-wide counters in `settings.executionBudgets`; the owner deadline never
resets for a subprocess.

A resize preview advertises one conditional focus retry. When an acknowledged
resize leaves the wrong frame on a hidden Space, SpaceWright can temporarily
focus the target and retry under the same execution budget. The original frame
check applies again after the retry.

A geometry failure reports the app/window ID and expected versus actual frame
in the CLI, journal and interactive error banner. Applications may enforce a
minimum window size larger than a configured region. Such a layout must be
adjusted; service restart or relaxed verification cannot make it converge.

Recovery results distinguish completed, partial, skipped, failed and cancelled.
Space creation/destruction, display profile changes and other non-window effects
are reported as nonrecoverable. Individual operation files persist intent before issue, exit acknowledgment
before verification, and fresh postconditions before verified success. A crash
between these points preserves an attempted/unknown result. Recovery uses only
operated objects, including the actual pre-layout incarnation after preparation;
it never restores merely selected windows. App and Space side effects remain
nonrecoverable, and there is no complete desktop rollback guarantee. If the state
directory becomes unwritable, the controller reports terminal status on stderr;
it cannot guarantee an on-disk terminal journal while storage is unavailable.

## Exact local cleanup

Workspace `apply`, Web execution and interactive `workspace` all use the same
configured opposite-variant labels and discovered UUIDs. Inactive workspaces also
plan their empty target UUID; labels shared by their opposite modes are deduplicated. Shared runtime command
IDs do not widen the scope. Duplicate labels or cross-workspace label claims
block execution. Occupied and last-survivor Spaces are retained with a reason;
cleanup never treats an unselected window as absent. Each deletion rechecks full
fresh discovery and resolves its UUID after any previous renumbering. This local
phase has no global Sandbox, ordering or finalization step.

## Validation boundary

The inherited macOS process sandbox and temporary HOME/config/state/cache/log
roots in `scripts/isolated-check.mjs` block real desktop programs, including
absolute executable paths. Explicit fake commands provide fixture behavior.
A child lacking a parent's Fish mock is tested to remain blocked. Smoke is a
batch of independent fake scenarios and receives explicit test-batch allowances;
normal run-budget limits are verified in separate concurrent lease tests. The full
check entry enters that sandbox before installation, packaging or smoke checks.
Persistently non-movable app-owned Space/AX fallback remains a migration boundary
as documented in `architecture.md`; fixture success does not establish it.
