function workspace_space_occupant_windows_json --description "Return non-sticky windows that make a Space nonempty"
    set -l windows_json
    read -lz windows_json
    if test -z "$windows_json"
        set windows_json '[]'
    end

    # These helpers are optional product integrations, not configuration
    # requirements.  A portable v2 configuration may omit any of them, so do
    # not route this lookup through the strict workspace_app_names helper.
    set -l nonoccupying_ghost_apps (spacewright_config_effective | ws_jq -c '
        [
            .apps.word.names[]?,
            .apps.powerpoint.names[]?,
            .apps.input_source_pro.names[]?
        ] | unique
    ')
    or return 1

    echo $windows_json | ws_jq -c --argjson ghost_apps "$nonoccupying_ghost_apps" '
        def empty_nonmovable_shell:
            ((.title // "") == "")
            and ((.role // "") == "")
            and ((.subrole // "") == "")
            and (.["can-move"] != true);

        def reviewed_app_ghost:
            (.app as $app | $ghost_apps | index($app)) != null
            and empty_nonmovable_shell;

        def headless_root_surface:
            empty_nonmovable_shell
            and (.["can-resize"] == false)
            and (.["is-visible"] == false)
            and (.["has-ax-reference"] == false);

        [.[]
            | select(.["is-sticky"] != true)
            | select((reviewed_app_ghost or headless_root_surface) | not)]
    '
end

function workspace_cleanup_empty_spaces --description "Destroy policy-approved empty Spaces except Home and one survivor per display"
    argparse 'home-uuid=' 'focus-uuid=' 'policy=' -- $argv
    or return 1

    set -l home_uuid ""
    if set -q _flag_home_uuid
        set home_uuid $_flag_home_uuid
    end

    set -l focus_uuid ""
    if set -q _flag_focus_uuid
        set focus_uuid $_flag_focus_uuid
    end

    set -l cleanup_policy
    if set -q _flag_policy
        set cleanup_policy $_flag_policy
    else
        set cleanup_policy (spacewright_config_effective | ws_jq -r '.settings.cleanupEmptySpaces // "managed"')
        or return 1
    end
    if test "$cleanup_policy" = none
        return 0
    end
    if not contains -- "$cleanup_policy" managed all
        echo "[WARN] invalid cleanupEmptySpaces policy: $cleanup_policy" >&2
        return 1
    end

    set -l spaces_json (ws_query_spaces workspace_cleanup_empty_spaces spaces)
    or return 1
    set -l windows_json (ws_query_windows workspace_cleanup_empty_spaces windows)
    or return 1
    set -l occupant_windows_json (echo $windows_json | workspace_space_occupant_windows_json)
    or return 1

    set occupant_windows_json (echo $occupant_windows_json | ws_jq -c 'map({space})')
    or return 1
    set -l displays (ws_query_displays workspace_cleanup_empty_spaces initial)
    or return 1
    set -l candidates (echo $spaces_json | ws_jq -r \
        --arg home "$home_uuid" \
        --argjson displays "$displays" \
        --arg policy "$cleanup_policy" \
        --argjson windows "$occupant_windows_json" '
            def ordinary_count($space):
                [$windows[] | select(.space==$space.index)] | length;

            group_by(.display)
            | map(
                . as $group
                | (
                    ([$group[] | select(.uuid==$home)] | first)
                    // ([$group[] | select(ordinary_count(.)>0)] | sort_by(.index) | first)
                    // ($group | sort_by(.index) | first)
                  ) as $survivor
                | [$group[]
                    | select(.uuid != $survivor.uuid)
                    | select(
                        ((.label // "") | test("^sandbox_(solo|wide|tall)$"))
                        or ($policy == "all" and (.label // "") == "")
                      )
                    | select(.label != "coding_control")
                    | select(.label != "gtd_chat")
                    | select(.label != "gtd_calendar")
                    | select(ordinary_count(.)==0)]
              )
            | add // []
            | sort_by(.index) | reverse | .[]
            | . as $space
            | [$displays[] | select(.index == $space.display) | .uuid] as $ids
            | if ($ids | length) != 1 or ($ids[0] | type != "string" or length == 0)
                 or (.uuid | type != "string" or length == 0) then error("missing cleanup identity") end
            | [.uuid, (.display|tostring), $ids[0], (.label // "")] | @tsv
        ')
    or return 1

    for candidate in $candidates
        set -l parts (string split \t -- "$candidate")
        set -l uuid $parts[1]
        set -l phase "before-destroy-$uuid"
        for pass in 1 2
            set -l live_displays (ws_query_displays workspace_cleanup_empty_spaces "$phase")
            or return 1
            set -l live_windows (ws_query_windows workspace_cleanup_empty_spaces "$phase")
            or return 1
            set -l occupants (echo $live_windows | workspace_space_occupant_windows_json)
            or return 1
            # Keep titles and large window records out of jq command arguments.
            set occupants (echo $occupants | ws_jq -c 'map({space})')
            or return 1
            set -l roster (echo $live_windows | ws_jq -c 'map({id,space,sticky:.["is-sticky"]})')
            or return 1
            set -l live_spaces (ws_query_spaces workspace_cleanup_empty_spaces "$phase")
            or return 1
            # Only the index may change after earlier deletions. A missing
            # window from the Space roster makes occupancy indeterminate.
            set -l live_index (echo $live_spaces | ws_jq -r \
                --arg uuid "$uuid" --argjson display "$parts[2]" --arg physical "$parts[3]" --arg label "$parts[4]" \
                --argjson displays "$live_displays" --argjson windows "$roster" --argjson occupants "$occupants" '
                . as $spaces
                | select([$displays[] | select(.index == $display or .uuid == $physical) | [.index,.uuid]] == [[$display,$physical]])
                | select([.[] | select(.display == $display)] | length > 1)
                | [.[] | select(.uuid == $uuid)] | select(length == 1) | .[0] as $s
                | select($s.display == $display and $s.label == $label and ($s["is-native-fullscreen"] != true))
                | select(($s.index | type == "number" and . > 0) and ([$spaces[] | select(.index == $s.index)] | length == 1))
                | select(($s.windows | type) == "array" and all($s.windows[]; . as $id |
                    any($windows[]; .id == $id and (.sticky == true or .space == $s.index))))
                | select(any($occupants[]; .space == $s.index) | not)
                | $s.index
            ')
            or return 1
            test -n "$live_index"; or break

            if test "$pass" = 1; and test "$uuid" = "$focus_uuid"
                set -l safe_index (echo $live_spaces | ws_jq -r \
                    --argjson display "$parts[2]" --arg uuid "$uuid" --arg home "$home_uuid" --argjson windows "$occupants" '
                    [.[] | select(.display==$display and .uuid!=$uuid)]
                    | (first(.[] | . as $s | select(.uuid==$home or any($windows[]; .space==$s.index))) // first)
                    | .index // empty
                ')
                or return 1
                test -n "$safe_index"; or return 1
                ws_focus_space $safe_index >/dev/null 2>&1
                or return 1
                set phase "after-focus-$uuid"
                continue
            end
            echo $live_spaces | ws_jq -e --arg uuid "$uuid" 'all(.[] | select(.uuid==$uuid); .["has-focus"] != true and .["is-visible"] != true)' >/dev/null
            or break

            ws_yabai -m space $live_index --destroy >/dev/null 2>&1
            or return 1
            set -l removed 0
            for attempt in 1 2 3
                if test $attempt -gt 1
                    if set -q SPACEWRIGHT_EXECUTION_RUN_ID
                        ws_execution_budget confirmation; or return 1
                    end
                    sleep 0.1
                end
                set -l confirmed (ws_query_spaces workspace_cleanup_empty_spaces "confirm-$uuid")
                or return 1
                if echo $confirmed | ws_jq -e --arg uuid "$uuid" --argjson display "$parts[2]" '
                    any(.[]; .display == $display) and all(.[]; .uuid != $uuid)' >/dev/null
                    set removed 1
                    break
                end
            end
            test $removed -eq 1; or return 1
            break
        end
    end
end

function workspace_finalize_mode --description "Collect Sandbox, clean, order, verify, and restore focus"
    if contains -- --dry-run $argv
        printf 'dry_run=workspace_finalize_mode\n'
        return 0
    end
    if test -n "$SPACEWRIGHT_PACKAGE_ROOT"; and not contains -- --dry-run $argv
        if not workspace_execution_owned 2>/dev/null
            command node "$SPACEWRIGHT_PACKAGE_ROOT/configurator/execution-cli.mjs" exec fish --no-config -c 'source "$SPACEWRIGHT_PACKAGE_ROOT/conf.d/spacewright.fish"; $argv' -- workspace_finalize_mode $argv
            return $status
        end
    end
    set -l mode $argv[1]
    if test "$mode" = auto
        set mode (workspace_detect_display_mode)
        or return 1
    end
    if not contains -- $mode solo wide tall
        echo "usage: workspace_finalize_mode <solo|wide|tall|auto>" >&2
        return 2
    end

    set -l primary_display (resolve_workspace_primary_display)
    or return 1
    set -l target_display $primary_display
    if test "$mode" != solo
        set target_display (workspace_resolve_display_role $mode)
        or return 1
    end
    set -l spaces_json (ws_query_spaces workspace_finalize_mode initial_spaces)
    or return 1

    set -l home_info (echo $spaces_json | workspace_home_space_info --display $primary_display)
    or return 1
    set -l home_uuid ""
    set -l home_index 0
    if test -n "$home_info"
        set -l home_parts (string split \t -- "$home_info")
        set home_uuid $home_parts[1]
        set home_index $home_parts[2]
    end

    set -l current_json (ws_query_current_space workspace_finalize_mode focus)
    or return 1
    set -l focus_uuid (echo $current_json | ws_jq -r '.uuid // empty')
    or return 1

    set -l failed 0
    workspace_apply_sandbox --mode $mode --home-space $home_index --display $target_display
    or set failed 1

    set -l cleanup_args --focus-uuid $focus_uuid
    if test -n "$home_uuid"
        set -a cleanup_args --home-uuid $home_uuid
    end
    if test $failed -eq 0
        workspace_cleanup_empty_spaces $cleanup_args
        or set failed 1
    end
    if test $failed -eq 0
        workspace_order_and_verify_mode_spaces $mode
        or set failed 1
    end

    set spaces_json (ws_query_spaces workspace_finalize_mode final_spaces)
    or return 1
    set -l focus_index (echo $spaces_json | ws_jq -r \
        --arg focus "$focus_uuid" \
        --arg home "$home_uuid" '
            first(.[] | select(.uuid==$focus) | .index)
            // first(.[] | select($home!="" and .uuid==$home) | .index)
            // (sort_by(.index) | first | .index)
            // empty
        ')
    or return 1
    if test -n "$focus_index"
        ws_focus_space $focus_index >/dev/null 2>&1
        or return 1
    end

    return $failed
end

function workspace_run_finalized_entry --description "Run an entry and finalize only at the outermost scope"
    if test -n "$SPACEWRIGHT_PACKAGE_ROOT"; and not contains -- --dry-run $argv
        if not workspace_execution_owned 2>/dev/null
            command node "$SPACEWRIGHT_PACKAGE_ROOT/configurator/execution-cli.mjs" exec fish --no-config -c 'source "$SPACEWRIGHT_PACKAGE_ROOT/conf.d/spacewright.fish"; $argv' -- workspace_run_finalized_entry $argv
            return $status
        end
    end
    argparse 'mode=' 'command=' -- $argv
    or return 1

    if not set -q _flag_mode; or not contains -- $_flag_mode solo wide tall auto
        echo "usage: workspace_run_finalized_entry --mode <solo|wide|tall|auto> --command <function> -- [args...]" >&2
        return 2
    end
    if not set -q _flag_command; or not functions -q $_flag_command
        echo "usage: workspace_run_finalized_entry --mode <solo|wide|tall|auto> --command <function> -- [args...]" >&2
        return 2
    end

    set -l outermost 0
    set -l restart_generation_before 0
    if not set -q __WORKSPACE_FINALIZATION_DEPTH; or test "$__WORKSPACE_FINALIZATION_DEPTH" -eq 0
        set outermost 1
        set -g __WORKSPACE_FINALIZATION_MODE $_flag_mode
        set -g __WORKSPACE_FINALIZATION_DEPTH 0
        if set -q __WORKSPACE_YABAI_RESTART_GENERATION
            set restart_generation_before $__WORKSPACE_YABAI_RESTART_GENERATION
        end
    end
    set -g __WORKSPACE_FINALIZATION_DEPTH (math $__WORKSPACE_FINALIZATION_DEPTH + 1)

    $_flag_command $argv
    set -l body_status $status

    set -l restart_generation_after 0
    if set -q __WORKSPACE_YABAI_RESTART_GENERATION
        set restart_generation_after $__WORKSPACE_YABAI_RESTART_GENERATION
    end
    if test $outermost -eq 1
        and not contains -- --dry-run $argv
        and test "$restart_generation_after" -ne "$restart_generation_before"
        if ws_execution_budget reconciliation
            echo "[INFO] workspace yabai restarted during layout; replaying the complete workspace once" >&2
            set -lx WORKSPACE_DISABLE_YABAI_AUTO_RESTART 1
            $_flag_command $argv
            set body_status $status
        else
            set body_status 1
        end
    end

    set -g __WORKSPACE_FINALIZATION_DEPTH (math $__WORKSPACE_FINALIZATION_DEPTH - 1)

    set -l final_status 0
    if test $outermost -eq 1
        if contains -- --dry-run $argv
            printf "finalization_mode=%s\n" "$__WORKSPACE_FINALIZATION_MODE"
            if contains -- $__WORKSPACE_FINALIZATION_MODE solo wide tall auto
                printf "finalization_steps=sandbox cleanup order_verify restore_focus\n"
            else
                printf "finalization_steps=none\n"
            end
        else if contains -- $__WORKSPACE_FINALIZATION_MODE solo wide tall auto; and test "$WORKSPACE_SKIP_FINALIZATION" != 1
            workspace_finalize_mode $__WORKSPACE_FINALIZATION_MODE
            set final_status $status
        end

        set -e __WORKSPACE_FINALIZATION_MODE
        set -e __WORKSPACE_FINALIZATION_DEPTH
    end

    if test $body_status -ne 0
        return $body_status
    end
    return $final_status
end

function workspace_run_public_workspace_entry --description "Route a legacy public workspace command through the guarded CLI"
    argparse 'workspace=' 'mode=' 'command=' -- $argv
    or return 1

    if not set -q _flag_workspace; or not string match -qr '^[a-z][a-z0-9_]*$' -- $_flag_workspace
        echo "usage: workspace_run_public_workspace_entry --workspace <id> --mode <solo|wide|tall> --command <function> -- [args...]" >&2
        return 2
    end
    if not set -q _flag_mode; or not contains -- $_flag_mode solo wide tall
        echo "usage: workspace_run_public_workspace_entry --workspace <id> --mode <solo|wide|tall> --command <function> -- [args...]" >&2
        return 2
    end
    if not set -q _flag_command; or not functions -q $_flag_command
        echo "usage: workspace_run_public_workspace_entry --workspace <id> --mode <solo|wide|tall> --command <function> -- [args...]" >&2
        return 2
    end

    if test "$SPACEWRIGHT_CONFIG_DISABLE" != 1
        and not set -q SPACEWRIGHT_EXECUTION_ENVELOPE
        and test -x "$SPACEWRIGHT_PACKAGE_ROOT/bin/spacewright"
        command "$SPACEWRIGHT_PACKAGE_ROOT/bin/spacewright" workspace $_flag_workspace $_flag_mode $argv
        return $status
    end

    set -lx WORKSPACE_SKIP_FINALIZATION 1
    workspace_run_finalized_entry --mode $_flag_mode --command $_flag_command -- $argv
end

function workspace_run_public_mode_entry --description "Route a legacy public mode command through the guarded CLI"
    argparse 'mode=' 'command=' -- $argv
    or return 1

    if not set -q _flag_mode; or not contains -- $_flag_mode solo wide tall
        echo "usage: workspace_run_public_mode_entry --mode <solo|wide|tall> --command <function> -- [args...]" >&2
        return 2
    end
    if not set -q _flag_command; or not functions -q $_flag_command
        echo "usage: workspace_run_public_mode_entry --mode <solo|wide|tall> --command <function> -- [args...]" >&2
        return 2
    end

    if test "$SPACEWRIGHT_CONFIG_DISABLE" != 1
        and not set -q SPACEWRIGHT_EXECUTION_ENVELOPE
        and test -x "$SPACEWRIGHT_PACKAGE_ROOT/bin/spacewright"
        command "$SPACEWRIGHT_PACKAGE_ROOT/bin/spacewright" mode $_flag_mode $argv
        return $status
    end

    workspace_run_finalized_entry --mode $_flag_mode --command $_flag_command -- $argv
end
