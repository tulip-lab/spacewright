# Changelog

## 0.2.0-alpha.12-dev.20261225.auto-fit.6 — 2026-12-25

- Match WindowServer managed Space IDs with live yabai IDs before dispatch.
  Previews now check native move capability, including moves to new Spaces.
- Verify recovery moves with bounded observation and guard cleanup against
  placement drift. Isolate optional resize failures from independent work.
- Report pending actions by explicit workspace ownership and include
  per-workspace status and execution time in transition results.

## 0.2.0-alpha.12-dev.20261225.auto-fit.5 — 2026-12-25

- Recompile declared size overrides after a display change while checking
  physical bindings, window selections, ownership and execution scope.
- Add bounded canvas resizing, grouped column balancing, multi-window tiling,
  and exposed-area diagnostics. Report retained windows and partial layouts.
- Support strict application identities, shared ownership across shortcuts,
  and generated bindings for workspaces used on other confirmed setups.
- Preserve native Space moves, app recovery and configured document splits.
  Detect laptop panels and reject transient geometry during Space swipes.
- Preserve executable bits on installation and verify legacy display context
  during paired upgrades and rollback.

## 0.2.0-alpha.12-dev.20261015.4 — 2026-10-15

- Keep stale, unselectable optional app surfaces as non-blocking missing-window
  warnings instead of running adapter recovery that can abort a whole mode.
- Tolerate transient partial discovery samples during bounded required-app
  preparation while still failing closed if no complete sample arrives.
- Require resize capability before selecting a window for grid geometry, and
  keep non-resizable optional surfaces out of fixed Sandbox layout plans.
- Fall back to bounded indexed display/Space queries when yabai returns a
  truncated collection, avoiding a false `none` topology without weakening the
  complete-discovery mutation gate.
- Recover a unique unlabeled Space from an otherwise unlayoutable real app
  window while excluding invisible headless root surfaces from that evidence.
- Recover labels erased by a yabai restart from the newest completed journal
  whose Space UUID still exists, instead of creating duplicate workspaces.

## 0.2.0-alpha.12-dev.20261014.6 — 2026-10-14

- Pass the confirmed machine primary-display UUID to consumer display profiles,
  overriding an inherited legacy Fish UUID for that invocation.

## 0.2.0-alpha.12-dev.20261014.5 — 2026-10-14

- Verify actual WindowServer bounds by unique window ID and owner PID instead of
  stale yabai AX frame caches after display changes. Missing or mismatched native
  geometry blocks layout instead of silently accepting cached coordinates.

## 0.2.0-alpha.12-dev.20261014.4 — 2026-10-14

- Match yabai's edge clamping when verifying overflowing adapter grids, including
  the GTD chat DingTalk layout, so valid tall plans are not incorrectly blocked.

## 0.2.0-alpha.12-dev.20261014.3 — 2026-10-14

- Plan mode Sandbox objects, Space cleanup and ordering by immutable window and
  Space identity; constrain workspace shortcuts to their local opposite variants.
- Honor `settings.tallTopPercent` throughout planning and execution. Compare grid
  geometry within two pixels using the usable display frame, padding and gaps,
  so a 50/50 layout cannot satisfy a configured 49/51 split.
- Add explicit adapter preparation and rediscovery, shared execution budgets,
  durable operation acknowledgments, bounded cancellation and verified recovery.
- Serialize configuration saves and automation shutdown. Protect all regression,
  installation and smoke subprocesses with isolated state and a desktop-command
  sandbox, including commands invoked by absolute path.
- Install the read-only screen geometry helper and test controllers with the
  package. Persistently non-movable app-owned Space/AX fallback remains a
  documented migration boundary; it fails closed in immutable execution.

All notable changes follow semantic versioning. This project is pre-release;
configuration and installation contracts may still change before 1.0.

## Unreleased

- Observe Spaces containing windows without yabai AX references before planning
  their layouts, preserve native occupants during cleanup, and fail explicitly
  when AX information cannot be recovered instead of reporting false success.
