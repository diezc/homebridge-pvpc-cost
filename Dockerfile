# Checks and packages the plugin; scripts/podman-pack.sh extracts the tarball from the pack stage.
FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json tsconfig.json eslint.config.js config.schema.json README.md LICENSE ./
RUN npm ci

COPY src ./src
COPY test ./test

RUN npm run lint
RUN npm run build
RUN npm run test
RUN npm run smoke
RUN npm run pack:dryrun

FROM build AS pack

RUN PACKAGE_FILE="$(npm pack)" && mv "$PACKAGE_FILE" /tmp/homebridge-pvpc-cost.tgz
