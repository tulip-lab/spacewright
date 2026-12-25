function spacewright_config_default_file --description "Print the package default configuration path"
    echo "$SPACEWRIGHT_PACKAGE_ROOT/config/defaults.json"
end

function spacewright_config_user_file --description "Print the user configuration path"
    if set -q SPACEWRIGHT_CONFIG_FILE; and test -n "$SPACEWRIGHT_CONFIG_FILE"
        echo "$SPACEWRIGHT_CONFIG_FILE"
    else
        echo "$SPACEWRIGHT_CONFIG_ROOT/config.json"
    end
end

function spacewright_config_v2_file --description "Print the portable v2 user configuration path"
    echo "$SPACEWRIGHT_CONFIG_ROOT/config.v2.json"
end

function spacewright_config_v3_file --description "Print the hardware-aware portable v3 user configuration path"
    echo "$SPACEWRIGHT_CONFIG_ROOT/config.v3.json"
end

function spacewright_config_runtime_file --description "Print the compiled portable runtime path"
    echo "$SPACEWRIGHT_CONFIG_ROOT/generated/runtime.json"
end

function __spacewright_config_sha256 --description "Print a portable SHA-256 for one file"
    set -l file $argv[1]
    if command -q shasum
        set -l digest (command shasum -a 256 "$file" | string split ' ')[1]
        echo "$digest"
    else if command -q sha256sum
        set -l digest (command sha256sum "$file" | string split ' ')[1]
        echo "$digest"
    else
        return 1
    end
end

function spacewright_config_effective --description "Merge package defaults with an optional user configuration"
    set -l default_file (spacewright_config_default_file)
    set -l user_file (spacewright_config_user_file)
    set -l v2_file (spacewright_config_v2_file)
    set -l v3_file (spacewright_config_v3_file)
    set -l runtime_file (spacewright_config_runtime_file)

    if not test -r "$default_file"
        echo "[WARN] SpaceWright default config is not readable: $default_file" >&2
        return 1
    end

    if test -e "$user_file"; and not test -r "$user_file"
        echo "[WARN] SpaceWright user config is not readable: $user_file" >&2
        return 1
    end

    if set -q SPACEWRIGHT_EXECUTION_CONFIG; and test -n "$SPACEWRIGHT_EXECUTION_CONFIG"
        command node "$SPACEWRIGHT_PACKAGE_ROOT/configurator/execution-cli.mjs" verify
        or return 1
        jq . "$SPACEWRIGHT_EXECUTION_CONFIG"
        return $status
    end
    if test -e "$SPACEWRIGHT_CONFIG_ROOT/.configuration-write"; or test -L "$SPACEWRIGHT_CONFIG_ROOT/.configuration-write"
        echo '[WARN] configuration save is incomplete or in progress' >&2
        return 1
    end
    if test -r "$v3_file"
        # A source-only cache cannot certify hardware, topology or machine bindings.
        # Resolve against live, read-only discovery before exposing a runtime.
        command node "$SPACEWRIGHT_PACKAGE_ROOT/configurator/cli.mjs" effective "$v3_file" "--state-root=$SPACEWRIGHT_STATE_ROOT"
        return $status
    else if test -r "$v2_file"
        if test -r "$runtime_file"
            set -l source_hash (__spacewright_config_sha256 "$v2_file")
            set -l compiled_hash (jq -r 'select(.generated.format_version == 2 and .generated.compiler_version == 6 and .generated.source_version == 2) | .generated.source_sha256 // empty' "$runtime_file" 2>/dev/null)
            set -l actual_hash (jq -cj 'del(.generated)' "$runtime_file" | command shasum -a 256 | string split ' ')[1]
            set -l runtime_hash (jq -r '.generated.runtime_sha256 // empty' "$runtime_file")
            if test -n "$source_hash"; and test "$source_hash" = "$compiled_hash"; and test "$actual_hash" = "$runtime_hash"
                jq 'del(.generated)' "$runtime_file"
                return $status
            end
        end
        if command -q node
            command node "$SPACEWRIGHT_PACKAGE_ROOT/configurator/cli.mjs" compile "$v2_file"
        else
            echo "[WARN] SpaceWright v2 configuration is not compiled or is stale" >&2
            echo "[INFO] Run 'spacewright config-compile' after installing Node.js, or save it with 'spacewright configure'" >&2
            return 1
        end
    else if test -r "$user_file"
        jq -s 'reduce .[] as $item ({}; . * $item)' "$default_file" "$user_file"
    else
        jq . "$default_file"
    end
end