- Allow unselected, non-resizable AX helper dialogs to be recreated during a
  mode transition while preserving identity checks for layout windows and full
  occupancy checks before Space destruction.
- Validate every indexed display/Space sample against an independently queried
  endpoint; transport errors, corrupt samples and topology changes fail closed.
- Support AX observation followed by one bounded app-recovery phase, retain
  timeout/cancellation outcomes, and recover from verified pre-layout snapshots.
- Keep planned Space-label preferences during execution, persist blocked-plan
  evidence and no-op snapshots, and enforce v2/v3 schema upper bounds.
- Record transition deadline expiry as a timeout even when it occurs before
  the controller's timer callback; include preparation time in the same deadline.
- Add one configurable tall-layout top percentage, propagate it through GTD
  Support and Office adaptive layouts, and reapply final Zoom bounds after
  meeting-window fallback, making splits such as 49/51 easy to tune.
- Harden release packaging, installation ownership, local Configurator
  authentication, cancellation journals, display-binding readiness, dependency
  diagnostics, and empty-Space cleanup policy after a full repository audit.
- Persist the latest 100 guarded workspace and mode transitions with duration,
  outcome, warnings, skipped-app signals, failure details, and bounded log
  tails; expose them in the CLI, Configurator History, and Diagnostics views.
- Route legacy top-level `work_*` and individual workspace Fish commands
  through the guarded SpaceWright controller while retaining their names and
  internal fallback bodies for aggregate and legacy execution.
- Add guarded, cancellable progress banners for individual workspace shortcuts
  and keep their execution target-scoped so unrelated windows are not collected
  into the mode Sandbox, including on fresh installs using packaged fallback
  configuration.
- Align Meeting smoke coverage with single-app full-screen behavior, retain the
  Zoom-and-Teams split-layout contract, and print installed smoke logs on CI
  failures.
- Make the native transition banner readable over light and busy desktops with
  a fixed dark high-contrast surface, brighter text, and a solid Stop control.
- Add semantic AI providers and workspace routing with defaults shared across
  Solo, Wide, and Tall, explicit per-mode overrides, provider-aware contextual
  ownership, and a deterministic GTD AI fallback.
- Add a dedicated AI Routing configurator view for provider registration,
  workspace assignments, effective mode previews, fallback, and final-focus
  policy.
- Add guarded full-mode transitions with duplicate-request coalescing,
  latest-request replacement, process-group cancellation, a bounded safety
  deadline, persisted status, and a native macOS progress/countdown banner.
- Generate skhd mode shortcuts through `spacewright mode` and document an
  explicit emergency-stop binding while preserving legacy Fish commands.
- Add a versioned live state engine for display, Space, window, geometry, and
  desired-state comparison with `inspect`, `plan`, `verify`, and capture.
- Add locked, journaled apply/verification, one bounded reconciliation retry,
  scoped best-effort recovery, and dry-run paths for every new mutation entry.
- Add a live Current state configurator view, capture-to-draft, editable
  profile orchestration, stable topology automation, wake events, stronger
  diagnostics, and richer bundle/AX window selectors.
- Serialize and cancel Web executions safely, rotate activity logs, and add
  state-engine and real-browser regression coverage.
- Package the Configurator's production Node dependency in installed releases
  and verify that the installed server starts; make `spacewright version`
  return a successful status.
- Reconcile aggregate modes using last-applicable shared-window ownership,
  inactive Office document workspaces, adaptive multi-window warnings, and
  explicit per-display Space ordering.
- Recover uniquely identifiable unlabeled Spaces after a yabai restart instead
  of planning duplicate Space creation.
- Keep finalization independent of optional Word, PowerPoint, and Input Source
  Pro registry entries so minimal v2 configurations do not fail after an
  otherwise successful workspace layout.

## 0.2.0-alpha.11 — 2026-09-18

- Harden the portable v2 contract with unknown-field, unique-label, required
  layout role, duplicate placement, mode usage, and shortcut validation.
