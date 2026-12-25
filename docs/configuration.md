# Configuration

## Configuration versions

Version 3 is the preferred hardware-aware format:

```text
$SPACEWRIGHT_CONFIG_ROOT/config.v3.json
```

It adds shared hardware-family profiles, confirmed display setups, Sidecar
classification, and named workspace configurations. When v3 exists it takes
precedence over v2. See [Hardware profiles and display setups](hardware-profiles.md)
and the authoritative
[`spacewright-v3.schema.json`](../schemas/spacewright-v3.schema.json).

The Web Configurator writes the portable v2 document to:

```text
$SPACEWRIGHT_CONFIG_ROOT/config.v2.json
```

Every successful save also atomically produces:

```text
$SPACEWRIGHT_CONFIG_ROOT/generated/runtime.json
```

The generated document records the SHA-256 of the exact portable source bytes.
Fish can read a current v2 cache without Node.js. The v3 resolver and public
workspace execution commands require Node.js 20 or newer.
`spacewright config-compile` performs the same compilation without opening
the Web Configurator.

Generated metadata includes the runtime format, compiler version, source
configuration version, source digest, and deterministic generation id. A
runtime with an unsupported metadata version is treated as stale.

When that file exists, SpaceWright validates and deterministically compiles it
to the normalized runtime plan consumed by Fish. v2 models logical workspaces,
per-mode layout variants, display lanes, recursive split trees, and structured
shortcuts. See [Web Configurator](configurator.md) and the authoritative
[`spacewright-v2.schema.json`](../schemas/spacewright-v2.schema.json).

v1 remains supported for compatibility. SpaceWright never silently rewrites a
v1 file. `spacewright config-migrate-v1` prints a proposed v2 document without
writing it. Migration retains each variant's exact window list, runner options,
layout actions and cleanup behavior, then flattens trusted nested mode steps
while preserving their order and postprocessor anchors.

Machine-local display UUID bindings are deliberately separate from both
configuration versions:

```text
$SPACEWRIGHT_STATE_ROOT/machine.json
```

The portable config names display roles; this local state maps those roles to
the UUIDs reported by yabai on one Mac.

## Version 1 roots

SpaceWright loads package defaults from `config/defaults.json` and optionally
merges a user file from:

```text
$SPACEWRIGHT_CONFIG_FILE
```

when explicitly set, otherwise:

```text
$SPACEWRIGHT_CONFIG_ROOT/config.json
```

`SPACEWRIGHT_CONFIG_ROOT` follows `XDG_CONFIG_HOME` and falls back to
`~/.config/spacewright`.

Objects merge recursively and user arrays replace package arrays. This lets a
consumer override one app or workspace without copying unrelated defaults.
If `config.v3.json` is present it takes precedence over v2; otherwise
`config.v2.json` takes precedence over this v1 merge path.

## Read-Only Commands

```fish
workspace_config_check
workspace_config_get coding_editor_wide
workspace_config_plan coding_editor_wide
workspace_config_plan coding_wide
```

These commands validate or render configuration only. They do not query or
change live desktop state.

Every shipped workspace and aggregate solo/wide/tall mode has a configuration
entry. This includes coding, research, Office writing/slides, GTD support,
review, mail, meeting, AI, chat, calendar, and coding control. Their configured
dry-run output is regression-tested against the imported legacy definition.

`SPACEWRIGHT_CONFIG_DISABLE=1` switches all entries back to the imported Fish
definitions for rollback without changing public command names.

Before the configured runner performs cleanup or creates a Space, it verifies
that the required primary app window exists. A failed preflight returns
non-zero without changing workspace state.

## Version 1 Boundary

Configuration owns:

- app keys and accepted macOS app names;
- workspace labels and display roles;
- required and optional window roles;
- explainable window selection flags;
- reusable layout actions;
- mode membership and simple cleanup policy.

Mode steps are ordered because shared windows such as ChatGPT are intentionally
owned by the last applicable workspace. A mode step can reference a configured
workspace, one of a small closed set of nested modes, or one of the two trusted
postprocessors used by the imported runtime.

Top-level `work_solo`, `work_wide`, and `work_tall` modes own the complete
cross-family cleanup set. Nested modes suppress their own cleanup while an
aggregate is running, so the outer mode removes empty labels belonging to the
two inactive display modes before and after its ordered steps.

