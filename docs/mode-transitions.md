# Mode Transitions

`spacewright mode <solo|wide|tall>` is the interactive entry point for a full
display-and-workspace change. Use it from skhd and other launchers instead of
chaining `display_apply_*; work_*` directly.

`spacewright workspace <workspace-id> <solo|wide|tall>` is the corresponding
interactive entry point for one workspace. It uses the same lock, cancellation,
deadline, status, and progress banner, but deliberately skips mode-wide Sandbox
collection, Space ordering, and finalization. It only runs the selected
workspace through the same immutable apply plan used by the CLI and Web.
After arranging the workspace, it switches to that workspace's Space and verifies
focus. An already arranged workspace still switches when another Space is focused.
Single-workspace execution explicitly plans only that workspace's empty opposite
variant UUIDs. It rechecks complete discovery, labels, display and occupancy
before deletion; other workspaces and user Spaces are outside its scope. A global
post-shortcut cleanup hook is not appended after the verified local plan.

## Resolving the final layout

After a display profile runs, SpaceWright waits for stable geometry and
resolves the confirmed v3 setup again. It projects the declared
`workspaceSizeOverrides` for the destination screens and writes that
runtime into the execution context. The initial preview cannot know the
future usable area. Only layout changes are permitted during this step.
Changed role bindings, adapters, selectors, window ownership, Space
identities or source configuration stop the transition before placement.
A later Auto run uses the same size selection without applying a profile.

## Interaction model

- One transition owns the desktop at a time through the shared atomic execution
  lock under the SpaceWright state root. CLI and Web Configurator mutations use
  that same lock and therefore cannot overlap a shortcut-triggered switch.
- Repeating the active mode or individual workspace is coalesced into the
  existing run. It never starts a second layout pass.
- Requesting a different mode or workspace cancels the old process group and
  starts the new choice. The most recent deliberate choice therefore wins.
- A transition stops after 120 seconds by default. Set
  `SPACEWRIGHT_MODE_TIMEOUT_SECONDS` to a positive number to change this safety
  deadline.
- `spacewright mode-cancel` stops the active transition and
  `spacewright mode-status` reports its latest persisted state.
  Use `spacewright mode-cancel --dry-run` to see `wouldCancel` and the active
  run ID without sending a cancellation request.
- `spacewright transition-history` returns the recent guarded transitions as
  JSON. The state root retains at most 100 entries under
  `transition-history/`, including duration, warnings, skipped/unavailable app
  signals, failure details, and a bounded output tail.

The controller owns both the display profile and the aggregate workspace run,
so they cannot overlap with another controller-managed mode switch. The historical `work_solo`, `work_wide`, and `work_tall` functions and the
individual workspace functions remain available as compatibility names. When
called directly with normal configuration enabled, they now route through the
same guarded CLI. Internal aggregate execution and the explicit legacy bypass
continue to use their tested Fish bodies without recursively starting another
controller.

## Progress banner

Installed macOS builds compile a small AppKit helper. While a transition is
active it presents a non-activating, always-on-top banner near the top of the
current display. Its fixed dark, high-contrast surface remains readable over
light or visually busy desktop content. The banner shows:

- the requested mode or individual workspace;
- the current `workspace_run_step` label;
- elapsed time and the safety-stop countdown;
- a Stop control that cancels the complete child process group.

Success, replacement, cancellation, timeout, and failure use distinct terminal
colors and dismiss automatically. The banner is feedback only: inability to
show it never grants permission to mutate or weakens the lock. Set
`SPACEWRIGHT_BANNER_DISABLE=1` for headless automation.

## Recommended skhd bindings

```text
ctrl + alt - w : fish -lc 'spacewright mode wide'
ctrl + alt - t : fish -lc 'spacewright mode tall'
ctrl + alt - s : fish -lc 'spacewright mode solo'
ctrl + alt - escape : fish -lc 'spacewright mode-cancel'
fn + shift - 9 : fish -lc 'spacewright workspace gtd_ai solo'
```

`spacewright mode MODE --dry-run` runs the same read-only configuration, binding,
discovery, selector and executable-profile checks, then prints the planned
display and layout stages without acquiring a lock, displaying a banner, or changing the desktop.
`spacewright workspace ID MODE --dry-run` reports the target-scoped policy and
likewise makes no desktop changes.

## Verification and cancellation

Interactive mode requests run the display and layout phases in the shared apply
engine under one inherited lease and total deadline. Read-only preflight rejects
invalid configuration, missing bindings, incomplete discovery and unrecoverable
required-window failures before the display profile. Declared adapter recovery
remains deferred until after the display phase. Source and machine generations
are rechecked immediately before display mutation. The profile runs once, then
fresh discovery and setup resolution precede layout; logs distinguish preflight,
display start/completion and layout failure.

