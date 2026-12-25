#!/usr/bin/env fish

set -l test_file (path resolve (status filename))
set -l package_root (path dirname (path dirname $test_file))
set -l test_root (mktemp -d /private/tmp/spacewright-install-test.XXXXXX)
set -l install_root "$test_root/package"
set -l fish_root "$test_root/fish"
set -l bin_root "$test_root/bin"
set -l installed_release_root "$install_root/releases/"(string trim < "$package_root/VERSION")

set -l unrelated_prefix "$test_root/unrelated-prefix"
command mkdir -p "$unrelated_prefix"
printf '%s\n' preserve-me > "$unrelated_prefix/personal.txt"
fish --no-config "$package_root/scripts/install.fish" \
    --source-root "$package_root" \
    --prefix "$unrelated_prefix" \
    --fish-config-root "$fish_root" \
    --bin-root "$bin_root" >/dev/null 2>&1
and exit 32
test (string trim < "$unrelated_prefix/personal.txt") = preserve-me
or exit 33
not test -e "$unrelated_prefix/.spacewright-install-root"
or exit 34

# A restrictive shell mask must not change the executable bits hashed by the installer.
set -l original_umask (umask)
umask 077
fish --no-config "$package_root/scripts/install.fish" \
    --source-root "$package_root" \
    --prefix "$install_root" \
    --fish-config-root "$fish_root" \
    --bin-root "$bin_root" >/dev/null
or exit 1
umask $original_umask

test -L "$install_root/current"
or exit 2
test -L "$fish_root/conf.d/spacewright.fish"
or exit 3
test -L "$bin_root/spacewright"
or exit 4
if command -q swiftc
    test -x "$installed_release_root/bin/spacewright-screen-geometry"
    or exit 45
    set -l geometry_self_test "$test_root/spacewright-screen-geometry-self-test"
    command swiftc -D SPACEWRIGHT_GEOMETRY_SELF_TEST \
        "$package_root/helpers/spacewright-screen-geometry.swift" \
        -o "$geometry_self_test"
    or exit 46
    "$geometry_self_test" | string match -q 'OK      screen geometry rejects non-finite frames'
    or exit 47
    set -l position_helper "$installed_release_root/bin/spacewright-ax-window-position"
    test -x "$position_helper"
    or exit 48
    "$position_helper" 2 0 -800 100 >/dev/null 2>&1
    test $status -eq 1
    or exit 49
end
test ("$bin_root/spacewright" version) = (string trim < "$package_root/VERSION")
or exit 5
"$bin_root/spacewright" version >/dev/null
or exit 19
for configurator_file in \
        server.mjs \
        cli.mjs \
        setup-cli.mjs \
        lib/config-v2.mjs \
        lib/config-v3.mjs \
        lib/hardware-detection.mjs \
        lib/transition-history.mjs \
        public/index.html \
        public/app.js \
        public/styles.css
    test -f "$installed_release_root/configurator/$configurator_file"
    or exit 15
end
test -f "$installed_release_root/schemas/spacewright-v3.schema.json"
or exit 30
test -f "$installed_release_root/node_modules/yaml/package.json"
or exit 20
test -x "$installed_release_root/bin/spacewright-banner"
or exit 25
test -f "$installed_release_root/configurator/mode-transition.mjs"
or exit 26
test -f "$installed_release_root/scripts/smoke-check.mjs"
or exit 35
test -f "$installed_release_root/scripts/isolated-check.mjs"
or exit 36
node --check "$installed_release_root/configurator/server.mjs"
or exit 16
node --check "$installed_release_root/configurator/public/app.js"
or exit 18
node "$installed_release_root/configurator/cli.mjs" starter | jq -e '.version == 2 and (.modes | keys == ["solo", "tall", "wide"])' >/dev/null
or exit 17
node "$installed_release_root/configurator/cli.mjs" starter-v3 | jq -e '.version == 3 and .hardwareProfiles.mac_mini.setups.single_tall and .hardwareProfiles.mac_mini.setups.wide_sidecar' >/dev/null
or exit 31
# The installed entry must now perform real read-only preflight. With no
# portable document it must reject, rather than print an unconditional success.
env -u SPACEWRIGHT_PACKAGE_ROOT -u SPACEWRIGHT_ROOT \
    SPACEWRIGHT_CONFIG_ROOT="$test_root/missing-mode-config" \
    SPACEWRIGHT_STATE_ROOT="$test_root/mode-state" \
    "$bin_root/spacewright" mode wide --dry-run >"$test_root/mode-preflight.log" 2>&1
