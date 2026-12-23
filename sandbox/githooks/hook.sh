#!/bin/sh
# One git hook of the sandbox. Every standard hook name is a copy of this file (the sandbox writes them into the folder
# core.hooksPath points at), so a global hooksPath does not silence the hooks of a repo: after its own work this runs
# the repo's own hook of the same name with the same arguments and input, and ends with that hook's exit code.
# commit-msg also removes AI attribution lines (Co-authored-by: Claude ..., Generated with [Claude Code] ...) first.
name=${0##*/}

if [ "$name" = commit-msg ] && [ -n "$1" ] && [ -f "$1" ]; then
  # No sed -i (it leaves files in mapped folders) and no rename over the message: write it back in place.
  tmp="$1.attribution"
  if sed -E @ATTRIBUTION_SED@ "$1" > "$tmp"; then cat "$tmp" > "$1"; fi
  rm -f "$tmp"
fi

common=$(git rev-parse --git-common-dir 2>/dev/null) || common=
own="$common/hooks/$name"
if [ -n "$common" ] && [ -f "$own" ] && [ -x "$own" ]; then
  exec "$own" "$@"
fi
exit 0
