// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

/**
 * Releases, issue comments and issue labels.
 *
 * These four calls are the *write* half of a release run, and between them they
 * carry release-please's entire idempotency story:
 *
 *   1. createRelease() must raise Errors.DuplicateReleaseError when the release
 *      already exists. Manifest.createReleasesForPullRequest() catches that by
 *      type and treats the release as "already done" instead of aborting the
 *      run -- see manifest.ts around the `duplicateReleases` array. Without it,
 *      a run that dies half way through a multi-package release can never be
 *      retried: the first already-created release kills it every time.
 *
 *   2. The label swap ('autorelease: pending' -> 'autorelease: tagged') is how
 *      release-please remembers that a merged PR has been released. If a label
 *      silently fails to apply, every subsequent run re-releases the same PR.
 *      Forgejo makes that failure mode *easy* to hit -- see the long comment on
 *      resolveOrCreateLabelIds() below.
 */

import {Errors} from '../scm-types';
import type {Release, ScmRelease, ScmReleaseOptions} from '../scm-types';
import type {ForgejoClient} from './client';

/**
 * Colour for a label we have to invent.
 *
 * GitHub's `issues.addLabels` creates missing labels for you and picks a random
 * colour; Forgejo's CreateLabelOption makes `color` REQUIRED (verified against
 * the CreateLabelOption definition in codeberg.org/swagger.v1.json). release-please
 * never supplies one -- it has no notion of label colour at all -- so we pick
 * GitHub's default label grey and move on.
 */
const DEFAULT_LABEL_COLOR = 'ededed';

/** Subset of Forgejo's `Release` that we actually read. */
interface ForgejoRelease {
  id: number;
  tag_name: string;
  /** May be the empty string -- see the note in toScmRelease(). */
  target_commitish?: string;
  name?: string;
  body?: string;
  html_url: string;
  upload_url?: string;
  draft?: boolean;
  prerelease?: boolean;
}

/** Subset of Forgejo's `Label`. */
interface ForgejoLabel {
  id: number;
  name: string;
}

/** Subset of Forgejo's `Comment`. */
interface ForgejoComment {
  id: number;
  html_url: string;
}

/**
 * Create a release, and the tag it points at.
 *
 * TAG CREATION. Forgejo's POST /repos/{o}/{r}/releases *does* create a missing
 * git tag from `target_commitish` -- it is not GitHub-specific behaviour that
 * we have to emulate. Verified in Forgejo's services/release/release.go:
 * CreateRelease() calls createTag(), which does `if !gitRepo.IsTagExist(...)`
 * then `gitRepo.CreateTag(rel.TagName, commit.ID.String())` where the commit is
 * resolved with `gitRepo.GetCommit(rel.Target)` (any committish, so a full SHA
 * is fine). So the common path needs exactly one request, same as GitHub.
 *
 * The one hole is drafts: that whole block is guarded by `if !rel.IsDraft`, so
 * a draft release creates no tag. GitHub behaves the same way, which is why
 * upstream github-api.ts pushes the ref itself when `options.forceTag` is set.
 * We mirror that with POST /repos/{o}/{r}/tags.
 *
 * @throws {Errors.DuplicateReleaseError} if a release already exists for the tag
 * @throws {Errors.GitHubAPIError} on any other API error
 */
export async function createRelease(
  client: ForgejoClient,
  release: Release,
  options: ScmReleaseOptions = {}
): Promise<ScmRelease> {
  const tagName = release.tag.toString();

  if (options.forceTag) {
    await createTagIfMissing(client, tagName, release.sha);
  }

  let created: ForgejoRelease;
  try {
    const {data} = await client.request<ForgejoRelease>(
      'POST',
      client.repoUrl('/releases'),
      {
        tag_name: tagName,
        target_commitish: release.sha,
        name: release.name,
        // Forgejo calls the release body `body` on the wire (x-go-name: Note).
        // It has no body_text/body_html twins, so unlike upstream there is
        // nothing to fall back through when reading it back.
        body: release.notes,
        draft: !!options.draft,
        prerelease: !!options.prerelease,
      }
    );
    created = data;
  } catch (e) {
    if (isDuplicateRelease(e)) {
      // `as never`: DuplicateReleaseError's signature wants an Octokit
      // RequestError, a type this package deliberately does not depend on.
      throw new Errors.DuplicateReleaseError(asRequestError(e) as never, tagName);
    }
    throw e;
  }

  return toScmRelease(created, release.sha);
}

