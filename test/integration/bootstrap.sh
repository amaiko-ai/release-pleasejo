#!/usr/bin/env bash
#
# Bootstrap a disposable Forgejo instance with a fixture repository, and print
# an API token on stdout.
#
#   TOKEN=$(./test/integration/bootstrap.sh)
#
# Everything human-readable goes to stderr, so the line above captures the
# token and nothing else. The full environment block is also written to
# test/integration/.env for the test runner to source.
#
# Re-running is safe: the fixture repository is deleted and rebuilt, so the
# history is whatever this script says it is rather than whatever the last run
# plus a half-finished experiment left behind.

set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
COMPOSE_FILE="${REPO_ROOT}/docker-compose.test.yml"

FORGEJO_HTTP_PORT="${FORGEJO_HTTP_PORT:-3939}"
FORGEJO_CONTAINER="${FORGEJO_CONTAINER:-release-pleasejo-forgejo}"
FORGEJO_HOST="${FORGEJO_HOST:-http://localhost:${FORGEJO_HTTP_PORT}}"

ADMIN_USER="${FORGEJO_ADMIN_USER:-release-please-bot}"
ADMIN_EMAIL="${FORGEJO_ADMIN_EMAIL:-release-please-bot@example.invalid}"
# Not a secret. This instance is disposable, listens on localhost and is wiped
# by `docker compose down -v`. A random password here would only mean nobody
# can log into the web UI to see why a test failed.
ADMIN_PASSWORD="${FORGEJO_ADMIN_PASSWORD:-fixture-password-not-a-secret}"

FIXTURE_REPO="${FORGEJO_TEST_REPO:-fixture}"
DEFAULT_BRANCH="${FORGEJO_TEST_BRANCH:-main}"

# Must exceed Forgejo's api.MAX_RESPONSE_ITEMS (50) so the history spans more
# than one page. See the padding block below for why that matters.
FIXTURE_PADDING_COMMITS="${FIXTURE_PADDING_COMMITS:-55}"

# Deliberately the real minimum rather than "all". If release-pleasejo grows a
# call that needs a scope beyond these, it should fail here -- in a test we can
# read -- instead of as a 403 against somebody's production instance.
TOKEN_SCOPES="${FORGEJO_TOKEN_SCOPES:-write:repository,write:issue,write:user}"

ENV_FILE="${SCRIPT_DIR}/.env"

# Fixed timestamps make the fixture's commit SHAs byte-reproducible: same
# content, same parents, same author/committer identity and date give the same
# hash on every run and on every machine. Tests can therefore compare SHAs
# across runs. Move this and every SHA moves.
FIXTURE_EPOCH="2026-01-01T00:00:00+00:00"

usage() {
  cat >&2 <<'USAGE'
usage: bootstrap.sh [--no-up] [--print-env] [--help]

  --no-up      Do not start docker compose; fail if Forgejo is not already up.
  --print-env  Print the whole environment block on stdout instead of just the
               token. Useful as: eval "$(bootstrap.sh --print-env)"

Environment overrides: FORGEJO_HTTP_PORT, FORGEJO_HOST, FORGEJO_CONTAINER,
FORGEJO_ADMIN_USER, FORGEJO_ADMIN_EMAIL, FORGEJO_ADMIN_PASSWORD,
FORGEJO_TEST_REPO, FORGEJO_TEST_BRANCH, FORGEJO_TOKEN_SCOPES, FORGEJO_VERSION.
USAGE
}

DO_UP=1
PRINT_ENV=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-up) DO_UP=0 ;;
    --print-env) PRINT_ENV=1 ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; usage; exit 2 ;;
  esac
  shift
done

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

# `forgejo` inside the container must run as the git user. Running it as root
# leaves root-owned files in /data that the server then cannot write.
forgejo_cli() {
  docker exec -u git "${FORGEJO_CONTAINER}" forgejo "$@"
}

