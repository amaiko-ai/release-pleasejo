// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

/**
 * File reading and file discovery against the Forgejo/Gitea REST API.
 *
 * These nine functions back the file half of release-please's `Scm` interface.
 * The reference implementation is upstream's `github.ts`, which delegates all
 * of it to `@google-automations/git-file-utils`; the behaviour reproduced here
 * is that library's, not merely github.ts's, because github.ts is a thin
 * wrapper over it.
 *
 * Two upstream behaviours are load-bearing and easy to get wrong:
 *
 *  1. `FileNotFoundError`. release-please catches it by TYPE in fifteen
 *     places, most importantly in `buildChangeSet`, where catching it means
 *     "this file does not exist yet, create it if the updater says so" and NOT
 *     catching it aborts the release. Any other error type escaping from a
 *     read turns a routine missing-file into a crash; conversely, returning
 *     empty content instead of throwing makes release-please overwrite a real
 *     file with an empty one.
 *
 *  2. `find*` results include DIRECTORIES, not just blobs. `cargo-workspace`
 *     calls `findFilesByGlobAndRef('crates/*')` and then appends
 *     `/Cargo.toml` to every result -- it is asking for directories. Upstream
 *     git-file-utils yields every tree entry (blobs and trees alike, skipping
 *     only submodules) and `local-github.ts` goes out of its way to synthesise
 *     the directory list that `git ls-tree -r` omits. Filtering to blobs here
 *     would silently release nothing in a Cargo workspace.
 */

import {basename, extname} from 'node:path/posix';
// GitHubFileContents comes from git-file-utils, a first-class dependency of
// this package -- it is not a release-please deep import, so it does not
// belong behind the scm-types seam (which does not re-export it anyway).
import type {GitHubFileContents} from '@google-automations/git-file-utils';
import {Errors} from '../scm-types';
import {ForgejoClient} from './client';

/**
 * Mirrors git-file-utils' exported `DEFAULT_FILE_MODE`. Inlined rather than
 * imported so that reading a file does not drag git-file-utils' runtime (and
 * its octokit/minimatch dependencies) into the process.
 */
const DEFAULT_FILE_MODE = '100644';

/**
 * release-please's `ROOT_PROJECT_PATH` from `manifest.ts`. `normalizePrefix()`
 * in github.ts turns this prefix into the empty string. It is not exported
 * from the package root, and every deep import lives in scm-types.ts, so the
 * literal is repeated here.
 */
const ROOT_PROJECT_PATH = '.';

/**
 * Forgejo clamps `per_page` on the git-trees endpoint to
 * `DefaultGitTreesPerPage`, which is 1000 in the shipped config. Verified
 * against codeberg.org: asking for per_page=5000 returns exactly 1000 entries.
 */
const TREE_PAGE_SIZE = 1000;

/** Safety net: 1000 pages x 1000 entries is a million-entry tree. */
const MAX_TREE_PAGES = 1000;

interface ForgejoTreeEntry {
  path: string;
  mode: string;
  /** 'blob' | 'tree' | 'commit' -- 'commit' is a submodule. */
  type: string;
  size?: number;
  sha: string;
  url?: string;
}

interface ForgejoTreeResponse {
  /**
   * The RESOLVED object id, not the ref that was asked for
   * (`services/repository/files/tree.go:27`,
   * `tree.SHA = gitTree.ResolvedID.String()`). Stable across pages of one
   * snapshot and accepted in place of a ref on this endpoint, which is what
   * makes the pagination pinning in loadTree() possible.
   */
  sha: string;
  url: string;
  /**
   * Null when the requested page is past the end of the tree: `tree.go:65-67`
   * returns early, before `Entries` is allocated. Verified live -- page 11 of
   * forgejo/forgejo's 10-page tree is `{"tree":null,"truncated":false}`.
   */
  tree: ForgejoTreeEntry[] | null;
  /**
   * NOT GitHub's "the tree was too large to return". `tree.go:69-71` sets it
   * from `len(entries) > perPage` on every in-range page, so it is true on the
   * last page too and cannot be used as a "keep paging" signal -- while the
   * one page that does report `false` is the empty past-the-end page, which
   * returns before line 70 runs. Reading it either way is wrong. See
   * loadTree().
   */
  truncated: boolean;
  page: number;
  /**
   * The true number of entries in the whole recursive tree: `tree.go:63` sets
   * it from `len(entries)` for the entire `ls-tree -t -r` output, before any
   * paging arithmetic. This, not `truncated`, is the termination signal.
   */
  total_count: number;
}

