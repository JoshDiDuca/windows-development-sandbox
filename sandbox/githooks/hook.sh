#!/bin/sh
# One git hook of the sandbox, for a Git older than 2.54 (it knows no hooks in the configuration). Every standard hook
# name is a copy of this file (the sandbox writes them into the folder core.hooksPath points at), so a global hooksPath
# does not silence the hooks of a repo: after its own work this runs the repo's own hook of the same name with the same
# arguments and input, and ends with that hook's exit code.
name=${0##*/}

if [ "$name" = commit-msg ]; then . "${0%/*}/strip-attribution"; fi

common=$(git rev-parse --git-common-dir 2>/dev/null) || common=
own="$common/hooks/$name"
if [ -n "$common" ] && [ -f "$own" ] && [ -x "$own" ]; then
  exec "$own" "$@"
fi
exit 0
