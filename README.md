# release-pleasejo

**release-please for Forgejo and Gitea.**

Not a fork. `release-pleasejo` depends on [`release-please`][rp] and supplies a second implementation of its
`Scm` interface, one that speaks Forgejo's `/api/v1` instead of GitHub's API.

```ts
import {Manifest} from 'release-please';
import {ForgejoApi} from 'release-pleasejo';

const scm = new ForgejoApi({host: 'https://forge.example.com', owner: 'acme', repo: 'app', token});
const manifest = await Manifest.fromManifest(scm, 'main');
await manifest.createPullRequests();
```

## Why this and not a fork

In April 2026 upstream refactored release-please's GitHub coupling behind `src/scm.ts` — a 169-line
interface — and `github.ts` became merely *an implementation of it*. Strategies, plugins, updaters and the
manifest engine were left entirely forge-agnostic:

| upstream directory | LOC | GitHub-coupled files |
|---|---:|---:|
| `strategies/` (34 release types) | 4,470 | **0** |
| `updaters/` (51 file writers) | 3,380 | **0** |
| `plugins/` (8) | 2,688 | **0** |
| `versioning-strategies/` | 792 | **0** |

So every release type — `node`, `rust`, `helm`, `python`, `go`, `terraform-module`, `maven`, all 34 — every
plugin including `node-workspace`, and every future upstream feature comes from the dependency. Feature
compatibility is not chased; it is a version number in `package.json`.

The forks that came before rewrote `github.ts` and had to keep pace with it forever. The best-known one is
129 commits behind and stopped publishing in September 2025. This package instead adds a file upstream never
has to know about.

## Status

**Early.** The `Scm` interface is 24 methods; see `docs/` for what is verified and what is not.

Facts about Forgejo's API that this package depends on are checked against a live instance and written down
in [`docs/forgejo-api-findings.md`](docs/forgejo-api-findings.md), with the command that established each
one. Notably: Forgejo *does* return a `files` array for merge commits (the first-parent diff), which is what
makes correct per-package commit attribution possible at all.

## Requirements

- Node >= 22
- A Forgejo or Gitea instance and an access token with repo write scope
- `release-please` >= 17.11.2

## Container image

Releases are published to GitHub's registry as a multi-arch image (`linux/amd64`, `linux/arm64`).
Images exist only for releases that include the publish workflow: the first release after it was merged,
and every later one. Earlier releases (such as release 1.0.0, tag `release-pleasejo-v1.0.0`, which has no Dockerfile) have no image and cannot be
recovered:

```
ghcr.io/amaiko-ai/release-pleasejo
```

> **Visibility.** A new GHCR package is **private** until an org admin sets it to Public once, after the
> first publish (package settings, "Change visibility"; this cannot be undone). Until then an anonymous
> `docker pull` fails with an authorization error. Do not rely on the examples below before that is done.

Tags:

- `1.2.3`: the exact version. Always pushed. Pin this in anything you care about.
- `1.2`, `1` and `latest`: move only when the published tag is the repository's latest GitHub release at
  publish time. A re-published older release gets only its exact version tag.

The binary is on `PATH` and is the image's entrypoint, so both forms work.

As a job container on Forgejo Actions (`github.server_url` is the Forgejo host there; on GitHub Actions it
is GitHub, so set `FORGEJO_HOST`, `FORGEJO_OWNER` and `FORGEJO_REPO` explicitly instead):

```yaml
jobs:
  release:
    runs-on: ubuntu-latest
    container: ghcr.io/amaiko-ai/release-pleasejo:1
    steps:
      - run: release-pleasejo release-pr
        env:
          FORGEJO_HOST: ${{ github.server_url }}
          FORGEJO_OWNER: ${{ github.repository_owner }}
          FORGEJO_REPO: ${{ github.event.repository.name }}
          FORGEJO_TOKEN: ${{ secrets.RELEASE_TOKEN }}
```

With Docker:

```sh
docker run --rm \
  -e FORGEJO_HOST=https://forge.example.com -e FORGEJO_OWNER=acme -e FORGEJO_REPO=app \
  -e FORGEJO_TOKEN \
  ghcr.io/amaiko-ai/release-pleasejo:1 release-pr
```

## Upstream

`Scm` is not currently exported from release-please's public API, so this package reaches it through a deep
import, contained entirely in [`src/scm-types.ts`](src/scm-types.ts). A one-line upstream change
(`export {Scm} from './scm';`) would make that unnecessary — see [#2870][issue] where the question of other
forge providers was raised and never answered.

## Licence

Apache-2.0, matching upstream.

[rp]: https://github.com/googleapis/release-please
[issue]: https://github.com/googleapis/release-please/issues/2870