interface ForgejoBlobResponse {
  /**
   * base64 -- and NEVER null, however tempting that assumption is.
   * `modules/structs/git_blob.go:8` declares `Content string` (a plain string,
   * not a pointer) with `json:"content"` and no `omitempty`, so the field is
   * always present and always a string. An unreadable blob is the EMPTY
   * STRING; see the guard in getFileContentsOnBranch().
   *
   * Typed nullable regardless, because this is an untrusted wire response and
   * the shape check that guards the decode should be honest about that.
   */
  content: string | null;
  /**
   * Hardcoded to the literal "base64" by
   * `services/repository/files/content.go:286` (GetBlobBySHA) -- there is no
   * other value on any code path, including the too-large one.
   */
  encoding: string | null;
  sha: string;
  /**
   * The blob's REAL size in bytes: `content.go:285` sets it from
   * `gitBlob.Size()`, which is read from the object header and is therefore
   * still correct when `content` came back empty. This is the only field in
   * the response that distinguishes an empty file from an unread one.
   */
  size: number;
  url: string;
}

/**
 * Recursive trees, keyed by client and then by ref.
 *
 * Upstream keeps the same cache (`RepositoryFileCache` lives for the lifetime
 * of the GitHub instance and is never invalidated), so this is parity rather
 * than an optimisation bolted on: a monorepo run reads a hundred files and
 * calls find* once per package, and re-paging a ten-thousand-entry tree each
 * time would be ten API round-trips per call.
 *
 * A WeakMap keyed by the client keeps it per-instance -- no cross-run leakage
 * and no module-global state that survives a `new ForgejoClient(...)`.
 */
const treeCache = new WeakMap<ForgejoClient, Map<string, ForgejoTreeEntry[]>>();

/**
 * Drop cached trees. Call after committing to a ref if anything is going to
 * read that ref back in the same process; release-please's own flow reads only
 * from the target branch and writes to a new one, so it never needs this.
 *
 * @param client The client whose cache should be dropped
 * @param ref Only forget this ref; omit to forget every ref
 */
export function clearTreeCache(client: ForgejoClient, ref?: string): void {
  if (ref === undefined) {
    treeCache.delete(client);
    return;
  }
  treeCache.get(client)?.delete(ref);
}

/**
 * Fetch the contents of a file from the default branch.
 *
 * Upstream's signature is `getFileContents(path)` because `GitHub` owns a
 * `Repository` and reads `repository.defaultBranch` off it. ForgejoClient
 * deliberately knows nothing about branches, so the assembling class has to
 * pass its own `repository.defaultBranch` through.
 *
 * @throws {Errors.FileNotFoundError} if the file cannot be found
 * @throws {Errors.GitHubAPIError} on other API errors
 */
export async function getFileContents(
  client: ForgejoClient,
  path: string,
  defaultBranch: string
): Promise<GitHubFileContents> {
  return await getFileContentsOnBranch(client, path, defaultBranch);
}

