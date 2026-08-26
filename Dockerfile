# release-pleasejo as a container, for Forgejo Actions runners.
#
# WHY AN IMAGE AND NOT `npm install` IN THE WORKFLOW. The runner that consumes
# this lives on a forge that deliberately holds exactly one secret and no
# external credentials. Fetching the source at job time would mean putting a
# GitHub token there (the repository is private), and installing from npmjs
# would mean publishing publicly. Shipping a container to the forge's OWN
# registry -- where 30 other packages already live and the DinD runner is
# already wired with registryAuth for this org -- adds no credential at all.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json ./
# No lockfile is committed yet, so this resolves within the declared ranges.
# Pin a lockfile before this image is anything but internal.
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p tsconfig.json

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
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
