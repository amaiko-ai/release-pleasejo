#!/usr/bin/env node
// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

import {Manifest} from 'release-please';
import {ForgejoApi} from '../forgejo-api';
import {Errors, TESTED_UPSTREAM_VERSION} from '../scm-types';

/**
 * CLI for release-pleasejo.
 *
 * Deliberately thin. Everything interesting -- version computation, changelog
 * rendering, the manifest, every strategy and plugin -- is release-please's
 * `Manifest`, driven with a Forgejo `Scm` instead of a GitHub one. This file
 * exists to parse flags and pick one of two verbs, and should stay that way:
 * anything clever added here is a divergence from upstream behaviour that has
 * to be maintained forever.
 *
 * The two verbs mirror release-please's own split, because the CI shape depends
 * on it:
 *   release-pr  on every push to the target branch, to open/update the
 *               release pull request
 *   release     after that pull request merges, to tag and publish
 */

interface Args {
  command: string;
  host: string;
  owner: string;
  repo: string;
  token: string;
  targetBranch: string;
  configFile?: string;
  manifestFile?: string;
  dryRun: boolean;
}

const USAGE = `release-pleasejo <command> [options]

Commands:
  release-pr    create or update the release pull request
  release       create releases and tags for a merged release pull request

Options:
  --host          Forgejo/Gitea base URL          (env FORGEJO_HOST)
  --owner         repository owner                (env FORGEJO_OWNER)
  --repo          repository name                 (env FORGEJO_REPO)
  --token         API token                       (env FORGEJO_TOKEN)
  --target-branch branch to release from          (default: main)
  --config-file   default: release-please-config.json
  --manifest-file default: .release-please-manifest.json
  --dry-run       compute everything, write nothing
  --version       print version information
`;

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags.set(a.slice(2, eq), a.slice(eq + 1));
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        flags.set(a.slice(2), argv[++i]);
      } else {
        flags.set(a.slice(2), 'true');
      }
    } else {
      positional.push(a);
    }
  }

  const need = (flag: string, env: string): string => {
    const v = flags.get(flag) ?? process.env[env];
    if (!v) {
      throw new Error(`missing --${flag} (or $${env})`);
    }
    return v;
  };

  return {
    command: positional[0] ?? '',
    host: need('host', 'FORGEJO_HOST'),
    owner: need('owner', 'FORGEJO_OWNER'),
    repo: need('repo', 'FORGEJO_REPO'),
    token: need('token', 'FORGEJO_TOKEN'),
    targetBranch: flags.get('target-branch') ?? 'main',
    configFile: flags.get('config-file'),
    manifestFile: flags.get('manifest-file'),
    dryRun: flags.get('dry-run') === 'true',
  };
}

/**
 * Warn when `changelog-host` is unset.
 *
 * release-please defaults changelog links to https://github.com -- the option
 * exists for GitHub Enterprise, so the default is reasonable upstream and
 * ALWAYS WRONG here. The failure is silent and cosmetic-looking: releases cut
 * fine, and the changelog quietly links every commit to a github.com URL that
 * either 404s or, worse, resolves to an unrelated repository with the same
 * owner/name.
 *
 * `changelogHost` sits on ReleaserConfig rather than ManifestOptions, so it
 * cannot be injected as an override from here -- it has to come from the config
 * file. Hence a warning rather than a silent fix: quietly rewriting a
 * user's configured host would be worse than telling them.
 */
