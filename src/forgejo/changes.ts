// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

/**
 * Change-set construction and the two odd jobs that hang off it:
 * `createFileOnNewBranch` (overflowing release notes) and
 * `generateReleaseNotes` (GitHub's auto-generated notes API).
 *
 * Mirrors release-please's `GitHub.buildChangeSet` /
 * `GitHubApi.createFileOnNewBranch` / `GitHubApi.generateReleaseNotes`.
 */

import {Errors} from '../scm-types';
import type {ScmChangeSet, ScmFileDiff, Update} from '../scm-types';
import {ForgejoClient, ForgejoNotFoundError} from './client';

/** The `mode` union `ScmFileDiff` requires, named so we can guard against it. */
type ScmFileMode = ScmFileDiff['mode'];

/** `Updater` is not re-exported by scm-types; derive it rather than deep-import. */
type Updater = Update['updater'];

/** git-file-utils' DEFAULT_FILE_MODE. Inlined -- it is a constant, not an API. */
const DEFAULT_FILE_MODE: ScmFileMode = '100644';

const GIT_FILE_MODES: ReadonlySet<string> = new Set<ScmFileMode>([
  '100644',
  '100755',
  '040000',
  '160000',
  '120000',
]);

/**
 * Page size for the git-trees endpoint.
 *
 * Verified against Codeberg (Forgejo): unlike the generic list endpoints this
 * one does NOT clamp to MAX_RESPONSE_ITEMS -- `git/trees/<ref>?per_page=1000`
 * on a 382-entry directory returned all 382 with `truncated: false`. It also
 * takes `per_page`, NOT `limit`: `?limit=3&page=2` came back with `tree: null`.
 * That is why this cannot go through `client.paginate`, which sets `limit` and
 * expects a bare array rather than `{tree: [...]}`.
 */
const TREE_PAGE_SIZE = 1000;

/** Belt-and-braces stop in case a server reports a `total_count` we never reach. */
const TREE_MAX_PAGES = 50;

/** Commit message upstream uses for the overflow notes file. Kept verbatim. */
const RELEASE_NOTES_COMMIT_MESSAGE = 'Saving release notes';

interface ForgejoContents {
  type?: string;
  content?: string | null;
  encoding?: string | null;
  sha?: string;
  /**
   * The blob's real size in bytes. Set from `entry.Size()` for every content
   * type, before the content is fetched at all
   * (services/repository/files/content.go:187), and declared as a plain
   * `int64` with no `omitempty` (modules/structs/repo_file.go:132). It is the
   * only field that still tells the truth about an oversized blob -- see
   * readFileOnBranch().
   */
  size?: number;
}

interface ForgejoGitEntry {
  path?: string;
  mode?: string;
}

interface ForgejoGitTree {
  tree?: ForgejoGitEntry[] | null;
  total_count?: number;
}

interface ExistingFile {
  /** utf8-decoded blob, i.e. GitHubFileContents.parsedContent. */
  parsedContent: string;
  /** Blob SHA, required by Forgejo's update-file API. */
  sha: string;
}

/** Modes for one directory, keyed by basename. */
type DirectoryModes = Map<string, string>;

/**
 * Given a set of proposed updates, build the change set to commit.
 *
 * Mirrors `GitHub.buildChangeSet`, including the two behaviours release-please
 * strategies actually depend on:
 *
 *  1. Updates are merged by path first, because more than one plugin can
 *     propose a change to the same file (node-workspace also rewrites the
 *     manifest that the strategy already touched).
 *  2. A file that does not exist and has `createIfMissing: false` is silently
 *     dropped. The helm strategy leans on this to raise MissingRequiredFileError
 *     later; if we instead created the file, that error would never fire.
 */
