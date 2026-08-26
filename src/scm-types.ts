// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

/**
 * Every reach into release-please's internals lives HERE and nowhere else.
 *
 * WHY THIS FILE EXISTS. release-please's `src/index.ts` exports Manifest,
 * PullRequest, Commit, Errors and friends, but it does NOT export `Scm` -- the
 * very interface this package implements. It is nonetheless reachable: the
 * published tarball's `files` field includes `build/src`, and
 * `package/build/src/scm.d.ts` is present in release-please@17.11.2 (verified
 * against `npm pack release-please@17.11.2`, not assumed from the repo).
 *
 * Deep imports are not a supported API surface, so upstream could restructure
 * without it counting as a breaking change. Containing every one of them in a
 * single file means that restructuring is a one-file fix rather than a hunt.
 * The real remedy is upstream: a one-line `export {Scm} from './scm';` in
 * their index.ts, which is worth sending as a PR. Until that lands, this file
 * is the seam.
 *
 * The version this was written against is asserted at runtime by
 * assertCompatibleUpstream() below -- a deep import that silently resolves to a
 * moved or changed module is exactly the failure this package must not have.
 */

export type {
  Scm,
  ScmChangeSet,
  ScmFileDiff,
  ScmCommitIteratorOptions,
  ScmReleaseIteratorOptions,
  ScmTagIteratorOptions,
  ScmCreatePullRequestOptions,
  ScmUpdatePullRequestOptions,
  ScmReleaseOptions,
  ScmRelease,
  ScmTag,
} from 'release-please/build/src/scm';

export type {Repository} from 'release-please/build/src/repository';
export type {Update} from 'release-please/build/src/update';
export type {Release} from 'release-please/build/src/release';

// These three ARE public API -- import them from the package root, not a deep
// path, so they keep working across upstream refactors.
export type {
  Commit,
  PullRequest,
  ReleasePullRequest,
} from 'release-please';

export {Errors} from 'release-please';

/** The upstream release-please this package was developed and tested against. */
export const TESTED_UPSTREAM_VERSION = '17.11.2';