/**
 * Fetch the contents of a file on a given branch.
 *
 * Reads the tree rather than Forgejo's `/contents/{path}` endpoint. The
 * contents endpoint would be one request instead of two, but it does not
 * report the file MODE (checked against the Codeberg swagger and a live
 * response: name/path/sha/type/size/encoding/content, no mode). Mode is
 * round-tripped by `buildChangeSet` -- `mode: content?.mode ||
 * DEFAULT_FILE_MODE` -- so a mode-less read silently rewrites every
 * executable file in a release as 100644. forgejo/forgejo itself has 21 such
 * files in its first thousand tree entries, so this is not hypothetical.
 *
 * @throws {Errors.FileNotFoundError} if the file cannot be found
 * @throws {Error} if the file exists but the API would not hand over its
 *   content -- deliberately a plain Error, so that nothing upstream mistakes
 *   an unreadable file for a missing one. See the guard below.
 * @throws {Errors.GitHubAPIError} on other API errors
 */
export async function getFileContentsOnBranch(
  client: ForgejoClient,
  path: string,
  branch: string
): Promise<GitHubFileContents> {
  let entries: ForgejoTreeEntry[];
  try {
    entries = await loadTree(client, branch);
  } catch (e) {
    // An unresolvable ref means the file is not there. git-file-utils models
    // this as BranchNotFoundError, which EXTENDS FileNotFoundError, so every
    // `instanceof FileNotFoundError` upstream already handles it.
    //
    // Forgejo answers an unresolvable ref on this endpoint with 400
    // `{"message":"sha not found [...]"}`, NOT the 404 GitHub returns
    // (verified against codeberg.org), so both statuses have to map here.
    if (isRefUnresolvable(e)) {
      throw new Errors.FileNotFoundError(path);
    }
    throw e;
  }

  // Exact string comparison, exactly as git-file-utils does. release-please
  // normalises leading slashes itself in `BaseStrategy.addPath()`, so a path
  // arriving here with one is a caller bug and upstream reports it as a
  // missing file; do the same rather than papering over it.
  const entry = entries.find(e => e.path === path);
  if (!entry || isSubmodule(entry) || entry.type === 'tree') {
    // Upstream would let a directory through to the blob endpoint and surface
    // whatever GitHub said about it; FileNotFoundError is both the truthful
    // answer ("there is no FILE here") and the one release-please can handle.
    throw new Errors.FileNotFoundError(path);
  }

  const {data} = await client.request<ForgejoBlobResponse>(
    'GET',
    client.repoUrl(`/git/blobs/${encodeURIComponent(entry.sha)}`)
  );

  if (typeof data.content !== 'string' || data.encoding !== 'base64') {
    // A shape assertion about the SERVER, not about any Forgejo behaviour:
    // `modules/structs/git_blob.go:8-9` declares both fields as plain strings
    // and `content.go:286` hardcodes the encoding to "base64" on every code
    // path. This therefore cannot fire against Forgejo or Gitea -- it fires
    // when the host is something else wearing their URL shape, where decoding
    // an unknown encoding as base64 would corrupt the file silently.
    throw new Error(
      `blob ${entry.sha} for ${path} came back as ` +
        `{content: ${typeof data.content}, encoding: ${JSON.stringify(
          data.encoding
        )}}; release-please requires base64 content`
    );
  }

  // THE OVERSIZED-BLOB TRAP, and the reason this is not the obvious null test.
  //
  // For a blob larger than `[api] DEFAULT_MAX_BLOB_SIZE` Forgejo answers 200
  // with an empty string, not an error and not null:
  //
  //   modules/git/blob.go:145-152  NewReader(limit) returns BlobTooLargeError
  //                                when `actualSize > limit`
  //   modules/git/blob.go:192-196  GetContentBase64 propagates it as ("", err)
  //   services/repository/files/content.go:277-288
  //                                GetBlobBySHA SWALLOWS BlobTooLargeError
  //                                (`!errors.As(err, &git.BlobTooLargeError{})`)
  //                                and returns Content: "", Encoding: "base64"
  //                                with the true Size
  //   modules/setting/api.go:27    DefaultMaxBlobSize = 10485760 (10 MiB),
  //                                instance-configurable DOWNWARD
  //
  // Reproduced live against forgejo:16.0.3 with DEFAULT_MAX_BLOB_SIZE=1024:
  // a 1025-byte file returns {"size":1025,"encoding":"base64","content":""}
  // while a 1024-byte file returns its content (the comparison is `>`), and a
  // genuinely empty file returns {"size":0,"content":""} -- which is why the
  // test is `size > 0` and not `content === ''` alone.
  //
  // Returning '' here would hand an updater a blank file, and buildChangeSet
  // would commit the result: a silent truncation of, say, a long-lived
  // CHANGELOG.md. Deliberately NOT FileNotFoundError -- the file exists, and
  // saying otherwise lets `createIfMissing` overwrite it with a fresh one.
  if (data.size > 0 && data.content === '') {
    throw new Error(
      `${path} is ${data.size} bytes and this Forgejo instance returned no ` +
        `content for blob ${entry.sha}: it is above the instance's ` +
        '[api] DEFAULT_MAX_BLOB_SIZE (10 MiB unless configured lower), which ' +
        'Forgejo reports as an empty base64 string rather than as an error. ' +
        'Refusing to treat it as an empty file'
    );
  }

  return {
    sha: entry.sha,
    // `mode` is the TREE entry's mode, not the blob's -- git stores the mode
    // on the tree. Fall back the way git-file-utils does.
    mode: entry.mode || DEFAULT_FILE_MODE,
    // Kept as raw base64: buildChangeSet does
    // `Buffer.from(content.content, 'base64')` on this field.
    content: data.content,
    parsedContent: Buffer.from(data.content, 'base64').toString('utf8'),
  };
}

