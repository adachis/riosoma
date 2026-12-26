# syntax=docker/dockerfile:1.7
# Riosoma: one image runs the web app and the API, and a second runs the connector service, which
# holds the database drivers the server doesn't carry.  `docker build .` builds the server image, and
# `docker build --target connectors .` the connector service's.

# The app's code comes out the same for every platform, so it's built once, on the builder's own
# processor.  Under emulation the web app took twenty minutes to bundle, and could hang.
FROM --platform=$BUILDPLATFORM mirror.gcr.io/library/node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6 AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1 TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
RUN npm install -g pnpm@11.22.0 --no-audit --no-fund
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm fetch
COPY . .
COPY themes/ ./themes/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --offline --frozen-lockfile
ARG RIOSOMA_LOCALES=en-US
RUN pnpm turbo run build --filter=@riosoma/server... --filter=@riosoma/web --filter=@riosoma/connector-service... \
 && mkdir -p /out \
 && find apps packages integrations -mindepth 2 -maxdepth 2 -type d -name dist -print0 > /out/dist.list \
 && tar --null --files-from=/out/dist.list -cf /out/dist.tar
# Stage the generated catalog, its licenses, and its referenced assets.
RUN node tools/font_license_gate.cjs && node tools/release/stage-themes.mjs themes /out/themes

# Each platform installs its own packages, since some ship native code, and takes the built code.
# On the builder's own platform the shared steps above are reused.
FROM mirror.gcr.io/library/node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6 AS packages
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1 TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
RUN npm install -g pnpm@11.22.0 --no-audit --no-fund
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm fetch
COPY . .
COPY themes/ ./themes/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --offline --frozen-lockfile
RUN --mount=type=bind,from=build,source=/out,target=/built tar -xf /built/dist.tar
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm --filter @riosoma/server deploy --prod --legacy /out/server \
 && test -f /out/server/dist/main.js
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm --filter @riosoma/connector-service deploy --prod --legacy /out/connectors \
 && test -f /out/connectors/dist/main.js
RUN mkdir -p /out/config /out/connector-token

# IBM's client loads these libraries at runtime.  Keep their Debian release aligned with distroless.
FROM mirror.gcr.io/library/debian:13-slim@sha256:a99cfc517144bc59b1978475ec53b46ecabec7e43635402ee5b77cc54cd1b20a AS driver-libraries
RUN apt-get update && apt-get install -y --no-install-recommends \
      libxml2 libpam0g libcrypt1 libaudit1 libeconf0 libcap-ng0 liblzma5 zlib1g \
 && mkdir -p /out/lib \
 && for library in libxml2.so.2 libpam.so.0 libcrypt.so.1 libaudit.so.1 libeconf.so.0 libcap-ng.so.0 liblzma.so.5 libz.so.1; do \
      location=$(find /usr/lib -name "$library" -print -quit); test -n "$location"; cp -L "$location" /out/lib/; \
    done

# The connector service: the drivers for MySQL, SQL Server, Oracle, Firebird, Snowflake, BigQuery,
# Databricks, ClickHouse, and MongoDB, behind a small API only the server calls.  It keeps no shell,
# package manager, or system tools either, and publishes no port of its own.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe AS connectors
ARG RIOSOMA_VERSION=0.96.2
# The token comes from the file the server writes into storage both mount, unless it's set outright.
ENV NODE_ENV=production \
    RIOSOMA_VERSION=${RIOSOMA_VERSION} \
    RIOSOMA_CONNECTOR_SERVICE_HOST=0.0.0.0 \
    RIOSOMA_CONNECTOR_SERVICE_PORT=8091 \
    RIOSOMA_CONNECTOR_SERVICE_TOKEN_FILE=/connector-token/token
WORKDIR /app/connectors
COPY --from=packages --chown=nonroot:nonroot /out/connectors /app/connectors
COPY --from=packages --chown=nonroot:nonroot /out/connector-token /connector-token
USER nonroot
EXPOSE 8091
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:8091/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["dist/main.js"]

# The runtime keeps no shell, package manager, or system tools.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe AS runtime
# The release this image was built from, reported by /healthz.
ARG RIOSOMA_VERSION=0.96.2
# The connector service image built with this one, by digest, which the one-click updater reads to
# update the connector service along with Riosoma.  Empty in a local build.
ARG RIOSOMA_CONNECTORS_DIGEST=
LABEL io.riosoma.connectors.digest=${RIOSOMA_CONNECTORS_DIGEST}
ENV NODE_ENV=production \
    RIOSOMA_VERSION=${RIOSOMA_VERSION} \
    RIOSOMA_WEB_DIR=/app/web \
    RIOSOMA_THEMES_DIR=/app/themes \
    RIOSOMA_CONFIG_DIR=/config \
    RIOSOMA_PORT=8080
WORKDIR /app/server
COPY --from=driver-libraries /out/lib/ /usr/lib/
COPY --from=packages --chown=nonroot:nonroot /out/server /app/server
COPY --from=build --chown=nonroot:nonroot /src/apps/web/dist /app/web
COPY --from=build --chown=nonroot:nonroot /out/themes /app/themes
# The updater sidecar for Compose runs from this image with its own command.
COPY --from=build --chown=nonroot:nonroot /src/deploy/updater /app/updater
COPY --from=packages --chown=nonroot:nonroot /out/config /config
# Where Compose mounts the storage the server writes the connector service's token into
COPY --from=packages --chown=nonroot:nonroot /out/connector-token /connector-token
USER nonroot
VOLUME ["/config"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["dist/main.js"]