For v3, preflight projects a unique already-confirmed target setup with connected
physical bindings, allowing its orientation to differ from the current display.
Ambiguous targets, unconfirmed setups and unsupported physical combinations
are rejected without adding confirmations. The live resolver checks the real
after-display snapshot. There is no automatic display rollback.

Success requires the verified-convergence marker. Ordinary errors,
verification failure and timeout are terminal failures; diagnostic history
retains the last step and output. The inherited total deadline also bounds child
commands. Cancellation and replacement stop all registered process groups,
escalate an unresponsive child, and only then release the execution lease.
Successful runs list skipped windows, selected fallback regions, and overlaps
under `layoutIssues` in the result and transition history. The banner calls out
the presence of these issues alongside the completion status.

An Auto Mode shortcut can build one replacement plan when its window list
changes. It waits for two matching observations, preserves display and Space
identities and the ownership of already selected windows, and uses the new
occupancy census for cleanup. Newly opened unassigned windows remain outside
Sandbox collection on this pass. The replacement runs on the same lease and
deadline. A digest-pinned Web request retains the explicit preview contract.
Direct `run`, `display`, `focus`, `order`, `finalize` and `postprocess` use the
same lease. CLI scripts start Fish without personal startup configuration;
consumer configuration is loaded through the documented configuration roots.

## Preparation and interruption

Native fullscreen exit or observed complex-app refresh appears in the apply
preview as a preparation phase, with possible replacement/window-creation side
effects. The controller persists its relationship to the rediscovered layout
plan. It does not silently substitute an ID during layout. Existing optional
windows failing placement still fail the transition.

After a bounded Space visit fails to restore yabai window references (for
example after an app update), the declared fallback may restart yabai once,
restore labels/settings by Space UUID and replan before layout. The progress
banner shows the recovery phase. If Mission Control interrupts window
reference recovery after restart intent was saved, unpinned Auto with
reconciliation enabled waits once for two ready desktop samples. It
rechecks the configuration and resumes only the current run's metadata
restoration by UUID, without another restart. An unresolved interruption
leaves a durable checkpoint with an explicit
`spacewright repair-yabai --resume=RUN_ID` command. Subsequent
applies cannot continue while restoration is unfinished. Plan,
dry-run and Web previews report `unfinished_yabai_recovery` with the
checkpoint ID and resume command. See
[State discovery and reconciliation](state-reconciliation.md).

The two known ChatGPT desktop-controller accessory windows, `Computer Use` and
`Computer Use Controls`, may appear/disappear during testing without invalidating
an aggregate layout. Recognition also requires their AX role, non-resizable
capability and verified bounded native frame. They remain in full discovery and
Space occupancy checks and are excluded from ordinary application-role selection;
explicitly selected windows and ordinary dialogs,
including permission prompts, retain the normal identity guards.

Small native hover hints (`AXHelpTag`, verified AX frame, non-resizable, at most
600×200) also remain in discovery and Space occupancy checks while being excluded
from ordinary app selection and layout identity checks. Their appearance or
disappearance does not interrupt a mode. An explicitly selected help tag remains
guarded, as do unverified, oversized or interactive surfaces.

The transition lease owns the total deadline and configured retry/recovery
counters; child processes cannot extend them. Cancellation marks the shared run
before stopping children, and a pipe gate prevents a child from executing until
its process-group identity has been registered. Recovery journals distinguish
unknown attempts and verified results, and exclude unoperated selections.

## Keep the current display combination

`spacewright mode auto [--dry-run]` uses the complete currently confirmed v3 setup,
including Sidecar or wide + tall. It runs aggregate layout and finalization through
the shared controller without applying a physical display profile. Explicit
`mode solo/wide/tall` retains the display-changing behavior described above.
A live Auto run checks the generated runtime against the current source,
machine and display frames before layout, including runs with no pending
window changes. It refreshes a stale cache under the configuration write
guard. A dry run leaves the cache untouched.

Mode-free `spacewright workspace ID` resolves the same setup without saving or
activating machine state first; its dry run includes the actual target-scoped plan.

`spacewright setup status` gives the reason when the setup cannot be used. A
yabai display-query timeout and an unconfirmed setup have distinct messages.
Live shortcuts record setup preflight failures in `spacewright transition-history`
and surface the latest attempt in `spacewright mode-status`. Add
`--dry-run --json` to read the same failure from `reason.code` and
`reason.message` without writing history.
For a live `mode` or `workspace` run, `--json` returns one result on
standard output. Warnings and error messages go to standard error.
The execution summary includes the selected window count, verification
status, fallback and skip counts, inactive workspaces and rejected optional
roles with their reasons. A missing optional app with no window is still
listed in the detailed comparison.

All three CLI entry points accept `--no-reconcile` and preview identifiers
from `--dry-run --json`. Supply `--expected-plan-id=ID` and
`--expected-config-digest=HASH` to pin the target plan and source. Use
`--expected-snapshot-id=ID` on its own to require the same full desktop
snapshot. An expired preview exits with status 75 and lists the changed
identifiers before any desktop mutation.

