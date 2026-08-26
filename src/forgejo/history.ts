// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

/**
 * History-reading half of the Scm implementation: commits, pull requests,
 * releases and tags.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE IS THE RISKY ONE
 * ---------------------------------------------------------------------------
 * release-please splits a monorepo's commits across packages by the FILES each
 * commit touched (`util/commit-split.ts`). Two of its behaviours make the file
 * list load-bearing rather than cosmetic:
 *
 *   1. `commit.files === undefined` throws outright.
 *   2. `commit.files.length === 0` with `includeEmpty: true` (which is what
 *      Manifest uses) assigns the commit to EVERY configured package path.
 *
 * (2) is the dangerous one: a merge commit that comes back with no files does
 * not error, it cuts a release for every package in the repo. On GitHub the
 * file list arrives with the GraphQL commit history; on Forgejo it has to come
 * out of the REST list-commits endpoint, so the whole design hinges on what
 * that endpoint actually returns. Findings, all verified READ-ONLY against
 * Codeberg (Forgejo 16.0.0-dev, `GET /api/v1/version`) on 2026-08-26:
 *
 *   (a) `GET /repos/{o}/{r}/commits` DOES return `files`, as
 *       `[{filename, status}]`, and it is on BY DEFAULT. In
 *       `services/convert/git_commit.go`, `ParseCommitOptions` reads
 *       `Files: ctx.FormString("files") == "" || ctx.FormBool("files")` --
 *       an absent parameter means true. `files=false` switches it off.
 *
 *   (b) It is NOT truncated. `ToCommit` assigns `res.Files = affectedFileList`
 *       with no slice and no cap -- unlike GitHub, which truncates at 300 (REST)
 *       or whatever `first:` the GraphQL query asks for (release-please asks for
 *       100). Confirmed empirically: commit 84145e45 ("Remove golang vendored
 *       directory") returns 6586 filenames in one response.
 *
 *   (c) MERGE COMMITS COME BACK WITH THE FULL FIRST-PARENT DIFF -- the failure
 *       mode this file was written to guard against does NOT occur on current
 *       Forgejo. `ToCommit` calls `git.GetCommitFileStatus`, which shells out to
 *
 *           git log --name-status -m --pretty=format: --first-parent --no-renames -z -1 <sha>
 *
 *       `-m` splits the merge into per-parent diffs and `--first-parent` keeps
 *       only the first, i.e. exactly "what this merge brought onto the branch".
 *       Checked against merge commit 6f774f8c (2 parents): the endpoint returns
 *       16 filenames, and `GET /compare/{parent0}...{merge}` returns the same 16
 *       (plus per-commit duplicates). So Forgejo is, for release-please's
 *       purposes, BETTER here than GitHub's REST commit endpoint.
 *
 * `backfillMergeCommitFiles` below still exists because that `-m --first-parent`
 * pair is what makes it work, and a plain `git log --name-status -1 <merge>`
 * -- which is what older Gitea did -- prints nothing at all for a merge. On such
 * an instance every merge would arrive with `files: []` and trip case (2) above.
 * Rather than trust the server version, we detect the shape (>= 2 parents AND an
 * empty file list) and recover it from the compare endpoint. On a current
 * Forgejo this code never runs.
 *
 * ---------------------------------------------------------------------------
 * ASSOCIATED PULL REQUESTS
 * ---------------------------------------------------------------------------
 * Forgejo has no `associatedPullRequests` connection, so the PR that produced a
 * merge commit cannot be had for free the way GitHub's GraphQL query gets it.
 * It IS available, at one request per commit:
 *
 *     GET /repos/{o}/{r}/commits/{sha}/pull
 *
 * which resolves by `merge_commit_sha` (Gitea's `GetPullRequestByMergedCommit`)
 * and 404s for any commit that is not some PR's merge commit. Verified live:
 * 200 for 085044a2 (-> PR #14037), 404 for 3d3d6a14 (a commit inside a PR
 * branch). That cost is not optional -- `latestReleaseVersion` in manifest.ts
 * needs `pullRequest.mergeCommitOid` and `pullRequest.headBranchName` for every
 * commit it scans, and changelog entries need the number -- so the lookups run
 * concurrently against a bounded pool instead of serially.
 *
 * Where the sha lookup misses but the commit message names a PR (rebase merges,
 * fast-forward-only merges, an instance with a customised merge template) we
 * fall back to parsing the message and fetching that PR by number. See
 * `pullRequestNumberFromMessage`.
 */

