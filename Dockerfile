# syntax=docker/dockerfile:1
# VoltLink — self-hosted connected-vehicle platform.
# Multi-role single image: VL_ROLE = web | worker | scheduler | status | migrate | selftest.
# Pin by digest in CI (Dependabot bumps it). amd64 digest of
# node:24-bookworm-slim (multi-arch list): replace with a per-arch digest if
# building for other platforms.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:c0a93797ee78814ae6d32fcca2561fdbbe423149c3f5389aad32d86e9fd85bd4

FROM ${NODE_IMAGE} AS os
# openssl: Prisma 6 picks its engine from the detected OpenSSL.
# tini: PID 1, forwards SIGTERM, reaps children (I-IMAGEBOOT init process).
# libpam*, libzstd1, zlib1g: the pinned digest predates their
# bookworm-security updates (libpam CVE-2025-6020 fixed in 1.5.2-6+deb12u3;
# libzstd CVE-2026-124851 fixed in 1.5.4+dfsg2-5+deb12u1; zlib
# CVE-2026-85091 fixed in 1:1.2.13.dfsg-1+deb12u1). The Trivy gate fails
# HIGH/CRITICAL when a fix exists, so request the fixed versions explicitly;
# add the next affected package here the same way rather than ignoring it.
# Three rounds of this so far: the real fix is to refresh the NODE_IMAGE
# digest, and until that happens each new security update is a one-line add.
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends \
      openssl ca-certificates tini \
      libpam0g libpam-modules libpam-modules-bin libpam-runtime \
      libzstd1 zlib1g \
 && rm -rf /var/lib/apt/lists/*
ENV CHECKPOINT_DISABLE=1 PRISMA_HIDE_UPDATE_MESSAGE=1
WORKDIR /app

# JS output is platform-independent: build once on the runner's platform.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
ENV CHECKPOINT_DISABLE=1
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY packages/shared packages/shared
COPY apps/api apps/api
COPY apps/web apps/web
COPY scripts scripts
COPY assets assets
COPY blender blender
# prisma generate -> shared -> api (tsc + esbuild + selftest bundle) -> web -> stage apps/api/web-dist
RUN npm run build

# Target platform: native argon2 prebuild + Prisma engines.
# apps/web/package.json is deliberately absent so no frontend toolchain leaks in.
FROM os AS prod-deps
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/api/prisma/schema.prisma apps/api/prisma/schema.prisma
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --workspace=@voltlink/api --include-workspace-root=false --no-audit --no-fund \
 && node node_modules/prisma/build/index.js generate --schema apps/api/prisma/schema.prisma \
 && rm -rf node_modules/@voltlink \
 # Assert the native module is installable and the client instantiates, not
 # that npm happened to hoist argon2 to one particular directory: a lockfile
 # change (every Dependabot PR) can move it to the root node_modules, and the
 # old `test -f apps/api/node_modules/argon2/package.json` then failed a build
 # that was perfectly fine. Work from apps/api so resolution matches runtime.
 && cd apps/api \
 && node -e "require.resolve('argon2'); new (require('@prisma/client').PrismaClient)()"

FROM os AS runtime
# The release version, passed from package.json by CI (item 8/R10 step 6);
# tag-release compares this label with the git tag.
ARG VOLTLINK_VERSION
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm \
           /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v* \
 && groupadd --system --gid 10001 voltlink \
 && useradd --system --uid 10001 --gid voltlink --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin voltlink
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 STATUS_PORT=3001 VL_APP_ROOT=/app/apps/api
WORKDIR /app/apps/api
# Everything below is root-owned and read-only for uid 10001.
COPY --from=prod-deps /app/node_modules /app/node_modules
COPY --from=prod-deps /app/apps/api/node_modules /app/apps/api/node_modules
COPY --from=build /app/apps/api/package.json ./package.json
COPY --from=build /app/apps/api/dist ./dist
COPY --from=build /app/apps/api/prisma ./prisma
COPY --from=build /app/apps/api/openapi.json ./openapi.json
COPY --from=build /app/apps/api/web-dist ./web-dist
COPY --chmod=0555 docker/entrypoint.sh /usr/local/bin/voltlink-entrypoint
COPY --chmod=0555 docker/healthcheck.sh /usr/local/bin/voltlink-healthcheck
# The secrets volume → environment derivation, shared by the entrypoint and the
# healthcheck: Docker runs the healthcheck as a sibling process, so it cannot
# inherit what the entrypoint exports.
COPY --chmod=0555 docker/env-from-secrets.sh /usr/local/bin/voltlink-env.sh
COPY --from=build /app/scripts/healthcheck-probe.mjs /app/healthcheck-probe.mjs
# Consistent product name in container labels (spec L108).
LABEL org.opencontainers.image.title="VoltLink" \
      org.opencontainers.image.description="Self-hosted connected-vehicle platform" \
      org.opencontainers.image.version="${VOLTLINK_VERSION}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="VoltLink" \
      com.voltlink.role="multi (web|worker|scheduler|status|migrate|selftest)"
USER 10001:10001
RUN ["node", "dist/cli/selftest.cjs"]
EXPOSE 3000 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["/usr/local/bin/voltlink-healthcheck"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/voltlink-entrypoint"]
