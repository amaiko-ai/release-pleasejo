// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

import {Errors} from '../scm-types';
import type {
  PullRequest,
  ReleasePullRequest,
  ScmCreatePullRequestOptions,
  ScmUpdatePullRequestOptions,
  Update,
} from '../scm-types';
import {ForgejoClient, ForgejoNotFoundError} from './client';

/**
 * ============================================================================
 * HOW THIS DIFFERS FROM UPSTREAM, AND WHY
 * ============================================================================
 *
 * Upstream `github.ts` opens a release PR by handing a ChangeSet to
 * code-suggester, which does this against GitHub's *git data* API:
 *
 *   1. read the head sha of the BASE branch                (git.getRef)
 *   2. build a tree with `base_tree` = that base sha       (git.createTree)
 *   3. create one commit whose parent is that base sha     (git.createCommit)
 *   4. `git.updateRef(force: true)` the release branch to it
 *   5. open the PR, or reuse the open one for that head
 *
 * The load-bearing detail, which is easy to miss reading `branch.ts`: step 1
 * returns the BASE branch's sha *even when the release branch already exists*
 * (`branch()` returns `baseSha`, not the existing branch's head). Combined with
 * the forced ref update in step 4, every run REBUILDS the release branch from
 * base and leaves exactly one commit on it. It is a force-push, not an append.
 *
 * Forgejo has no git-data *write* API — `routers/api/v1/api.go:1042-1058`
 * registers only `m.Get` under `/git`, so `/git/refs`, `/git/trees` and
 * `/git/commits` are read-only and there is no tree to build and no ref to
 * force. The only write path into a repository is the contents API. One field
 * of it, however, IS the force-push:
 *
 *   POST /repos/{o}/{r}/contents
 *     {branch: <base>, new_branch: <release branch>,
 *      force_overwrite_new_branch: true, message, files: [...]}
 *
 * `services/repository/files/update.go` builds the commit from `OldBranch`
 * (`t.Clone(opts.OldBranch, true)`, :162), skips the `ErrBranchAlreadyExists`
 * guard when the flag is set (:138-142) and pushes to `NewBranch` with
 * `t.Push(doer, commitHash, opts.NewBranch, opts.ForceOverwriteNewBranch)`
 * (:267). Rebuild from base, exactly one commit, force-push — in one request,
 * with no window in which the release branch does not exist.
 *
 * ---------------------------------------------------------------------------
 * WHY THE BRANCH IS NOT DELETED FIRST
 * ---------------------------------------------------------------------------
 *
 * Deleting and recreating the branch is the obvious way to emulate a
 * force-push without a ref API. It is also wrong: it CLOSES the release pull
 * request, and reopening it does not undo the damage.
 *
 *   - `services/repository/branch.go:467-479` — `DeleteBranch` submits a
 *     `PushUpdate` with `NewCommitID = EmptyObjectID`, i.e. a del-ref push.
 *   - `services/repository/push.go:267-270` — the del-ref arm of `pushUpdates`
 *     calls `pull_service.CloseBranchPulls`, which closes every unmerged pull
 *     request whose head *or base* is that branch. (Gitea reaches the same
 *     place through `pushDeleteBranch` -> `AdjustPullsCausedByBranchDeleted`.)
 *   - the POST that recreates the branch is then a NEW-ref push:
 *     `push.go:173-175` -> `AddTestPullRequestTask` -> `TestPullRequest`
 *     (`services/pull/pull.go:309`) -> `GetUnmergedPullRequestsByHeadInfoMax`,
 *     whose WHERE clause includes `issue.is_closed = false`
 *     (`models/issues/pull_list.go:71`). The pull request was closed one step
 *     earlier, so it is SKIPPED: `PushToBaseRepo` never moves
 *     `refs/pull/N/head` and mergeability is never recomputed.
 *   - reopening repairs nothing. `services/issue/status.go` `ChangeStatus`
 *     flips the closed flag and notifies; there is no recomputation.
 *
 * The visible result is a release PR that a human is asked to merge while it
 * still shows the PREVIOUS release's diff and commit list, because the web PR
 * view diffs `pr.GetGitRefName()` = `refs/pull/N/head`. Measured against
 * forgejo 16.0.3 and 15.0.7: after delete -> recreate -> reopen the branch tip
 * holds the new release and `refs/pull/N/head` still holds the old one.
 *
 * ---------------------------------------------------------------------------
 * THE FALLBACK, FOR SERVERS WITHOUT THE FLAG
 * ---------------------------------------------------------------------------
 *
 * `force_overwrite_new_branch` is a Forgejo v16.0.0 addition: absent from
 * v15.0.7 (the LTS, supported to 2027-07-15) and from Gitea `main`, both
 * checked at the source. Those servers ignore the unknown JSON field and
 * answer `422 branch already exists [name: …]` — which is exactly the signal
 * that the flag was ignored, since a server that honours it cannot produce
 * that error (verified live against 15.0.7).
 *
 * So the fallback is delete-and-recreate after all, but ORDERED so that it is
 * still correct. The close is QUEUED, not synchronous — `PushUpdates` ends in
 * `pushQueue.Push(opts)` (`push.go:73`) — so simply reopening afterwards races
 * a close that has not landed yet. Instead:
 *
 *   make sure the PR is OPEN -> DELETE the branch -> poll until the PR is
 *   OBSERVED closed (that is the synchronisation point: the queued del-ref has
 *   now been processed) -> reopen it -> recreate the branch.
 *
 * The recreate's new-ref push then finds an OPEN pull request, so
 * `refs/pull/N/head` moves with it. Verified end to end on 15.0.7: the naive
 * order leaves the PR head ref one release behind, this order does not.
 *
 * That first step is not padding, and the next two sections are why.
 *
 * ---------------------------------------------------------------------------
 * THE RELEASE PR HAS TO BE OPEN WHILE THE PUSH IS PROCESSED — ON BOTH PATHS
 * ---------------------------------------------------------------------------
 *
 * `refs/pull/N/head` is not maintained by the ref update itself. It is written
 * by `PushToBaseRepo` (`services/pull/pull.go:318`, a force push of the head
 * BRANCH's current tip), reached from `pushUpdates` -> `AddTestPullRequestTask`
 * -> `TestPullRequest` (`services/repository/push.go:171-173`,
 * `services/pull/pull.go:298-318`), and the pull requests that task can see
 * come from `GetUnmergedPullRequestsByHeadInfoMax`, whose WHERE clause pins
 * `issue.is_closed = false` (`models/issues/pull_list.go:71`).
 *
 * push.go:171 guards on `!opts.IsDelRef()`, so this covers EVERY push that is
 * not a deletion — the primary path's force-push exactly as much as the
 * fallback's recreate. A release pull request that is CLOSED when its push is
 * processed is skipped, its head ref stays where it was, and reopening
 * afterwards repairs nothing (`services/issue/status.go` flips a flag and
 * notifies; there is no recomputation).
 *
 * release-please updates CLOSED release pull requests as a first-class flow,
 * not an edge case: `manifest.ts` `createPullRequests` collects snoozed release
 * PRs by iterating state CLOSED for the `autorelease: snooze` label
 * (`findSnoozedReleasePullRequests`) and hands them to `updatePullRequest`
 * through `maybeUpdateSnoozedPullRequest`. A closed PR is therefore an
 * ordinary input here, and both paths have to survive it.
 *
 * Measured on 16.0.3, updating a snoozed release PR, "the head ref followed
 * the branch within 15s" — BEFORE this was handled: fallback path 1/3 rounds,
 * primary path 2/3 rounds, and 0/3 on both once a few seconds of latency land
 * in the wrong place. It is a RACE between the push queue and the
 * `state: 'open'` PATCH at the end of updatePullRequest, not a clean break,
 * which is worse: it passes most of the time. AFTER: 5/5 on every path, with
 * and without injected latency.
 *
 * Hence: whenever this file knows the release PR's number and it is closed, it
 * is reopened BEFORE anything is pushed. That is not a state change this file
 * invents. `updatePullRequest` — the only caller that can see a closed PR —
 * finishes with `state: 'open'` on its own PATCH, upstream parity with
 * `github-api.ts` (`octokit.pulls.update({…, state: 'open'})`), after which
 * `maybeUpdateSnoozedPullRequest` strips the snooze label: release-please's
 * intent for that pull request is "open it again". The reopen only happens
 * earlier in the same call. `createPullRequest` never passes a closed pull
 * request at all, because `findOpenPullRequest` is its only source of one.
 *
 * ---------------------------------------------------------------------------
 * WHAT PROVES THE QUEUED del-ref LANDED, AND WHAT ONLY LOOKS LIKE IT
 * ---------------------------------------------------------------------------
 *
 * Three candidate synchronisation points for the fallback's queued close. Two
 * are worthless, and both were measured rather than reasoned about:
 *
 *   - THE BRANCH GOING 404. `DeleteBranch` removes the git ref and marks the
 *     DB row inside one transaction (`services/repository/branch.go:450-462`)
 *     and only THEN queues the del-ref (:467). On 16.0.3 the branch reads 404
 *     at t+0ms after the DELETE returns while the PR is still open until
 *     t+600ms. It proves the API call ran, nothing about the queue.
 *   - THE PR's `updated_at` ADVANCING. `CloseBranchPulls` selects through
 *     `GetUnmergedPullRequestsByHeadInfo`, `issue.is_closed = false`
 *     (`services/pull/pull.go:527-529`, `models/issues/pull_list.go:80`), so
 *     an ALREADY-closed PR is never in its result set and nothing about it is
 *     touched at all. Measured: `updated_at` unchanged 12s after deleting the
 *     branch of a closed PR.
 *   - THE PR BEING OBSERVED TO GO closed. Real — but only for a PR that was
 *     OPEN when the DELETE was issued, which is precisely what the reopen
 *     above guarantees. For one that was already closed the condition is
 *     satisfied for free by state predating the delete, on the very first GET;
 *     this file used to reopen right there, the queued close landed
 *     afterwards, and the recreate then pushed against a closed PR.
 *
 * And since the queue has no bounded delay, ordering alone is not something to
 * bet a release on. So the OUTCOME is verified rather than assumed: after the
 * rebuild, read the branch's head sha and poll `GET /git/refs/pull/N/head`
 * until it matches. If the ref does not follow — or the PR is observed closed
 * while waiting, which is conclusive, since a closed PR can no longer be
 * selected by pull_list.go:71 — the push is redone with the PR reopened first,
 * and after REF_REPAIR_ATTEMPTS the run FAILS rather than hand a human a
 * release PR showing the previous release's diff.
 *
 * `GET /pulls/N`'s `head.sha` is NOT that check. When the head branch exists
 * it is read from the BRANCH (`services/convert/pull.go:221-229`), so it
 * tracks the rebuild and reads correct while `refs/pull/N/head` — what the web
 * PR view actually diffs — is a release behind. Verified live on 16.0.3:
 * branch cded4270, `head.sha` cded4270, `refs/pull/3/head` 5269c1d5.
 *
 * ---------------------------------------------------------------------------
 * TWO MORE FORGEJO SHAPES THIS FILE HAS TO GET RIGHT
 * ---------------------------------------------------------------------------
 *
 *   - `operation: create` vs `update` is not cosmetic. `create` on a path that
 *     already exists on base is `422 repository file already exists`
 *     (`update.go:368-372`, and again in `CreateOrUpdateFile`; verified live),
 *     so the operation is chosen per file from whether that path exists on the
 *     BASE branch.
 *   - the `sha` on an `update` operation is OPTIONAL, and is sent as a
 *     concurrency check rather than because Forgejo demands one. When
 *     `OldBranch != NewBranch`, `update.go:205-212` sets
 *     `lastKnownCommit = actualBaseCommit.ID` — "when creating a new branch,
 *     ignore if a file has been changed in the meantime" — and
 *     `handleCheckErrors:307-318` then compares that value with itself, so an
 *     omitted sha passes unconditionally. (Verified: the same POST with and
 *     without `sha` both return 201.) It is sent anyway because the
 *     alternative is worse: with it, a push to the base branch between reading
 *     a file and writing the release commit is a loud `409 sha does not
 *     match`; without it, that push is silently overwritten in the release
 *     branch and REVERTED when the release PR is merged. Now that the branch
 *     is no longer deleted up front, a 409 leaves the existing release PR
 *     completely intact, so failing costs one run. GitHub cannot reach this
 *     case at all — it pins `base_tree` to the sha it read — so this is a
 *     deliberate divergence, chosen loud over silent.
 *   - one commit per release PR. N single-file calls would be N commits with N
 *     duplicated messages, hence the multi-file `files` array.
 */