import type {
  Commit,
  PullRequest,
  ScmCommitIteratorOptions,
  ScmRelease,
  ScmReleaseIteratorOptions,
  ScmTag,
  ScmTagIteratorOptions,
} from '../scm-types';
import {ForgejoClient, ForgejoNotFoundError} from './client';

/**
 * Forgejo clamps page size to `MAX_RESPONSE_ITEMS` (50 by default; Codeberg
 * uses the default -- `limit=100` came back with 50 items). Asking for more is
 * harmless but pointless.
 */
const PAGE_SIZE = 50;

/**
 * Concurrent `/commits/{sha}/pull` lookups in flight. Kept small: a self-hosted
 * Forgejo is usually a single box, and each of these lookups is a database hit
 * plus a git call.
 */
const PR_LOOKUP_CONCURRENCY = 8;

/**
 * Upper bound on how many tags `resolveTagSha` will stream through before
 * giving up on the bulk index and asking for the one tag directly. Stops a repo
 * with tens of thousands of tags from paging its whole tag list to discover
 * that a draft release has no tag yet.
 */
const TAG_INDEX_SCAN_LIMIT = 2000;

// --- Forgejo wire shapes ----------------------------------------------------
// Hand-written from https://codeberg.org/swagger.v1.json rather than assumed to
// match GitHub's. Everything optional is optional because it was observed null
// or absent on a live response, not defensively.

interface ForgejoIdentity {
  name?: string;
  email?: string;
}

interface ForgejoCommitMeta {
  sha: string;
}

interface ForgejoAffectedFile {
  filename: string;
}

interface ForgejoCommit {
  sha: string;
  commit: {
    message: string;
    author?: ForgejoIdentity | null;
  };
  /** Present only when the commit author's email maps to a Forgejo account. */
  author?: {login?: string} | null;
  parents?: ForgejoCommitMeta[] | null;
  files?: ForgejoAffectedFile[] | null;
}

interface ForgejoCompare {
  files?: ForgejoAffectedFile[] | null;
}

interface ForgejoBranchRef {
  /**
   * `label` is the real source branch name and SURVIVES branch deletion;
   * `ref` degrades to `refs/pull/{n}/head` once the branch is gone. See
   * `headBranchName` below.
   */
  label?: string | null;
  ref?: string | null;
  sha?: string | null;
}

interface ForgejoPullRequest {
  number: number;
  title: string;
  body?: string | null;
  labels?: {name: string}[] | null;
  head?: ForgejoBranchRef | null;
  base?: ForgejoBranchRef | null;
  merged?: boolean | null;
  merge_commit_sha?: string | null;
}

interface ForgejoPullFile {
  filename: string;
  /** Set on renames. Included so a rename attributes BOTH paths. */
  previous_filename?: string | null;
}

interface ForgejoRelease {
  id: number;
  tag_name: string;
  name?: string | null;
  body?: string | null;
  /** Browser URL. `url` on the same object is the API URL -- do not use it. */
  html_url: string;
  upload_url?: string | null;
  draft?: boolean | null;
}

interface ForgejoTag {
  name: string;
  /** Already peeled: an annotated tag reports the commit, not the tag object. */
  commit?: {sha: string} | null;
}

// --- Commits ----------------------------------------------------------------

/**
 * Commits on `targetBranch` up to (excluding) the first one matching `filter`.
 *
 * Straight port of the upstream implementation -- the interesting behaviour all
 * lives in `mergeCommitIterator`.
 */
export async function commitsSince(
  client: ForgejoClient,
  targetBranch: string,
  filter: (commit: Commit) => boolean,
  options: ScmCommitIteratorOptions = {}
): Promise<Commit[]> {
  const commits: Commit[] = [];
  for await (const commit of mergeCommitIterator(
    client,
    targetBranch,
    options
  )) {
    if (filter(commit)) {
      break;
    }
    commits.push(commit);
  }
  return commits;
}

