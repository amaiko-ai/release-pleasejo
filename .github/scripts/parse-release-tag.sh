#!/usr/bin/env bash
# Validate a release tag and print its parts as key=value lines.
#
# Used by publish-image.yml (on the real input) and ci.yml (on the newest tag
# in the repo), so the two cannot drift apart. release-please-config.json does
# not set include-component-in-tag=false, so real tags carry the component:
# release-pleasejo-v1.0.0. Stable releases only; no other prefix is accepted.
#
# Usage: TAG=release-pleasejo-v1.2.3 parse-release-tag.sh
set -euo pipefail

re='^release-pleasejo-v([0-9]+)\.([0-9]+)\.([0-9]+)$'
if [[ ! "${TAG:-}" =~ $re ]]; then
  echo "::error::tag '${TAG:-}' does not match $re" >&2
  exit 1
fi
echo "version=${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.${BASH_REMATCH[3]}"
echo "minor_tag=${BASH_REMATCH[1]}.${BASH_REMATCH[2]}"
echo "major_tag=${BASH_REMATCH[1]}"