/**
 * Fetch and parse a JSON file.
 *
 * @throws {Errors.FileNotFoundError} if the file cannot be found
 * @throws {SyntaxError} if the file is not valid JSON
 */
export async function getFileJson<T>(
  client: ForgejoClient,
  path: string,
  branch: string
): Promise<T> {
  const contents = await getFileContentsOnBranch(client, path, branch);
  return JSON.parse(contents.parsedContent) as T;
}

/**
 * Paths of every file named `filename`, on the default branch.
 *
 * As with getFileContents(), the default branch is a parameter here because
 * ForgejoClient does not know it.
 */
export async function findFilesByFilename(
  client: ForgejoClient,
  filename: string,
  defaultBranch: string,
  prefix?: string
): Promise<string[]> {
  return await findFilesByFilenameAndRef(
    client,
    filename,
    defaultBranch,
    prefix
  );
}

/**
 * Paths of every file named `filename` at `ref`.
 *
 * If `prefix` is given, results are limited to that subtree AND returned
 * relative to it.
 *
 * @throws {Errors.GitHubAPIError} on an API error
 */
export async function findFilesByFilenameAndRef(
  client: ForgejoClient,
  filename: string,
  ref: string,
  prefix?: string
): Promise<string[]> {
  const normalizedPrefix = prefix ? normalizePrefix(prefix) : prefix;
  const entries = await loadTree(client, ref);
  const matched = entries
    .filter(entry => !isSubmodule(entry) && basename(entry.path) === filename)
    .map(entry => entry.path);
  return stripPrefix(matched, normalizedPrefix);
}

/** Paths of every file matching `glob` on the default branch. */
export async function findFilesByGlob(
  client: ForgejoClient,
  glob: string,
  defaultBranch: string,
  prefix?: string
): Promise<string[]> {
  return await findFilesByGlobAndRef(client, glob, defaultBranch, prefix);
}

