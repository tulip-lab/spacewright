# Installation and upgrades

## Requirements

- macOS
- Fish 3.6 or newer
- `jq`
- `yabai` for live workspace commands
- Node.js 20 or newer for installation, configuration, compilation and workspace execution
- Perl for runtime command timeouts and exclusive repair of incomplete saves

`skhd` and `displayplacer` remain optional integrations.

New Homebrew users should follow [Getting started](getting-started.md) for the
required yabai permission, personal app registration, display binding,
workspace layout, dry-run, and first live-run steps.

## Install from a trusted checkout

For this private prerelease, clone or update the repository through your
authenticated GitHub access, check out the desired immutable tag, and run:

```fish
fish scripts/install.fish
```

The installer copies the tagged build to:

```text
~/.local/share/spacewright/releases/<version>
```

It creates managed links for Fish startup and `~/.local/bin/spacewright`, then
replaces the `current` symlink. Existing non-managed files or
links are never overwritten. An existing non-empty installation prefix must
already carry SpaceWright's marker; the installer refuses to adopt or later
delete an unrelated directory.

The installer does not create, replace, or remove
`~/.config/spacewright/config.json` or `config.v2.json`. Re-running it for the same version is
idempotent for matching source content. The installer records the copied input
digest in `SOURCE_DIGEST` and the commit of a clean Git checkout in
`SOURCE_COMMIT`. When reusing an older allocated version without a recorded
digest, it compares the installed inputs. Select a new version for changed
source content. Use the regular installer for upgrades that use the same
configuration format. Use `--stage-only` to install a release without
activating it. Older release directories remain available for rollback.

New releases include `INSTALL_MANIFEST.json` (version 1). The installer verifies
the copied source, installed production dependencies and local Swift helpers
before reuse and activation. Paired operations check the installed contents
before running release code and again after preflight. Older releases with
`SOURCE_DIGEST` alone are checked against their original input set, including
YAML when it was bundled. That older format cannot verify locally compiled
helpers or npm-installed dependencies. These checks detect changes to a
trusted local installation. They do not authenticate its publisher.

## Upgrade with a configuration migration

Stage the target release, then preview the proposed configuration using that
release. Supply the candidate v2 or v3 JSON file, such as the output of a
configuration migration. A v2 source also requires `--v2-mode=solo`,
`--v2-mode=wide`, or `--v2-mode=tall` for its read-only plan.

```fish
set target 0.2.0-alpha.12
set candidate ~/spacewright-candidate.json
fish scripts/install.fish --version "$target" --stage-only
fish scripts/install.fish --version "$target" --upgrade-config "$candidate" --dry-run
fish scripts/install.fish --version "$target" --upgrade-config "$candidate"
```

The preview checks the installed recovery baseline and runs the target
release's validator, compiler, `config-check`, `config-status`, and Auto
dry-run in temporary directories. It reports the target version, source
commit when available, configuration and runtime digests, and plan ID.
The runtime generation must match both the Auto plan's display census and
a fresh display query. Existing machine bindings and display confirmations
are preserved. If discovery, confirmation, or planning cannot be verified,
the command reports validation pending and leaves the active combination in
place. Recheck the current desktop and rerun the preview.

The installer saves a private recovery snapshot of both portable source paths
and the generated runtime in `<prefix>/upgrade-backups/<id>.json`. Keep the
reported backup ID and the installed release it references. Before publishing,
the installer acquires the standard execution and configuration locks. The
configuration guard is published with its ownership already recorded. During
publication, the installer uses macOS file flags to prevent older releases
from removing the guard or reclaiming the execution lock after a crash. The
configuration and state filesystems must support those flags. The installer
writes source, runtime, and `current` in separate steps
and checks them before releasing the guard. Close any Configurator session
started under the previous version and reload open Fish sessions after switching.

The examples use the standard checkout installer paths. For an isolated or
custom installation, supply the same `--prefix`, `--fish-config-root`,
`--bin-root`, `SPACEWRIGHT_CONFIG_ROOT` and `SPACEWRIGHT_STATE_ROOT` on
each invocation. Paired operations require managed activation links and
releases with a recorded `SOURCE_DIGEST`, along with regular portable and
generated files. Personal v1 configuration and machine state are left in
place.

## Verify