# curl against the API with the admin token. Prints the body; returns non-zero
# on any status outside 2xx, with the body and status on stderr, because a
# silent failure here shows up later as an incomprehensible git error.
api() {
  api_method="$1"; api_path="$2"; api_body="${3:-}"
  api_out="$(mktemp)"
  if [ -n "${api_body}" ]; then
    api_code="$(curl -sS -o "${api_out}" -w '%{http_code}' \
      -X "${api_method}" \
      -H "Authorization: token ${TOKEN}" \
      -H 'Content-Type: application/json' \
      -d "${api_body}" \
      "${FORGEJO_HOST}/api/v1${api_path}")"
  else
    api_code="$(curl -sS -o "${api_out}" -w '%{http_code}' \
      -X "${api_method}" \
      -H "Authorization: token ${TOKEN}" \
      "${FORGEJO_HOST}/api/v1${api_path}")"
  fi
  if [ "${api_code}" -lt 200 ] || [ "${api_code}" -ge 300 ]; then
    printf 'API %s %s -> %s\n' "${api_method}" "${api_path}" "${api_code}" >&2
    cat "${api_out}" >&2
    rm -f "${api_out}"
    return 1
  fi
  cat "${api_out}"
  rm -f "${api_out}"
}

# Forgejo makes a pushed branch visible to the pull-request API asynchronously.
# Creating a PR immediately after the push races that, and loses often enough to
# matter: 16.0.3 won the race on every run, 15.0.7 lost it on the first, and the
# failure is a bare `404 The target couldn't be found` that says nothing about
# the head branch being the missing target. Poll until the branch is readable
# rather than sleeping and hoping.
wait_for_branch() {
  wait_branch="$1"
  wait_deadline=$(( $(date +%s) + 30 ))
  while :; do
    if curl -sS -o /dev/null -w '%{http_code}' \
         -H "Authorization: token ${TOKEN}" \
         "${FORGEJO_HOST}/api/v1/repos/${ADMIN_USER}/${FIXTURE_REPO}/branches/${wait_branch}" \
         | grep -qx 200; then
      return 0
    fi
    [ "$(date +%s)" -lt "${wait_deadline}" ] || die "branch ${wait_branch} never appeared in the API"
    sleep 0.5
  done
}

require_cmd docker
require_cmd curl
require_cmd git
# jq is used to read PR numbers and commit SHAs out of API responses. Grepping
# JSON with a regex works right up until a commit message contains a brace.
require_cmd jq

# ---------------------------------------------------------------------------
# 1. Bring the server up and wait for it to actually be ready
# ---------------------------------------------------------------------------

if [ "${DO_UP}" -eq 1 ]; then
  [ -f "${COMPOSE_FILE}" ] || die "compose file not found: ${COMPOSE_FILE}"
  log "starting Forgejo (docker compose up -d --wait)"
  docker compose -f "${COMPOSE_FILE}" up -d --wait >&2
fi

# `up --wait` already gates on the compose healthcheck, but this script must
# also work with --no-up, and a container that died after becoming healthy
# still satisfies compose. Poll the readiness endpoint ourselves.
#
# /api/healthz reports on the database and the cache, not merely on the socket
# being open, so "pass" means Forgejo can actually serve API calls. A `sleep 30`
# here would be both slower on a warm machine and wrong on a cold one.
log "waiting for ${FORGEJO_HOST}/api/healthz"
health_deadline=$(( $(date +%s) + 120 ))
while :; do
  if health_body="$(curl -sS --max-time 5 "${FORGEJO_HOST}/api/healthz" 2>/dev/null)" \
     && printf '%s' "${health_body}" | jq -e '.status == "pass"' >/dev/null 2>&1; then
    break
  fi
  if [ "$(date +%s)" -ge "${health_deadline}" ]; then
    docker compose -f "${COMPOSE_FILE}" logs --tail=50 >&2 || true
    die "Forgejo did not become healthy within 120s"
  fi
  sleep 1
done
log "Forgejo is healthy: $(curl -sS "${FORGEJO_HOST}/api/v1/version" | jq -r .version)"

# ---------------------------------------------------------------------------
# 2. Admin user
# ---------------------------------------------------------------------------

# `admin user create` fails on an existing username, so ask first rather than
# swallowing an error whose text is the only way to tell "already there" from
# "the database is broken".
if forgejo_cli admin user list 2>/dev/null | awk '{print $2}' | grep -qx "${ADMIN_USER}"; then
  log "admin user ${ADMIN_USER} already exists"
else
  log "creating admin user ${ADMIN_USER}"
  forgejo_cli admin user create \
    --admin \
    --username "${ADMIN_USER}" \
    --password "${ADMIN_PASSWORD}" \
    --email "${ADMIN_EMAIL}" \
    --must-change-password=false >&2
fi

# ---------------------------------------------------------------------------
# 3. API token
# ---------------------------------------------------------------------------