/**
 * Paths of every entry matching `glob` at `ref`.
 *
 * PREFIX SEMANTICS, which are surprising and are upstream's: the glob is
 * matched against the FULL repository path and only then is the prefix
 * stripped from the results. github.ts hands the raw glob to
 * `new Minimatch(glob)` and matches `treeEntry.path`, which is repo-absolute.
 * So `findFilesByGlobAndRef('src/*.ts', ref, 'packages/foo')` matches nothing,
 * because 'src/*.ts' is tested against 'packages/foo/src/version.ts'.
 * `local-github.ts` diverges here -- it strips the prefix BEFORE matching --
 * but github.ts is the behaviour this package is a drop-in for, so it is the
 * behaviour reproduced. Changing it would make release-pleasejo rewrite files
 * that the GitHub path leaves alone.
 *
 * @throws {Errors.GitHubAPIError} on an API error
 */
export async function findFilesByGlobAndRef(
  client: ForgejoClient,
  glob: string,
  ref: string,
  prefix?: string
): Promise<string[]> {
  const normalizedPrefix = prefix ? normalizePrefix(prefix) : prefix;
  const entries = await loadTree(client, ref);
  const matched = entries
    .filter(entry => !isSubmodule(entry) && globMatch(glob, entry.path))
    .map(entry => entry.path);
  return stripPrefix(matched, normalizedPrefix);
}

/** Paths of every file with extension `extension` on the default branch. */
export async function findFilesByExtension(
  client: ForgejoClient,
  extension: string,
  defaultBranch: string,
  prefix?: string
): Promise<string[]> {
  return await findFilesByExtensionAndRef(
    client,
    extension,
    defaultBranch,
    prefix
  );
}

/**
 * Paths of every file with extension `extension` at `ref`.
 *
 * @param extension without the leading dot, e.g. `json`, `opam`
 * @throws {Errors.GitHubAPIError} on an API error
 */
export async function findFilesByExtensionAndRef(
  client: ForgejoClient,
  extension: string,
  ref: string,
  prefix?: string
): Promise<string[]> {
  const normalizedPrefix = prefix ? normalizePrefix(prefix) : prefix;
  const entries = await loadTree(client, ref);
  const matched = entries
    .filter(
      entry => !isSubmodule(entry) && extname(entry.path) === `.${extension}`
    )
    .map(entry => entry.path);
  return stripPrefix(matched, normalizedPrefix);
}

/**
 * The complete recursive tree at `ref`, paged to exhaustion.
 *
 * THE TRUNCATION TRAP. `truncated` does not mean what it means on GitHub. On
 * GitHub it means "this tree was too big, the response is incomplete and there
 * is no page 2" -- which is why git-file-utils falls back to walking
 * directories one at a time. Forgejo computes it as
 * `len(all_entries) > per_page` and sets it on every page, so on
 * forgejo/forgejo (10000 entries) page 10 of 10 still reports
 * `truncated: true` while page 11 reports `truncated: false` with zero
 * entries. Treating it as "there is more" loops forever; treating it as
 * "give up" returns a partial file list, which makes release-please silently
 * skip packages.
 *
 * What Forgejo does give -- and GitHub does not -- is real pagination plus a
 * `total_count` that is the true entry count (`tree.go:63`,
 * `len(git ls-tree -t -r --long)`, with no cap anywhere in the chain). So the
 * tree is paged until `total_count` entries have been collected, and anything
 * short of that is a hard error rather than a quiet partial answer.
 *
 * PAGE 1 ASKS FOR THE REF; EVERY LATER PAGE ASKS FOR THE OBJECT ID IT
 * RESOLVED TO. `GetTreeBySHA` (tree.go:19-31) re-runs `ls-tree` per request
 * and page N is nothing but the index range `perPage*(N-1) .. perPage*N` into
 * that fresh list (tree.go:64,72). Page over a moving branch and page 2 is a
 * slice of a DIFFERENT list: entries shift, so some are returned twice and
 * others never at all, while `total_count` still looks satisfied and the loop
 * exits happily with a corrupt file list. Reproduced against forgejo:16.0.3 --
 * one commit pushed between page 1 and page 2 moved every entry by two
 * positions. `tree.SHA` (tree.go:27) is the resolved, immutable object id and
 * the endpoint accepts it in place of the ref, so pinning it costs nothing and
 * makes the whole walk a snapshot read.
 *
 * `client.paginate()` is not usable here: this endpoint returns an object with
 * a `tree` array, not a bare array.
 */