and exit 27
string match -q '*portable configuration not found*' (string collect <"$test_root/mode-preflight.log")
or exit 27
not test -e "$test_root/mode-state/runs"
or exit 48
env \
    -u SPACEWRIGHT_PACKAGE_ROOT -u SPACEWRIGHT_ROOT -u SPACEWRIGHT_CONFIG_ROOT \
    -u SPACEWRIGHT_STATE_ROOT -u SPACEWRIGHT_DISPLAY_PROFILES_ROOT \
    -u SPACEWRIGHT_SKHD_ROOT -u SPACEWRIGHT_YABAI_ROOT \
    HOME="$test_root" XDG_CONFIG_HOME="$test_root/xdg" \
    SPACEWRIGHT_CONFIG_ROOT="$test_root/missing-workspace-config" \
    SPACEWRIGHT_STATE_ROOT="$test_root/workspace-state" \
    "$bin_root/spacewright" workspace gtd_ai solo --dry-run >"$test_root/workspace-preflight.log" 2>&1
and exit 28
string match -q '*portable configuration not found*' (string collect <"$test_root/workspace-preflight.log")
or exit 28
not test -e "$test_root/workspace-state"
or exit 49
env \
    -u SPACEWRIGHT_PACKAGE_ROOT -u SPACEWRIGHT_ROOT -u SPACEWRIGHT_CONFIG_ROOT \
    -u SPACEWRIGHT_STATE_ROOT -u SPACEWRIGHT_DISPLAY_PROFILES_ROOT \
    -u SPACEWRIGHT_SKHD_ROOT -u SPACEWRIGHT_YABAI_ROOT \
    HOME="$test_root" XDG_CONFIG_HOME="$test_root/xdg" \
    "$bin_root/spacewright" transition-history | jq -e '.transitions == []' >/dev/null
or exit 29

set -l server_log "$test_root/configurator.log"
env HOME="$test_root" node "$installed_release_root/configurator/server.mjs" \
    "--package-root=$installed_release_root" \
    "--config-root=$test_root/server-config" \
    "--state-root=$test_root/server-state" \
    --port=0 --no-open >"$server_log" 2>&1 &
set -l server_pid $last_pid
for attempt in (seq 1 30)
    if grep -q 'SPACEWRIGHT_CONFIGURATOR_URL=' "$server_log"
        break
    end
    sleep 0.1
end
grep -q 'SPACEWRIGHT_CONFIGURATOR_URL=' "$server_log"
or begin
    command kill "$server_pid" 2>/dev/null
    exit 21
end
command kill "$server_pid"
wait "$server_pid"

env \
    -u SPACEWRIGHT_PACKAGE_ROOT -u SPACEWRIGHT_ROOT -u SPACEWRIGHT_CONFIG_ROOT \
    -u SPACEWRIGHT_STATE_ROOT -u SPACEWRIGHT_DISPLAY_PROFILES_ROOT \
    -u SPACEWRIGHT_SKHD_ROOT -u SPACEWRIGHT_YABAI_ROOT \
    HOME="$test_root" XDG_CONFIG_HOME="$test_root/xdg" fish --no-config -c \
    "source '$fish_root/conf.d/spacewright.fish'; test \"\$SPACEWRIGHT_PACKAGE_ROOT\" = '$installed_release_root'"
or exit 6
env \
    -u SPACEWRIGHT_PACKAGE_ROOT -u SPACEWRIGHT_ROOT -u SPACEWRIGHT_CONFIG_ROOT \
    -u SPACEWRIGHT_STATE_ROOT -u SPACEWRIGHT_DISPLAY_PROFILES_ROOT \
    -u SPACEWRIGHT_SKHD_ROOT -u SPACEWRIGHT_YABAI_ROOT \
    HOME="$test_root" XDG_CONFIG_HOME="$test_root/xdg" fish --no-config -c \
    "set -gx SPACEWRIGHT_USE_LEGACY 1; source '$fish_root/conf.d/spacewright.fish'; not set -q SPACEWRIGHT_ROOT"
or exit 7

set -l smoke_log "$test_root/work-smoke.log"
env \
    -u SPACEWRIGHT_PACKAGE_ROOT -u SPACEWRIGHT_ROOT -u SPACEWRIGHT_CONFIG_ROOT \
    -u SPACEWRIGHT_STATE_ROOT -u SPACEWRIGHT_DISPLAY_PROFILES_ROOT \
    -u SPACEWRIGHT_SKHD_ROOT -u SPACEWRIGHT_YABAI_ROOT \
    HOME="$test_root" XDG_CONFIG_HOME="$test_root/xdg" fish --no-config -c \
    "source '$fish_root/conf.d/spacewright.fish'; work_smoke" >"$smoke_log" 2>&1
