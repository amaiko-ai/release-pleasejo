# Changelog

## [1.1.0](https://github.com/amaiko-ai/release-pleasejo/compare/release-pleasejo-v1.0.0...release-pleasejo-v1.1.0) (2026-12-04)


### Features

* publish the container image to GHCR on release ([fbde0dc](https://github.com/amaiko-ai/release-pleasejo/commit/fbde0dc019a6ae6047726df94214763f1ce19e6b))
* publish the container image to GHCR on release ([16fccc0](https://github.com/amaiko-ai/release-pleasejo/commit/16fccc0b88180b497a4a02bb8aad74b0478ab641))


### Bug Fixes

* build the image from the pnpm lockfile on Node 26 ([0f51d35](https://github.com/amaiko-ai/release-pleasejo/commit/0f51d352c3b5ce77a8cd5dca7998b9eaf46af9cd))
* build the image from the pnpm lockfile on Node 26 ([1c85695](https://github.com/amaiko-ai/release-pleasejo/commit/1c85695aa200d12bdcf8a1334a2e5a9c7242efa8))
* install the CLI on PATH in the container image ([6c156e2](https://github.com/amaiko-ai/release-pleasejo/commit/6c156e26162211bdd6a68afc190f6d6399e2acbe))
* move the PR head ref on every push, not just the fallback ([59d02f5](https://github.com/amaiko-ai/release-pleasejo/commit/59d02f54415a34c4bf0fc46f02e1f72738bfab81))
* treat "already released" as success in the release command ([95161b5](https://github.com/amaiko-ai/release-pleasejo/commit/95161b55a249a1791e90bc887cbb2351dc22e934))

## 1.0.0 (2026-08-26)


### Features

* Forgejo and Gitea implementation of release-please's Scm interface ([052017b](https://github.com/amaiko-ai/release-pleasejo/commit/052017b7e46437203d77148344600afb91507d34))


### Bug Fixes

* point changelog links at the Forgejo host, and warn when they would not ([e3a4fc0](https://github.com/amaiko-ai/release-pleasejo/commit/e3a4fc0bcf5c9dcc50168a15c0a10a0cbaa74d33))
