# release-pleasejo as a container, for Forgejo Actions runners.
#
# WHY AN IMAGE AND NOT `npm install` IN THE WORKFLOW. The runner that consumes
# this lives on a forge that deliberately holds exactly one secret and no
# external credentials. Fetching the source at job time would mean putting a
# GitHub token there, or cloning anonymously on every job, and installing from
# npmjs would mean publishing the package. Shipping a container to the forge's
# OWN registry -- where 30 other packages already live and the DinD runner is
# already wired with registryAuth for this org -- adds no credential at all.
#
# ALSO PUBLISHED TO GHCR. Each release of this (public, GitHub-hosted)
# repository is built from this same file and pushed to
# ghcr.io/amaiko-ai/release-pleasejo by .github/workflows/publish-image.yml,
# for linux/amd64 and linux/arm64. A new GHCR package starts PRIVATE: it is
# only anonymously pullable after an org admin sets it to Public once, so do
# not assume it is. Treat the contents as public anyway: nothing in here may
# assume the Forgejo registry or contain anything private. The OCI labels
# (source, licenses, revision, version) are added by that workflow at build
# time, not here.
#
# WHY THE BUILD STAGE IS PINNED TO $BUILDPLATFORM. tsc (TypeScript 7) is a
# native binary; under QEMU emulation it would be slow and is one more thing
# that can break only on arm64. The compiled JavaScript is architecture
# independent, so it is compiled once, natively, on the builder's own
# platform. Only the production `pnpm install` and the runtime stage run per
# target platform.
#
# WHY pnpm WITH A FROZEN LOCKFILE. This used to run `npm install` against
# package.json alone, which resolved `release-please@^17.11.2` afresh on every
# build. Once upstream shipped 17.12.0 the image silently picked it up, though
# this package is only tested against the version in TESTED_UPSTREAM_VERSION
# (src/scm-types.ts). The same unlocked install also crashed outright on
# node:22-alpine (npm 10.9.x: "Cannot read properties of null (reading
# 'edgesOut')", issue #2). pnpm-lock.yaml is committed, so install from it and
# fail loudly if it and package.json disagree.
#
# WHY node:26. It is the Active LTS (22 is in maintenance). `engines.node`
# stays >=22 because the code runs there; CI builds and tests on both.
#
# WHY npm INSTALLS pnpm. node:25 and later no longer bundle corepack, so
# `corepack enable` is not available here. Keep the pinned version in step with
# the `version:` of pnpm/action-setup in .github/workflows/ci.yml.
#
# No `packageManager` field in package.json on purpose: pnpm 12 then records
# itself in pnpm-lock.yaml (a second document, ~180 lines of its own binaries)
# and refuses a frozen install until that is committed.

ARG NODE_IMAGE=node:26-alpine
ARG PNPM_VERSION=12.26.0

# Production dependencies only. Kept as its own stage so the final image never
# contains pnpm or this project's devDependencies.
FROM ${NODE_IMAGE} AS deps
ARG PNPM_VERSION
WORKDIR /app
RUN npm install --global --no-audit --no-fund pnpm@${PNPM_VERSION}
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
ARG PNPM_VERSION
WORKDIR /app
RUN npm install --global --no-audit --no-fund pnpm@${PNPM_VERSION}
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/build ./build

# ON PATH, not just an ENTRYPOINT.
#
# An ENTRYPOINT alone is not enough and the failure is silent-ish: a CI `run:`
# step inside a `container:` is executed by a SHELL, which bypasses the
# entrypoint entirely. The first real deployment of this image died in two
# seconds with `sh: release-pleasejo: not found`, having pulled and started
# perfectly. The shebang makes the built file directly executable, so a symlink
# is all that is required.
RUN chmod +x /app/build/src/bin/release-pleasejo.js \
 && ln -s /app/build/src/bin/release-pleasejo.js /usr/local/bin/release-pleasejo

# Run as the node user rather than root: this process is handed a token with
# repository write, and there is no reason for it to also be uid 0.
USER node

# Kept so `docker run <image> release-pr` works as well as a shell `run:` step.
ENTRYPOINT ["release-pleasejo"]
