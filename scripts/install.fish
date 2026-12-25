#!/usr/bin/env fish

argparse 'prefix=' 'fish-config-root=' 'bin-root=' 'source-root=' 'version=' 'upgrade-config=' 'rollback=' 'v2-mode=' recover stage-only dry-run -- $argv
or exit 2
test (count $argv) -eq 0; or exit 2

set -l script_file (path resolve (status filename))
set -l package_root (path dirname (path dirname $script_file))
set -l source_root $package_root
set -q _flag_source_root; and set source_root (path resolve $_flag_source_root)

set -l package_version (string trim < "$source_root/VERSION")
set -q _flag_version; and set package_version $_flag_version
if not string match -qr '^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$' -- "$package_version"
    echo "spacewright install: invalid version: $package_version" >&2
    exit 2
end

set -l source_commit
if command -q git
    set -l checkout_root (command git -C "$source_root" rev-parse --show-toplevel 2>/dev/null)
    if test "$checkout_root" = "$source_root"; and command git -C "$source_root" diff --quiet HEAD --
        set source_commit (command git -C "$source_root" rev-parse HEAD)
    end
end

set -l prefix "$HOME/.local/share/spacewright"
set -q _flag_prefix; and set prefix (string trim --right --chars=/ $_flag_prefix)

set -l fish_config_root "$HOME/.config/fish"
if set -q XDG_CONFIG_HOME; and test -n "$XDG_CONFIG_HOME"
    set fish_config_root "$XDG_CONFIG_HOME/fish"
end
set -q _flag_fish_config_root; and set fish_config_root (string trim --right --chars=/ $_flag_fish_config_root)

set -l bin_root "$HOME/.local/bin"
set -q _flag_bin_root; and set bin_root (string trim --right --chars=/ $_flag_bin_root)

if test -z "$prefix"; or test "$prefix" = /; or test "$prefix" = "$HOME"
    echo "spacewright install: unsafe install prefix: $prefix" >&2
    exit 2
end

set -l release_root "$prefix/releases/$package_version"
set -l current_link "$prefix/current"
set -l bootstrap_link "$fish_config_root/conf.d/spacewright.fish"
set -l cli_link "$bin_root/spacewright"
set -l install_marker "$prefix/.spacewright-install-root"
set -l action install
set -l selector
set -l paired_actions
set -q _flag_upgrade_config; and set -a paired_actions upgrade
set -q _flag_rollback; and set -a paired_actions rollback
set -q _flag_recover; and set -a paired_actions recover
if test (count $paired_actions) -gt 1; or begin; set -q paired_actions[1]; and set -q _flag_stage_only; end
    echo 'spacewright install: choose one of --upgrade-config, --rollback, --recover or --stage-only' >&2
    exit 2
end
set -l manager "$package_root/scripts/install-transaction.mjs"
if set -q paired_actions[1]
    set action $paired_actions[1]
    switch $action
        case upgrade
            set selector "$_flag_upgrade_config"
        case rollback
            set selector "$_flag_rollback"
    end
    exec node "$manager" "$action" "$prefix" "$bootstrap_link" "$cli_link" "$package_version" "$selector" "$_flag_v2_mode" "$_flag_dry_run"
end

if set -q _flag_dry_run
    if set -q _flag_stage_only
        printf 'release=%s\n' "$release_root"
        exit 0
    end
    printf 'release=%s\ncurrent=%s\nfish_bootstrap=%s\ncli=%s\n' "$release_root" "$current_link" "$bootstrap_link" "$cli_link"
    exit 0
end

if test -L "$prefix"; or begin; test -e "$prefix"; and not test -d "$prefix"; end
    echo "spacewright install: refusing non-directory install prefix: $prefix" >&2
    exit 1
end
if test -d "$prefix"
    if test -e "$install_marker"; or test -L "$install_marker"
        if test -L "$install_marker"; or not test -f "$install_marker"; or test (string trim < "$install_marker") != spacewright-install-root-v1
            echo "spacewright install: refusing unrecognized install prefix: $prefix" >&2
            exit 1
        end
    else if test -n (command find "$prefix" -mindepth 1 -maxdepth 1 -print -quit | string collect)
        echo "spacewright install: refusing to adopt non-empty unmarked prefix: $prefix" >&2
        exit 1
    end
end

if test -e "$current_link"; and not test -L "$current_link"
    echo "spacewright install: refusing to replace non-symlink $current_link" >&2
    exit 1
end
if test -L "$prefix/releases"
    echo "spacewright install: refusing unmanaged releases symlink: $prefix/releases" >&2
    exit 1
end

if test -e "$bootstrap_link"; or test -L "$bootstrap_link"
    if not test -L "$bootstrap_link"
        echo "spacewright install: refusing to replace non-symlink $bootstrap_link" >&2
        exit 1
    end
    set -l existing_target (readlink "$bootstrap_link")
    if not string match -q "$prefix/*" -- "$existing_target"
        echo "spacewright install: refusing to replace unmanaged symlink $bootstrap_link" >&2
        exit 1
    end
end

if test -e "$cli_link"; or test -L "$cli_link"
    if not test -L "$cli_link"
        echo "spacewright install: refusing to replace non-symlink $cli_link" >&2
        exit 1
    end
    set -l existing_cli_target (readlink "$cli_link")
    if not string match -q "$prefix/*" -- "$existing_cli_target"
        echo "spacewright install: refusing to replace unmanaged symlink $cli_link" >&2
        exit 1
    end
