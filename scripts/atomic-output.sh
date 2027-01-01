#!/bin/sh
# Append the output path to a local compiler command. A failed or concurrent
# build must never truncate an artifact already mapped by another process.
set -eu
dest=$1
shift
dir=$(dirname "$dest")
mkdir -p "$dir"
stage=$(mktemp -d "$dir/.build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
# Compilers such as scalac use the suffix to choose their output format.
file="$stage/${dest##*/}"
"$@" "$file"
test -f "$file" && test -s "$file" || exit 1
mv -f "$file" "$dest"