export async function buildChangeSet(
  client: ForgejoClient,
  updates: Update[],
  defaultBranch: string
): Promise<ScmChangeSet> {
  const mergedUpdates = mergeUpdates(updates);
  const changes: ScmChangeSet = new Map<string, ScmFileDiff>();
  const treeCache = new Map<string, DirectoryModes>();

  for (const update of mergedUpdates) {
    let existing: ExistingFile | undefined;
    try {
      existing = await readFileOnBranch(client, update.path, defaultBranch);
    } catch (err) {
      // Only "absent" is recoverable. Anything else (auth, 5xx, a malformed
      // body) must propagate, or a transient API failure silently becomes
      // "this package has no changes".
      if (!(err instanceof Errors.FileNotFoundError)) throw err;
      if (!update.createIfMissing) {
        console.warn(`file ${update.path} did not exist`);
        continue;
      }
    }

    // Upstream passes its logger here; every updater in release-please
    // defaults the parameter (`logger: Logger = defaultLogger`), and
    // local-github.ts omits it too. Omitting keeps the logger out of the
    // deep-import surface for no behavioural difference.
    const updatedContent = update.updater.updateContent(existing?.parsedContent);
    if (!updatedContent) continue;

    changes.set(update.path, {
      content: updatedContent,
      originalContent: existing?.parsedContent ?? null,
      // Deliberately looked up only for files that really changed -- see
      // fileMode() for why this costs a request at all.
      mode: existing
        ? await fileMode(client, defaultBranch, update.path, treeCache)
        : DEFAULT_FILE_MODE,
    });
  }

  return changes;
}

/**
 * Create a single file on a new branch forked from an existing branch,
 * force-updating that branch if it already exists.
 *
 * Only ever called by release-please's FilePullRequestOverflowHandler, when a
 * release PR body exceeds 64KB.
 *
 * @returns a URL for the created file -- see releaseNotesUrl() for the shape,
 *   which is NOT Forgejo's own and the reason is load-bearing.
 */
export async function createFileOnNewBranch(
  client: ForgejoClient,
  filename: string,
  contents: string,
  newBranchName: string,
  baseBranchName: string
): Promise<string> {
  // Forgejo folds upstream's two steps (fork the branch, then commit the file)
  // into one call: `new_branch` makes the branch from `branch` before writing,
  // and `force_overwrite_new_branch` -- swagger: "will do a force-push if the
  // new branch already exists" -- is exactly upstream's force semantics.
  // Doing it in two steps is not an option anyway: Forgejo exposes no git-data
  // write API (git/refs, git/trees, git/commits are all GET-only), so there is
  // no ref-update endpoint to force a branch with.
  const body: Record<string, unknown> = {
    // Upstream uses Buffer.from(contents, 'binary') -- latin1 -- which mangles
    // any non-ASCII byte in the notes (an accented author name, an emoji in a
    // commit subject). That is an upstream bug, not a contract, so this
    // encodes utf8. Deliberate divergence.
    content: Buffer.from(contents, 'utf8').toString('base64'),
    message: RELEASE_NOTES_COMMIT_MESSAGE,
    branch: baseBranchName,
    new_branch: newBranchName,
    force_overwrite_new_branch: true,
  };

  // Forgejo's create-file API rejects a path that already exists, and its
  // update-file API *requires* the current blob sha (CreateFileOptions has no
  // sha; UpdateFileOptions lists it as required). Since the new branch is
  // force-reset to the base branch, the base branch is where the sha lives.
  // Upstream gets away without this because octokit's createOrUpdateFileContents
  // is one endpoint; here it is two.
  let sha: string | undefined;
  try {
    sha = (await readFileOnBranch(client, filename, baseBranchName)).sha;
  } catch (err) {
    if (!(err instanceof Errors.FileNotFoundError)) throw err;
  }
  const method = sha ? 'PUT' : 'POST';
  if (sha) body.sha = sha;

  const url = client.repoUrl(`/contents/${encodePath(filename)}`);
  try {
    await client.request(method, url, body);
  } catch (err) {
    // Fallback for Forgejo/Gitea builds predating force_overwrite_new_branch:
    // an unknown JSON field is ignored by Go's decoder, so the write fails with
    // "branch already exists" (409) or a 422 instead of force-pushing. Deleting
    // the branch and retrying reproduces upstream's force. The branch only ever
    // holds release notes release-please itself wrote, so this destroys nothing.
    if (!isConflict(err)) throw err;
    try {
      await client.request(
        'DELETE',
        client.repoUrl(`/branches/${encodeURIComponent(newBranchName)}`)
      );
      await client.request(method, url, body);
    } catch {
      // Report the original failure -- the delete failing (e.g. a protected
      // branch) is a symptom, not the cause.
      throw err;
    }
  }

  return releaseNotesUrl(client, filename, newBranchName);
}