async function loadTree(
  client: ForgejoClient,
  ref: string
): Promise<ForgejoTreeEntry[]> {
  let perClient = treeCache.get(client);
  if (!perClient) {
    perClient = new Map<string, ForgejoTreeEntry[]>();
    treeCache.set(client, perClient);
  }
  const cached = perClient.get(ref);
  if (cached) {
    return cached;
  }

  const entries: ForgejoTreeEntry[] = [];
  let total: number | undefined;
  let previousFirstSha: string | undefined;
  let pinnedSha: string | undefined;

  for (let page = 1; page <= MAX_TREE_PAGES; page++) {
    // encodeURIComponent is REQUIRED, not defensive: the ref is a path
    // segment, and branch names routinely contain slashes. Verified on
    // codeberg.org -- `git/trees/v15.0/forgejo` is a 404, while
    // `git/trees/v15.0%2Fforgejo` is a 200. It stays wrapped around the pinned
    // sha too, which is a plain hex id and so unaffected.
    const target = pinnedSha ?? ref;
    const url = client.repoUrl(
      `/git/trees/${encodeURIComponent(target)}` +
        `?recursive=true&per_page=${TREE_PAGE_SIZE}&page=${page}`
    );

    let data: ForgejoTreeResponse;
    try {
      ({data} = await client.request<ForgejoTreeResponse>('GET', url));
    } catch (e) {
      if (isEmptyRepository(e)) {
        // git-file-utils maps GitHub's 409-on-empty-repository to an empty
        // tree so that a brand-new repo yields no files instead of throwing.
        // Forgejo uses 409 for the same condition.
        break;
      }
      throw e;
    }

    const batch = data.tree ?? [];
    if (total === undefined) {
      total = data.total_count;
    }
    // Pin before the early exits: a single-page tree never uses it, but a
    // repository that grows past one page between two runs must not depend on
    // which branch this was.
    if (pinnedSha === undefined && data.sha) {
      pinnedSha = data.sha;
    }
    if (batch.length === 0) {
      break;
    }

    // An older Gitea that ignores `page` would hand back page 1 forever. We
    // would still terminate on the total_count check, but with a tree full of
    // duplicates -- so detect it and say so.
    if (previousFirstSha !== undefined && batch[0].sha === previousFirstSha) {
      throw new Error(
        `git tree pagination is not advancing for ref ${ref}: page ${page} ` +
          'repeated the previous page. This Forgejo/Gitea instance appears ' +
          'to ignore the `page` parameter on /git/trees.'
      );
    }
    previousFirstSha = batch[0].sha;

    entries.push(...batch);
    if (total !== undefined && entries.length >= total) {
      break;
    }
  }

  if (total !== undefined && entries.length < total) {
    // Loudly, per the contract at the top of this function: a short tree means
    // findFilesBy* would return an incomplete list and release-please would
    // skip whatever packages live in the missing tail.
    throw new Error(
      `incomplete git tree for ref ${ref}: read ${entries.length} of ` +
        `${total} entries. Refusing to return a partial file list.`
    );
  }

  perClient.set(ref, entries);
  return entries;
}

/**
 * Whether the error says the ref could not be resolved to a tree.
 *
 * 404 is the GitHub-shaped answer; 400 is what Forgejo actually returns
 * (`{"message":"sha not found [<ref>]"}`, verified on codeberg.org). Matching
 * on status rather than on the message keeps this working across Gitea
 * versions and locales.
 */
function isRefUnresolvable(e: unknown): boolean {
  return (
    e instanceof Errors.GitHubAPIError && (e.status === 400 || e.status === 404)
  );
}