function spacewright_config_status --description "Report configuration source and compiled runtime freshness"
    set -l v2_file (spacewright_config_v2_file)
    set -l v3_file (spacewright_config_v3_file)
    set -l runtime_file (spacewright_config_runtime_file)
    set -l source_file "$v2_file"
    set -l source_version 2
    if test -r "$v3_file"
        set source_file "$v3_file"
        set source_version 3
    else if not test -r "$v2_file"
        jq -n --arg source (spacewright_config_user_file) '{version:1, source:$source, compiled_runtime:null, current:true, status:"current"}'
        return $status
    end
    if command -q node
        command node "$SPACEWRIGHT_PACKAGE_ROOT/configurator/cli.mjs" status "$source_file" "$runtime_file" "--state-root=$SPACEWRIGHT_STATE_ROOT"
        return $status
    end

    # Without Node only the v2 cache can be checked locally. Never certify v3
    # without its current hardware, topology and machine context.
    set -l source_hash (__spacewright_config_sha256 "$source_file")
    set -l compiled_hash (jq -r '.generated.source_sha256 // empty' "$runtime_file" 2>/dev/null)
    set -l generation_id (jq -r '.generated.generation_id // empty' "$runtime_file" 2>/dev/null)
    set -l current false
    set -l state source_changed
    if test -e "$SPACEWRIGHT_CONFIG_ROOT/.configuration-write"; or test -L "$SPACEWRIGHT_CONFIG_ROOT/.configuration-write"
        set state incomplete
    else if not test -f "$runtime_file"
        set state generated_missing
    else if test "$source_version" = 3
        set state display_context_unresolved
    else if test -z "$compiled_hash"
        set state generated_invalid
    else if test -n "$source_hash"; and test "$source_hash" = "$compiled_hash"
        set -l body (jq -cj 'del(.generated)' "$runtime_file" 2>/dev/null | command shasum -a 256 | string split ' ')[1]
        set -l generation (jq -cj '.generated | {format_version,compiler_version,source_version,source_sha256,context_sha256,runtime_sha256}' "$runtime_file" 2>/dev/null | command shasum -a 256 | string sub -l 24)
        if test "$generation" = "$generation_id"; and jq -e --arg body "$body" '.generated | .format_version == 2 and .compiler_version == 6 and .source_version == 2 and .runtime_sha256 == $body' "$runtime_file" >/dev/null
            set current true
            set state current
        else
            set state generated_invalid
        end
    end
    jq -n \
        --arg source "$source_file" \
        --arg runtime "$runtime_file" \
        --arg source_hash "$source_hash" \
        --arg compiled_hash "$compiled_hash" \
        --arg generation_id "$generation_id" \
        --arg status "$state" \
        --argjson current "$current" \
        --argjson source_version "$source_version" \
        '{version:$source_version, source:$source, compiled_runtime:$runtime, source_sha256:$source_hash, compiled_source_sha256:$compiled_hash, generation_id:$generation_id, status:$status, current:$current}'
    test "$current" = true
end