/**
 * GitHub's "generate release notes" API has no Forgejo equivalent.
 *
 * Checked against Codeberg's swagger (326 paths): the only `generate` route is
 * `/repos/{template_owner}/{template_repo}/generate`, which templates a repo.
 * There is nothing under /releases that produces notes.
 *
 * WHY THIS THROWS INSTEAD OF RETURNING ''. This is reachable from exactly one
 * place: GitHubChangelogNotes, selected by `changelog-type: "github"` (the
 * default type is "default", which builds notes locally from conventional
 * commits and never calls this). That class does:
 *
 *     return `## ${version} (${date})\n\n${body}`;
 *
 * so an empty body does not degrade gracefully -- it writes a version header
 * with no content into CHANGELOG.md, commits it, and reuses the same empty text
 * as the PR body and the release notes. Silent, permanent, in-repo data loss on
 * every release. A ConfigurationError names the misconfiguration at the point
 * of use and costs the user one line of config.
 *
 * Emulating the notes from Forgejo's compare/commits API was considered and
 * rejected: it would produce something that is neither GitHub's format nor as
 * good as `changelog-type: default`, which already does this properly.
 */
export async function generateReleaseNotes(
  client: ForgejoClient,
  _tagName: string,
  _targetCommitish: string,
  _previousTag?: string
): Promise<string> {
  throw new Errors.ConfigurationError(
    'changelog-type "github" needs GitHub\'s auto-generated release notes API, ' +
      'which Forgejo does not implement. Use the default changelog type ' +
      '(remove "changelog-type", or set it to "default") to build notes from ' +
      'conventional commits instead.',
    'core',
    `${client.owner}/${client.repo}`
  );
}

/**
 * URL handed back for the overflowed release-notes file.
 *
 * This is a GitHub-shaped `/{owner}/{repo}/blob/{branch}/{path}` URL, NOT the
 * `html_url` Forgejo returns (`/{owner}/{repo}/src/branch/{branch}/{path}` --
 * verified against Codeberg; there is no `/blob/` route, it 404s).
 *
 * The reason is that release-please parses this string back out of the PR body
 * on the next run. FilePullRequestOverflowHandler.parseOverflow matches
 * `url.pathname` against a hardcoded /blob\/(?<branchName>.*)\/release-notes.md/
 * and uses the captured branch to re-read the notes. The handler is constructed
 * directly in Manifest's constructor and held privately, so it cannot be
 * replaced by an Scm implementation.
 *
 * Give it Forgejo's real URL and the regex misses: release-please logs "Could
 * not parse branch", falls back to parsing the truncated overflow message as
 * the PR body, finds no release entries, and creates no tags and no releases.
 * The only time this URL exists at all is when parseOverflow will need it
 * (bodies under 64KB never reach createFileOnNewBranch), so there is no case
 * where a working link matters and the round-trip does not.
 *
 * The cost is a link in the PR body that 404s for a human, who can still read
 * the branch name straight out of the path. That is the lesser of the two, but
 * it IS a wart; the real fixes are upstream (a pluggable regex, or a `/blob/`
 * alias in Forgejo).
 *
 * Nothing here is percent-encoded on purpose: parseOverflow feeds the captured
 * branch back to the contents API as a `ref`, so an encoded branch would be
 * double-encoded. git already forbids the characters that would need escaping.
 */
function releaseNotesUrl(
  client: ForgejoClient,
  filename: string,
  branch: string
): string {
  return `${client.host}/${client.owner}/${client.repo}/blob/${branch}/${filename}`;
}

/**
 * Read a file's contents on a branch.
 *
 * @throws {Errors.FileNotFoundError} when the path is absent, or is not a
 *   regular file. release-please catches this type in 15 places, so the
 *   mapping from Forgejo's 404 must be exact.
 */