Configuration does not accept shell commands, jq expressions, loops,
conditionals, retries, or service-control actions.

Both portable schemas accept `settings.cleanupEmptySpaces`. Its default
`managed` policy removes only safe empty `sandbox_solo`, `sandbox_wide`, and
`sandbox_tall` Spaces during mode/profile reconciliation. `all` additionally
allows safe empty unlabeled Spaces to be removed, while `none` disables the
global step. Workspace-only runs never perform global cleanup.

Local cleanup is independent of this setting. Even with `none`, a run can
remove the empty Space of an inactive workspace in its scope or an empty
Space for another mode of that workspace. For example, applying Coding in
Solo can remove an unused `coding_wide` Space. The planner retains occupied
Spaces and the last Space on each display. Use `--dry-run --json` to review
the planned `remove_empty_space` actions.

`settings.tallTopPercent` (35–65, default 50) provides one adjustment point
for vertically divided tall layouts. During compilation, regions wholly above
or below the original midpoint are proportionally remapped to the requested
boundary. Full-screen regions and regions crossing the centre remain unchanged,
so changing this value does not disturb floating control windows.

### Cross-setup workspace shortcuts

In v3, `settings.allWorkspaceShortcuts` includes all configured workspace
shortcuts in the generated skhd fragment. This lets one reviewed fragment
work across setups. The workspace command still requires that the target be
available on the current confirmed setup. Setup-specific actions keep their
usual filtering. Regenerate the fragment after changing the shortcut list.
SpaceWright does not edit the user's top-level skhd configuration.

## Version 2 Contract

### Shared windows and multiple instances

Set `settings.respectModeOwnership` to `true` to make a workspace shortcut
respect the active mode's selections. A standalone run still mutates only
the requested workspace. It reserves roles owned by other active workspaces
and excludes individual windows already claimed through a different app
alias. Without this option, a standalone run selects independently.
Native bundle metadata helps distinguish apps with the same display name.
By default the selector keeps its app-name fallback when bundle metadata
is unavailable. For aliases shared by distinct applications, set
`apps.<id>.match.requireBundleId` to `true` and supply `bundleIds`. A missing
identifier then leaves the window in place and produces a warning. A hidden
or sticky window is ineligible for layout.

Use `activation.type` of `anyWindowPresent` for a workspace that can be
activated by any of its configured roles. Each role that may legitimately
be absent should be optional. The runtime still checks required roles.

The optional `settings.expansionShellBundleIds` list lets a verified,
noninteractive background shell be ignored during expansion on an inactive
Space. This requires a matching native bundle ID, verified bounds, no AX
reference, no title or role, and no move or resize capability. Space
cleanup still uses the full occupancy census.

A canvas region for a `cardinality: "many"` role can set `tileMany: true`.
SpaceWright tiles the selected windows inside that region along a fitting
axis. If minimum sizes prevent tiling, it staggers them within the region
and reports possible complete occlusion. Use a plain grid with optional
minimum sizes. Absolute, grouped, fallback and aspect-ratio geometry cannot
be combined with this option.

An allowed overlap can still hide an entire window. The planner reports
`window_layout_covered` for a region with no exclusive area. The JSON
comparison also includes `visibility` for windows with native on-screen
ordering. Its percentages estimate exposed rectangular area among observed
normal windows, clipped to the union of usable screens. The report includes
unrounded area and the exposed portion of the top 28 points as a title-bar
estimate. Hidden Spaces, transparency and nonrectangular content cannot be
assessed this way. Plans warn when less than one percent of a window is
exclusive to it. The execution summary reports `retainedWindows` and
`fullyPlaced` separately from verification of the executable actions. Raising a window alone does not change the
reviewed plan ID.

### Canvas window sizes

In v3, a canvas grid without a `fit` policy inherits the selected app's
`minimumWindowSize` when projected to v2. The selection includes runtime
window overrides and AI routing. Explicit policies take precedence. To
combine shared dimensions with a custom fallback, set `fit.minimumFrom`
to the app key and override individual dimensions as needed.

