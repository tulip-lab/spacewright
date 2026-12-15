# Hardware profiles and display setups

SpaceWright v3 separates portable intent into three layers:

```text
hardware profile -> connected-display setup -> workspace configuration
```

A hardware profile represents a Mac family, not one physical computer. Two
MacBooks therefore share the same `macbook` profile. Physical display UUIDs,
Sidecar classification, and topology confirmations remain in the local
`machine.json` and are never part of the portable file.

## First-time setup

Create or migrate a v3 document, then detect the current Mac without changing
the desktop:

```fish
spacewright config-migrate-v2 ~/.config/spacewright/config.v2.json > ~/.config/spacewright/config.v3.json
spacewright setup detect
spacewright setup status
```

The Web Configurator's **Hardware & Setups** page provides the same workflow.
It detects the model family and connected displays, lets the user mark an
external display as Sidecar when macOS/yabai does not expose that distinction,
and proposes every matching setup.

Confirm the selected profile and setup once:

```fish
spacewright setup confirm mac_mini single_tall
```

Confirmation writes only machine-local state. SpaceWright records the selected
setup and its display-role bindings for the detected topology, then compiles a
digest-bound runtime. Confirm each combination once. For example, single tall,
single wide, wide + tall, and tall + Sidecar can each retain a different binding
for the same workspace role. The shortcuts select the saved combination when you
return to it, even if yabai has reordered the display indices.

For a confirmed combination, SpaceWright can automatically use a replacement
external screen when the setup specifies its role, kind, and wide or tall
orientation, and the connected screens allow exactly one assignment. Valid
saved bindings are kept. The replacement is resolved for the current command
without overwriting saved bindings, and its UUID is pinned in the execution plan.

New topologies and ambiguous assignments require confirmation in Hardware &
Setups. Roles without an explicit external wide/tall match still require a
connected saved binding. Classify Sidecar once per display UUID. Explicit
`mode solo/wide/tall` uses the saved physical bindings for display profiles.

Use `spacewright setup confirm mac_mini single_tall --dry-run` or
`spacewright setup activate --dry-run` to validate and preview the selected
setup without writing machine state, generated runtime, backups or a write
guard. The JSON preview includes `dryRun: true`, `mutates: false`, the setup,
hardware profile and display bindings. Unknown options are rejected. Test and
diagnostic overrides use `--snapshot=path`, `--model=id`, `--config=path`,
`--runtime=path`, `--config-root=path` and `--state-root=path`.

After confirmation, normal commands resolve the setup automatically:

```fish
spacewright plan coding
spacewright workspace coding --dry-run
spacewright workspace coding
```

No configuration or mode argument is needed for routine v3 workspace use.

## Portable model

`config.v3.json` contains:

- `hardwareProfiles`: shared `macbook`, `mac_mini`, or `other` family profiles;
- `setups`: named display combinations under each profile;
- `match.displays`: required display kind and optional orientation/role;
- `lanes`: workspace ordering by portable display role;
- `workspaceConfigurations`: the named configuration selected for every
  workspace placed by that setup;
- `workspaces.*.configurations`: reusable layouts and bounded runtime options.

The built-in starter includes these Mac mini setups:

- `single_wide`
- `single_tall`
- `wide_tall`
- `wide_sidecar`
- `tall_sidecar`

The MacBook starter includes built-in-only, built-in + wide/tall, built-in +
Sidecar, and built-in + wide/tall + Sidecar setups.

Additional setups, including two wide or two tall displays, can be created by
duplicating a nearby setup in the Configurator and changing its display match,
lanes, and workspace assignments.

Sidecar is explicit because it is a semantic kind, not merely an orientation.
A Sidecar setup can therefore select a different workspace configuration from
an otherwise similar external-display setup. A confirmed Sidecar can keep its role when
its orientation changes and the other display roles are unchanged. Plans still
pin the current topology and usable frame for the duration of execution.
Reuse a single Sidecar workspace configuration across Wide + Sidecar and Tall +
Sidecar. The display lane determines placement, while workspace grids and fit
rules choose geometry on the display at run time.

## Workspace configurations

A workspace has stable windows and identity plus any number of named
configurations. For example, `coding` might define `laptop`, `wide`, and
`tall`. Each hardware setup explicitly chooses one:

```json
{
  "workspaceConfigurations": {
    "coding": "tall"
  }
}
```

Use `workspaceSizeOverrides` on a setup when one workspace needs a different
layout at a smaller macOS scaled resolution. Rules use the logical width and
height of the display bound to that workspace's lane. For example:

```json
{
  "workspaceSizeOverrides": {
    "coding": [
      { "maxWidth": 1300, "maxHeight": 1800, "configuration": "compact" }
    ]
  }
}
```

A rule must provide at least one maximum, and every maximum in that rule must
match. The first matching rule wins. The assigned configuration remains the
fallback and supplies the Space label and command identity in both cases.
Grid and adaptive layouts still use the actual usable frame after selection.
Changing a display's scaling within the same confirmed setup requires no new
confirmation and does not change the display mode. Explicit display-profile
transitions use the setup's base assignments.

