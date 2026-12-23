#!/usr/bin/env fish

argparse 'prefix=' 'fish-config-root=' 'bin-root=' dry-run keep-packages -- $argv
or exit 2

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
    echo "spacewright uninstall: unsafe install prefix: $prefix" >&2
    exit 2
end

set -l bootstrap_link "$fish_config_root/conf.d/spacewright.fish"
set -l cli_link "$bin_root/spacewright"
if set -q _flag_dry_run
    set -l package_removal true
    set -q _flag_keep_packages; and set package_removal false
    set -l config_root "$HOME/.config/spacewright"
    if set -q XDG_CONFIG_HOME; and test -n "$XDG_CONFIG_HOME"
        set config_root "$XDG_CONFIG_HOME/spacewright"
    end
    printf 'remove_bootstrap=%s\nremove_cli=%s\nremove_packages=%s\npreserve_config=%s\n' \
        "$bootstrap_link" \
        "$cli_link" \
        "$package_removal" \
        "$config_root"
    exit 0
end

set -l script_file (path resolve (status filename))
set -l keep
set -q _flag_keep_packages; and set keep --keep-packages
exec node (path dirname "$script_file")/install-transaction.mjs uninstall "$prefix" "$bootstrap_link" "$cli_link" "$keep"