/** Forgejo answers git endpoints on a repository with no commits with 409. */
function isEmptyRepository(e: unknown): boolean {
  return e instanceof Errors.GitHubAPIError && e.status === 409;
}

/** Mirrors git-file-utils' `isGitSubmodule`. */
function isSubmodule(entry: ForgejoTreeEntry): boolean {
  return entry.mode === '160000' || entry.type === 'commit';
}

/** Mirrors `normalizePrefix` in upstream github.ts. */
function normalizePrefix(prefix: string): string {
  const normalized = prefix.replace(/^[/\\]/, '').replace(/[/\\]$/, '');
  return normalized === ROOT_PROJECT_PATH ? '' : normalized;
}

/**
 * Keep only paths under `prefix` and return them relative to it.
 *
 * Same contract as git-file-utils' `stripPrefix`, implemented with a slice
 * instead of `new RegExp('^' + prefix + '[/\\\\]')`. The upstream version
 * interpolates an unescaped prefix into a regex, so a component path
 * containing regex metacharacters builds a pattern that does not mean what it
 * says. The slice is exactly equivalent for every input that survives the
 * startsWith filter, and cannot be broken by the prefix's contents.
 */
function stripPrefix(paths: string[], prefix?: string): string[] {
  if (!prefix) {
    return paths;
  }
  const withSlash = `${prefix}/`;
  return paths
    .filter(path => path.startsWith(withSlash))
    .map(path => path.slice(withSlash.length));
}

/**
 * Glob matching, standing in for minimatch.
 *
 * WHY NOT MINIMATCH. Upstream matches with `new Minimatch(glob).match(path)`.
 * minimatch is not a dependency of this package and adding one to a package
 * whose selling point is a small dependency surface is a poor trade for a
 * matcher this small. This implementation was DIFFERENTIALLY TESTED against
 * minimatch@10.2.6 (the version git-file-utils resolves): 40000 randomised
 * pattern/path pairs over segments drawn from `*`, `**`, `?`, `[ab]`,
 * `{a,b}`, dotfiles and literals produced zero disagreements, as did a table
 * of ~90 hand-written release-please-shaped cases (`crates/*`,
 * `packages/*\/package.json`, `src/**\/*.ts`, `*.{yml,yaml}`, ...).
 *
 * KNOWN DIVERGENCES, both deliberate:
 *  - extglobs (`!(x)`, `+(x)`, `@(x)`, `?(x)`, `*(x)`) and leading-`!`
 *    negation are not supported and will not match. release-please globs come
 *    from `extra-files` entries and Cargo workspace `members`, neither of
 *    which documents extglob support.
 *  - minimatch reports `a/**` as matching the literal path `a/`. Git tree
 *    paths never carry a trailing slash (confirmed against Forgejo's tree
 *    response), so this is unreachable.
 *
 * Supported: `*`, `**` (including the zero-directory case, so `a/**\/b`
 * matches `a/b`), `?`, `[...]` and `[!...]` classes, `{a,b}` alternation,
 * backslash escapes, and minimatch's default `dot: false` -- a wildcard never
 * matches a path segment starting with `.` unless the pattern segment starts
 * with a literal `.`.
 */
function globMatch(pattern: string, path: string): boolean {
  // Git tree paths have no trailing slash; normalise anyway so the matcher
  // cannot be fooled by one.
  const parts = path.replace(/\/+$/, '').split('/');
  for (const expanded of expandBraces(pattern)) {
    if (matchSegments(expanded.split('/'), parts)) {
      return true;
    }
  }
  return false;
}

/** Expand `{a,b}` alternation into one pattern per branch, recursively. */
function expandBraces(pattern: string): string[] {
  const group = findBraceGroup(pattern);
  if (!group) {
    return [pattern];
  }
  const prefix = pattern.slice(0, group.start);
  const suffix = pattern.slice(group.end + 1);
  const expansions: string[] = [];
  for (const option of group.options) {
    expansions.push(...expandBraces(`${prefix}${option}${suffix}`));
  }
  return expansions;
}