async function readFileOnBranch(
  client: ForgejoClient,
  path: string,
  branch: string
): Promise<ExistingFile> {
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
    // Forgejo answers 404 for both a missing path and a missing ref (verified:
    // `object does not exist [id: no-such-branch, rel_path: ]`). Upstream
    // collapses the same two cases -- git-file-utils' BranchNotFoundError
    // extends FileNotFoundError -- so collapsing them here matches.
    if (err instanceof ForgejoNotFoundError) {
      throw new Errors.FileNotFoundError(path);
    }
    throw err;
  }

  // An array means the path is a directory (Forgejo's endpoint is
  // GetContentsOrList). `type` is one of file/dir/symlink/submodule; only
  // `file` carries `content`. Treating a submodule as absent is precisely what
  // git-file-utils does -- it skips mode 160000 entries during its tree walk.
  if (Array.isArray(data) || data?.type !== 'file') {
    throw new Errors.FileNotFoundError(path);
  }
  // Narrowing for two `*string` fields (modules/structs/repo_file.go:134,136).
  // They are nil only for the non-file types rejected just above, so on a real
  // Forgejo this fires only for a malformed or non-Forgejo response. It is NOT
  // the oversized-blob guard, and cannot be -- see the next check for why.
  if (typeof data.content !== 'string' || data.encoding !== 'base64') {
    throw apiError(
      `${path}@${branch}: no base64 content in the response ` +
        `(encoding=${String(data.encoding)}, content=${typeof data.content})`
    );
  }

  // OVERSIZED BLOB. Forgejo does NOT return a null body above the API blob
  // size limit -- it returns an EMPTY STRING with `encoding: "base64"`, which
  // is indistinguishable from a genuinely empty file on those two fields
  // alone. Chain, at forgejo@085044a2cce6 (and identical on the v15.0.7 LTS):
  //
  //   modules/git/blob.go:145-152   NewReader(limit) fails with
  //     BlobTooLargeError when `actualSize > limit`, so GetContentBase64
  //     (blob.go:192-196) returns ("", err) without reading anything.
  //   services/repository/files/content.go:277-280   GetBlobBySHA SWALLOWS
  //     exactly that error (`if err != nil && !errors.As(err,
  //     &git.BlobTooLargeError{})`) and returns
  //     api.GitBlob{Encoding: "base64", Content: ""} (:286-287).
  //   content.go:195-202   GetContents copies both onto the response, whose
  //     `encoding`/`content` are *string with no omitempty
  //     (modules/structs/repo_file.go:134,136), so "" serialises as "".
  //
  // The limit is `[api] DEFAULT_MAX_BLOB_SIZE`, 10 MiB by default
  // (modules/setting/api.go:27) and configurable DOWNWARD, so this is not
  // only a giant-file problem. Measured against Forgejo 16.0.3 at defaults:
  //   12 MiB blob -> {"type":"file","size":12582912,"encoding":"base64","content":""}
  //    9 MiB blob -> full base64, content_len 12582912
  //   empty file  -> {"type":"file","size":0,"encoding":"base64","content":""}
  //
  // Hence the test is on `size`, not on `content` alone. Getting this wrong is
  // silent, in-repo data loss: buildChangeSet would call updateContent('') and
  // record the file rebuilt from nothing with originalContent '', then commit
  // it. A missing `size` gets the same loud treatment -- the field is never
  // absent on Forgejo or Gitea, so its absence means a response we cannot
  // reason about, and "assume empty" is the one assumption that truncates a
  // tracked file.
  if (data.content === '' && data.size !== 0) {
    throw apiError(
      typeof data.size === 'number'
        ? `${path}@${branch}: Forgejo returned empty content for a file it ` +
            `reports as ${data.size} bytes -- the blob is over the instance's ` +
            '[api] DEFAULT_MAX_BLOB_SIZE (10 MiB by default). release-please ' +
            'will not rewrite a file it cannot read.'
        : `${path}@${branch}: Forgejo returned empty content and no size, so ` +
            'an empty file cannot be told apart from a blob over the ' +
            "instance's [api] DEFAULT_MAX_BLOB_SIZE. release-please will not " +
            'rewrite a file it cannot read.'
    );
  }

  return {
    parsedContent: Buffer.from(data.content, 'base64').toString('utf8'),
    sha: data.sha ?? '',
  };
}

/**
 * The git mode of an existing file, defaulting to 100644.
 *
 * Forgejo's contents API carries no mode (verified against both the swagger
 * definition and a live response), and neither does GitHub's -- upstream gets
 * it from the git tree, which git-file-utils has already cached for the whole
 * branch. We have no such cache, so the mode costs a git-trees request per
 * directory, cached for the life of one buildChangeSet call and only paid for
 * files that actually changed.
 *
 * Worth knowing before spending more on this: no Forgejo write path can consume
 * the result. ChangeFileOperation has no mode field, and there are no git-data
 * write endpoints, so whatever commits this change set cannot set a mode.
 * The value is reported truthfully because the interface asks for it and a
 * caller can use it to notice a mode it is about to drop -- not because
 * anything acts on it today.
 */