/**
 * Post a comment on an issue or pull request, returning the comment's URL.
 *
 * Forgejo has no separate PR-comment endpoint: pull requests are issues and
 * share one per-repo `index` namespace, so a PR number addresses the issue
 * endpoint directly. Verified live -- GET /repos/forgejo/forgejo/issues/9000/comments
 * on Codeberg returns the comments of PR #9000, each with `pull_request_url`
 * set and `issue_url` empty.
 */
export async function commentOnIssue(
  client: ForgejoClient,
  comment: string,
  number: number
): Promise<string> {
  const {data} = await client.request<ForgejoComment>(
    'POST',
    client.repoUrl(`/issues/${number}/comments`),
    {body: comment}
  );
  return data.html_url;
}

/**
 * Add labels to an issue or pull request.
 *
 * See resolveOrCreateLabelIds() for why this cannot just POST the names.
 */
export async function addIssueLabels(
  client: ForgejoClient,
  labels: string[],
  number: number
): Promise<void> {
  if (labels.length === 0) {
    return;
  }
  const ids = await resolveOrCreateLabelIds(client, labels);
  // POST adds; PUT would replace the issue's whole label set. GitHub's
  // issues.addLabels is additive, so POST is the parity-preserving choice.
  const {data} = await client.request<ForgejoLabel[]>(
    'POST',
    client.repoUrl(`/issues/${number}/labels`),
    {labels: ids}
  );

  // Post-condition, not paranoia -- and it demonstrably fires. Forgejo answers
  // this endpoint with the issue's RESULTING label set, and its handler DROPS
  // ids it cannot resolve rather than failing (issue_label.go: GetLabelsByIDs
  // keeps what it finds). Verified live on 16.0.3, in both directions:
  //
  //   POST /issues/1/labels {"labels":[999999]}
  //     -> 200 [{"id":1,...}]        <- bogus id gone, no error at all
  //   POST /issues/1/labels {"labels":["autorelease: pending",
  //                                    "autorelease: tagged"]}
  //     -> 200 [{"id":1,"name":"autorelease: pending"}]
  //                                  <- the label the repo lacks, dropped
  //
  // Since a silently-unapplied 'autorelease: tagged' makes release-please
  // re-release the same pull request on every subsequent run, turn that silence
  // into a loud failure.
  const landed = new Set((data ?? []).map(label => label.id));
  const missing = ids.filter(id => !landed.has(id));
  if (missing.length > 0) {
    throw new Errors.GitHubAPIError(
      {
        status: 500,
        message: `labels ${missing.join(', ')} were not applied`,
        // GitHubAPIError assigns `this.stack = requestError.stack` verbatim,
        // so omitting this yields a thrown error with stack === undefined.
        stack: new Error().stack,
      } as never,
      `failed to apply labels ${labels.join(', ')} to issue/pull ${number}`
    );
  }
}

/**
 * Remove labels from an issue or pull request.
 *
 * We read the labels currently ON the issue and delete the matches by id,
 * rather than deleting by name. Three reasons, in descending order of how much
 * they would hurt:
 *
 *   - DELETE .../issues/{index}/labels/{identifier} only learned to accept a
 *     name in recent Forgejo; the numeric id has always worked. Older
 *     Gitea-lineage servers parse that segment with strconv.ParseInt and
 *     nothing else.
 *   - release-please's label names contain a space and a colon
 *     ('autorelease: pending'), so a name in the path is a URL-encoding
 *     question we do not need to have.
 *   - Reading the issue's own labels picks up org-level labels too, which
 *     GET /repos/{o}/{r}/labels does not list.
 *
 * DELIBERATE DIVERGENCE FROM GITHUB. Upstream fires one removeLabel per name
 * through Promise.all and lets a failure propagate; on GitHub, removing a label
 * an issue does not carry is a 404. Here a name that is not on the issue is
 * simply not in the list we fetched, so it is a no-op. That direction is the
 * safe one: manifest.ts calls removeIssueLabels() immediately before
 * addIssueLabels() when tagging a released PR, so a throw on the remove would
 * mean the 'autorelease: tagged' label never lands and the PR gets released
 * again on the next run. The removals are also sequential rather than parallel
 * -- there are only ever one or two, and a rejected member of a Promise.all
 * leaves its siblings running against the same issue timeline.
 */