If a known optional window has lost its Accessibility reference in a managed
Space, SpaceWright tries a bounded Space observation. To allow one guarded
yabai restart if a single window still lacks its reference, use
`spacewright workspace ID --recover-optional-ax` or
`spacewright mode auto --recover-optional-ax`. Use `--dry-run` to inspect the
candidate and possible restart without changing the desktop.

The shortcut, direct `spacewright apply auto`, and Web Configurator's
**Current display setup** preview use the same setup and recovery policy. The
Web execution still requires the reviewed plan digest. Optional windows that
remain unavailable after observation are reported in the result.

Auto checks display, Space and window membership together. Mixed observations
block execution. Before the first change, Auto checks for two matching ready
desktop samples, including the active login session and display layout. It
checks the desktop again before issuing commands. If Mission Control is
detected, the session is locked, or the layout changes during execution, the
run reports the reason. Mission Control detection uses the Dock or
WindowManager compositor surface supported by the current macOS family.
Dry-run shows the sampled status while leaving the desktop untouched.
If Mission Control opens during layout, one reconciliation can resume after the
overview closes and two samples confirm the same display layout. SpaceWright
checks window identity, ownership, and current placement before running the
remaining steps. The execution journal records confirmed placement separately
from focus and lists pending or unconfirmed actions. A failed run with verified
changes reports `layoutOutcome: partial`.

Cleanup retains currently focused, visible and native fullscreen Spaces, as
well as Spaces whose window occupancy cannot be confirmed. After a command
acknowledges a change, SpaceWright polls complete
observations within the existing execution budget. A grid placement that
applies the right size but misses the position can use one absolute move on
the verified target display, followed by another full-frame check.
If yabai reports a zero-sized Accessibility frame while WindowServer reports
a real frame, the position correction resolves a fresh Accessibility reference
for that exact process and window ID.

`spacewright apply auto --dry-run --json` reports planning time in
`timingsMs.preflight`. An apply records completed phases in `timingsMs`,
including preparation, service recovery, layout, verification, and optional
display or reconciliation work. The transition and Web task link to that
execution and show the same phase durations. A verified repeat with zero
actions sets `noop: true` and records only preflight. Phase timings use the
apply process's monotonic clock. Shortcut discovery and queueing can add to
the wall-clock duration seen by the user.

### Native Space moves and partial runs

On Darwin 27.3, a plan that moves windows checks the scripting addition
handshake and reads the WindowServer Space roster. Existing targets must
match the yabai UUID, display and positive managed ID. A Space index can
change during ordering or cleanup. It is never used as a managed ID.
For new Spaces, preview checks capability against the current display.
Execution resolves the created UUID and checks its live ID before dispatch.
Plans without moves do not depend on this backend. A missing or incompatible
backend blocks affected plans and recovery previews without sending a move.

A command acknowledgement alone cannot verify placement. The executor
rereads the target and window identity within its confirmation budget.
An unknown move stops the run. Only an observed optional resize mismatch
on an existing non-adaptive workspace permits unpinned Auto to continue
independent placements. Shared owners, global postprocessing, cleanup
and final focus are deferred in that case. A partial run still returns
a failure status. Recovery restores eligible windows only. It cannot
recreate deleted Spaces or undo display profile changes.

Check `summary.workspaces` in the JSON report for placement state, pending
action counts, warnings and command times. A skipped optional window can
coexist with overall convergence. Inspect `fullyPlaced` and `layoutIssues`
separately. Global actions without a workspace remain unassigned.

### Hardware acceptance

Run `node scripts/check-native-spaces.mjs` on a connected Mac and repeat
with the installed package root as its first argument. This read-only
check compares the actual Swift roster with yabai metadata and checks
the handshake where required. It sends no move commands.


On each actual Mac and display combination, use `spacewright setup status`
and an Auto dry run to confirm the active setup and recovery effects before
arranging the desktop. For a physical shortcut test, capture the matching
entry from `spacewright transition-history` after each press. Check the
first run's linked journal for Space identity, per-window frames, focus, and
reported skips. Check the second for `noop: true` and zero desktop operations.
After sleep/wake or a Sidecar reconnect, repeat the preview to confirm the
current topology and then repeat the same checks. With Tall + Sidecar,
verify the four configured GTD AI roles individually when all four apps
have windows. The layout configuration and overlap policy are specific to
each user's setup.

If a window opens, closes, or changes identity during execution, the object
check stops the transition because its plan may no longer be safe. Earlier
actions may already have completed. Once the desktop has settled, run
`spacewright mode auto --dry-run` to inspect the remaining changes, then run
`spacewright mode auto` again to create and apply a fresh plan. The check also
applies to windows outside the selected workspaces.
