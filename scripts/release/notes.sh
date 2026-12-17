#!/usr/bin/env bash
# Prints the notes of the GitHub release of VERSION, tagged vVERSION at the commit TARGET:
# - what it adds: the message body of the commit that set VERSION in package.json, or the file SUMMARY when given;
# - with IMAGE set, the docker run line of its image IMAGE:VERSION;
# - every commit since the release before it, the nearest v* tag behind TARGET, folded, and a link to the full diff.
# Write the body of a version commit as Markdown with one sentence per line, since a release shows every line break.
# Usage: scripts/release/notes.sh VERSION TARGET [SUMMARY]
set -euo pipefail

version=$1
target=$2
summary=${3:-}
repo=https://github.com/${GITHUB_REPOSITORY:-DanielChahine0/aws-cloud-practitioner-study}

if [ -n "$summary" ]; then
  cat "$summary"
else
  printf '%s\n' "$(git log -1 --format=%b -G'"version"' "$target" -- package.json)"
fi

if [ -n "${IMAGE:-}" ]; then
  printf "\nRun it on your machine with \`docker run --rm -p 4173:4173 %s:%s\`, then open http://localhost:4173.\n" \
    "$IMAGE" "$version"
fi

previous=$(git describe --tags --abbrev=0 --match 'v*' "$target^" 2> /dev/null || true)
range=${previous:+$previous..}$target
count=$(git rev-list --count --no-merges "$range")
printf '\n<details><summary>%s commits%s</summary>\n\n' "$count" "${previous:+ since ${previous#v}}"
git log --reverse --no-merges --format='- %s' "$range"
printf '\n</details>\n'
if [ -n "$previous" ]; then
  printf '\nFull changes: %s/compare/%s...v%s\n' "$repo" "$previous" "$version"
fi