/**
 * Walk `targetBranch`'s history newest-first, yielding each commit with its
 * associated pull request (and, when asked, its file list).
 *
 * Despite the name this yields EVERY commit, not just merges -- same as
 * upstream, whose GraphQL `history` connection walks the full DAG. Verified
 * that Forgejo's `GET /commits` does the same rather than following first
 * parents only: for merge 6f774f8c, both the merge and its second parent
 * 3d3d6a14 appear in the listing.
 *
 * `options.backfillFiles` defaults to FALSE, matching the documented upstream
 * default. Unlike GitHub -- where a commit with an associated squash-merge PR
 * gets its files from the PR for free even when backfill is off -- a Forgejo
 * commit with backfill off has `files === undefined`. That only affects callers
 * that ask for no files and then split by path, which release-please never
 * does: `Manifest.buildManifest` passes `backfillFiles: true`, and
 * `latestReleaseVersion`, the one caller that leaves it off, never looks at
 * files. Leaving it off there is worth real money -- it skips a
 * `git log --name-status` per commit across a 250-commit scan.
 */
export async function* mergeCommitIterator(
  client: ForgejoClient,
  targetBranch: string,
  options: ScmCommitIteratorOptions = {}
): AsyncGenerator<Commit, void, void> {
  const maxResults = options.maxResults ?? Number.MAX_SAFE_INTEGER;
  const backfillFiles = options.backfillFiles ?? false;
  const pageSize = Math.min(options.batchSize ?? PAGE_SIZE, PAGE_SIZE);

  let results = 0;
  for await (const page of commitPages(
    client,
    targetBranch,
    pageSize,
    backfillFiles
  )) {
    // Kick every PR lookup for this page off at once (bounded pool) so the
    // round trips overlap, then consume them in order as we yield. A consumer
    // that breaks early -- commitsSince does exactly that -- wastes at most
    // PR_LOOKUP_CONCURRENCY in-flight requests.
    const pullRequests = settleAll(
      mapWithConcurrency(page, PR_LOOKUP_CONCURRENCY, raw =>
        findPullRequestForCommit(client, raw)
      )
    );

    for (let i = 0; i < page.length; i++) {
      const raw = page[i];
      const commit: Commit = {
        sha: raw.sha,
        message: raw.commit.message,
      };

      if (raw.commit.author) {
        commit.author = {
          // Upstream substitutes 'Unknown' for a missing name; keep parity so
          // changelog author rendering does not differ between forges.
          name: raw.commit.author.name || 'Unknown',
          email: raw.commit.author.email,
          username: raw.author?.login ?? undefined,
        };
      }

      if (backfillFiles) {
        commit.files = await commitFiles(client, raw);
      }

      const pullRequest = await pullRequests[i];
      if (pullRequest) {
        commit.pullRequest = {
          ...pullRequest,
          // Upstream stamps the COMMIT sha here, not the PR head sha.
          sha: raw.sha,
          files: commit.files ?? [],
        };
      }

      yield commit;
      if (++results >= maxResults) {
        return;
      }
    }
  }
}

/**
 * Page through `GET /commits`, treating a 404 as "no such branch" rather than
 * an error.
 *
 * Upstream returns null from its GraphQL helper when `repository.ref` is
 * missing, logs a warning and yields nothing; a missing branch is not fatal
 * there and must not be fatal here. Verified that Forgejo answers 404 with a
 * literal `null` body for `?sha=no-such-branch-xyz`.
 *
 * `stat` and `verification` are switched off unconditionally: release-please
 * reads neither, and both cost the server extra git work per commit.
 */
async function* commitPages(
  client: ForgejoClient,
  targetBranch: string,
  pageSize: number,
  includeFiles: boolean
): AsyncGenerator<ForgejoCommit[], void, void> {
  let page = 1;
  let observedPageSize: number | undefined;

  while (true) {
    const qs = new URLSearchParams({
      sha: targetBranch,
      page: String(page),
      limit: String(pageSize),
      stat: 'false',
      verification: 'false',
      files: String(includeFiles),
    });

    let batch: ForgejoCommit[];
    try {
      const {data} = await client.request<ForgejoCommit[]>(
        'GET',
        `${client.repoUrl('/commits')}?${qs.toString()}`,
        undefined,
        {allow404: true}
      );
      batch = Array.isArray(data) ? data : [];
    } catch (e) {
      if (e instanceof ForgejoNotFoundError) {
        // Branch does not exist, or the repository is empty. Upstream treats
        // both as an empty history.
        return;
      }
      throw e;
    }

    if (batch.length === 0) return;
    yield batch;

    // Do NOT compare against the requested page size: Forgejo clamps it to
    // MAX_RESPONSE_ITEMS regardless of what we asked for, so "shorter than
    // requested" would stop after one page. Compare against what the server
    // actually gave us the first time instead.
    observedPageSize ??= batch.length;
    if (batch.length < observedPageSize) return;
    page++;
  }
}

