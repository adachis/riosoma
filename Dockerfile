# syntax=docker/dockerfile:1.7
# Riosoma: one image runs the web app and the API, and a second runs the connector service, which
# holds the database drivers the server doesn't carry.  `docker build .` builds the server image, and
# `docker build --target connectors .` the connector service's.

FROM mirror.gcr.io/library/node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6 AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1 TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
RUN npm install -g pnpm@11.22.0 --no-audit --no-fund
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm fetch
COPY . .
COPY themes/ ./themes/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --offline --frozen-lockfile
ARG RIOSOMA_LOCALES=en-US
RUN pnpm turbo run build --filter=@riosoma/server... --filter=@riosoma/web --filter=@riosoma/connector-service...
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm --filter @riosoma/server deploy --prod --legacy /out/server
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm --filter @riosoma/connector-service deploy --prod --legacy /out/connectors
# Stage the generated catalog, its licenses, and its referenced assets.
RUN node tools/font_license_gate.cjs && node tools/release/stage-themes.mjs themes /out/themes \
 && mkdir -p /out/config /out/connector-token

# IBM's client loads these libraries at runtime.  Keep their Debian release aligned with distroless.
FROM mirror.gcr.io/library/debian:13-slim@sha256:a99cfc517144bc59b1978475ec53b46ecabec7e43635402ee5b77cc54cd1b20a AS driver-libraries
# Distroless lags Debian security for zlib and OpenSSL.  Each package in the overlay list is copied
# over the runtime with its dpkg record, so scanners see the patched version.  Drop a package from
# the list once the pinned distroless digest ships at least the version beside it.
RUN apt-get update && apt-get install -y --no-install-recommends \
      -o 'Dpkg::Options::=--path-include=/usr/share/doc/zlib1g/*' \
      -o 'Dpkg::Options::=--path-include=/usr/share/doc/libssl3t64/*' \
      -o 'Dpkg::Options::=--path-include=/usr/share/lintian/overrides/libssl3t64' \
      libxml2 libpam0g libcrypt1 libaudit1 libeconf0 libcap-ng0 liblzma5 zlib1g libssl3t64 \
 && arch=$(dpkg --print-architecture) \
 && mkdir -p /out/overlay/var/lib/dpkg/status.d \
 && for overlay in 'zlib1g 1:1.3.dfsg+really1.3.1-1+deb13u1' 'libssl3t64 3.5.10-1~deb13u1'; do \
      set -- $overlay \
      && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$1")" ge "$2" \
      && md5sum -c "/var/lib/dpkg/info/$1:$arch.md5sums" \
      && dpkg-query -L "$1" | while IFS= read -r file; do \
           if [ -f "$file" ] || [ -L "$file" ]; then cp -a --parents "$file" /out/overlay/; fi; \
         done \
      && dpkg-query -s "$1" > "/out/overlay/var/lib/dpkg/status.d/$1" \
      && cp "/var/lib/dpkg/info/$1:$arch.md5sums" "/out/overlay/var/lib/dpkg/status.d/$1.md5sums" \
      || exit 1; \
    done \
 && mkdir -p /out/lib \
 && for library in libxml2.so.2 libpam.so.0 libcrypt.so.1 libaudit.so.1 libeconf.so.0 libcap-ng.so.0 liblzma.so.5 libz.so.1; do \
      location=$(find /usr/lib -name "$library" -print -quit); test -n "$location"; cp -L "$location" /out/lib/; \
    done

# The connector service: the drivers for MySQL, SQL Server, Oracle, Firebird, Snowflake, BigQuery,
# Databricks, ClickHouse, and MongoDB, behind a small API only the server calls.  It keeps no shell,
# package manager, or system tools either, and publishes no port of its own.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:675c532423b908f9e56f9d60a4e62309b63cd2a3175acb90a46b96f7ee68e121 AS connectors
ARG RIOSOMA_VERSION=0.96.0-rc.2
# The token comes from the file the server writes into storage both mount, unless it's set outright.
ENV NODE_ENV=production \
    RIOSOMA_VERSION=${RIOSOMA_VERSION} \
    RIOSOMA_CONNECTOR_SERVICE_HOST=0.0.0.0 \
    RIOSOMA_CONNECTOR_SERVICE_PORT=8091 \
    RIOSOMA_CONNECTOR_SERVICE_TOKEN_FILE=/connector-token/token
WORKDIR /app/connectors
COPY --from=driver-libraries /out/overlay/ /
COPY --from=build --chown=nonroot:nonroot /out/connectors /app/connectors
COPY --from=build --chown=nonroot:nonroot /out/connector-token /connector-token
USER nonroot
EXPOSE 8091
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:8091/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["dist/main.js"]

# The runtime keeps no shell, package manager, or system tools.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:675c532423b908f9e56f9d60a4e62309b63cd2a3175acb90a46b96f7ee68e121 AS runtime
# The release this image was built from, reported by /healthz.
ARG RIOSOMA_VERSION=0.96.0-rc.2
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
COPY --from=driver-libraries /out/overlay/ /
COPY --from=build --chown=nonroot:nonroot /out/server /app/server
COPY --from=build --chown=nonroot:nonroot /src/apps/web/dist /app/web
COPY --from=build --chown=nonroot:nonroot /out/themes /app/themes
# The updater sidecar for Compose runs from this image with its own command.
COPY --from=build --chown=nonroot:nonroot /src/deploy/updater /app/updater
COPY --from=build --chown=nonroot:nonroot /out/config /config
# Where Compose mounts the storage the server writes the connector service's token into
COPY --from=build --chown=nonroot:nonroot /out/connector-token /connector-token
USER nonroot
VOLUME ["/config"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["dist/main.js"]