export async function removeIssueLabels(
  client: ForgejoClient,
  labels: string[],
  number: number
): Promise<void> {
  if (labels.length === 0) {
    return;
  }
  const wanted = new Set(labels.map(normalizeLabelName));

  // LabelListWithoutPagination -- a plain array, no paging to do.
  const {data} = await client.request<ForgejoLabel[]>(
    'GET',
    client.repoUrl(`/issues/${number}/labels`)
  );
  const applied = (data ?? []).filter(label =>
    wanted.has(normalizeLabelName(label.name))
  );

  for (const label of applied) {
    // No request body: Forgejo's DeleteLabelsOption body is optional and its
    // JSON binder treats an empty body as a zero struct (`err != io.EOF` in
    // code.forgejo.org/go-chi/binding). A 204 comes back with no content.
    await client.request<void>(
      'DELETE',
      client.repoUrl(`/issues/${number}/labels/${label.id}`)
    );
  }
}

/**
 * Turn label NAMES into label IDS, creating any that the repo does not have.
 *
 * THIS IS THE REAL FORGEJO/GITHUB DIFFERENCE IN THIS FILE, and it is a silent
 * one. GitHub's issues.addLabels takes names and creates whatever is missing.
 * Forgejo's POST /repos/{o}/{r}/issues/{index}/labels takes an array that may
 * be ids or names -- but never a mix (400) -- and, critically, when given names
 * it resolves them with GetLabelIDsInRepoByNames() and simply keeps whatever
 * came back. A name that does not exist in the repo is DROPPED. No 404, no 422:
 * the call returns 200 and the label is not applied. Verified in Forgejo's
 * routers/api/v1/repo/issue_label.go, prepareForReplaceOrAdd().
 *
 * That is precisely the failure that breaks release-please's tagging: the
 * 'autorelease: tagged' label never sticks on a fresh repo, so every run
 * re-releases every merged PR, and nothing anywhere reports an error. Resolving
 * to ids ourselves -- and creating the label first if we must -- is the only
 * way to know the label was actually applied.
 *
 * Names are matched case-insensitively because Forgejo's own lookup is a plain
 * SQL equality, so whether 'Autorelease: Pending' collides with
 * 'autorelease: pending' depends on the instance's database collation (MySQL
 * folds by default, Postgres does not). Folding on our side means we reuse the
 * existing label instead of creating a near-duplicate the server may then
 * refuse to disambiguate.
 */
async function resolveOrCreateLabelIds(
  client: ForgejoClient,
  names: string[]
): Promise<number[]> {
  const byName = new Map<string, number>();
  for await (const label of client.paginate<ForgejoLabel>(
    client.repoUrl('/labels')
  )) {
    // First wins: Forgejo's POST /labels does no duplicate-name check at all,
    // so a repo can genuinely hold two labels with the same name. Picking
    // deterministically at least keeps add and remove agreeing with each other.
    const key = normalizeLabelName(label.name);
    if (!byName.has(key)) {
      byName.set(key, label.id);
    }
  }

  const ids: number[] = [];
  for (const name of names) {
    const key = normalizeLabelName(name);
    const existing = byName.get(key);
    if (existing !== undefined) {
      ids.push(existing);
      continue;
    }
    const {data} = await client.request<ForgejoLabel>(
      'POST',
      client.repoUrl('/labels'),
      {name, color: DEFAULT_LABEL_COLOR, description: '', exclusive: false}
    );
    byName.set(key, data.id);
    ids.push(data.id);
  }
  return ids;
}

