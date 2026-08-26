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

## Upstream

`Scm` is not currently exported from release-please's public API, so this package reaches it through a deep
import, contained entirely in [`src/scm-types.ts`](src/scm-types.ts). A one-line upstream change
(`export {Scm} from './scm';`) would make that unnecessary — see [#2870][issue] where the question of other
forge providers was raised and never answered.

## Licence

Apache-2.0, matching upstream.

[rp]: https://github.com/googleapis/release-please
[issue]: https://github.com/googleapis/release-please/issues/2870