# Forgejo stores token hashes, so an existing token's value cannot be read
# back; the only idempotent option is to mint a fresh one under a name that has
# not been used yet. Token names are unique per user, hence the timestamp.
TOKEN_NAME="release-pleasejo-$(date +%s)"
log "minting token ${TOKEN_NAME} (scopes: ${TOKEN_SCOPES})"
TOKEN="$(forgejo_cli admin user generate-access-token \
  --username "${ADMIN_USER}" \
  --token-name "${TOKEN_NAME}" \
  --scopes "${TOKEN_SCOPES}" \
  --raw)"
TOKEN="$(printf '%s' "${TOKEN}" | tr -d '\r\n')"
[ -n "${TOKEN}" ] || die "failed to mint an access token"

# ---------------------------------------------------------------------------
# 4. Fixture repository
# ---------------------------------------------------------------------------

# Delete first. The fixture's value is that its history is exactly what this
# script describes; reusing a repo from a previous run would let a stale commit
# quietly satisfy or break a test.
if curl -sS -o /dev/null -w '%{http_code}' \
     -H "Authorization: token ${TOKEN}" \
     "${FORGEJO_HOST}/api/v1/repos/${ADMIN_USER}/${FIXTURE_REPO}" | grep -qx 200; then
  log "deleting existing ${ADMIN_USER}/${FIXTURE_REPO}"
  api DELETE "/repos/${ADMIN_USER}/${FIXTURE_REPO}" >/dev/null
fi

log "creating ${ADMIN_USER}/${FIXTURE_REPO}"
api POST /user/repos "$(jq -nc \
  --arg name "${FIXTURE_REPO}" \
  --arg branch "${DEFAULT_BRANCH}" \
  '{name: $name, default_branch: $branch, auto_init: false, private: false}')" >/dev/null

# ---------------------------------------------------------------------------
# 5. Fixture history
# ---------------------------------------------------------------------------

WORKDIR="$(mktemp -d)"
cleanup() { rm -rf "${WORKDIR}"; }
trap cleanup EXIT

# Isolate from the caller's git configuration entirely. Without this, a global
# `commit.gpgsign = true` (common, and the default in several setups) both
# breaks SHA reproducibility and fails outright when no key is loaded.
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME="Fixture Author"
export GIT_AUTHOR_EMAIL="fixture@example.invalid"
export GIT_COMMITTER_NAME="Fixture Author"
export GIT_COMMITTER_EMAIL="fixture@example.invalid"

# Keep the token out of argv and out of .git/config: a credential store file in
# the temp dir is consulted by git and removed with the trap above.
CRED_FILE="${WORKDIR}/.git-credentials"
umask 077
printf 'http://%s:%s@%s\n' \
  "${ADMIN_USER}" "${TOKEN}" "${FORGEJO_HOST#http://}" > "${CRED_FILE}"

GIT_DIR_PATH="${WORKDIR}/fixture"
mkdir -p "${GIT_DIR_PATH}"
git -C "${GIT_DIR_PATH}" init -q -b "${DEFAULT_BRANCH}"
git -C "${GIT_DIR_PATH}" config commit.gpgsign false
git -C "${GIT_DIR_PATH}" config tag.gpgsign false
git -C "${GIT_DIR_PATH}" config credential.helper "store --file=${CRED_FILE}"
git -C "${GIT_DIR_PATH}" remote add origin \
  "${FORGEJO_HOST}/${ADMIN_USER}/${FIXTURE_REPO}.git"

# Commit N happens N hours after FIXTURE_EPOCH, so ordering is unambiguous and
# every run produces identical timestamps.
COMMIT_N=0
commit() {
  COMMIT_N=$((COMMIT_N + 1))
  commit_date="$(date -u -d "${FIXTURE_EPOCH} + ${COMMIT_N} hours" +%Y-%m-%dT%H:%M:%S%:z)"
  GIT_AUTHOR_DATE="${commit_date}" GIT_COMMITTER_DATE="${commit_date}" \
    git -C "${GIT_DIR_PATH}" commit -q --no-verify -F - <<< "$1"
}

add() {
  mkdir -p "$(dirname -- "${GIT_DIR_PATH}/$1")"
  cat > "${GIT_DIR_PATH}/$1"
  git -C "${GIT_DIR_PATH}" add -- "$1"
}

sha_of() { git -C "${GIT_DIR_PATH}" rev-parse "$1"; }

log "building fixture history"

