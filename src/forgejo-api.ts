// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

import type {
  Scm,
  ScmChangeSet,
  ScmCommitIteratorOptions,
  ScmCreatePullRequestOptions,
  ScmRelease,
  ScmReleaseIteratorOptions,
  ScmReleaseOptions,
  ScmTag,
  ScmTagIteratorOptions,
  ScmUpdatePullRequestOptions,
  Commit,
  PullRequest,
  ReleasePullRequest,
  Release,
  Repository,
  Update,
} from './scm-types';
import type {GitHubFileContents} from '@google-automations/git-file-utils';

import {ForgejoClient, type ForgejoClientOptions} from './forgejo/client';
import * as files from './forgejo/files';
import * as history from './forgejo/history';
import * as pulls from './forgejo/pulls';
import * as releases from './forgejo/releases';
import * as changes from './forgejo/changes';

export interface ForgejoApiOptions extends ForgejoClientOptions {
  /**
   * Branch treated as the repository default. release-please reads the manifest
   * and existing file contents from here, so it must be the branch releases are
   * cut against, not merely whatever the forge marks as default.
   */
  defaultBranch?: string;
}

/**
 * A Forgejo/Gitea implementation of release-please's `Scm` interface.
 *
 * The whole point of this class is that it is the ONLY thing this package
 * contributes. Every strategy, updater, plugin and versioning rule is
 * release-please's own -- `Manifest` is handed this object and never learns
 * which forge it is talking to.
 *
 * The `implements Scm` clause is load-bearing as a test, not decoration: it is
 * what makes `tsc` verify all 24 method signatures against the interface
 * shipped in the installed release-please. If upstream changes the interface,
 * this file fails to compile rather than failing at runtime against a live
 * forge.
 */
export class ForgejoApi implements Scm {
  readonly repository: Repository;
  private readonly client: ForgejoClient;

  constructor(options: ForgejoApiOptions) {
    this.client = new ForgejoClient(options);
    this.repository = {
      owner: options.owner,
      repo: options.repo,
      defaultBranch: options.defaultBranch ?? 'main',
    };
  }

  private get branch(): string {
    return this.repository.defaultBranch;
  }

  // ---- file contents -------------------------------------------------------

  getFileContents(path: string): Promise<GitHubFileContents> {
    return files.getFileContents(this.client, path, this.branch);
  }

  getFileContentsOnBranch(
    path: string,
    branch: string
  ): Promise<GitHubFileContents> {
    return files.getFileContentsOnBranch(this.client, path, branch);
  }

  getFileJson<T>(path: string, branch: string): Promise<T> {
    return files.getFileJson<T>(this.client, path, branch);
  }

  // ---- file discovery ------------------------------------------------------

  findFilesByFilename(filename: string, prefix?: string): Promise<string[]> {
    return files.findFilesByFilename(this.client, filename, this.branch, prefix);
  }

  findFilesByFilenameAndRef(
    filename: string,
    ref: string,
    prefix?: string
  ): Promise<string[]> {
    return files.findFilesByFilenameAndRef(this.client, filename, ref, prefix);
  }

  findFilesByGlob(glob: string, prefix?: string): Promise<string[]> {
    return files.findFilesByGlob(this.client, glob, this.branch, prefix);
  }

  findFilesByGlobAndRef(
    glob: string,
    ref: string,
    prefix?: string
  ): Promise<string[]> {
    return files.findFilesByGlobAndRef(this.client, glob, ref, prefix);
  }

  findFilesByExtension(extension: string, prefix?: string): Promise<string[]> {
    return files.findFilesByExtension(this.client, extension, this.branch, prefix);
  }

  findFilesByExtensionAndRef(
    extension: string,
    ref: string,
    prefix?: string
  ): Promise<string[]> {
    return files.findFilesByExtensionAndRef(this.client, extension, ref, prefix);
  }

  // ---- history -------------------------------------------------------------

  commitsSince(
    targetBranch: string,
    filter: (commit: Commit) => boolean,
    options?: ScmCommitIteratorOptions
  ): Promise<Commit[]> {
    return history.commitsSince(this.client, targetBranch, filter, options);
  }

  mergeCommitIterator(
    targetBranch: string,
    options?: ScmCommitIteratorOptions
  ): AsyncGenerator<Commit, void, void> {
    return history.mergeCommitIterator(this.client, targetBranch, options);
  }

  pullRequestIterator(
    targetBranch: string,
    status?: 'OPEN' | 'CLOSED' | 'MERGED',
    maxResults?: number,
    includeFiles?: boolean
  ): AsyncGenerator<PullRequest, void, void> {
    return history.pullRequestIterator(
      this.client,
      targetBranch,
      status,
      maxResults,
      includeFiles
    );
  }

  releaseIterator(
    options?: ScmReleaseIteratorOptions
  ): AsyncGenerator<ScmRelease, void, void> {
    return history.releaseIterator(this.client, options);
  }

  tagIterator(
    options?: ScmTagIteratorOptions
  ): AsyncGenerator<ScmTag, void, void> {
    return history.tagIterator(this.client, options);
  }

  // ---- pull requests -------------------------------------------------------

  createPullRequest(
    pullRequest: PullRequest,
    targetBranch: string,
    message: string,
    updates: Update[],
    options?: ScmCreatePullRequestOptions
  ): Promise<PullRequest> {
    return pulls.createPullRequest(
      this.client,
      pullRequest,
      targetBranch,
      message,
      updates,
      options
    );
  }

  updatePullRequest(
    number: number,
    pullRequest: ReleasePullRequest,
    targetBranch: string,
    options?: ScmUpdatePullRequestOptions
  ): Promise<PullRequest> {
    return pulls.updatePullRequest(
      this.client,
      number,
      pullRequest,
      targetBranch,
      options
    );
  }

  getPullRequest(number: number): Promise<PullRequest> {
    return pulls.getPullRequest(this.client, number);
  }

  // ---- releases and issues -------------------------------------------------

  createRelease(
    release: Release,
    options?: ScmReleaseOptions
  ): Promise<ScmRelease> {
    return releases.createRelease(this.client, release, options);
  }

  commentOnIssue(comment: string, number: number): Promise<string> {
    return releases.commentOnIssue(this.client, comment, number);
  }

  addIssueLabels(labels: string[], number: number): Promise<void> {
    return releases.addIssueLabels(this.client, labels, number);
  }

  removeIssueLabels(labels: string[], number: number): Promise<void> {
    return releases.removeIssueLabels(this.client, labels, number);
  }

  // ---- changes -------------------------------------------------------------

  generateReleaseNotes(
    tagName: string,
    targetCommitish: string,
    previousTag?: string
  ): Promise<string> {
    return changes.generateReleaseNotes(
      this.client,
      tagName,
      targetCommitish,
      previousTag
    );
  }

  createFileOnNewBranch(
    filename: string,
    contents: string,
    newBranchName: string,
    baseBranchName: string
  ): Promise<string> {
    return changes.createFileOnNewBranch(
      this.client,
      filename,
      contents,
      newBranchName,
      baseBranchName
    );
  }

  buildChangeSet(
    updates: Update[],
    defaultBranch: string
  ): Promise<ScmChangeSet> {
    return changes.buildChangeSet(this.client, updates, defaultBranch);
  }
}
