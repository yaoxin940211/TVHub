#!/bin/sh
set -eu
# Finder and service managers can start this script from an unrelated directory.
case "$0" in
  */*) CDPATH= cd -P -- "${0%/*}" ;;
esac
export PATH="$PWD/runtime${PATH:+:$PATH}"
exec "$PWD/runtime/node" "$PWD/runtime/server.cjs" "$@"
