#!/bin/sh
# Removes AI attribution lines (Co-authored-by: Claude ..., Generated with [Claude Code] ...) from the commit message
# file $1. hook.sh reads it in for commit-msg; Git 2.54 and later also run it through the configuration
# (hook.sandbox-attribution), which a repo's own core.hooksPath (husky) does not switch off.
if [ -n "$1" ] && [ -f "$1" ]; then
  # No sed -i (it leaves files in mapped folders) and no rename over the message: write it back in place.
  tmp="$1.attribution"
  if sed -E @ATTRIBUTION_SED@ "$1" > "$tmp"; then cat "$tmp" > "$1"; fi
  rm -f "$tmp"
fi