interface BraceGroup {
  start: number;
  end: number;
  options: string[];
}

function findBraceGroup(pattern: string): BraceGroup | null {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      i++;
      continue;
    }
    if (pattern[i] !== '{') {
      continue;
    }
    let depth = 0;
    const options: string[] = [];
    let current = '';
    for (let j = i; j < pattern.length; j++) {
      const c = pattern[j];
      if (c === '\\') {
        current += c + (pattern[j + 1] ?? '');
        j++;
        continue;
      }
      if (c === '{') {
        depth++;
        if (depth === 1) continue;
      } else if (c === '}') {
        depth--;
        if (depth === 0) {
          options.push(current);
          // A single-option `{a}` is a literal to minimatch, not a group.
          return options.length > 1 ? {start: i, end: j, options} : null;
        }
      } else if (c === ',' && depth === 1) {
        options.push(current);
        current = '';
        continue;
      }
      current += c;
    }
    // Unbalanced brace: treat the rest of the pattern as literal.
    return null;
  }
  return null;
}

/**
 * Match pattern segments against path segments, with `**` consuming zero or
 * more whole segments.
 */
function matchSegments(pattern: string[], parts: string[]): boolean {
  if (pattern.length === 0) {
    return parts.length === 0;
  }
  const head = pattern[0];
  const rest = pattern.slice(1);

  if (head === '**') {
    // A TRAILING globstar must consume at least one segment: minimatch reports
    // `a/**` as not matching `a`, while `a/**\/b` does match `a/b`.
    if (rest.length === 0 && parts.length === 0) {
      return false;
    }
    for (let i = 0; i <= parts.length; i++) {
      if (matchSegments(rest, parts.slice(i))) {
        return true;
      }
      // dot: false -- a globstar refuses to descend through a dot segment.
      if (i < parts.length && parts[i].startsWith('.')) {
        break;
      }
    }
    return false;
  }

  if (parts.length === 0) {
    return false;
  }
  const name = parts[0];
  if (name.startsWith('.') && !head.startsWith('.')) {
    return false;
  }
  if (!segmentRegExp(head).test(name)) {
    return false;
  }
  return matchSegments(rest, parts.slice(1));
}

/** Compiled per-segment matchers, keyed by the segment's source text. */
const segmentCache = new Map<string, RegExp>();

function segmentRegExp(segment: string): RegExp {
  const cached = segmentCache.get(segment);
  if (cached) {
    return cached;
  }
  let source = '';
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (c === '\\') {
      const next = segment[i + 1];
      if (next === undefined) {
        source += '\\\\';
      } else {
        source += escapeRegExpChar(next);
        i++;
      }
    } else if (c === '*') {
      source += '[^/]*';
    } else if (c === '?') {
      source += '[^/]';
    } else if (c === '[') {
      const close = findCharClassEnd(segment, i);
      if (close === -1) {
        source += '\\[';
      } else {
        const body = segment.slice(i + 1, close);
        source += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
        i = close;
      }
    } else {
      source += escapeRegExpChar(c);
    }
  }
  const compiled = new RegExp(`^${source}$`);
  segmentCache.set(segment, compiled);
  return compiled;
}

/**
 * End of a `[...]` class. Per POSIX, a leading `!`/`^` negates and a `]` in
 * first position is a literal.
 */
function findCharClassEnd(segment: string, start: number): number {
  let i = start + 1;
  if (segment[i] === '!' || segment[i] === '^') i++;
  if (segment[i] === ']') i++;
  for (; i < segment.length; i++) {
    if (segment[i] === ']') return i;
  }
  return -1;
}

function escapeRegExpChar(c: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(c) ? `\\${c}` : c;
}