/** Upstream github.ts caps issue/PR bodies at this size before sending. */
const MAX_ISSUE_BODY_SIZE = 65536;

/**
 * Forgejo has no `draft` field on its create/edit PR payloads (verified in the
 * Codeberg swagger: CreatePullRequestOption exposes title/body/head/base/
 * labels/assignees/milestone and nothing else). Draft state is derived from the
 * title instead — `setting.Repository.PullRequest.WORK_IN_PROGRESS_PREFIXES`,
 * default `WIP:,[WIP]` (`modules/setting/repository.go:231`).
 *
 * Verified live rather than assumed: setting a PR title to `WIP: …` flips the
 * API's `draft` to true, and removing it flips it back, on both spellings.
 *
 * Two consequences worth knowing before enabling `draft` on a release PR:
 *   - an instance that customises WORK_IN_PROGRESS_PREFIXES will not read our
 *     prefix as draft, and the PR opens ready-for-review with an odd title;
 *   - the prefix is part of the title, and release-please parses merged PR
 *     titles (`PullRequestTitle.parse`, manifest.ts) to recover the released
 *     version. A merged `WIP: chore(main): release 1.2.3` would not parse, and
 *     the version lookup would silently fall through to tags. In practice
 *     Forgejo strips the prefix when a PR is marked ready, so a merged PR is
 *     clean — but a draft release PR merged as-is is a trap.
 */