SpaceWright checks the destination Space's usable frame, padding and gap.
Use a shared `fit.group` and a `fallbackGrid` for each panel that needs
to switch together. A group of two adjoining full-row columns can trade
width to meet both minimums before using the fallback. For a plain grid,
`fit.growWithin` can name a larger bounded grid in which to accommodate the
minimum size. For example, `2:1:0:1:1:1` limits growth to the bottom half.
It cannot be combined with a group, fallback, aspect ratio or absolute
placement. Growth uses the destination Space’s actual padding and gap.
An infeasible required role blocks the plan. An
infeasible optional role stays in place and appears in the warnings.

Single-window grid roles with a fit policy in `generic_layout` can also
use verified size observations. After a partially effective shrink, Auto
checks for a stable window at the requested position, then uses the
existing one-replan budget to try a fitting grid. Observations expire
when the configuration, window identity, Space, display or usable area
changes. A pinned plan never substitutes a different grid during the run.

### Adaptive workspace layouts

Set the workspace layout type to `adaptive` in v2 or v3. Display roles and
setup confirmations still determine the destination. The adaptive planner
uses its current usable rectangle and the destination Space's padding and
gap to calculate placements.

```json
{
  "type": "adaptive",
  "minimums": {
    "primary": { "minWidth": 760, "minHeight": 340 },
    "helper": { "minWidth": 560, "minHeight": 300 }
  },
  "candidates": [
    {
      "id": "side_by_side",
      "direction": "columns",
      "lanes": [
        { "weight": 3, "slots": [{ "weight": 1, "roles": ["primary"] }] },
        { "weight": 2, "slots": [{ "weight": 1, "roles": ["helper"] }] }
      ]
    },
    {
      "id": "stacked",
      "direction": "rows",
      "lanes": [
        { "weight": 1, "slots": [{ "weight": 1, "roles": ["primary"] }] },
        { "weight": 1, "slots": [{ "weight": 1, "roles": ["helper"] }] }
      ]
    },
    {
      "id": "primary_only",
      "direction": "columns",
      "lanes": [{ "weight": 1, "slots": [{ "weight": 1, "roles": ["primary"] }] }]
    }
  ]
}
```

- Candidates are tried in order. Each lane divides along the declared axis.
  Slots within a lane divide along the other axis. Multiple roles in a slot
  intentionally share the same bounds.
- All candidates must include every required role. A candidate may leave
  optional windows where they are. An omitted window already on the target
  Space is checked for newly introduced overlap with planned windows.
- Empty lanes and slots release their space. Weights divide the available
  length subject to minimums. V3 also accepts `minimumFrom` on a role in
  `minimums` to inherit an app's configured minimum size.
- Adaptive layouts use the shared planner and work with the `generic_layout`
  runner. Existing split and canvas layouts retain their semantics.
- CLI dry runs and the Web preview show the candidate, rejected alternatives,
  retained roles and resolved frames. Capture creates a separate canvas draft
  and reports the source adaptive policy when it can identify the active
  workspace. The existing policy stays in the portable configuration.

When an unpinned apply observes a repeatable, partially effective resize, it
can use the existing reconciliation budget to replan once on the same desktop.
Verified observations are local to the configuration, window instance, target
Space, display and usable area. Digest-pinned requests retain the reviewed plan.

The JSON Schema is the structural contract. Runtime validation adds semantic
checks: references must resolve, Space label prefixes must be unique, required
window roles must occur in each layout, a workspace may occur only once in a
mode, and shortcut chords must be unique. Unused variants and unplaced optional
windows are reported as warnings.

Window selectors use one read-only yabai snapshot before any mutation. They
support `movable`, `visible`, `non_empty_title`, `title_include`, and
`title_exclude`, plus AX `role` and `subrole`. Application definitions may add
bundle identifiers as a stronger identity signal; app-name aliases remain the
portable fallback because standard yabai snapshots do not expose bundle IDs.
One window cannot satisfy two roles in the same workspace.

Each window role may declare `ownership: "lastApplicable"` (the default) or
`"independent"` for selector-separated windows from the same app, plus
`cardinality: "one"` (the default) or `"many"` for adaptive layouts. A variant
may declare `activation: { "type": "always" }` or
`activation: { "type": "windowPresent", "role": "primary" }`. Migration emits
the latter for Office document adapters and marks GTD Support's Dia role as
multi-window. The Web Configurator exposes these settings under Window
Matching / Advanced.