/**
 * File list for one commit, with the merge-commit safety net described at the
 * top of this file.
 */
async function commitFiles(
  client: ForgejoClient,
  raw: ForgejoCommit
): Promise<string[]> {
  const files = (raw.files ?? []).map(f => f.filename).filter(f => !!f);
  if (files.length > 0) return files;

  const parents = raw.parents ?? [];
  if (parents.length < 2) {
    // A genuinely empty single-parent commit -- `git commit --allow-empty`.
    // That is release-please's documented "bump every package" workflow, so an
    // empty list here is the CORRECT answer and must not be papered over.
    return files;
  }

  return backfillMergeCommitFiles(client, raw.sha, parents[0].sha);
}

/**
 * Recover a merge commit's first-parent diff from the compare endpoint.
 *
 * Only reached on an instance whose list-commits endpoint reports no files for
 * a merge (see the header note on `-m --first-parent`). Returning `[]` in that
 * situation would hand CommitSplit an "empty" commit and release every package
 * in the repo, so it is worth one extra request to be sure.
 *
 * `GET /compare/{base}...{head}` returns the per-commit file lists of the range
 * concatenated, NOT a deduplicated range diff -- checked against
 * c6e565fa...6f774f8c, which returned 32 entries covering 16 distinct paths --
 * so dedupe. `...` must stay unescaped in the path; `repoUrl` only encodes the
 * owner and repo segments.
 */
async function backfillMergeCommitFiles(
  client: ForgejoClient,
  sha: string,
  firstParentSha: string
): Promise<string[]> {
  try {
    const {data} = await client.request<ForgejoCompare>(
      'GET',
      client.repoUrl(`/compare/${firstParentSha}...${sha}`),
      undefined,
      {allow404: true}
    );
    const seen = new Set<string>();
    for (const file of data?.files ?? []) {
      if (file.filename) seen.add(file.filename);
    }
    return [...seen];
  } catch (e) {
    if (e instanceof ForgejoNotFoundError) {
      // Compare is unavailable (very old Gitea, or a shallow mirror). Nothing
      // better to offer than the empty list we already had.
      return [];
    }
    throw e;
  }
}

// --- Commit -> pull request -------------------------------------------------

/**
 * The pull request whose merge produced `raw`, or undefined.
 *
 * Primary path is the sha lookup. The message fallback exists because that
 * endpoint matches on `merge_commit_sha` only, which is not this commit for a
 * rebase or fast-forward-only merge.
 */
async function findPullRequestForCommit(
  client: ForgejoClient,
  raw: ForgejoCommit
): Promise<PullRequest | undefined> {
  const bySha = await fetchOptionalJson<ForgejoPullRequest>(
    client,
    client.repoUrl(`/commits/${encodeURIComponent(raw.sha)}/pull`)
  );
  if (bySha) return toPullRequest(bySha);

  const number = pullRequestNumberFromMessage(
    raw.commit.message,
    client.owner,
    client.repo
  );
  if (number === undefined) return undefined;

  // Forgejo shares one index namespace between issues and pull requests, so a
  // `(#123)` in a subject may well be an issue. `/pulls/{n}` 404s in that case,
  // which is exactly the answer we want.
  const byNumber = await fetchOptionalJson<ForgejoPullRequest>(
    client,
    client.repoUrl(`/pulls/${number}`)
  );
  return byNumber ? toPullRequest(byNumber) : undefined;
}

/**
 * Best-effort PR number from a commit message.
 *
 * Three shapes, most trustworthy first:
 *
 *  1. Forgejo's `Reviewed-on:` trailer, which it appends to merge commits by
 *     default. Observed on Codeberg:
 *       `Reviewed-on: https://codeberg.org/forgejo/forgejo/pulls/13984`
 *     The owner/repo in the URL is checked, so a mirrored or imported history
 *     carrying another repo's trailers cannot inject a wrong number.
 *  2. `(#123)` at the end of the subject -- Forgejo's default squash template,
 *     `{{.PullRequestTitle}} (#{{.Index}})`. Anchored at end of line, so
 *     `Revert "feat: thing (#528)"` (a real shape in the wild) does not match,
 *     which is right: the revert is not PR #528.
 *  3. `Merge pull request '<title>' (#123) from <head> into <base>` (Forgejo's
 *     merge template) and GitHub's older `Merge pull request #123 from ...`,
 *     for histories migrated off GitHub.
 */