- Make the checked-in JSON Schema the structural validation authority and add
  cross-app alias and compiled Space-label conflict diagnostics.
- Compile v2 configuration to a digest-bound runtime so normal workspace
  commands can run without Node.js and never consume a stale plan.
- Add versioned generation metadata plus config status, diff, and explanation
  commands.
- Apply every generic window selector to one fail-closed snapshot and prevent
  one window from satisfying multiple workspace roles; verify final Space
  ownership after mutation.
- Add guarded configuration import, export, backup restoration, read-only app
  discovery, rolling backups, safe object rename/delete, complete selector
  editing, keyboard ordering, unsaved-change protection, and accessibility and
  responsive Configurator checks.

## 0.2.0-alpha.10 — 2026-09-18

- Install the pinned Node and Chromium dependencies in CI before running the
  Playwright configuration round-trip test.

## 0.2.0-alpha.9 — 2026-09-18

- Add a local, token-protected Web Configurator for portable apps, display
  roles, workspace layouts, modes, and structured shortcuts.
- Add v2 configuration validation, v1 migration, deterministic runtime and
  skhd compilation, atomic saves, backups, and machine-local display bindings.
- Add a real-browser configuration round-trip test covering authoritative file
  reads, GUI validation and save, external edits, reload, service restart, and
  restoration without mocking the configuration backend.
- Verify that installed releases contain the complete Web Configurator runtime,
  including its service, compiler, HTML, JavaScript, and CSS assets.

## 0.2.0-alpha.8 — 2026-09-17

- Anchor fixed SmartGit, FlClash/Thaw, and Portfolio Performance bounds to the
  workspace-primary display origin, so an external display at the global left
  origin cannot pull control windows off the built-in display.
- Reconcile `coding_control` before `gtd_chat`, allowing any SmartGit-owned
  Space migration and index changes to settle before restoring the chat label.

## 0.2.0-alpha.7 — 2026-09-17

- Preserve an unmovable Hermes window by moving its owning Space to the target
  display and collecting the remaining GTD AI apps there, avoiding a disruptive
  yabai restart during workspace entry.

## 0.2.0-alpha.6 — 2026-09-17

- Fall back to moving SmartGit's owning Space when macOS accepts but does not
  apply a cross-display window move, keeping `coding_control` on the workspace
  primary display.

## 0.2.0-alpha.5 — 2026-09-17

- Treat Spaces containing only sticky windows as empty during inactive-mode
  label cleanup, while retaining fail-closed live window checks.

## 0.2.0-alpha.4 — 2026-09-17

- Ignore minimized control/chat windows when verifying fixed-space separation,
  matching the runtime's active-window selection rules.

## 0.2.0-alpha.3 — 2026-09-17

- Remove empty labels from inactive solo, wide, and tall workspace families at
  the top-level aggregate boundary.

## 0.2.0-alpha.2 — 2026-09-17

- Bootstrap isolated `work_smoke` child shells from the installed package, so
  `work_doctor` validates an installation without reporting missing commands.
- Exercise the full smoke suite from an installer-produced package in release
  checks.

## 0.2.0-alpha.1 — 2026-09-17

- Configure the complete coding, research, Office, and GTD workspace matrix.
- Add ordered configured modes for every supported solo, wide, and tall flow.
- Preserve recovery-heavy behavior through closed trusted Fish adapters.
- Add exhaustive configured/legacy dry-run parity checks and test isolation.
- Generate read-only observation and verification contracts from configuration.
- Create new Spaces directly on their resolved target display and safely roll
  back an empty, unlabeled Space when placement cannot settle.

## 0.1.0-alpha.1 — 2026-09-17

- Preserve and import the original Mackup workspace history.
- Make the Fish runtime relocatable with separate package, config, and state roots.
- Add v1 JSON configuration, validation, inspection, and read-only plans.
- Run `coding_editor_wide` from configuration with a legacy bypass.
- Add private-release installation, CLI, CI, and optional integration examples.