const WIP_PREFIX = 'WIP: ';

/**
 * Forgejo's DEFAULT work-in-progress prefixes, in the order the server tries
 * them (`modules/setting/repository.go:231`). Used only to keep an existing
 * draft PR's own spelling when rewriting its title; the authority on whether a
 * PR *is* a draft is the server's `draft` field, which honours a customised
 * list this constant cannot see.
 */
const WIP_PREFIXES = ['WIP:', '[WIP]'];

/** Colour for labels we have to create; Forgejo requires one, GitHub does not. */
const DEFAULT_LABEL_COLOR = '#ededed';

/**
 * How long the delete-and-recreate fallback waits for the forge to actually
 * close the release PR before reopening it. Observed at well under two seconds
 * on 15.0.7 and 16.0.3; the budget is generous because the cost of being wrong
 * (a PR left showing the previous release) is much higher than the cost of
 * waiting. Overshooting the budget is not an error — see reopenAfterDelete.
 */
const CLOSE_WAIT_MS = 30_000;
const CLOSE_POLL_MS = 500;

/**
 * How long to wait for `refs/pull/N/head` to catch up with the rebuilt branch,
 * and how many times to redo the push if it has not.
 *
 * This is a verification budget, not a guess at queue latency: the queue that
 * moves the ref has no bounded delay (`pushQueue.Push`,
 * `services/repository/push.go:73`), which is exactly why the outcome is
 * checked instead of waited out. On 16.0.3 the ref follows within 20-1100ms,
 * so the budget is only ever spent in full when something is genuinely wrong,
 * and the poll gives up early the moment the PR is seen closed — a state in
 * which the ref provably cannot move (`models/issues/pull_list.go:71`).
 */
const REF_WAIT_MS = 30_000;
const REF_POLL_MS = 500;
const REF_REPAIR_ATTEMPTS = 2;

interface ForgejoLabel {
  id: number;
  name: string;
}

interface ForgejoBranchInfo {
  ref: string;
  sha?: string;
  label?: string;
}

interface ForgejoPullRequest {
  number: number;
  title: string;
  body: string | null;
  state: string;
  /**
   * Server-computed: `services/convert/pull.go:80` sets it from
   * `pr.IsWorkInProgress(ctx)`, i.e. from the title prefix under the
   * INSTANCE's configured prefix list. Present on Forgejo and on Gitea
   * (`modules/structs/pull.go:39`), so it is not optional.
   */
  draft: boolean;
  head: ForgejoBranchInfo;
  base: ForgejoBranchInfo;
  labels: ForgejoLabel[] | null;
}

/** `GET /repos/{o}/{r}/branches/{name}`, trimmed to what this file reads. */
interface ForgejoBranch {
  name: string;
  commit?: {id?: string};
}

/**
 * One entry of `GET /repos/{o}/{r}/git/refs/{ref}`.
 *
 * The handler answers with a bare OBJECT when exactly one ref matches the
 * filter and an ARRAY otherwise (`routers/api/v1/repo/git_ref.go`
 * getGitRefsInternal), and in practice it is the array: the exact-match
 * shortcut compares the ref name against the raw path parameter, while the
 * lookup itself runs with `refs/` prepended to that parameter
 * (`routers/api/v1/utils/git.go:52-61`), so the two never compare equal.
 * Verified on 16.0.3: `/git/refs/pull/2/head` -> a one-element array. Both
 * shapes are handled because that mismatch is a bug upstream may fix.
 */
interface ForgejoGitRef {
  ref: string;
  object?: {sha?: string};
}

interface ForgejoContents {
  type: string;
  path: string;
  sha: string;
  /** True byte size of the blob, even when `content` came back empty. */
  size: number;
  content: string | null;
  encoding: string | null;
}

/** One entry of the `files` array of POST /repos/{owner}/{repo}/contents. */
interface ForgejoFileOperation {
  operation: 'create' | 'update' | 'delete';
  path: string;
  content?: string;
  sha?: string;
}

/**
 * Open (or reuse) a release pull request.
 *
 * Mirrors `GitHub.createPullRequest`, including its quiet contract: an empty
 * change set is not an error, it is a skip, signalled by returning a synthetic
 * pull request with `number: 0`. release-please checks for that.
 *
 * @throws {Errors.GitHubAPIError} on an API error
 */
export async function createPullRequest(
  client: ForgejoClient,
  pullRequest: PullRequest,
  targetBranch: string,
  message: string,
  updates: Update[],
  options?: ScmCreatePullRequestOptions
): Promise<PullRequest> {
  assertNoFork(options?.fork);

  const files = await buildFileOperations(client, updates, targetBranch);
  if (files.length === 0) {
    // Parity with code-suggester: "Empty change set provided. No changes need
    // to be made. Cancelling workflow." -> pr number 0. Deliberately computed
    // BEFORE any write, so a no-op run never touches the release branch.
    return {
      headBranchName: pullRequest.headBranchName,
      baseBranchName: targetBranch,
      number: 0,
      title: pullRequest.title,
      body: pullRequest.body,
      labels: pullRequest.labels,
      files: [],
    };
  }

  // Look the PR up BEFORE rebuilding the branch. On the primary path this is
  // just the reuse check; on the fallback path it is load-bearing, because the
  // fallback's DELETE closes the PR and `findOpenPullRequest` filters on
  // `state: open` — after the delete there would be nothing left to find.
  const existing = await findOpenPullRequest(
    client,
    pullRequest.headBranchName,
    targetBranch
  );

  await rebuildBranchFromBase(
    client,
    pullRequest.headBranchName,
    targetBranch,
    files,
    message,
    // `open: true` is a fact, not an assumption: findOpenPullRequest filters on
    // state and re-checks it client side. This path therefore never reopens a
    // pull request somebody deliberately closed — it cannot see one.
    existing === undefined ? undefined : {number: existing, open: true}
  );

  let number: number;
  if (existing !== undefined) {
    // Upstream reuses the open PR for this head and does not rewrite its title
    // or body here; the manifest calls updatePullRequest for that.
    number = existing;
  } else {
    const title = options?.draft
      ? applyWipPrefix(pullRequest.title)
      : pullRequest.title;

    const {data: created} = await client.request<ForgejoPullRequest>(
      'POST',
      client.repoUrl('/pulls'),
      {
        // Bare branch name = same repository. `owner:branch` would be a fork,
        // which assertNoFork() has already ruled out.
        head: pullRequest.headBranchName,
        base: targetBranch,
        title,
        body: pullRequest.body,
      }
    );
    number = created.number;
  }

  // Applied on the reuse path too, matching code-suggester, which calls
  // addLabels after openPullRequest whether it created or found the PR. Adding
  // a label that is already attached is a no-op, and it repairs a release PR
  // that lost `autorelease: pending` to a stray click.
  await addLabels(client, number, pullRequest.labels);

  return await getPullRequest(client, number);
}