```fish
spacewright version
spacewright config-check
spacewright config-compile
spacewright config-status
spacewright config-plan coding_editor_wide
spacewright doctor
spacewright configure
```

`config-compile` writes the generated runtime. Use
`spacewright config-compile --dry-run` for a compile-only preview. A live
workspace command remains a separate, explicit action.

`spacewright doctor` distinguishes a current v2/v3 runtime from a missing or
stale compiled runtime. Fish, jq, yabai, and Perl are required checks. Node.js
20+ is required for configuration and compilation; skhd and displayplacer are
reported as optional integrations. Doctor never recompiles or changes
configuration.

## Roll back

For a paired upgrade, select the reported backup ID and preview the rollback.

```fish
fish scripts/install.fish --rollback "$backup_id" --dry-run
fish scripts/install.fish --rollback "$backup_id"
spacewright version
spacewright config-check
spacewright config-status
spacewright mode auto --dry-run --json
```

Rollback checks the saved package identity and the exact source bytes. It
validates and recompiles that source with the older release against the
current confirmed setup, then previews the matching plan. It saves the
pre-rollback combination as a new backup. Repeating the rollback against an
already verified combination leaves the backup history unchanged.

If a process stops while acquiring the guard, `--recover` can release it
without rewriting the configuration. If a process stops during publication,
normal execution refuses the incomplete configuration while the guard is
present. If the process stops after verification and guard release, the new
combination is complete and the recovery record may still be present. Use the
same checkout and paths for recovery.

```fish
fish scripts/install.fish --recover --dry-run
fish scripts/install.fish --recover
```

Keep the pending transition and its backup until recovery succeeds. Use
`--recover` for a package transition, including when an older release reports
`EPERM` trying to repair the protected guard. The separate
`config-compile --repair-incomplete-save` command repairs an interrupted
configuration-only save. Repair keeps the original guard in place until
the rebuilt runtime passes read-back verification. If repair fails or stops,
resolve the reported error and retry the same repair command.

For compatible releases that need no configuration change, `current` can
point to an earlier installed release after that release validates the active
configuration. Versions preceding adaptive layouts reject those definitions.
For an upgrade predating paired backups, use an available pre-migration
portable configuration as the candidate in `--upgrade-config` and select
the earlier release with `--version` when it accepts that source. If the
active combination itself cannot pass preflight, repair it first from the
original configuration backup and verify it with its matching package.

`SPACEWRIGHT_CONFIG_DISABLE=1` selects the built-in definition for the
configured pilot. Mackup's consumer adapter supports
`SPACEWRIGHT_USE_LEGACY=1` to load its retained legacy runtime.

The installed Fish bootstrap honors `SPACEWRIGHT_USE_LEGACY=1` by returning
without loading SpaceWright, allowing the consumer adapter to take over.

## Uninstall

```fish
fish scripts/uninstall.fish
```

The uninstaller removes only links and package files carrying SpaceWright's
install marker. User configuration and state are preserved. Use
`--keep-packages` to remove activation links while retaining downloaded
releases and paired upgrade backups. Copy any upgrade backups you intend to
keep before removing the package prefix. Finish a pending upgrade or rollback
before uninstalling.

Both scripts accept `--dry-run`; `--prefix`, `--fish-config-root`, and
`--bin-root` make isolated or managed installations possible.

## Install with Homebrew

The supported public distribution is the `tulip-lab/homebrew-tap` formula:

```sh
brew install tulip-lab/tap/spacewright
```

The release archive contains portable Fish and JavaScript source, its locked
YAML production dependency, and Swift source for the small progress banner.
The same archive supports Apple Silicon and Intel Macs; Homebrew selects
compatible bottles for Fish, jq, and Node.js and compiles the banner on the
target Mac. SpaceWright does not need separate architecture-specific archives.

`yabai` is not in Homebrew Core and is deliberately not an automatic formula
dependency. Install and configure it from its official tap before running live
workspace commands. Read-only configuration commands remain useful without it.

Upgrade and uninstall through Homebrew in the usual way:

```sh
brew update
brew upgrade spacewright
brew uninstall spacewright
```

Homebrew keeps user configuration and machine state outside its Cellar, so an
upgrade or uninstall does not delete either one.

Continue with [Getting started](getting-started.md) to create and validate the
user's personal configuration before running a live workspace command.