# -- C1: scaffolding. Three packages, so "this commit touched one package" is a
#        statement with content.
add README.md <<'EOF'
# release-pleasejo fixture

Generated by test/integration/bootstrap.sh. Do not edit by hand.
EOF
add release-please-config.json <<'EOF'
{
  "packages": {
    "packages/alpha": {"release-type": "node"},
    "packages/beta": {"release-type": "node"},
    "packages/gamma": {"release-type": "node"}
  }
}
EOF
add .release-please-manifest.json <<'EOF'
{
  "packages/alpha": "1.0.0",
  "packages/beta": "0.1.0",
  "packages/gamma": "0.1.0"
}
EOF
add packages/alpha/package.json <<'EOF'
{"name": "@fixture/alpha", "version": "1.0.0"}
EOF
add packages/beta/package.json <<'EOF'
{"name": "@fixture/beta", "version": "0.1.0"}
EOF
add packages/gamma/package.json <<'EOF'
{"name": "@fixture/gamma", "version": "0.1.0"}
EOF
commit 'chore: bootstrap the fixture monorepo'
SHA_ROOT="$(sha_of HEAD)"

# -- Padding. Forgejo clamps `limit` to api.MAX_RESPONSE_ITEMS (50 by default,
#    and the compose file deliberately leaves it there). A fixture that fits in
#    one page cannot tell a working paginator from a broken one: both return
#    the whole history on the first request. These commits push the total past
#    the clamp.
#
#    They sit between the root commit and the interesting history on purpose.
#    Walking back from HEAD reaches the merge commits and the multi-package
#    commit immediately, so ordinary tests stay cheap; only a walk to the root
#    crosses a page boundary, and that walk is the pagination test.
#
#    They touch padding/ rather than packages/, so they cannot perturb any
#    assertion about which package a commit belongs to.
log "adding ${FIXTURE_PADDING_COMMITS} padding commits to cross the page clamp"
padding_i=1
while [ "${padding_i}" -le "${FIXTURE_PADDING_COMMITS}" ]; do
  printf 'padding %s\n' "${padding_i}" | add "padding/$(printf '%03d' "${padding_i}").txt"
  commit "chore: fixture padding ${padding_i}"
  padding_i=$((padding_i + 1))
done

# -- C2/C3: one conventional commit per package, the ordinary case.
add packages/alpha/src/greeting.js <<'EOF'
module.exports = () => 'hello';
EOF
commit 'feat(alpha): add a greeting helper'
SHA_FEAT_ALPHA="$(sha_of HEAD)"

add packages/beta/src/parse.js <<'EOF'
module.exports = input => (input ?? '').trim();
EOF
commit 'fix(beta): treat a missing input as empty'
SHA_FIX_BETA="$(sha_of HEAD)"

# -- C4: one commit, two packages. release-please must attribute it to both
#        alpha and beta; a `files` list that collapses to one path (or to the
#        whole tree) is a bug this commit exposes.
add packages/alpha/package.json <<'EOF'
{"name": "@fixture/alpha", "version": "1.0.0", "dependencies": {"shared": "^2.0.0"}}
EOF
add packages/beta/package.json <<'EOF'
{"name": "@fixture/beta", "version": "0.1.0", "dependencies": {"shared": "^2.0.0"}}
EOF
commit 'chore(deps): bump shared to ^2.0.0 in alpha and beta'
SHA_MULTI_PACKAGE="$(sha_of HEAD)"

# -- C5: breaking change, expressed with both `!` and a footer, because
#        release-please parses them by different code paths.
add packages/gamma/src/index.js <<'EOF'
module.exports = {start: () => 'started'};
EOF
commit 'feat(gamma)!: replace run() with start()

BREAKING CHANGE: gamma no longer exports run(); call start() instead.'
SHA_BREAKING="$(sha_of HEAD)"

git -C "${GIT_DIR_PATH}" tag "alpha-v1.0.0" "${SHA_FEAT_ALPHA}"
git -C "${GIT_DIR_PATH}" tag "beta-v0.1.0" "${SHA_FIX_BETA}"