set -l smoke_status $status
if test "$smoke_status" -ne 0
    printf "FAIL    installed work_smoke status=%s log=%s\n" "$smoke_status" "$smoke_log" >&2
    cat "$smoke_log" >&2
    exit 8
end

fish --no-config "$package_root/scripts/install.fish" \
    --source-root "$package_root" \
    --prefix "$install_root" \
    --fish-config-root "$fish_root" \
    --bin-root "$bin_root" >/dev/null
or exit 9

# Unpacked sources have no commit to compare. Verify the actual copied inputs.
set -l unpacked_source "$test_root/unpacked"
command mkdir -p "$unpacked_source"
for item in lib config schemas conf.d bin configurator helpers scripts package.json package-lock.json VERSION LICENSE README.md CHANGELOG.md SECURITY.md
    command cp -Rp "$package_root/$item" "$unpacked_source/"
    or exit 50
end
if test -d "$package_root/node_modules/yaml"
    command mkdir -p "$unpacked_source/node_modules"
    command cp -Rp "$package_root/node_modules/yaml" "$unpacked_source/node_modules/"
    or exit 50
end
set -l install_args --source-root "$unpacked_source" --prefix "$install_root" --fish-config-root "$fish_root" --bin-root "$bin_root"
fish --no-config "$package_root/scripts/install.fish" $install_args >/dev/null
or exit 51
set -l previous_target (readlink "$install_root/current")
printf '%s\n' 'Different installation source' >> "$unpacked_source/README.md"
fish --no-config "$package_root/scripts/install.fish" $install_args >"$test_root/source-conflict.log" 2>&1
and exit 52
string match -q '*different source content*' (string collect <"$test_root/source-conflict.log")
or exit 53
test (readlink "$install_root/current") = "$previous_target"
or exit 54

set -l development_version 0.0.0-dev.install-test
fish --no-config "$package_root/scripts/install.fish" \
    --source-root "$package_root" \
    --prefix "$install_root" \
    --fish-config-root "$fish_root" \
    --bin-root "$bin_root" \
    --version "$development_version" --stage-only >/dev/null
or exit 55
test -f "$install_root/releases/$development_version/SOURCE_DIGEST"
or exit 56
set -l staged "$install_root/releases/$development_version"
jq -e '.version == 1 and (.dependencies | length) == 64 and (.nativeHelpers | length) == 64' "$staged/INSTALL_MANIFEST.json" >/dev/null
or exit 58
for target in node_modules/yaml/package.json bin/spacewright-banner
    command cp -p "$staged/$target" "$test_root/backup"
    or exit 59
    printf 'modified' >> "$staged/$target"
    fish --no-config "$package_root/scripts/install.fish" --source-root "$package_root" --prefix "$install_root" \
        --fish-config-root "$fish_root" --bin-root "$bin_root" --version "$development_version" >/dev/null 2>&1
    and exit 60
    test (readlink "$install_root/current") = "$previous_target"
    or exit 61
    command mv "$test_root/backup" "$staged/$target"
    or exit 62
end
test (readlink "$install_root/current") = "$previous_target"
or exit 57

fish --no-config "$package_root/scripts/install.fish" \
    --source-root "$package_root" \
    --prefix "$install_root" \
    --fish-config-root "$fish_root" \
    --bin-root "$bin_root" \
    --version "$development_version" >/dev/null
or exit 22
test ("$bin_root/spacewright" version) = "$development_version"
or exit 23
test (path basename (readlink "$install_root/current")) = "$development_version"
or exit 24

set -l user_config_root "$test_root/user-config/spacewright"
mkdir -p "$user_config_root"
printf '%s\n' '{"version":1}' > "$user_config_root/config.json"

fish --no-config "$package_root/scripts/uninstall.fish" \
    --prefix "$install_root" \
    --fish-config-root "$fish_root" \
    --bin-root "$bin_root" >/dev/null
or exit 10

not test -e "$install_root"
or exit 11
not test -e "$fish_root/conf.d/spacewright.fish"
or exit 12
not test -e "$bin_root/spacewright"
or exit 13
test -e "$user_config_root/config.json"
or exit 14

echo "OK      idempotent install and config-preserving uninstall"