async function fileMode(
  client: ForgejoClient,
  branch: string,
  path: string,
  cache: Map<string, DirectoryModes>
): Promise<ScmFileMode> {
  const slash = path.lastIndexOf('/');
  const dir = slash === -1 ? '' : path.slice(0, slash);
  const name = slash === -1 ? path : path.slice(slash + 1);

  let modes = cache.get(dir);
  if (!modes) {
    modes = await fetchDirectoryModes(client, branch, dir);
    cache.set(dir, modes);
  }

  const mode = modes.get(name);
  return mode !== undefined && GIT_FILE_MODES.has(mode)
    ? (mode as ScmFileMode)
    : DEFAULT_FILE_MODE;
}

/**
 * Basename -> mode for one directory, via `git/trees/<ref>`.
 *
 * The ref is `<branch>:<dir>`, and the WHOLE thing must be percent-encoded as a
 * single path segment: verified on Codeberg that `git/trees/forgejo:models/actions`
 * and `git/trees/forgejo%3Amodels/actions` both 404 while
 * `git/trees/forgejo%3Amodels%2Factions` returns the tree. A non-recursive
 * listing reports entries by basename, which is what we key on.
 *
 * Any failure degrades to "no modes known" rather than throwing: a mode nobody
 * can write back (see fileMode) must never be the thing that fails a release.
 */
async function fetchDirectoryModes(
  client: ForgejoClient,
  branch: string,
  dir: string
): Promise<DirectoryModes> {
  const modes: DirectoryModes = new Map();
  const base = client.repoUrl(
    `/git/trees/${encodeURIComponent(dir ? `${branch}:${dir}` : branch)}`
  );

  let seen = 0;
  for (let page = 1; page <= TREE_MAX_PAGES; page++) {
    let data: ForgejoGitTree;
    try {
      ({data} = await client.request<ForgejoGitTree>(
        'GET',
        `${base}?per_page=${TREE_PAGE_SIZE}&page=${page}`,
        undefined,
        {allow404: true}
      ));
    } catch (err) {
      if (err instanceof ForgejoNotFoundError) return modes;
      throw err;
    }

    // `tree` comes back null, not [], for a page past the end.
    const entries = data?.tree ?? [];
    if (entries.length === 0) return modes;
    for (const entry of entries) {
      if (entry.path && entry.mode) modes.set(entry.path, entry.mode);
    }

    seen += entries.length;
    const total = data.total_count;
    if (total === undefined || seen >= total) return modes;
  }
  return modes;
}

/**
 * Group updates by path so each file is written once.
 *
 * Reimplements release-please's `mergeUpdates` (updaters/composite.ts) rather
 * than deep-importing it: scm-types.ts is the one place allowed to reach into
 * upstream internals, and it does not re-export this. Behaviour is matched
 * exactly, including taking `createIfMissing` from the first update for a path.
 * A Map replaces upstream's object + `for...in`, which would reorder a path
 * that looks like an integer index.
 */
function mergeUpdates(updates: Update[]): Update[] {
  const byPath = new Map<string, Update[]>();
  for (const update of updates) {
    const group = byPath.get(update.path);
    if (group) group.push(update);
    else byPath.set(update.path, [update]);
  }

  const merged: Update[] = [];
  for (const [path, group] of byPath) {
    const updaters = group.map(u => u.updater);
    merged.push({
      path,
      createIfMissing: group[0].createIfMissing,
      updater:
        updaters.length === 1 ? updaters[0] : new ChainedUpdater(updaters),
    });
  }
  return merged;
}

/**
 * release-please's CompositeUpdater: run updaters in order, feeding each the
 * previous one's output. The trailing `|| ''` is upstream's and matters --
 * buildChangeSet tests the result for truthiness, so an all-empty chain records
 * no change rather than an empty file.
 */
class ChainedUpdater implements Updater {
  constructor(private readonly updaters: Updater[]) {}

  updateContent(content: string | undefined): string {
    let next = content;
    for (const updater of this.updaters) {
      next = updater.updateContent(next);
    }
    return next || '';
  }
}

/** Percent-encode each segment; the contents route takes raw `/` separators. */
function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/**
 * GitHubAPIError for a well-formed response we cannot use. The cast mirrors
 * client.ts: the constructor only reads `status`, `message`, `response` and
 * `stack` off its argument, and octokit's RequestError is not a dependency here.
 */
function apiError(message: string): Error {
  return new Errors.GitHubAPIError({status: 500, message} as never, message);
}

/** Forgejo reports "already exists" as 409, and some builds as 422. */
function isConflict(err: unknown): boolean {
  return (
    err instanceof Errors.GitHubAPIError &&
    (err.status === 409 || err.status === 422)
  );
}
