# Integration tests against a real Forgejo

Every other file in this package is written against an assumption about how
Forgejo's REST API behaves. Unit tests with `nock` cannot check those
assumptions — a mock only proves we can predict our own mock. This directory
runs a real, pinned Forgejo in a container, builds a fixture repository whose
history is designed to break the assumptions if they are wrong, and lets the
test suite point at it.

## Prerequisites

- `docker` with the Compose plugin (`docker compose version` ≥ v2)
- `curl`, `git`, `jq`
- Ports: `3939` on the host (override with `FORGEJO_HTTP_PORT`)

## Running it

From the repository root:

```bash
TOKEN=$(./test/integration/bootstrap.sh)
```

That is the whole thing. `bootstrap.sh` starts the container if it is not
already up, waits for `/api/healthz` to report `pass`, creates the admin user,
mints a token, and rebuilds the fixture repository from scratch.

Everything human-readable goes to **stderr**; **stdout is the token and nothing
else**, so the capture above is safe. The script also writes
`test/integration/.env` (mode 600, already covered by the repo's `.gitignore`)
with the full environment block:

```
FORGEJO_TEST_HOST=http://localhost:3939
FORGEJO_TEST_TOKEN=…
FORGEJO_TEST_OWNER=release-please-bot
FORGEJO_TEST_REPO=fixture
FORGEJO_TEST_BRANCH=main
FORGEJO_TEST_ROOT_SHA=…                  # the initial commit
FORGEJO_TEST_FEAT_ALPHA_SHA=…            # feat(alpha), tagged alpha-v1.0.0
FORGEJO_TEST_FIX_BETA_SHA=…              # fix(beta), tagged beta-v0.1.0
FORGEJO_TEST_MULTI_PACKAGE_SHA=…         # one commit, two packages
FORGEJO_TEST_BREAKING_SHA=…              # feat!: with a BREAKING CHANGE footer
FORGEJO_TEST_LOCAL_MERGE_SHA=…           # git merge --no-ff
FORGEJO_TEST_MERGED_BRANCH_TIP_SHA=…     # second parent of the merge above
FORGEJO_TEST_API_MERGE_SHA=…             # merge commit Forgejo generated
FORGEJO_TEST_MERGED_PR=1
FORGEJO_TEST_OPEN_PR=2
FORGEJO_TEST_MAIN_COMMIT_COUNT=65
```

Point the tests at it by sourcing that file, or by using `--print-env`:

```bash
set -a; . ./test/integration/.env; set +a   # from a shell
eval "$(./test/integration/bootstrap.sh --print-env)"
```

From `vitest.integration.config.ts`, load `test/integration/.env` in
`globalSetup` and construct the `ForgejoClient` from `FORGEJO_TEST_HOST`,
`FORGEJO_TEST_OWNER`, `FORGEJO_TEST_REPO` and `FORGEJO_TEST_TOKEN` — the four
fields `ForgejoClientOptions` needs. A suite that finds no `.env` should skip
rather than fail, so `pnpm test` stays useful without Docker.

Tear down completely:

```bash
docker compose -f docker-compose.test.yml down -v
```

`-v` matters. The named volume holds the SQLite database and every repository;
without it the next run inherits the last one's state.

## The fixture history

65 commits on `main`, two branches, two pull requests, two releases:

```
chore: bootstrap the fixture monorepo          <- ROOT_SHA; creates 3 packages
chore: fixture padding 1 … 55                  <- pushes the history past one API page
feat(alpha): add a greeting helper             <- FEAT_ALPHA_SHA, tag alpha-v1.0.0
fix(beta): treat a missing input as empty      <- FIX_BETA_SHA, tag beta-v0.1.0
chore(deps): bump shared … in alpha and beta   <- MULTI_PACKAGE_SHA: 2 packages, 1 commit
feat(gamma)!: replace run() with start()       <- BREAKING_SHA: `!` and a footer
docs: describe the fixture packages
Merge branch 'fixture/local-merge' into main   <- LOCAL_MERGE_SHA: git-made, alpha only
fix(beta): correct the reported version …      <- merged through the API as PR #1
Merge pull request … (Forgejo-generated)       <- API_MERGE_SHA: beta only
```

`fixture/open-pr` stays unmerged as PR #2, so `pullRequestIterator` has
something to return for both `OPEN` and `MERGED`.

Commit SHAs are **reproducible**. The script pins author and committer identity
and derives each commit's timestamp from a fixed epoch, and it isolates itself
from your git config (`GIT_CONFIG_GLOBAL=/dev/null`) so a global
`commit.gpgsign = true` cannot perturb them. Re-running produces byte-identical
SHAs for everything except `FORGEJO_TEST_API_MERGE_SHA` — that commit is made by
Forgejo, which stamps it with wall-clock time. Verified by running the script
twice and diffing.

Prefer reading SHAs from `.env` over hardcoding them in tests. They are stable
across runs, but they are not stable across edits to the fixture, and a test
that hardcodes one fails with `expected 'a81722c…' to be 'bf17f27…'` rather than
with anything a reader can act on.

## What it proves

### The merge-commit question

This is why the fixture exists. release-please decides which packages to release
from the list of files each merge commit touched. If Forgejo reported a merge
commit's **whole tree** instead of its **diff against the first parent**, every
package would look modified and release-please would cut a release for all of
them — silently, correctly-looking, and completely wrong.

`fixture/local-merge` touches only `packages/alpha/`. `fixture/api-merge`
touches only `packages/beta/`. Both are merged into a tree of 74 files spanning
three packages, so the two possible behaviours are trivially distinguishable.

Measured against the pinned image (Forgejo 16.0.3, 2026-08-26):

| commit | parents | `files` | `stats.total` |
| --- | --- | --- | --- |
| `LOCAL_MERGE` (git `--no-ff`) | 2 | `packages/alpha/src/farewell.js` | **0** |
| `API_MERGE` (Forgejo's own) | 2 | `packages/beta/src/version.js` | **0** |
| `MULTI_PACKAGE` (ordinary) | 1 | both `package.json` files | 4 |

**`files` is the first-parent diff — one file out of a 74-file tree.** The
dangerous behaviour does not occur. That is a measurement of one release, not a
guarantee, which is exactly why it belongs in a test rather than in a comment.

**`stats` is all zeros on merge commits while `files` is correct.** Anything
that uses `stats.total` as a proxy for "did this commit change something" treats
every merge as empty and skips it. Do not use `stats`; use `files`.

### Other behaviours this setup pins down

Measured here, all differences from GitHub worth a test:

- **`files` is returned by default** on `GET /repos/{o}/{r}/commits`, with no
  `files=true` needed — Forgejo's parameter defaults to on. release-please's
  `backfillFiles` option exists because GitHub's GraphQL API makes file lists
  expensive; on Forgejo they are free, and `commitsSince` never needs the
  per-commit backfill request.
- **File entries carry only `filename` and `status`.** No `patch`, `additions`,
  `deletions`, `sha`, `raw_url`, `blob_url`. Any code reaching for those gets
  `undefined`, not an error.
- **Pagination clamps hard.** Asking for `limit=100` returns 50
  (`api.MAX_RESPONSE_ITEMS`); the fixture's 65 commits need two pages. The
  compose file deliberately leaves the default in place — raising it would hide
  the bug the client's pagination code guards against. Forgejo does send a
  GitHub-style `Link` header with `rel="next"`/`"last"`/`"first"`/`"prev"`, and
  additionally `X-Total`, `X-Total-Count`, `X-HasMore`, `X-Page`, `X-PageCount`
  and `X-PerPage` — so page count is knowable up front rather than only by
  walking until a page comes back short.
- **`HEAD /repos/{o}/{r}/commits` returns `405 Method Not Allowed`.** Use a GET
  and discard the body if you only want the headers.
- **Labels can be attached by name.** `POST /issues/{n}/labels` accepts
  `{"labels": ["autorelease: pending"]}` and returns the applied labels, so the
  GitHub-shaped call works; older Gitea required numeric label IDs.
- **A pushed branch is not immediately visible to the pull-request API.**
  Forgejo syncs branches asynchronously, so `POST /repos/{o}/{r}/pulls` issued
  right after a push can fail with `404 The target couldn't be found` — a
  message that never mentions the head branch. The identical request succeeds
  seconds later. `bootstrap.sh` polls `GET /branches/{name}` after every push
  for this reason. Anything in release-pleasejo that creates a branch and then
  immediately opens a pull request against it needs the same treatment; this is
  a race, so a green test run is not evidence that it is absent.

## Version matrix

The compose file pins `codeberg.org/forgejo/forgejo:16.0.3` — the current stable
release as of 2026-08-26, digest
`sha256:7c4e1db440be7b2ca685b49d0d7864cdd78e92431f531bf7893659def8200fc5`.

Forgejo ships quarterly and **v16.0 goes end-of-life on 2026-10-29**. The LTS
line is v15, supported to 2027-07-15, and it is what most self-hosters actually
run. Test both:

```bash
FORGEJO_VERSION=15.0.7 ./test/integration/bootstrap.sh
```

Both were run while writing this. Every behaviour in the table above is
identical on 15.0.7 and 16.0.3, and the fixture's commit SHAs match across the
two — the only divergence found was the branch-visibility race, which 16.0.3
happened to win on every attempt and 15.0.7 lost on the first.

Nothing in this package should depend on a behaviour that differs between them.
If the suite goes red under one and green under the other, that is a finding,
not a flake.

Switching versions requires wiping the volume first — the database carries
schema migrations, and Forgejo will not migrate downwards:

```bash
docker compose -f docker-compose.test.yml down -v
FORGEJO_VERSION=15.0.7 ./test/integration/bootstrap.sh
```

## Troubleshooting

**`up --wait` succeeds but nothing answers on 3939.** Compose treats a container
that exits 0 as satisfying `--wait`. Forgejo retries its database connection ten
times and then exits cleanly, so a broken database looks like a successful
start. `docker compose -f docker-compose.test.yml logs` shows the real reason;
`bootstrap.sh` polls `/api/healthz` itself rather than trusting compose alone.

**Every API call returns HTML.** The web installer is running, which means
`FORGEJO__security__INSTALL_LOCK` did not take effect. Usually a stale volume
from before that setting existed: `down -v` and start again.

**The push 404s.** `FORGEJO__server__ROOT_URL` must name the *published* host
port. Forgejo builds clone URLs from it, and a mismatch sends the push at a port
nothing is listening on. Change `FORGEJO_HTTP_PORT` and both follow.

**Token minting fails with a name conflict.** Token names are unique per user.
The script timestamps each name so this should not happen; if it does, two runs
started within the same second.