`aiProviders` maps a human AI identity such as Hermes or ChatGPT to a registered
application. `aiRouting.assignments` then maps one semantic window role in a
workspace to a default provider. That default is shared by Solo, Wide, and Tall;
an assignment's `overrides` object contains only deliberate per-mode provider
exceptions. `roleOverrides` supports a legacy variant whose equivalent AI slot
uses a different role name. The compiler replaces the concrete app in that role
and derives one contextual ownership rule per active provider.

`aiRouting.fallbackWorkspace` is the deterministic home for a provider that is
not selected by the workspace focused before a mode transition. When
`focusOwner` is true, the source-matched AI workspace receives final focus;
otherwise the first fallback does. This lets different workspaces use different
AI providers in the same mode without moving either provider through every
workspace. Existing mode-level `contextualApps` rules remain supported for
non-AI or compatibility policies and may now contain more than one app.

The stable user command is `spacewright run <workspace-id>
<solo|wide|tall>`. Imported `variant.command` values preserve historical Fish
commands; generated `spacewright_<id>_<mode>` identifiers remain internal.

Interactive shortcuts use `spacewright workspace <workspace-id>
<solo|wide|tall>`. This guarded wrapper adds progress, cancellation, duplicate
coalescing, and a safety deadline while keeping execution scoped to the target
workspace. `spacewright run` remains the lower-level stable entry used inside
that controller and by non-interactive integrations.

Under v3, `spacewright workspace <workspace-id>` is the normal form. It detects
the current topology, activates the confirmed setup, and derives the compatible
mode plus named workspace configuration automatically. The explicit mode form
remains available for v2 compatibility.

Runner names are also a closed enum. Generic primary/helper workspaces use the
shared configured runner. Office and recovery-heavy GTD workspaces use trusted
Fish adapters that consume configured labels, display roles, apps, layouts,
and cleanup relationships while retaining their bounded recovery algorithms.

The authoritative v2 schema is
[`schemas/spacewright-v2.schema.json`](../schemas/spacewright-v2.schema.json). A
minimal override is available at [`examples/config.json`](../examples/config.json).

## Example Workspace

```json
{
  "version": 1,
  "workspaces": {
    "coding_editor_wide": {
      "runner": "primary_helper",
      "label": "coding_editor_wide",
      "display_role": "wide",
      "space_layout": "float",
      "windows": [
        {
          "role": "primary",
          "app_key": "code",
          "required": true,
          "selector": { "movable": true, "visible": true }
        }
      ],
      "layout_ref": "single_full"
    }
  }
}
```

User overrides are merged with package defaults, so replacing a whole existing
workspace requires supplying every field required by that workspace object.

## Validation

`workspace_config_check` validates the effective configuration and cross-checks
app keys, layout references, workspace references, and the supported v1
enumerations. Invalid configuration returns non-zero before any configured
runtime path may mutate state.

## Runtime And Observation

```fish
workspace_run_configured coding_editor_wide --dry-run
workspace_run_configured_mode work_wide --dry-run
workspace_plan --json coding_editor_wide
workspace_verify --json coding_editor_wide
workspace_verify --all --json
spacewright config-compile
spacewright config-v3-check
spacewright setup detect
spacewright setup status
spacewright config-status
spacewright config-diff
spacewright config-explain coding wide
spacewright inspect
spacewright plan coding wide
spacewright verify coding wide
spacewright capture captured_coding wide
```

`config-status` reports source and runtime freshness as JSON. For v2 and v3,
`current` is true only when the check succeeds. With Node.js the check compares
the stored runtime body and metadata against a fresh compilation. The `status`
field distinguishes `generated_missing`, `generated_invalid`, `generated_outdated`,
`source_changed`, `compiler_changed`, and `display_context_changed`. An unfinished
write returns `incomplete`. Other errors report `source_invalid`, `source_unavailable`,
or `display_context_unresolved`. Without Node.js the v2 fallback checks the stored
generation, source and body digests locally. A v3 runtime requires Node.js to
verify the current [display context](hardware-profiles.md).

`config-diff`
compiles a temporary candidate and compares it with the saved runtime without
changing either file. `config-explain` resolves a logical workspace and mode
to its normalized read-only execution plan. `inspect`, live `plan`, `verify`, and
`capture` are read-only state-engine commands; see
[State discovery and reconciliation](state-reconciliation.md).

Observation contracts are generated from the same effective configuration.
`--all` selects fixed workspaces plus the solo/wide/tall variants appropriate
for the detected display mode, avoiding false drift from inactive variants.