function workspace_config_check --description "Validate the effective SpaceWright v1 configuration"
    set -l config (spacewright_config_effective | string collect)
    or return 1

    printf "%s\n" "$config" | jq -e '
        def nonempty_strings:
            type == "array" and length > 0 and all(.[]; type == "string" and length > 0);
        def valid_action:
            type == "object"
            and (.role | type == "string" and length > 0)
            and ([has("grid"), has("move_abs"), has("resize_abs")] | any);
        def valid_window($apps):
            type == "object"
            and (.role | type == "string" and length > 0)
            and (.app_key | type == "string" and $apps[.] != null)
            and (.required | type == "boolean");

        .version == 1
        and (.apps | type == "object" and length > 0)
        and ([.apps[] | (.names | nonempty_strings)] | all)
        and (.layouts | type == "object" and length > 0)
        and (. as $root | all(.layouts | to_entries[];
            . as $layout
            | ($layout.value | type == "array" and all(.[]; valid_action))
            and (
                ($layout.value | length > 0)
                or (
                    ($root.source_version | IN(2, 3))
                    and ([$root.workspaces[] | select(.layout_ref == $layout.key)] | length > 0
                        and all(.[]; .adaptive_layout == true and .runner == "generic_layout"))
                    and all($root.workspaces[]; .primary_alone_layout_ref != $layout.key)
                )
            )
        ))
        and (.workspaces | type == "object")
        and (. as $root | [.workspaces[] |
            (.label | type == "string" and length > 0)
            and (.runner | IN("primary_helper", "office_document", "gtd_support", "gtd_review", "gtd_meeting", "gtd_ai", "fixed_adapter", "generic_layout"))
            and (.display_role | type == "string" and length > 0)
            and (.space_layout | IN("float", "bsp", "stack"))
            and ((.activation // {type:"always"}) as $activation | ($activation.type | IN("always", "anyWindowPresent")) or ($activation.type == "windowPresent" and ($activation.role | type == "string" and length > 0)))
            and (.windows | type == "array" and length > 0 and all(.[]; valid_window($root.apps)))
            and (.layout_ref | type == "string" and $root.layouts[.] != null)
            and ((.adaptive_layout // false) | type == "boolean")
            and (if .adaptive_layout == true then
                ($root.source_version | IN(2, 3)) and .runner == "generic_layout" and ($root.layouts[.layout_ref] | length == 0)
                else true end)
            and ((.primary_alone_layout_ref // null) as $ref | $ref == null or $root.layouts[$ref] != null)
            and (
                if (.runner | IN("office_document", "gtd_support")) then
                    (.runner_options.mode | IN("solo", "wide", "tall"))
                elif .runner == "fixed_adapter" then
                    (.runner_options.adapter | IN("coding_control", "gtd_chat", "gtd_calendar"))
                else true
                end
            )
        ] | all)
        and (. as $root | [.modes[]? |
            type == "object"
            and (.display_mode | IN("solo", "wide", "tall", "auto"))
            and (.steps | type == "array" and length > 0)
            and ((.contextual_apps // []) | type == "array" and all(.[];
                (.app_key | type == "string" and length > 0)
                and (.workspace_ids | type == "array" and length > 0)
                and (.fallback_workspace_id as $fallback | .workspace_ids | index($fallback) != null)
                and ((.focus_owner // false) | type == "boolean")
            ))
            and (all(.steps[];
                (has("workspace") and ($root.workspaces[.workspace] != null))
                or (has("mode") and ($root.modes[.mode] != null) and (.mode | IN("coding_solo", "gtd_solo_all", "office_wide", "office_tall")))
                or (has("postprocessor") and (.postprocessor | IN("gtd_ai_expand_hermes_when_alone", "workspace_reconcile_primary_fixed_spaces")))
            ))
            and ((.cleanup // []) | type == "array" and all(.[]; type == "string" and test("^[a-z_]+:(solo|wide|tall)$")))
        ] | all)
    ' >/dev/null
    or begin
        echo "[WARN] SpaceWright configuration failed v1 validation" >&2
        return 1
    end

    return 0
end

function workspace_config_get --description "Print one configured workspace as JSON"
    set -l workspace_id $argv[1]
    if test -z "$workspace_id"
        echo "usage: workspace_config_get <workspace>" >&2
        return 2
    end

    workspace_config_check
    or return 1

    spacewright_config_effective | jq -e --arg id "$workspace_id" '.workspaces[$id] // error("unknown workspace: " + $id)'
end

function workspace_config_plan --description "Print a read-only configured workspace or mode plan"
    set -l target $argv[1]
    if test -z "$target"
        echo "usage: workspace_config_plan <workspace-or-mode>" >&2
        return 2
    end

    workspace_config_check
    or return 1

    spacewright_config_effective | jq -e --arg target "$target" '
        if .workspaces[$target] != null then
            {
                kind: "workspace",
                id: $target,
                runner: .workspaces[$target].runner,
                label: .workspaces[$target].label,
                display_role: .workspaces[$target].display_role,
                space_layout: .workspaces[$target].space_layout,
                windows: [.workspaces[$target].windows[] as $window | $window + {app_names: .apps[$window.app_key].names}],
                layout: .layouts[.workspaces[$target].layout_ref],
                adaptive_layout: (.workspaces[$target].adaptive_layout // false),
                primary_alone_layout: (.workspaces[$target].primary_alone_layout_ref as $ref | if $ref then .layouts[$ref] else null end),
                runner_options: (.workspaces[$target].runner_options // {}),
                activation: (.workspaces[$target].activation // {type: "always"}),
                cleanup: (.workspaces[$target].cleanup // null),
                mutates: false
            }
        elif .modes[$target] != null then
            {
                kind: "mode",
                id: $target,
                display_mode: .modes[$target].display_mode,
                steps: .modes[$target].steps,
                cleanup: (.modes[$target].cleanup // []),
                contextual_apps: (.modes[$target].contextual_apps // []),
                mutates: false
            }
        else
            error("unknown workspace or mode: " + $target)
        end
    '
end
