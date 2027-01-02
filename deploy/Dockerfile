# syntax=docker/dockerfile:1
# The one image of the stack. It runs the bot, and with another command the renderer.
# Build it from the repository's root:
#   docker build -f deploy/Dockerfile --build-arg RELSPOT_BUILD=<commit> -t relspot:<commit> .
ARG BASE_IMAGE=ubuntu:24.04

# --- Node, from nodejs.org, checked against the release's own list of checksums.
FROM ${BASE_IMAGE} AS node
ARG NODE_VERSION=22.24.0
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) arch=x64 ;; \
      arm64) arch=arm64 ;; \
      *) echo "no Node build is named here for ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    file="node-v${NODE_VERSION}-linux-${arch}.tar.xz"; \
    cd /tmp; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/${file}"; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"; \
    grep " ${file}\$" SHASUMS256.txt | sha256sum -c -; \
    mkdir -p /opt/node; \
    tar -xJf "${file}" -C /opt/node --strip-components=1 --no-same-owner; \
    rm -f "${file}" SHASUMS256.txt
ENV PATH=/opt/node/bin:$PATH NPM_CONFIG_UPDATE_NOTIFIER=false

# --- The packages the code runs with, and none that only a test or a check needs.
FROM node AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/renderer/package.json packages/renderer/
COPY packages/bot/package.json packages/bot/
# No install script runs: the two native packages carry their own binaries, and from a
# lockfile npm would rebuild one of them from source. That both load is checked here.
RUN npm ci --omit=dev --ignore-scripts \
 && npm cache clean --force \
 && node -e "new (require('better-sqlite3'))(':memory:').close(); require('sharp')"

# --- Chromium, the build this version of Playwright asks for. A build context named
# "browsers" (docker build --build-context browsers=<folder>) takes the download's place.
FROM deps AS chromium
RUN PLAYWRIGHT_BROWSERS_PATH=/ms-playwright npx playwright install --only-shell chromium
FROM scratch AS browsers
COPY --from=chromium /ms-playwright /

# --- The image.
FROM ${BASE_IMAGE} AS runtime
COPY --from=node /opt/node /opt/node
ENV PATH=/opt/node/bin:$PATH NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY package.json package-lock.json ./
# ffmpeg and libheif convert the pictures sharp cannot read; libheif's HEVC decoder is a
# package of its own. Chromium's libraries are the ones Playwright lists for this system.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates ffmpeg libheif-examples libheif-plugin-libde265 \
 && npx playwright install-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 relspot \
 && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin relspot
COPY --from=browsers / /ms-playwright
COPY packages packages
COPY brand brand
COPY templates templates
# git writes a version's files with the modes of whoever checks it out, and the deploy
# script checks out under a closed umask. The user below must read all of it all the same.
RUN find /app -path /app/node_modules -prune -o \( ! -perm -o=r -o -type d ! -perm -o=x \) -exec chmod a+rX {} +

ARG RELSPOT_BUILD=
# The file system is read-only when the stack runs it: whatever a program keeps for
# itself goes under /tmp.
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    RELSPOT_BUILD=${RELSPOT_BUILD} \
    HOME=/tmp \
    XDG_CONFIG_HOME=/tmp/.config \
    XDG_CACHE_HOME=/tmp/.cache
USER 10001:10001
CMD ["node", "packages/bot/src/main.ts"]