# -- C6..C8: a local --no-ff merge.
#
#    THIS IS THE POINT OF THE FIXTURE. release-please decides which packages to
#    release from the file list of each merge commit. If Forgejo reports the
#    merge commit's full tree rather than its diff against the first parent,
#    every package looks touched and release-please cuts a release for all
#    three. The branch below touches ONLY packages/alpha, while beta and gamma
#    files exist and are unchanged, so the difference is visible.
#
#    Checked against a live Forgejo (Codeberg, 16.0.0-dev) before writing this:
#    the API returned the first-parent diff, 2 files out of a 3-file tree, for
#    merge commit Codeberg/Community@9d209f30. It also returned
#    stats={total:0,additions:0,deletions:0} for that same commit -- so `stats`
#    is useless on merges even though `files` is not. Both claims deserve a
#    test against the pinned release, which is what this fixture is for.
git -C "${GIT_DIR_PATH}" checkout -q -b fixture/local-merge
add packages/alpha/src/farewell.js <<'EOF'
module.exports = () => 'goodbye';
EOF
commit 'feat(alpha): add a farewell helper'
SHA_MERGED_BRANCH_TIP="$(sha_of HEAD)"

git -C "${GIT_DIR_PATH}" checkout -q "${DEFAULT_BRANCH}"
add README.md <<'EOF'
# release-pleasejo fixture

Generated by test/integration/bootstrap.sh. Do not edit by hand.

Three packages live under packages/. Their histories differ on purpose.
EOF
commit 'docs: describe the fixture packages'

# Without this commit on main the merge would fast-forward and produce no merge
# commit at all -- the fixture would silently stop testing the thing it exists
# to test.
COMMIT_N=$((COMMIT_N + 1))
merge_date="$(date -u -d "${FIXTURE_EPOCH} + ${COMMIT_N} hours" +%Y-%m-%dT%H:%M:%S%:z)"
GIT_AUTHOR_DATE="${merge_date}" GIT_COMMITTER_DATE="${merge_date}" \
  git -C "${GIT_DIR_PATH}" merge -q --no-ff --no-verify \
    -m "Merge branch 'fixture/local-merge' into ${DEFAULT_BRANCH}" \
    fixture/local-merge
SHA_LOCAL_MERGE="$(sha_of HEAD)"

log "pushing ${DEFAULT_BRANCH} and tags"
git -C "${GIT_DIR_PATH}" push -q origin \
  "${DEFAULT_BRANCH}" fixture/local-merge --tags >&2
wait_for_branch "${DEFAULT_BRANCH}"

# -- C9: a branch merged through Forgejo's own API, so the merge commit is one
#        Forgejo generated (different message shape, `Reviewed-on:` trailer)
#        rather than one git produced locally. Real users' history looks like
#        this, not like the merge above.
git -C "${GIT_DIR_PATH}" checkout -q -b fixture/api-merge
add packages/beta/src/version.js <<'EOF'
module.exports = '0.1.1';
EOF
commit 'fix(beta): correct the reported version constant'
git -C "${GIT_DIR_PATH}" push -q origin fixture/api-merge >&2
wait_for_branch fixture/api-merge

log "opening and merging a pull request through the API"
MERGED_PR="$(api POST "/repos/${ADMIN_USER}/${FIXTURE_REPO}/pulls" "$(jq -nc \
  --arg base "${DEFAULT_BRANCH}" \
  '{head: "fixture/api-merge", base: $base,
    title: "fix(beta): correct the reported version constant",
    body: "Fixture pull request merged through the Forgejo API."}')" \
  | jq -r .number)"
[ "${MERGED_PR}" -gt 0 ] 2>/dev/null || die "could not read the merged PR number"

# Do=merge forces a merge commit even when a fast-forward is possible; "rebase"
# or "squash" would leave nothing for the merge-commit tests to look at.
api POST "/repos/${ADMIN_USER}/${FIXTURE_REPO}/pulls/${MERGED_PR}/merge" \
  '{"Do": "merge"}' >/dev/null

SHA_API_MERGE="$(api GET "/repos/${ADMIN_USER}/${FIXTURE_REPO}/branches/${DEFAULT_BRANCH}" \
  | jq -r .commit.id)"

# -- C10: an unmerged branch and an open pull request, so pullRequestIterator
#         has something to return for status=OPEN as well as MERGED.
git -C "${GIT_DIR_PATH}" checkout -q "${DEFAULT_BRANCH}"
git -C "${GIT_DIR_PATH}" checkout -q -b fixture/open-pr
add packages/gamma/src/helper.js <<'EOF'
module.exports = () => 'not released yet';
EOF
commit 'feat(gamma): add an unreleased helper'
git -C "${GIT_DIR_PATH}" push -q origin fixture/open-pr >&2
wait_for_branch fixture/open-pr