/**
 * Rewrite an existing release pull request: rebuild its branch from base with
 * the new content, then update its title and body.
 *
 * Mirrors `GitHub.updatePullRequest`, including the `state: 'open'` on the
 * edit, which reopens a PR someone closed.
 *
 * @throws {Errors.GitHubAPIError} on an API error
 */
export async function updatePullRequest(
  client: ForgejoClient,
  number: number,
  pullRequest: ReleasePullRequest,
  targetBranch: string,
  options?: ScmUpdatePullRequestOptions
): Promise<PullRequest> {
  assertNoFork(options?.fork);

  // Read the pull request BEFORE writing anything. Two things depend on it:
  // the branch rebuild has to know whether the PR was open when we started — a
  // closed one has to be reopened before its push, on BOTH paths, and the
  // fallback additionally needs the open -> closed transition to synchronise on
  // (see rebuildBranchFromBase) — and the title below has to preserve its
  // CURRENT draft state, which on Forgejo is not a flag sitting safely out of
  // band — it is the title prefix this function is about to overwrite.
  const {data: current} = await client.request<ForgejoPullRequest>(
    'GET',
    client.repoUrl(`/pulls/${number}`)
  );

  const files = await buildFileOperations(
    client,
    pullRequest.updates,
    targetBranch
  );

  let message = pullRequest.title.toString();
  if (options?.signoffUser) {
    message = signoffCommitMessage(message, options.signoffUser);
  }

  // Forgejo's contents API has its own `signoff` flag, but it signs off as the
  // *committer* (the token's own identity). release-please's signoffUser is an
  // arbitrary "Name <email>" string, so the trailer is appended by hand to keep
  // the resulting commit message byte-identical to the GitHub path.
  if (files.length > 0) {
    await rebuildBranchFromBase(
      client,
      pullRequest.headRefName,
      targetBranch,
      files,
      message,
      // A CLOSED release PR is release-please's snoozed-PR flow, not an
      // anomaly (manifest.ts findSnoozedReleasePullRequests -> here), and it
      // has to be passed along WITH its state rather than dropped: dropping it
      // is what left the rebuild pushing against a closed pull request, whose
      // head ref then never moved. The PATCH below reopens it either way.
      {number, open: current.state === 'open'}
    );
  }

  // Draft state is PRESERVED, not re-derived from configuration, because on
  // GitHub updating a PR cannot change it: `github.ts` hands the PLAIN title to
  // `gitHubApi.updatePullRequest`, and code-suggester honours `draft`
  // only in `octokit.pulls.create`. Here the title IS the draft flag, so
  // writing `pullRequest.draft ? WIP: … : …` would re-draft, on every single
  // run, a release PR that a maintainer had marked ready for review — and a
  // merged `WIP:` title does not survive `PullRequestTitle.parse`, so that
  // trap would be reachable forever rather than only at creation.
  const title = preserveDraftPrefix(current, pullRequest.title.toString());

  const body = (
    options?.pullRequestOverflowHandler
      ? await options.pullRequestOverflowHandler.handleOverflow(pullRequest)
      : pullRequest.body
  )
    .toString()
    .slice(0, MAX_ISSUE_BODY_SIZE);

  const {data} = await client.request<ForgejoPullRequest>(
    'PATCH',
    client.repoUrl(`/pulls/${number}`),
    {title, body, state: 'open'}
  );
  return toPullRequest(data);
}

/**
 * Fetch a pull request by number.
 *
 * `files` is always empty, matching upstream's `GitHubAPI.getPullRequest` —
 * only the GraphQL `pullRequestIterator` path populates it.
 *
 * @throws {Errors.GitHubAPIError} if the pull request does not exist
 */
export async function getPullRequest(
  client: ForgejoClient,
  number: number
): Promise<PullRequest> {
  const {data} = await client.request<ForgejoPullRequest>(
    'GET',
    client.repoUrl(`/pulls/${number}`)
  );
  return toPullRequest(data);
}

// ---------------------------------------------------------------------------
// change set -> Forgejo file operations
// ---------------------------------------------------------------------------

/**
 * The `Update[]` -> per-file content computation of upstream's
 * `buildChangeSet`, expressed directly as Forgejo file operations.
 *
 * Deliberately self-contained rather than calling the Scm's own
 * `buildChangeSet`: an `ScmChangeSet` carries content and file mode but throws
 * away the blob sha, and this file wants that sha as a concurrency check (see
 * the header). Round tripping through the upstream shape would mean re-fetching
 * every file just to recover what we already had.
 */
async function buildFileOperations(
  client: ForgejoClient,
  updates: Update[],
  baseBranch: string
): Promise<ForgejoFileOperation[]> {
  const files: ForgejoFileOperation[] = [];

  for (const update of mergeUpdates(updates)) {
    let existing: ForgejoContents | undefined;
    try {
      existing = await getFileOnBranch(client, update.path, baseBranch);
    } catch (err) {
      if (!(err instanceof Errors.FileNotFoundError)) throw err;
      // Missing and not creatable: upstream skips the update entirely rather
      // than failing the release.
      if (!update.createIfMissing) continue;
    }

    const currentContent = existing
      ? Buffer.from(existing.content ?? '', 'base64').toString('utf8')
      : undefined;

    let updated: string | undefined = currentContent;
    for (const updater of update.updaters) {
      updated = updater.updateContent(updated);
    }
    // An updater returning '' or undefined means "no change" upstream too.
    if (!updated) continue;

    const content = Buffer.from(updated, 'utf8').toString('base64');
    files.push(
      existing
        ? {operation: 'update', path: update.path, content, sha: existing.sha}
        : {operation: 'create', path: update.path, content}
    );
  }

  return files;
}

interface MergedUpdate {
  path: string;
  createIfMissing: boolean;
  updaters: Update['updater'][];
}