/**
 * Push a git tag, tolerating one that is already there.
 *
 * Forgejo answers POST /repos/{o}/{r}/tags with 409 when the tag exists
 * (routers/api/v1/repo/tag.go:232 `ctx.Error(http.StatusConflict, "tag exist", err)`),
 * where GitHub's createRef answers 422 -- which is why upstream swallows 422
 * here and we swallow 409. We deliberately do NOT swallow Forgejo's 422: on
 * this endpoint that is a protected-tag rejection (tag.go:236), which must
 * surface.
 *
 * BUT A 409 HERE DOES NOT MEAN "THE TAG EXISTS". It means "a release ROW
 * exists". release_service.CreateNewTag (services/release/release.go:209-216)
 * raises ErrTagAlreadyExists off `repo_model.IsReleaseExist(...)` -- a database
 * lookup -- before it ever asks git. A draft release has a row and no tag,
 * because createTag() skips the entire tag block when rel.IsDraft
 * (release.go:51). Verified live on 16.0.3:
 *
 *   POST /releases {"tag_name":"v7.0.0","draft":true}  -> 201
 *   GET  /tags/v7.0.0                                  -> 404   (no git tag)
 *   POST /tags     {"tag_name":"v7.0.0"}               -> 409 "tag already exists"
 *
 * Accepting that 409 as "done" would report success while leaving no tag at
 * all -- the one outcome forceTag exists to prevent. Worse, it is invisible:
 * the follow-up POST /releases then 409s on the same row, isDuplicateRelease()
 * reads it as an existing release, and the run ends green with neither a tag
 * nor a published release. So confirm the tag is really there before accepting
 * a 409.
 */
async function createTagIfMissing(
  client: ForgejoClient,
  tagName: string,
  sha: string
): Promise<void> {
  try {
    await client.request<unknown>('POST', client.repoUrl('/tags'), {
      tag_name: tagName,
      target: sha,
    });
    return;
  } catch (e) {
    if (!(e instanceof Errors.GitHubAPIError) || e.status !== 409) {
      throw e;
    }
  }

  // encodeURIComponent is both required and sufficient here: release-please
  // tag names carry '@' and '/' for component-prefixed monorepo tags, and
  // GET /tags/{tag} resolves %40 and %2F alike -- checked live on 16.0.3 with
  // 'foo@1.2.3' and 'pkg/bar-v1.0.0'.
  try {
    await client.request<unknown>(
      'GET',
      client.repoUrl(`/tags/${encodeURIComponent(tagName)}`)
    );
  } catch (e) {
    if (e instanceof Errors.GitHubAPIError && e.status === 404) {
      throw new Errors.GitHubAPIError(
        {
          status: 409,
          message: `POST /tags said "tag already exists" for ${tagName}, but GET /tags/${tagName} is 404`,
          // GitHubAPIError copies requestError.stack verbatim, so without this
          // the thrown error has stack === undefined.
          stack: new Error().stack,
        } as never,
        `forceTag: tag ${tagName} was not created -- a release row (most likely a draft) holds the name while the git tag does not exist`
      );
    }
    throw e;
  }
}