OPEN_PR="$(api POST "/repos/${ADMIN_USER}/${FIXTURE_REPO}/pulls" "$(jq -nc \
  --arg base "${DEFAULT_BRANCH}" \
  '{head: "fixture/open-pr", base: $base,
    title: "feat(gamma): add an unreleased helper",
    body: "Fixture pull request left open on purpose."}')" \
  | jq -r .number)"
[ "${OPEN_PR}" -gt 0 ] 2>/dev/null || die "could not read the open PR number"

# ---------------------------------------------------------------------------
# 6. Releases
# ---------------------------------------------------------------------------

# Tags alone are not releases in Forgejo, and release-please's releaseIterator
# reads releases while its tagIterator reads tags. Give both something to find,
# and leave alpha-v1.0.0 / beta-v0.1.0 as tags that DO have releases so a test
# can tell the two iterators apart.
log "creating releases"
for release_tag in alpha-v1.0.0 beta-v0.1.0; do
  api POST "/repos/${ADMIN_USER}/${FIXTURE_REPO}/releases" "$(jq -nc \
    --arg tag "${release_tag}" \
    '{tag_name: $tag, name: $tag, body: "Fixture release for \($tag).",
      draft: false, prerelease: false}')" >/dev/null
done

# ---------------------------------------------------------------------------
# 7. Report
# ---------------------------------------------------------------------------

# The number of commits reachable from the default branch, so a pagination
# test can assert it walked the whole history rather than one page of it.
# Forgejo returns the full count in X-Total even when limit=1, so this costs
# one request rather than a walk of the history.
#
# It must be a GET with the body discarded, not a HEAD: /repos/{o}/{r}/commits
# answers HEAD with `405 Method Not Allowed, Allow: GET` (verified on 16.0.3),
# and a 405 carries no X-Total, so `curl -I` reports nothing at all.
MAIN_COMMIT_COUNT="$(curl -sS -o /dev/null -D - \
  -H "Authorization: token ${TOKEN}" \
  "${FORGEJO_HOST}/api/v1/repos/${ADMIN_USER}/${FIXTURE_REPO}/commits?limit=1" \
  | tr -d '\r' | awk 'tolower($1) == "x-total:" {print $2}')"
[ -n "${MAIN_COMMIT_COUNT}" ] || die "could not read X-Total from the commits endpoint"

write_env() {
  cat <<ENVEOF
FORGEJO_TEST_HOST=${FORGEJO_HOST}
FORGEJO_TEST_TOKEN=${TOKEN}
FORGEJO_TEST_OWNER=${ADMIN_USER}
FORGEJO_TEST_REPO=${FIXTURE_REPO}
FORGEJO_TEST_BRANCH=${DEFAULT_BRANCH}
FORGEJO_TEST_ROOT_SHA=${SHA_ROOT}
FORGEJO_TEST_FEAT_ALPHA_SHA=${SHA_FEAT_ALPHA}
FORGEJO_TEST_FIX_BETA_SHA=${SHA_FIX_BETA}
FORGEJO_TEST_MULTI_PACKAGE_SHA=${SHA_MULTI_PACKAGE}
FORGEJO_TEST_BREAKING_SHA=${SHA_BREAKING}
FORGEJO_TEST_LOCAL_MERGE_SHA=${SHA_LOCAL_MERGE}
FORGEJO_TEST_MERGED_BRANCH_TIP_SHA=${SHA_MERGED_BRANCH_TIP}
FORGEJO_TEST_API_MERGE_SHA=${SHA_API_MERGE}
FORGEJO_TEST_MERGED_PR=${MERGED_PR}
FORGEJO_TEST_OPEN_PR=${OPEN_PR}
FORGEJO_TEST_MAIN_COMMIT_COUNT=${MAIN_COMMIT_COUNT}
ENVEOF
}

write_env > "${ENV_FILE}"
chmod 600 "${ENV_FILE}"
log "wrote ${ENV_FILE}"
log "fixture ready: ${FORGEJO_HOST}/${ADMIN_USER}/${FIXTURE_REPO}"
log "web UI login: ${ADMIN_USER} / ${ADMIN_PASSWORD}"

if [ "${PRINT_ENV}" -eq 1 ]; then
  write_env
else
  # The contract: stdout is the token and nothing else.
  printf '%s\n' "${TOKEN}"
fi