function pullRequestNumberFromMessage(
  message: string,
  owner: string,
  repo: string
): number | undefined {
  const trailer = new RegExp(
    `^Reviewed-on:\\s*\\S*/${escapeRegExp(owner)}/${escapeRegExp(
      repo
    )}/pulls/(\\d+)\\s*$`,
    'im'
  ).exec(message);
  if (trailer) return Number(trailer[1]);

  const subject = message.split('\n', 1)[0].trim();

  const merge =
    /^Merge pull request\b.*?\(#(\d+)\)\s+from\s+/.exec(subject) ??
    /^Merge pull request #(\d+) from\b/.exec(subject);
  if (merge) return Number(merge[1]);

  const squash = /\(#(\d+)\)$/.exec(subject);
  if (squash) return Number(squash[1]);

  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// --- Pull requests ----------------------------------------------------------

/**
 * Iterate pull requests targeting `targetBranch`, most recent first.
 *
 * `status` semantics deliberately follow upstream's REST implementation rather
 * than its GraphQL one. Upstream has both and they disagree: GraphQL's
 * `CLOSED` state EXCLUDES merged PRs, while `pullRequestIteratorWithoutFiles`
 * maps `CLOSED` to `state=closed` and includes them. release-please only ever
 * calls this with `includeFiles: false` (all three call sites in manifest.ts),
 * so the REST behaviour is the one it actually experiences on GitHub, and it is
 * what `findSnoozedReleasePullRequests` is tuned against. `MERGED` filters on
 * the `merged` flag, since Forgejo -- like GitHub -- has no "merged" state.
 *
 * Sort keys are from the live swagger enum: `recentclose` orders closed PRs by
 * close time descending (the closest match to GitHub's ordering) and
 * `recentupdate` does the same for open ones.
 */
export async function* pullRequestIterator(
  client: ForgejoClient,
  targetBranch: string,
  status: 'OPEN' | 'CLOSED' | 'MERGED' = 'MERGED',
  maxResults: number = Number.MAX_SAFE_INTEGER,
  includeFiles = true
): AsyncGenerator<PullRequest, void, void> {
  const state = status === 'OPEN' ? 'open' : 'closed';
  const sort = status === 'OPEN' ? 'recentupdate' : 'recentclose';

  let results = 0;
  const raw = client.paginate<ForgejoPullRequest>(client.repoUrl('/pulls'), {
    state,
    sort,
    // `base` is a documented query parameter (confirmed in the swagger and by
    // observation: base=v15.0/forgejo returned 20/20 on that branch against
    // 4/20 unfiltered). Without it we would be paging the whole repo's PRs.
    base: targetBranch,
    limit: PAGE_SIZE,
  });

  for await (const pull of raw) {
    if (status === 'MERGED' && !pull.merged) continue;

    const pullRequest = toPullRequest(pull);
    yield includeFiles
      ? {
          ...pullRequest,
          files: await fetchPullRequestFiles(client, pull.number),
        }
      : pullRequest;

    if (++results >= maxResults) return;
  }
}

/**
 * File paths touched by a pull request.
 *
 * `previous_filename` is included alongside `filename` for renames so that a
 * moved file attributes the commit to BOTH the old and the new package. That
 * matches what the commit endpoint does, which runs git with `--no-renames` and
 * therefore reports a rename as a delete plus an add.
 */
async function fetchPullRequestFiles(
  client: ForgejoClient,
  number: number
): Promise<string[]> {
  const files: string[] = [];
  const raw = client.paginate<ForgejoPullFile>(
    client.repoUrl(`/pulls/${number}/files`),
    {limit: PAGE_SIZE}
  );
  for await (const file of raw) {
    if (file.filename) files.push(file.filename);
    if (file.previous_filename) files.push(file.previous_filename);
  }
  return files;
}

function toPullRequest(pull: ForgejoPullRequest): PullRequest {
  const mergeCommitOid = pull.merge_commit_sha || undefined;
  return {
    headBranchName: headBranchName(pull.head),
    baseBranchName: pull.base?.ref ?? '',
    number: pull.number,
    title: pull.title,
    body: pull.body ?? '',
    labels: (pull.labels ?? []).map(label => label.name),
    files: [],
    // Upstream's REST path populates `sha` and its GraphQL path populates
    // `mergeCommitOid`; both mean the merge commit. Filling both means either
    // consumer works -- `latestReleaseVersion` reads `mergeCommitOid` and skips
    // any commit missing it.
    sha: mergeCommitOid,
    mergeCommitOid,
  };
}

/**
 * The PR's source branch name.
 *
 * Prefer `head.label` over `head.ref`. Once a source branch is deleted --
 * Codeberg has `default_delete_branch_after_merge` on, and so does anyone who
 * ticked the box -- Forgejo reports `ref: "refs/pull/{n}/head"` while `label`
 * still holds the real branch name. Verified on merged PR #14037:
 * `label: "renovate/forgejo-codemirror"`, `ref: "refs/pull/14037/head"`.
 *
 * This matters more than it looks: `latestReleaseVersion` and
 * `findSnoozedReleasePullRequests` both run `BranchName.parse` over this value
 * to recognise release-please's own branches, and `refs/pull/...` parses as
 * nothing.
 *
 * The `owner:branch` strip is defensive. Forgejo does not prefix the label even
 * for cross-fork PRs (checked: #14110 from aahlenst/forgejo has label
 * `workflow-logging`), but GitHub does, and git forbids `:` in a ref name, so
 * splitting on it can only ever undo a prefix.
 */
function headBranchName(head: ForgejoBranchRef | null | undefined): string {
  const raw = head?.label || head?.ref || '';
  const colon = raw.indexOf(':');
  return colon === -1 ? raw : raw.slice(colon + 1);
}

// --- Releases ---------------------------------------------------------------

/**
 * Iterate releases, most recently created first.
 *
 * THE SHA DOES NOT COME FROM THE RELEASE. Forgejo's release object has
 * `target_commitish`, and it is an EMPTY STRING for tag-created releases --
 * checked on every release of forgejo/forgejo. Using it would set `sha: ''` on
 * every release, and `latestReleaseVersion` cross-references `release.sha`
 * against the SHAs of recent commits (`commitShas.has(release.sha)`), so every
 * release would silently be judged "not on this branch" and release-please
 * would re-release from zero. The sha is therefore resolved from the release's
 * TAG.
 *
 * A release whose tag cannot be resolved is SKIPPED, not yielded with a blank
 * sha -- parity with upstream, which does `.filter(release => !!release.tagCommit)`.
 * In practice this is how drafts drop out: Forgejo does not create the git tag
 * until a draft is published, so `/tags/{name}` 404s for one. Skipped releases
 * do not count against `maxResults`, also matching upstream.
 */
export async function* releaseIterator(
  client: ForgejoClient,
  options: ScmReleaseIteratorOptions = {}
): AsyncGenerator<ScmRelease, void, void> {
  const maxResults = options.maxResults ?? Number.MAX_SAFE_INTEGER;
  const tags = createTagShaResolver(client);

  let results = 0;
  // `draft` and `pre-release` are left unset so the server returns both, which
  // is what GitHub's GraphQL releases connection does. Drafts are visible only
  // to a token with write access; either way they fall out at the tag lookup.
  const raw = client.paginate<ForgejoRelease>(client.repoUrl('/releases'), {
    limit: PAGE_SIZE,
  });

  for await (const release of raw) {
    const sha = await tags.resolve(release.tag_name);
    if (!sha) continue;

    yield {
      id: release.id,
      name: release.name || undefined,
      tagName: release.tag_name,
      sha,
      notes: release.body ?? '',
      // `html_url` is the browser URL, matching what GitHub's GraphQL
      // `release.url` returns. The object's own `url` field is the API URL.
      url: release.html_url,
      draft: release.draft ?? false,
      uploadUrl: release.upload_url ?? undefined,
    };

    if (++results >= maxResults) return;
  }
}

/**
 * Tag name -> commit sha, built lazily.
 *
 * Streams `/tags` (50 per request, newest tag first) into a map and only falls
 * back to a per-tag request when the streaming scan runs out or hits its cap.
 * For a repo whose releases and tags are in roughly the same order -- the
 * normal case -- this turns one request per release into one per fifty.
 */
function createTagShaResolver(client: ForgejoClient): {
  resolve(tagName: string): Promise<string | undefined>;
} {
  const cache = new Map<string, string | undefined>();
  const pages = client.paginate<ForgejoTag>(client.repoUrl('/tags'), {
    limit: PAGE_SIZE,
  });
  let scanned = 0;
  let exhausted = false;

  return {
    async resolve(tagName: string): Promise<string | undefined> {
      if (cache.has(tagName)) return cache.get(tagName);

      while (!exhausted && scanned < TAG_INDEX_SCAN_LIMIT) {
        const next = await pages.next();
        if (next.done) {
          exhausted = true;
          break;
        }
        scanned++;
        const sha = next.value.commit?.sha;
        if (sha && !cache.has(next.value.name)) {
          cache.set(next.value.name, sha);
        }
        if (next.value.name === tagName) return sha;
      }

      // Not in the part of the tag list we streamed. Ask for it directly --
      // definitive, and 404s for a tag that does not exist (e.g. a draft
      // release's).
      const tag = await fetchOptionalJson<ForgejoTag>(
        client,
        client.repoUrl(`/tags/${encodeURIComponent(tagName)}`)
      );
      const sha = tag?.commit?.sha;
      cache.set(tagName, sha);
      return sha;
    },
  };
}

// --- Tags -------------------------------------------------------------------

/**
 * Iterate tags, newest first.
 *
 * `commit.sha` is already the peeled commit for an annotated tag -- Forgejo
 * resolves it server-side, so there is no equivalent of local-github's
 * `%(*objectname)` fallback to write. Checked against v16.0.3, whose
 * `/git/refs/tags/v16.0.3` reports `object.type: "commit"` with the same sha
 * the tag listing gives.
 *
 * Ordering is Forgejo's own (tag time descending), not the `-version:refname`
 * sort local-github asks git for. `latestReleaseVersion`, the only caller,
 * collects every matching tag and then sorts the versions itself, so the order
 * off the wire does not decide the outcome.
 */
export async function* tagIterator(
  client: ForgejoClient,
  options: ScmTagIteratorOptions = {}
): AsyncGenerator<ScmTag, void, void> {
  const raw = client.paginate<ForgejoTag>(
    client.repoUrl('/tags'),
    {limit: PAGE_SIZE},
    options.maxResults
  );
  for await (const tag of raw) {
    const sha = tag.commit?.sha;
    if (sha) yield {name: tag.name, sha};
  }
}

// --- Helpers ----------------------------------------------------------------

/**
 * GET a resource whose absence is a normal answer, mapping 404 to undefined.
 *
 * Note this is NOT where `Errors.FileNotFoundError` belongs -- nothing in this
 * file reads file contents, and release-please's fifteen `FileNotFoundError`
 * catch sites all sit behind the content methods. Turning a missing pull
 * request into a FileNotFoundError here would be worse than useless.
 */
async function fetchOptionalJson<T>(
  client: ForgejoClient,
  url: string
): Promise<T | undefined> {
  try {
    const {data} = await client.request<T>('GET', url, undefined, {
      allow404: true,
    });
    return data;
  } catch (e) {
    if (e instanceof ForgejoNotFoundError) return undefined;
    throw e;
  }
}

/**
 * Run `fn` over `items` with at most `limit` in flight, preserving order.
 */
function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R>[] {
  const results: Promise<R>[] = [];
  const resolvers: ((value: R | PromiseLike<R>) => void)[] = [];
  const rejecters: ((reason: unknown) => void)[] = [];

  for (let i = 0; i < items.length; i++) {
    results.push(
      new Promise<R>((resolve, reject) => {
        resolvers[i] = resolve;
        rejecters[i] = reject;
      })
    );
  }

  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        resolvers[index](await fn(items[index]));
      } catch (e) {
        rejecters[index](e);
      }
    }
  };

  const workers = Math.min(limit, items.length);
  for (let i = 0; i < workers; i++) {
    void worker();
  }
  return results;
}

/**
 * Attach a no-op catch to every promise so that one the consumer never awaits
 * -- which happens whenever `commitsSince`'s filter breaks mid-page -- cannot
 * surface as an unhandled rejection and take the process down. The originals
 * are returned unchanged, so awaiting one still throws.
 */
function settleAll<T>(promises: Promise<T>[]): Promise<T>[] {
  for (const promise of promises) {
    promise.catch(() => undefined);
  }
  return promises;
}
