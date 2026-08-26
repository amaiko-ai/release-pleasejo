# Verified Forgejo API behaviour

Facts this package depends on, each with the command that established it. Everything here was checked against
a **live Forgejo instance** (codeberg.org), not inferred from GitHub's API or from swagger prose.

Re-run these before trusting them against a new Forgejo major version.

## `GET /repos/{o}/{r}/commits` returns `files` by default

This is the single reason a Forgejo port of release-please is viable at all. release-please splits commits
across packages by the files each commit touched (`CommitSplit`); without a per-commit file list there is no
way to attribute a commit to a package.

```console
$ curl -s 'https://codeberg.org/api/v1/repos/forgejo/forgejo/commits?limit=1' | jq '.[0]|keys'
[ "author","commit","committer","created","files","html_url","parents","sha","stats","url" ]
```

`files` is present with no extra query parameter.

## Merge commits DO report files — and it is the first-parent diff

**This was the project's most dangerous unknown.** release-please's `CommitSplit` runs with
`includeEmpty: true`, so a commit reporting *no* files is attributed to **every** package path. Had Forgejo
returned an empty `files` array for merge commits, a single merge on the target branch would have cut a
release for every package in the manifest — silently.

It does not. Verified against a real two-parent merge:

```console
$ curl -s 'https://codeberg.org/api/v1/repos/forgejo/website/commits?limit=50&page=3' \
    | jq '.[] | select(.parents|length > 1) | {sha, parents: [.parents[].sha], files: [.files[].filename]}'
```

`61a929e7e3b5` ("Merge 'Bump to Astro v7' (#977)", parents `47289906fe` + `c548a6b7e4`) reports five files
with correct per-file `status` values (`modified`/`added`/`removed`), and they match the **first-parent
diff** — the content the merge actually brought in. That is precisely the attribution release-please needs.

### The one wrinkle: `stats` is zeroed on merges

The same merge reports `stats: {total: 0, additions: 0, deletions: 0}` while `files` has five entries. The two
fields disagree. release-please reads `files`, not `stats`, so this does not affect us — but do not "fix" a
future bug by switching to `stats`, and do not use `stats.total > 0` as a proxy for "this commit changed
something".

## Finding merge commits for testing is itself non-obvious

Most Forgejo-hosted projects rebase. `forgejo/forgejo`, `forgejo/docs` and `Codeberg/pages-server` had **zero**
merge commits in 50-150 commits of history. `forgejo/website` has them. If you are writing a fixture, create
the merge yourself (see `test/integration/`) rather than hunting for one upstream.

## Page size is clamped server-side

Forgejo clamps list responses to `MAX_RESPONSE_ITEMS` (default 50) regardless of the `limit` requested. Code
that asks for `limit=100` and stops when it receives fewer than 100 items reads exactly one page and reports
it as the complete list. `ForgejoClient.paginate()` terminates on an empty page instead, and remembers the
server's observed page size rather than the requested one.

## An oversized blob reads back as an EMPTY STRING, not null

`GET /repos/{o}/{r}/contents/{path}` returns HTTP **200** for a file above `[api] DEFAULT_MAX_BLOB_SIZE`
(default 10 MiB) with an empty `content` and a *correct* `size`:

```json
{"type": "file", "size": 12582912, "encoding": "base64", "content": ""}
```

This was disputed during development — one implementation guarded against `content: null`, which never occurs,
making the guard unreachable. The source settles it:

- `modules/git/blob.go:192` — `GetContentBase64(limit)` calls `NewReader(limit)`, which returns
  `BlobTooLargeError`, so the function returns `("", err)`.
- `services/repository/files/content.go:277-280` — `GetBlobBySHA` **deliberately swallows** that specific
  error: `if err != nil && !errors.As(err, &git.BlobTooLargeError{}) { return nil, err }`. A too-large blob
  therefore falls through.
- `content.go:282-288` — the returned `api.GitBlob` hardcodes `Encoding: "base64"` and carries
  `Content: ""` plus `Size: gitBlob.Size()`, the real size.
- `modules/setting/api.go:27` — `DefaultMaxBlobSize: 10485760`.

**Why this is dangerous rather than merely surprising.** release-please feeds file content straight into
`updater.updateContent(existing)`. An empty string is a perfectly valid input, so a >10 MiB `CHANGELOG.md`
or a vendored lockfile listed in `extra-files` is silently **rebuilt from nothing** and committed. No error,
no warning, and the diff looks like a deliberate truncation.

**The correct test is `size > 0 && content === ''`** — a genuinely empty file reports `size: 0`, and the
oversized case reports its true size. Detecting this must fail loudly; there is no safe way to continue.

Related knobs on the same page of source: `DefaultPagingNum: 30` and `DefaultGitTreesPerPage: 1000`.

## Confirmed on Forgejo 15.0.6, not just 16.0-dev

Everything above was first established against codeberg.org, which tracks `16.0.0-dev`. Because the
behaviours that matter most are implemented in Go rather than specified anywhere, they were re-checked
against a **Forgejo 15.0.6+gitea-1.22.0** instance holding a large real repository (9,643 tree entries):

| behaviour | 16.0-dev (codeberg) | 15.0.6 |
|---|---|---|
| `files` on `GET /commits`, no query param | present | present |
| merge commits report the first-parent diff | yes | yes — two-parent merges returned 140 and 3 files |
| `truncated` set when `total_count > per_page` | yes | yes — `total_count: 9643, returned: 1000, truncated: true` |
| tree `per_page` clamp | 1000 | 1000 |

The tree result is the useful one: `truncated: true` arrives on page 1 of a repository that has ten pages, so
any code treating it as "the listing is unusable, give up" throws away 90% of the tree, and any code treating
it as "there is more, keep going" must page to `total_count` rather than until `truncated` clears — it never
clears until the final, empty page.
