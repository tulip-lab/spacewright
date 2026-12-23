# Auto recovery implementation checklist

1. [x] Give the existing Auto shortcut a bounded read-only retry when yabai
   times out. Cover setup discovery, layout and final verification. Revalidate
   the pinned configuration, display, Space and window identities. Reconcile
   only remaining actions from a fresh snapshot. Test a timeout after one
   workspace has already completed and check that its resize runs once.
   Include grid and final census timeouts and a mutation timeout after a
   resize took effect.
2. [x] Before an explicitly enabled restart, independently verify the live
   display and Space roster against the checkpoint. Stop when the roster is
   unavailable or differs. Independently require a fresh bounded yabai
   Space query to confirm labels and float layout. Persist restart intent
   before issuing the command.
   Clear pending intent when the launcher proves the command never started and
   retain it when the outcome is unknown. Test cancellation after durable
   intent and before command release, and a failure after release. Use fresh
   verified observations after Space metadata changes where available.
3. [x] Run the public shortcut and explicit opt-in through isolated fixtures.
   Check dry-run behavior, one-restart limits and source/runtime compatibility.
   Keep the current keyboard binding pointed at the normal Auto command.
   Installation and live desktop mutation follow the repository delivery rules.


## Verification commands

```sh
node scripts/isolated-check.mjs node --test \
  configurator/test/auto-unresponsive-yabai.test.mjs \
  configurator/test/automatic-shortcuts.test.mjs \
  configurator/test/yabai-recovery.test.mjs \
  configurator/test/mode-transition.test.mjs
fish -n bin/spacewright
git diff --check
spacewright config-compile --dry-run
spacewright config-status
spacewright mode auto --dry-run --json
spacewright repair-yabai --save-checkpoint --dry-run
```

## Local activation

The keyboard shortcut still runs `spacewright mode auto`, which now includes
the read-only retry. The explicit flag enables one guarded service restart
when both native Space identities and fresh yabai labels and layouts match
the checkpoint. If yabai cannot answer the final Space query, Auto stops
and leaves the manual recovery procedure available.

```sh
spacewright mode auto --recover-unresponsive-yabai
```

After installation, confirm that `spacewright config-status` reports a
current runtime and that the Auto dry run produces an executable plan.
Refresh the label checkpoint while yabai responds. For rollback, follow
[Installation and upgrades](installation.md#roll-back).