/**
 * Upstream `mergeUpdates` + `CompositeUpdater`: several plugins can propose
 * updates to the same file (the node-workspace plugin also rewrites a manifest
 * another updater already touched). They must be chained, not raced — two
 * operations on one path in a single Forgejo commit would also be rejected.
 */
function mergeUpdates(updates: Update[]): MergedUpdate[] {
  const byPath = new Map<string, MergedUpdate>();
  for (const update of updates) {
    const merged = byPath.get(update.path);
    if (merged) {
      merged.updaters.push(update.updater);
    } else {
      byPath.set(update.path, {
        path: update.path,
        // Upstream takes createIfMissing from the FIRST update for the path.
        createIfMissing: update.createIfMissing,
        updaters: [update.updater],
      });
    }
  }
  return [...byPath.values()];
}

/**
 * Read one file at a ref.
 *
 * @throws {Errors.FileNotFoundError} if absent. This mapping is the highest
 *   value line in the file: release-please catches FileNotFoundError by type in
 *   fifteen places, and getting it wrong does not throw — it makes
 *   release-please believe a file exists, or skip a package.
 * @throws {Error} if the file is too large for this instance to return; see the
 *   oversized-blob guard below.
 */
async function getFileOnBranch(
  client: ForgejoClient,
  path: string,
  branch: string
): Promise<ForgejoContents> {
  const url = `${client.repoUrl(
    `/contents/${encodePath(path)}`
  )}?ref=${encodeURIComponent(branch)}`;

  let data: ForgejoContents | ForgejoContents[];
  try {
    ({data} = await client.request<ForgejoContents | ForgejoContents[]>(
      'GET',
      url,
      undefined,
      {allow404: true}
    ));
  } catch (err) {
    if (err instanceof ForgejoNotFoundError) {
      throw new Errors.FileNotFoundError(path);
    }
    throw err;
  }

  // Unlike GitHub's contents API, a Forgejo directory returns a bare JSON ARRAY
  // (verified against codeberg.org .../contents/models). Symlinks and
  // submodules come back as objects with a null `content`. None of these is a
  // file we can update, and treating them as "present but empty" would feed an
  // updater a blank string and quietly wipe the path.
  if (Array.isArray(data) || data.type !== 'file') {
    throw new Errors.FileNotFoundError(path);
  }

  // THE OVERSIZED-BLOB TRAP. For a blob larger than the instance's
  // `[api] DEFAULT_MAX_BLOB_SIZE` the contents endpoint answers 200 with an
  // empty content STRING — not an error, not null, and with a correct `size`:
  //
  //   modules/git/blob.go:145-152 NewReader(limit) -> BlobTooLargeError
  //                               when `actualSize > limit`
  //   modules/git/blob.go:192-196 GetContentBase64 propagates ("", err)
  //   services/repository/files/content.go:272-289
  //                               GetBlobBySHA SWALLOWS BlobTooLargeError
  //                               !errors.As(err, &git.BlobTooLargeError{})
  //   services/repository/files/content.go:194-203
  //                               GetContents still sets Type "file",
  //                               Encoding "base64" and the true Size
  //   modules/setting/api.go:27   DefaultMaxBlobSize = 10485760 (10 MiB),
  //                               instance-configurable DOWNWARD
  //
  // Reproduced against forgejo 16.0.3: an 11534336-byte file returns
  // {"type":"file","size":11534336,"encoding":"base64","content":""} while a
  // genuinely empty file returns {"size":0,"content":""} — which is why the
  // test is `size > 0` and not `content === ''` alone. The type check above
  // does NOT catch it: `type` is "file" and the sha is real.
  //
  // Left unguarded, `buildFileOperations` decodes that to '', hands an updater
  // a blank file, and commits the result with a sha that matches — a silent
  // truncation of, say, a long-lived CHANGELOG.md, in a release commit.
  // Deliberately NOT FileNotFoundError: the file exists, and saying otherwise
  // lets `createIfMissing` overwrite it with a freshly generated one.
  if (data.size > 0 && (data.content ?? '') === '') {
    throw new Error(
      `${path} is ${data.size} bytes and this Forgejo instance returned no ` +
        `content for blob ${data.sha}: it is above the instance's ` +
        '[api] DEFAULT_MAX_BLOB_SIZE (10 MiB unless configured lower), which ' +
        'Forgejo reports as an empty base64 string rather than as an error. ' +
        'Refusing to treat it as an empty file'
    );
  }

  return data;
}

// ---------------------------------------------------------------------------
// branch handling
// ---------------------------------------------------------------------------

/** The body of the one POST that rebuilds a release branch. */
interface RebuildCommitBody {
  branch: string;
  new_branch: string;
  force_overwrite_new_branch: boolean;
  message: string;
  files: ForgejoFileOperation[];
}

/**
 * The release pull request a rebuild has to carry across its push, if this run
 * knows of one.
 *
 * `open` is its state as the CALLER observed it, and it is load-bearing twice
 * over (see the header):
 *
 *   - a push moves `refs/pull/N/head` only while the PR is open
 *     (`models/issues/pull_list.go:71`), so a closed one is reopened first;
 *   - the fallback's synchronisation point — observing the forge close the PR
 *     — is satisfied for free, on the very first GET, by a PR that was already
 *     closed, which is how the head ref used to end up a release behind.
 *
 * Only `updatePullRequest` may pass `open: false`, and it may because it ends
 * with `state: 'open'` on its own PATCH (upstream parity, `github-api.ts`
 * `octokit.pulls.update({…, state: 'open'})`) and release-please then strips
 * the snooze label: that pull request was going to end the call open
 * regardless, so this moves the reopen earlier rather than deciding anything
 * on its own. `createPullRequest` sources its number from
 * `findOpenPullRequest` and so cannot reach a closed pull request at all.
 */
interface RebuildPullRequest {
  number: number;
  open: boolean;
}

/**
 * Rebuild `branchName` from `baseBranch` and write every file in one commit —
 * upstream's force-push, expressed with the only write API Forgejo has.
 *
 * See the header comment for the full reasoning; the short version is that
 * `force_overwrite_new_branch` does this atomically on Forgejo >= 16.0.0,
 * every older server needs the careful ordering in `reopenAfterDelete`, and
 * BOTH need the release pull request to be open while the push is processed.
 */