end

for required in lib config schemas conf.d bin configurator helpers package.json package-lock.json VERSION LICENSE README.md
    if not test -e "$source_root/$required"
        echo "spacewright install: source is missing $required" >&2
        exit 1
    end
end

set -l digest_script "$package_root/scripts/install-source-digest.mjs"
set -l source_items (command node "$digest_script" "$source_root" "$source_root" items)
or exit 1
set -l source_digest (command node "$digest_script" "$source_root" "$source_root")
or exit 1

command mkdir -p "$prefix/releases" "$fish_config_root/conf.d" "$bin_root"
or exit 1
if not test -f "$install_marker"
    printf '%s\n' spacewright-install-root-v1 > "$install_marker"
    or exit 1
end

if test -e "$release_root"; or test -L "$release_root"
    if test -L "$release_root"; or not test -f "$release_root/.spacewright-release"; or test (string trim < "$release_root/.spacewright-release") != "$package_version"
        echo "spacewright install: refusing to reuse unrecognized release $release_root" >&2
        exit 1
    end
    set -l installed_digest (command node "$digest_script" "$release_root" "$source_root")
    or exit 1
    if test "$installed_digest" != "$source_digest"
        echo "spacewright install: $package_version already exists with different source content; select a new immutable version" >&2
        exit 1
    end
    command node "$digest_script" "$release_root" "$source_root" verify
    or exit 1
else
    set -l staging_root "$prefix/.staging-$fish_pid-$package_version"
    command rm -rf "$staging_root"
    command mkdir -p "$staging_root"
    or exit 1

    for item in $source_items
        if test -e "$source_root/$item"
            command cp -Rp "$source_root/$item" "$staging_root/"
            or begin
                command rm -rf "$staging_root"
                exit 1
            end
        end
    end

    if test -d "$source_root/node_modules/yaml"
        command mkdir -p "$staging_root/node_modules"
        command cp -Rp "$source_root/node_modules/yaml" "$staging_root/node_modules/"
        or begin
            command rm -rf "$staging_root"
            exit 1
        end
    else
        if not command -q npm
            echo 'spacewright install: npm is required when production dependencies are not present in the source tree' >&2
            command rm -rf "$staging_root"
            exit 1
        end
        command npm ci --omit=dev --ignore-scripts --prefix "$staging_root"
        or begin
            command rm -rf "$staging_root"
            exit 1
        end
    end

    set -l staged_digest (command node "$digest_script" "$staging_root" "$source_root")
    if test "$staged_digest" != "$source_digest"
        echo 'spacewright install: staged content or executable permissions differ from source; check copy permissions and source changes' >&2
        command rm -rf "$staging_root"
        exit 1
    end
    printf '%s\n' "$source_digest" > "$staging_root/SOURCE_DIGEST"
    # --version names the immutable installed artifact, so its reported version
    # must match the release directory even for local development builds.
    printf '%s\n' "$package_version" > "$staging_root/VERSION"
    if test -n "$source_commit"
        printf '%s\n' "$source_commit" > "$staging_root/SOURCE_COMMIT"
    end
    if command -q swiftc
        command swiftc "$staging_root/helpers/spacewright-setup-info.swift" -o "$staging_root/bin/spacewright-setup-info"
        or begin
            echo 'spacewright install: failed to compile the display setup summary' >&2
            command rm -rf "$staging_root"
            exit 1
        end
        command swiftc "$staging_root/helpers/spacewright-banner.swift" -o "$staging_root/bin/spacewright-banner"
        or begin
            echo 'spacewright install: failed to compile the macOS transition banner' >&2
            command rm -rf "$staging_root"
            exit 1
        end
    else
        echo 'spacewright install: warning: swiftc not found; transition banner will be unavailable' >&2
    end
    if command -q swiftc
        command swiftc -O "$staging_root/helpers/spacewright-screen-geometry.swift" -o "$staging_root/bin/spacewright-screen-geometry"
        or begin
            echo 'spacewright install: failed to compile read-only screen geometry helper' >&2
            command rm -rf "$staging_root"
            exit 1
        end
        command swiftc -O "$staging_root/helpers/spacewright-ax-window-position.swift" -o "$staging_root/bin/spacewright-ax-window-position"
        or begin
            echo 'spacewright install: failed to compile native window position helper' >&2
            command rm -rf "$staging_root"
            exit 1
        end
    end
    printf '%s\n' "$package_version" > "$staging_root/.spacewright-release"
    command node "$digest_script" "$staging_root" "$source_root" manifest > "$staging_root/INSTALL_MANIFEST.json"
    and command node "$digest_script" "$staging_root" "$source_root" verify
    or begin
        command rm -rf "$staging_root"
        exit 1
    end
    # rename refuses an already-published directory instead of nesting staging inside it.
    command node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' -- "$staging_root" "$release_root"
    or begin
        command rm -rf "$staging_root"
        exit 1
    end
end

if set -q _flag_stage_only
    printf 'staged SpaceWright %s\npackage=%s\n' "$package_version" "$release_root"
    exit 0
end
exec node "$manager" activate "$prefix" "$bootstrap_link" "$cli_link" "$package_version"