/**
 * Does this error mean "that release already exists"?
 *
 * STATUS ONLY -- NEVER THE MESSAGE. This used to end with a bare
 * `/already exist/i.test(e.cause?.message)` applied at any status, which is a
 * trap; the reasoning is worth keeping because it is not guessable from the
 * wire.
 *
 * Forgejo's CreateRelease handler has exactly two duplicate paths and both
 * answer 409 (routers/api/v1/repo/release.go): IsErrReleaseAlreadyExist at
 * :264, and the `!rel.IsTag` guard at :276 that rejects re-releasing a tag
 * which already carries a real release. A third case -- a tag that exists with
 * only an auto-generated tag-only release row -- is NOT a duplicate: Forgejo
 * promotes that row into a real release and returns 201, so releasing an
 * already-pushed tag still works (confirmed live on 16.0.3).
 *
 * WHY THE MESSAGE SNIFF HAD TO GO. Everything that is not one of those two
 * cases leaves that ladder as something else entirely: 422 for
 * IsErrProtectedTagName (:266), 404 for git.IsErrNotExist (:268), and for every
 * remaining error an unguarded ctx.Error(http.StatusInternalServerError, ...)
 * at :271 -- with a second unguarded 500 for the UpdateRelease branch at :292.
 *
 * The body of that 500 is raw, uncontrolled text. services/context/api.go:370
 * blanks it only when `setting.IsProd && the doer is not an admin`, so a CI bot
 * holding an admin token -- or any instance not running in prod mode -- gets
 * the error verbatim. Verified live against Forgejo 16.0.3:
 *
 *   POST /releases {"tag_name":"v9.0.0/rc1"}   (v9.0.0 already a tag)
 *     -> 500 {"message":"exit status 128 - fatal: cannot lock ref ..."}
 *
 * That is git's stderr, forwarded whole: release_service.createTag()
 * (services/release/release.go:89-96) returns gitRepo.CreateTag's error
 * unwrapped, and git's wording for a tag that is already there is literally
 * `fatal: tag 'v1.2.3' already exists`. So a status-agnostic sniff converts a
 * genuine server failure into "already released" --
 * Manifest.createReleasesForPullRequest() files it under duplicateReleases, the
 * run exits 0, and the package is never released: no tag, no artifact, no error
 * anywhere.
 *
 * It bought nothing in exchange. A real duplicate answers
 *   409 {"message":"Release has no Tag"}
 * (live, 16.0.3) -- there is no "already exist" in it, so only the status ever
 * matched. Nor was it a compatibility hedge for older servers: every
 * Gitea-lineage version checked answers 409 here -- Gitea 1.12 (:175) and 1.16
 * (:206), Forgejo v1.21 (:253), v7.0 (:247), v8.0 (:251), current (:264).
 * Upstream is stricter still: github-api.ts requires status 422 AND a
 * structured `already_exists` error code, never free text.
 *
 * One case deliberately gets stricter than before. Two runs racing the same tag
 * can make the loser's `git tag` fail with "already exists" -> 500; that now
 * fails the run instead of passing silently, which is the safe direction -- a
 * retry sees the winner's release row and gets a clean 409.
 */
function isDuplicateRelease(e: unknown): e is Errors.GitHubAPIError {
  return e instanceof Errors.GitHubAPIError && e.status === 409;
}

/**
 * Repackage a client error as something DuplicateReleaseError's constructor can
 * read. It wants an Octokit RequestError and only ever touches `.status`,
 * `.message`, `.response` and `.stack`; ForgejoClient already fabricates the
 * same shape, so we forward the server's body text rather than losing it behind
 * the client's generic "POST <url> -> 409" summary.
 *
 * Takes the narrowed type deliberately. isDuplicateRelease() is a type guard,
 * so the only thing that can reach here is a GitHubAPIError whose status is
 * already known to be 409 -- a `?? 409` fallback would be a branch that cannot
 * run, and an unreachable fallback reads as robustness it does not provide.
 */
function asRequestError(e: Errors.GitHubAPIError): {
  status: number;
  message: string;
  stack?: string;
} {
  return {
    status: e.status,
    // e.message is ForgejoClient's generic "POST <url> -> 409" summary;
    // e.cause.message is the server's response body. Prefer the body.
    message: e.cause?.message ?? e.message,
    stack: e.stack,
  };
}

function toScmRelease(
  created: ForgejoRelease,
  requestedSha: string
): ScmRelease {
  return {
    id: created.id,
    name: created.name || undefined,
    tagName: created.tag_name,
    // Defensive, and not for the reason it looks like. The CREATE response --
    // the only one this function ever sees -- echoes target_commitish back as
    // the sha we sent, including when the tag already existed: checked live on
    // 16.0.3 against both an API-created tag and one pushed over git, each
    // returning the full sha. The "target_commitish": "" seen on
    // GET /repos/forgejo/forgejo/releases at Codeberg is the LIST path, where
    // rows created by other routes have an empty stored Target.
    // ScmRelease.sha is non-optional and release-please propagates it into
    // CreatedRelease, so keep the fallback for a server or row that does come
    // back blank rather than handing release-please "".
    sha: created.target_commitish || requestedSha,
    notes: created.body || undefined,
    url: created.html_url,
    draft: created.draft,
    uploadUrl: created.upload_url,
  };
}

function normalizeLabelName(name: string): string {
  return name.trim().toLowerCase();
}