async function warnIfChangelogHostUnset(
  scm: ForgejoApi,
  args: Args
): Promise<void> {
  try {
    const config = await scm.getFileJson<{'changelog-host'?: string}>(
      args.configFile ?? 'release-please-config.json',
      args.targetBranch
    );
    const host = config['changelog-host'];
    if (!host || host.includes('github.com')) {
      console.error(
        `warning: changelog-host is ${host ? `'${host}'` : 'unset'}, so changelog links will point at ` +
          `github.com rather than ${args.host}. Set "changelog-host": "${args.host}" in your config.`
      );
    }
  } catch {
    // A config we cannot re-read is not worth failing the release over -- the
    // Manifest above already parsed it successfully, so this is advisory only.
  }
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes('--version')) {
    // The upstream version is the interesting number: it is what determines
    // which strategies, plugins and updaters are available.
    const pkg = require('../../../package.json') as {version: string};
    console.log(`release-pleasejo ${pkg.version}`);
    console.log(`release-please   ${TESTED_UPSTREAM_VERSION} (tested against)`);
    return 0;
  }
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return argv.length === 0 ? 1 : 0;
  }

  const args = parseArgs(argv);
  const scm = new ForgejoApi({
    host: args.host,
    owner: args.owner,
    repo: args.repo,
    token: args.token,
    defaultBranch: args.targetBranch,
  });

  const manifest = await Manifest.fromManifest(
    scm,
    args.targetBranch,
    args.configFile,
    args.manifestFile
  );

  await warnIfChangelogHostUnset(scm, args);

  switch (args.command) {
    case 'release-pr': {
      if (args.dryRun) {
        const candidates = await manifest.buildPullRequests();
        // buildPullRequests() is the whole computation minus the writes, so a
        // dry run is genuinely representative rather than a separate code path
        // that can drift from the real one.
        console.log(`${candidates.length} release pull request(s) would be opened`);
        for (const c of candidates) {
          console.log(`  ${c.title.toString()}`);
        }
        return 0;
      }
      const prs = (await manifest.createPullRequests()).filter(Boolean);
      console.log(`${prs.length} release pull request(s)`);
      for (const pr of prs) {
        console.log(`  #${pr!.number} ${pr!.title}`);
      }
      return 0;
    }
    case 'release': {
      if (args.dryRun) {
        const candidates = await manifest.buildReleases();
        console.log(`${candidates.length} release(s) would be created`);
        for (const c of candidates) {
          console.log(`  ${c.tag.toString()}`);
        }
        return 0;
      }
      let releases;
      try {
        releases = (await manifest.createReleases()).filter(Boolean);
      } catch (e) {
        // "Everything here is already released" is SUCCESS for this command,
        // not failure.
        //
        // Upstream throws DuplicateReleaseError deliberately when every
        // candidate turned out to be a duplicate (manifest.js: `if
        // (githubReleases.length === 0) throw duplicateReleases[0]`) -- and,
        // importantly, only AFTER it has relabelled the pull request to
        // `autorelease: tagged`. So the work is done; the throw is a signal,
        // not a fault.
        //
        // Upstream's own CLI does not catch it, which is defensible for a
        // command a human runs once. It is wrong for this one: the recommended
        // workflow runs `release` unconditionally on every push to the target
        // branch, so "already released" is the STEADY STATE. Left uncaught,
        // every run after a release goes red, and a genuinely broken release
        // looks exactly like a healthy one.
        //
        // This catches ONLY DuplicateReleaseError, which upstream raises only
        // when nothing at all was created. A partial failure throws its own
        // error first (`if (error) throw error`, checked before this branch),
        // so a run that released three of five packages still fails loudly.
        //
        // The message matters too: Forgejo's body for this case reads
        // `{"message":"Release has no Tag"}` (routers/api/v1/repo/release.go:277
        // -- it is emitted when a release row already exists, and the wording
        // is simply wrong), which is baffling to anyone reading CI output.
        if (e instanceof Errors.DuplicateReleaseError) {
          console.log('0 release(s) — everything is already released');
          return 0;
        }
        throw e;
      }
      console.log(`${releases.length} release(s)`);
      for (const r of releases) {
        console.log(`  ${r!.tagName}  ${r!.url}`);
      }
      return 0;
    }
    default:
      console.error(`unknown command: ${args.command || '(none)'}\n`);
      console.error(USAGE);
      return 1;
  }
}

main(process.argv.slice(2))
  .then(code => {
    process.exitCode = code;
  })
  .catch((e: unknown) => {
    // Print the message rather than a stack by default: the common failures
    // here are configuration and credentials, and a 40-line stack buries them.
    console.error(`release-pleasejo: ${e instanceof Error ? e.message : String(e)}`);
    if (process.env.RELEASE_PLEASEJO_DEBUG) {
      console.error(e);
    }
    process.exitCode = 1;
  });