async function rebuildBranchFromBase(
  client: ForgejoClient,
  branchName: string,
  baseBranch: string,
  files: ForgejoFileOperation[],
  message: string,
  pullRequest: RebuildPullRequest | undefined
): Promise<void> {
  // `branch` is what the commit is based on, `new_branch` is where it lands —
  // so the tree starts as an exact copy of base and the `sha` values collected
  // from base are the ones update.go compares against.
  const body: RebuildCommitBody = {
    branch: baseBranch,
    new_branch: branchName,
    force_overwrite_new_branch: true,
    message,
    files,
  };

  // BEFORE anything is pushed. `pushUpdates` hands every non-deleting push to
  // `AddTestPullRequestTask` (`services/repository/push.go:171-173`) and the
  // pull requests it can act on exclude closed ones
  // (`services/pull/pull.go:309` -> `models/issues/pull_list.go:71`), so a
  // push against a closed release PR leaves `refs/pull/N/head` where it was
  // and no later reopen recomputes it. This applies to the force-push below
  // just as much as to the fallback's recreate — the primary path is not
  // exempt, it merely has no delete of its own to blame.
  if (pullRequest !== undefined && !pullRequest.open) {
    await reopenPullRequest(client, pullRequest.number);
  }

  await pushRebuiltBranch(client, branchName, body, pullRequest?.number);

  if (pullRequest !== undefined) {
    await ensurePullRefFollowedBranch(
      client,
      branchName,
      body,
      pullRequest.number
    );
  }
}

/**
 * The push itself: one force-push if the server honours the flag, otherwise
 * the ordered delete-and-recreate.
 *
 * `openPullRequest` is the release PR's number and it must be OPEN by now —
 * `rebuildBranchFromBase` reopens it first — because the wait in
 * `reopenAfterDelete` is an observation of the open -> closed transition and
 * has nothing to observe otherwise.
 */
async function pushRebuiltBranch(
  client: ForgejoClient,
  branchName: string,
  body: RebuildCommitBody,
  openPullRequest: number | undefined
): Promise<void> {
  try {
    await client.request('POST', client.repoUrl('/contents'), body);
    return;
  } catch (err) {
    // A server that honours the flag CANNOT produce this error: update.go:140
    // only raises ErrBranchAlreadyExists when `!opts.ForceOverwriteNewBranch`.
    // Receiving it is therefore proof that the field was ignored, i.e. that
    // this is Forgejo < 16.0.0 or Gitea. Anything else is a real failure and
    // must not trigger a destructive fallback.
    if (!isBranchAlreadyExists(err)) throw err;
  }

  await deleteBranchIfExists(client, branchName);
  if (openPullRequest !== undefined) {
    await reopenAfterDelete(client, openPullRequest);
  }
  await client.request('POST', client.repoUrl('/contents'), body);
}

/**
 * Verify the thing that actually matters, and repair it if it is wrong.
 *
 * Everything above is ordering, and ordering is a bet on a queue with no
 * bounded delay (`pushQueue.Push`, `services/repository/push.go:73`). What a
 * human is finally shown is `refs/pull/N/head` — the web PR view diffs
 * `pr.GetGitRefName()` — so that ref is read back and compared against the
 * branch this run just built. If it did not follow, the push is redone with
 * the PR reopened first, which is the one repair available: `PushToBaseRepo`
 * (`services/pull/pull.go:318`) force-pushes the head branch's CURRENT tip, so
 * a late push converges on the same commit rather than compounding.
 *
 * Failing loudly at the end is deliberate. A release PR whose head ref lags
 * its branch is not a degraded result, it is a wrong one: it shows the
 * previous release's diff and commit list to whoever is asked to merge it,
 * with nothing anywhere to say so. The branch itself is correct at that point,
 * so a re-run repairs it.
 */
async function ensurePullRefFollowedBranch(
  client: ForgejoClient,
  branchName: string,
  body: RebuildCommitBody,
  number: number
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const branchHead = await branchHeadSha(client, branchName);
    // No branch at all means the rebuild did not land, and the POST that
    // failed to land it would have thrown. Nothing to compare against.
    if (branchHead === undefined) return;

    const observed = await waitForPullRef(client, number, branchHead);
    // 'moved' is the good case; 'unreadable' means this server does not expose
    // the pull ref through the git-refs endpoint, so there is nothing to
    // verify with and the ordering above has to stand on its own. Neither is a
    // reason to touch the pull request again.
    if (observed !== 'stale') return;

    if (attempt >= REF_REPAIR_ATTEMPTS) {
      const stuckAt = await pullHeadRefSha(client, number);
      throw new Error(
        `refs/pull/${number}/head is at ${stuckAt ?? 'an unreadable commit'} ` +
          `but ${branchName} was rebuilt to ${branchHead}: this Forgejo did ` +
          `not move the pull request's head ref within ${REF_WAIT_MS}ms, ` +
          `across ${REF_REPAIR_ATTEMPTS + 1} attempts. The release branch is ` +
          'correct; the pull request would show the PREVIOUS release, so ' +
          'this run fails instead. Re-running rebuilds and usually repairs it'
      );
    }

    // A close queued by the fallback's DELETE can still land after the
    // recreate on a slow queue, which re-closes the PR and makes the recreate
    // push a no-op for the ref. Reopen and push again.
    await reopenPullRequest(client, number);
    await pushRebuiltBranch(client, branchName, body, number);
  }
}

type PullRefObservation = 'moved' | 'stale' | 'unreadable';

/**
 * Poll `refs/pull/N/head` until it reaches `expected`.
 *
 * Two early exits, both meaningful. A pull request observed CLOSED while
 * waiting is conclusive rather than merely discouraging: `TestPullRequest`
 * cannot select it (`models/issues/pull_list.go:71`), so the ref will not move
 * on its own however long this waits. And a ref that does not read AT ALL is
 * reported as unverifiable straight away rather than waited out: an existing
 * pull request always has a `refs/pull/N/head` — it is written when the PR is
 * opened, and deleting the head branch does not remove it, since it lives in
 * the BASE repository — so a 404 here says this instance will not serve pull
 * refs, not that this one is late. Spending the full budget on that would tax
 * every release PR on such a server for an answer that will not change.
 */
async function waitForPullRef(
  client: ForgejoClient,
  number: number,
  expected: string
): Promise<PullRefObservation> {
  const deadline = Date.now() + REF_WAIT_MS;
  for (;;) {
    const sha = await pullHeadRefSha(client, number);
    if (sha === undefined) return 'unreadable';
    if (sha === expected) return 'moved';
    if ((await pullRequestState(client, number)) === 'closed') return 'stale';
    if (Date.now() >= deadline) return 'stale';
    await sleep(REF_POLL_MS);
  }
}

/** The head commit of a branch, or undefined if the branch is gone. */
async function branchHeadSha(
  client: ForgejoClient,
  branchName: string
): Promise<string | undefined> {
  try {
    const {data} = await client.request<ForgejoBranch>(
      'GET',
      client.repoUrl(`/branches/${encodePath(branchName)}`),
      undefined,
      {allow404: true}
    );
    return data?.commit?.id;
  } catch (err) {
    if (err instanceof ForgejoNotFoundError) return undefined;
    throw err;
  }
}