Configurations can use the same split-tree and exact 12×12 canvas layouts as
v2 variants. The v3 compiler projects the active setup into the existing
deterministic v2 execution engine, preserving the validated plan, preflight,
apply, and verification behavior.

## Resolution and safety

At command time SpaceWright:

1. reads the Mac model family;
2. queries displays through yabai;
3. applies local Sidecar and ignored-display classifications;
4. computes a topology key from display kinds and orientations;
5. selects the confirmed setup and resolves its display-role bindings;
6. resolves each workspace's named configuration;
7. validates and compiles the projected runtime.

The command stops before mutation if the profile is unmatched, multiple setups
remain possible, the topology has not been confirmed, a display query fails,
or any workspace/configuration reference is invalid.

The authoritative structural contract is
[`spacewright-v3.schema.json`](../schemas/spacewright-v3.schema.json), with a
portable starting point in [`config-v3.json`](../examples/config-v3.json).

## One shortcut set for every confirmed setup

Use `spacewright mode auto` to arrange all workspaces for the currently connected,
confirmed setup. Use `spacewright workspace coding_editor` for a single workspace.
Both resolve the complete topology, including explicitly classified Sidecar displays,
and reject unconfirmed setups. They preserve display orientation and resolution;
automatic whole-setup execution skips physical display profiles. The chosen setup
identity is pinned into execution, so a topology change requires a new request.

`spacewright setup show` displays a native summary of the detected setup, connected
roles, dimensions and readiness. `spacewright setup show --dry-run` prints the same
summary without opening a window. `spacewright configure --view=hardware` opens
Hardware & Setups directly. These diagnostic entry points never arrange windows.

Recommended bindings are Option + Shift + 0 for automatic whole-setup arrangement,
Option + Shift + 1–9 for mode-free workspace commands, Option + Shift + D for the
summary, Control + Option + Shift + D for setup configuration, and Control + Option
+ Escape for cancellation. Explicit `mode solo/wide/tall` remains a deliberate
display-changing operation outside the daily automatic shortcuts.

In v3, a setup's lanes are the authority for workspace display placement.
Legacy `runtime.displayRole` values retained inside migrated configurations are
ignored when projecting a setup into the execution engine. Planning, direct
ordering and ordering verification therefore agree even when one physical
screen replaces a former primary/task display pair.

## Exclude a virtual display

Display participation is an explicit machine-local choice; SpaceWright does not
infer it from a display's name or resolution. On Hardware & Setups, select
**Ignore for workspaces** for the virtual display, select the intended physical
setup, and confirm. The display remains visible in the inventory as ignored.

For an already confirmed physical setup, the CLI can apply the same policy:

```fish
spacewright setup ignore-display DISPLAY_UUID --dry-run
spacewright setup ignore-display DISPLAY_UUID
spacewright setup status
spacewright mode auto --dry-run
```

This stores `displayKinds.DISPLAY_UUID: "ignored"` in `machine.json` and recompiles
the runtime. It does not disable or disconnect the display or arrange windows.
The remaining physical setup must already be confirmed; excluding the last
managed display is rejected. The policy follows the UUID across reconnection.
`setup include-display DISPLAY_UUID` removes the exclusion when the resulting
setup is already confirmed; otherwise use Hardware & Setups to include it and
confirm the new combination together.

Ignored displays, Spaces and windows remain in full diagnostic discovery and
occupancy data. Their windows remain eligible sources: configured apps return to
their workspaces, and other movable, resizable, non-minimized windows enter
Sandbox on a managed display during mode arrangement. Preparation may observe
or activate source windows. Their Spaces remain excluded from cleanup. A managed label
found on an ignored display blocks execution instead of moving that Space.
Unselected window churn confined to an ignored display does not invalidate a
pinned plan. Newly discovered eligible windows are collected on the next mode run.
Physical display profiles are refused while an ignored display is connected,
because consumer profile scripts may reconfigure every display. Use `mode auto`
and mode-free workspace commands to preserve the ignored display.

`spacewright setup status` reports `activeSetup` from the last setup saved to
machine state, `executionSetup` resolved from currently connected displays,
and `generatedSetup` from the last compiled runtime. Auto and workspace
shortcuts resolve the current confirmed topology. `spacewright config-status`
checks the generated runtime against live display geometry and bindings.
Its `live` and `generated` objects show the selected setup and each workspace's
configuration. `display_context_changed` identifies a display change with
the same source configuration. `source_invalid` identifies a source error,
and `display_context_unresolved` indicates that the current setup could not
be resolved. Existing Auto and workspace shortcuts resolve from the live
configuration even while the generated runtime is stale.

An app's `minimumWindowSize` can define common `minWidth` and `minHeight` in
points. In a canvas, a region's `fit.minimumFrom` names the app whose defaults
to use. The region can still override either dimension, declare a fallback
grid, or group fallbacks. To keep an enabled optional window's native geometry,
list its role in the workspace configuration's `nativeWindowRoles`. A role
omitted from an explicit `runtime.windows` list is disabled for that
configuration. `spacewright config-v3-check --json` reports unplaced enabled
roles once per workspace configuration, with the setups that use it.