/**
 * The commit `refs/pull/N/head` points at, or undefined if this server will
 * not tell us.
 *
 * The git-data READ API is registered on both forges (`routers/api/v1/api.go`
 * `m.Get` under `/git`), and pull refs are ordinary refs to it — the handler
 * filters the ref list by prefix and does not special-case `refs/pull`
 * (`routers/api/v1/utils/git.go:52-61`). A 404 therefore means "no such ref
 * here", which is why the caller treats it as unverifiable rather than as a
 * mismatch.
 */
async function pullHeadRefSha(
  client: ForgejoClient,
  number: number
): Promise<string | undefined> {
  const ref = `refs/pull/${number}/head`;
  try {
    const {data} = await client.request<ForgejoGitRef | ForgejoGitRef[]>(
      'GET',
      client.repoUrl(`/git/${ref}`),
      undefined,
      {allow404: true}
    );
    const refs = Array.isArray(data) ? data : data ? [data] : [];
    return refs.find(entry => entry.ref === ref)?.object?.sha;
  } catch (err) {
    if (err instanceof ForgejoNotFoundError) return undefined;
    throw err;
  }
}

async function pullRequestState(
  client: ForgejoClient,
  number: number
): Promise<string> {
  const {data} = await client.request<ForgejoPullRequest>(
    'GET',
    client.repoUrl(`/pulls/${number}`)
  );
  return data.state;
}

/**
 * Reopen a release pull request.
 *
 * Forgejo takes this on the ISSUE-shaped fields of the PR edit endpoint
 * (`routers/api/v1/repo/pull.go` EditPullRequest -> `issue_service`
 * `ChangeStatus`) and it is synchronous, unlike the close the push queue
 * performs — which is the asymmetry every ordering decision here turns on.
 */
async function reopenPullRequest(
  client: ForgejoClient,
  number: number
): Promise<void> {
  await client.request('PATCH', client.repoUrl(`/pulls/${number}`), {
    state: 'open',
  });
}

/**
 * `ErrBranchAlreadyExists` out of the contents API.
 *
 * Both forges map it to 422 with the same text —
 * `routers/api/v1/repo/file.go:769-776` (Forgejo) and Gitea's
 * `handleCreateOrUpdateFileError`, both formatting
 * `models/git/branch.go:54-56` "branch already exists [name: %s]". Matching on
 * the message as well as the status matters: four other error types share that
 * 422, including `repository file already exists`, and treating one of those as
 * "the server is old" would delete a branch over a genuine bug.
 *
 * The message survives to the client because `APIContext.Error` redacts only
 * 500s (`services/context/api.go:370-376`). Verified live against 15.0.7:
 * `422 {"message":"branch already exists [name: rel]"}`.
 */
function isBranchAlreadyExists(err: unknown): boolean {
  if (!(err instanceof Errors.GitHubAPIError)) return false;
  if (err.status !== 422) return false;
  // client.ts puts the response body on the cause; err.message is the request
  // line it composed itself.
  return /branch already exists/i.test(err.cause?.message ?? '');
}

/**
 * Wait for the forge to close the release pull request, then reopen it.
 *
 * Only the fallback needs this, and the ORDER is the whole point. The delete's
 * close is asynchronous — `PushUpdates` ends in `pushQueue.Push(opts)`
 * (`services/repository/push.go:73`), a worker-pool queue — so reopening
 * immediately after the DELETE returns can be undone by a close that lands a
 * moment later, and recreating the branch first means the new-ref push finds a
 * closed PR and skips it. Observing the close is the only synchronisation
 * point the API offers.
 *
 * THE PULL REQUEST MUST HAVE BEEN OPEN WHEN THE DELETE WAS ISSUED. What is
 * being observed is the open -> closed TRANSITION; a PR that was already
 * closed satisfies `state === 'closed'` on the first GET out of state that
 * predates the delete entirely, and this returns having proved nothing — the
 * queued close then lands after the reopen and the recreate pushes against a
 * closed PR. `rebuildBranchFromBase` guarantees the precondition by reopening
 * first, and there is no weaker signal to fall back on: an already-closed PR
 * is not even selected by `CloseBranchPulls`
 * (`GetUnmergedPullRequestsByHeadInfo`, `issue.is_closed = false`,
 * `models/issues/pull_list.go:80`), so the forge never touches it and not even
 * its `updated_at` moves — measured, 12s after the delete, on 16.0.3.
 *
 * Overshooting the budget is NOT an error. If the PR is never closed the
 * caller's next step — recreating the branch — is exactly right, because an
 * open PR is what the new-ref push needs. Timing out therefore means "this
 * forge did not close it", which is the good case; and if it merely means "not
 * yet", `ensurePullRefFollowedBranch` is what catches the late close.
 */
async function reopenAfterDelete(
  client: ForgejoClient,
  number: number
): Promise<void> {
  const deadline = Date.now() + CLOSE_WAIT_MS;
  for (;;) {
    if ((await pullRequestState(client, number)) === 'closed') {
      await reopenPullRequest(client, number);
      return;
    }
    if (Date.now() >= deadline) return;
    await sleep(CLOSE_POLL_MS);
  }
}

async function deleteBranchIfExists(
  client: ForgejoClient,
  branchName: string
): Promise<void> {
  try {
    await client.request(
      'DELETE',
      client.repoUrl(`/branches/${encodePath(branchName)}`),
      undefined,
      {allow404: true}
    );
  } catch (err) {
    // Absent is the desired end state, so a 404 is success.
    if (!(err instanceof ForgejoNotFoundError)) throw err;
  }
}

// ---------------------------------------------------------------------------
// pull request lookup / labels
// ---------------------------------------------------------------------------

/**
 * The equivalent of upstream's `octokit.pulls.list({head})` reuse check.
 *
 * The `head`/`base` query filters are relatively recent; an older Forgejo
 * ignores unknown query parameters rather than rejecting them, and would hand
 * back every open pull request in the repository. Taking the first result would
 * then attach the release to an unrelated PR, so the match is re-checked
 * client side and the filters are treated as an optimisation only.
 */
async function findOpenPullRequest(
  client: ForgejoClient,
  headBranchName: string,
  baseBranch: string
): Promise<number | undefined> {
  const pulls = client.paginate<ForgejoPullRequest>(client.repoUrl('/pulls'), {
    state: 'open',
    head: headBranchName,
    base: baseBranch,
  });
  for await (const pull of pulls) {
    if (
      pull.head?.ref === headBranchName &&
      pull.base?.ref === baseBranch &&
      pull.state === 'open'
    ) {
      return pull.number;
    }
  }
  return undefined;
}

/**
 * Attach labels to a release pull request, matching what code-suggester does at
 * the end of its create flow.
 *
 * Two Forgejo differences, both silent if ignored:
 *
 *  1. `CreatePullRequestOption.labels` is `integer[]` — label IDs. Names go
 *     through the issue-labels endpoint instead, whose `labels` field accepts
 *     "a list of integers representing label IDs or a list of strings
 *     representing label names" (Codeberg swagger, IssueLabelsOption). The two
 *     forms cannot be mixed in one request; all-strings it is.
 *  2. Forgejo resolves those names against labels that already exist and DROPS
 *     the ones that do not, with a 200 (verified live: posting an unknown name
 *     returns 200 and a label list that does not contain it). GitHub creates a
 *     missing label on assignment. Leaving that unmatched is not cosmetic:
 *     `autorelease: pending` is how release-please finds its own open release
 *     PR on the next run, so a dropped label means a duplicate release PR every
 *     single run, with nothing in any log to say why.
 *
 * So: POST the names, read the resulting label set out of the SAME response,
 * and create only what actually failed to attach. The obvious alternative —
 * list `/repos/{o}/{r}/labels` first and create anything missing from it — is
 * what this used to do, and it is wrong on an organisation-owned repository:
 * `prepareForReplaceOrAdd` (`routers/api/v1/repo/issue_label.go:358-372`)
 * resolves names against repo labels AND, when the owner is an organisation,
 * `GetLabelIDsInOrgByNames`, while `/repos/{o}/{r}/labels` lists repo labels
 * only. Verified live on an org repo whose org defines `autorelease: pending`
 * and whose repo does not: the old code created a repo-level twin and the PR
 * came back carrying the name TWICE. Resolving through the server's own lookup
 * cannot make that mistake, and it needs no `read:organization` token scope —
 * which the package does not ask for.
 */
async function addLabels(
  client: ForgejoClient,
  number: number,
  labels: string[]
): Promise<void> {
  if (labels.length === 0) return;

  const attached = await attachLabels(client, number, labels);
  const missing = labels.filter(name => !attached.has(name));
  if (missing.length === 0) return;

  for (const name of missing) {
    await client.request('POST', client.repoUrl('/labels'), {
      name,
      color: DEFAULT_LABEL_COLOR,
    });
  }
  // Not verified a second time on purpose. A name that still will not attach
  // means the repository puts these labels in one exclusive Forgejo scope, in
  // which case `RemoveDuplicateExclusiveIssueLabels` removing the previous one
  // is the user's configuration working as intended, not our bug.
  await attachLabels(client, number, missing);
}

/**
 * POST label names and return the names actually on the issue afterwards.
 *
 * The handler answers with the issue's FULL resulting label set
 * (`convert.ToLabelList(issue.Labels, …)`), not just the ones it accepted, so
 * a name present here either resolved now or was already attached — both mean
 * "a label with this name exists and is on the PR", which is all the caller
 * needs to know.
 */
async function attachLabels(
  client: ForgejoClient,
  number: number,
  labels: string[]
): Promise<Set<string>> {
  const {data} = await client.request<ForgejoLabel[]>(
    'POST',
    client.repoUrl(`/issues/${number}/labels`),
    {labels}
  );
  return new Set((data ?? []).map(label => label.name));
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function toPullRequest(data: ForgejoPullRequest): PullRequest {
  return {
    headBranchName: data.head?.ref ?? '',
    baseBranchName: data.base?.ref ?? '',
    number: data.number,
    title: data.title,
    body: data.body || '',
    // Upstream returns [] here too; only the iterator path fills files in.
    files: [],
    labels: (data.labels ?? []).map(label => label.name).filter(name => !!name),
  };
}

/**
 * Encode a path for a URL without destroying its separators. Forgejo routes
 * `/contents/*` and `/branches/*` as wildcards, so `/` must stay literal while
 * everything else is escaped.
 */
function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function applyWipPrefix(title: string): string {
  return title.startsWith(WIP_PREFIX) ? title : `${WIP_PREFIX}${title}`;
}

/**
 * Give `title` whatever draft marker the pull request is wearing right now.
 *
 * The server's `draft` is the authority on whether it IS a draft — it is
 * computed from the instance's own WORK_IN_PROGRESS_PREFIXES, which this
 * process cannot read. The existing title supplies the marker's exact spelling
 * and spacing, so `[WIP] foo` stays `[WIP] bar` rather than being rewritten to
 * `WIP: bar`; the comparison is case-insensitive because
 * `HasWorkInProgressPrefix` (`models/issues/pull.go:799-806`) upper-cases both
 * sides.
 *
 * If the PR is a draft under a prefix list this file does not know, the marker
 * cannot be identified and `WIP: ` is used — which on such an instance means
 * the PR stops being a draft. That is the same limitation the WIP_PREFIX
 * comment already describes for creation, and there is no third option: the
 * old title carries the previous release's version and cannot be kept.
 */
function preserveDraftPrefix(
  current: ForgejoPullRequest,
  title: string
): string {
  if (!current.draft) return title;
  const marker = wipMarkerOf(current.title);
  return marker === undefined ? applyWipPrefix(title) : `${marker}${title}`;
}

/** The leading WIP marker of `title`, separator spacing included, if any. */
function wipMarkerOf(title: string): string | undefined {
  const upper = title.toUpperCase();
  for (const prefix of WIP_PREFIXES) {
    if (!upper.startsWith(prefix.toUpperCase())) continue;
    const rest = title.slice(prefix.length);
    const spacing = rest.length - rest.trimStart().length;
    return title.slice(0, prefix.length + spacing);
  }
  return undefined;
}

/**
 * Byte-for-byte reimplementation of upstream's `signoffCommitMessage`,
 * including the rejection message, so a misconfigured `signoffUser` fails the
 * same way it would on GitHub.
 */
function signoffCommitMessage(commitMessage: string, signoffUser: string) {
  if (!/^([^<]+)\s*<([^>]+)>$/i.test(signoffUser)) {
    throw new Error(
      `The format of '${signoffUser}' is not a valid email address with display name`
    );
  }
  return commitMessage + `\n\nSigned-off-by: ${signoffUser}`;
}

/**
 * Forks are not supported.
 *
 * Doing it properly means creating the fork, polling until its git data is
 * ready (GitHub's docs allow five minutes), pushing there and opening the PR
 * with a `forkOwner:branch` head. That is a feature, not a detail, and release
 * automation running against its own repository never needs it.
 *
 * `undefined` is treated as "no fork" rather than rejected: upstream's
 * updatePullRequest defaults an unset `fork` to TRUE, which would make the
 * default path throw. Only an explicit request for a fork is refused, and it is
 * refused loudly rather than silently opening a same-repo PR.
 */
function assertNoFork(fork: boolean | undefined): void {
  if (fork === true) {
    throw new Error(
      'release-pleasejo does not support opening release pull requests from a fork; set fork: false'
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
