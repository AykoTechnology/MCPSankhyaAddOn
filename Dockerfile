# syntax=docker/dockerfile:1.7
# One build, two images (ADR-0009). The data plane (/mcp) and the management UI are different
# processes with different secrets, networks and database roles, so they ship as different images:
#   docker build --target mcp   -t mcp-sankhya-mcp   .     (also what a plain `docker build .` makes)
#   docker build --target admin -t mcp-sankhya-admin .     (UI + the migration/admin CLI)
# Base images are pinned by digest; Renovate keeps the digests current.

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build \
 && npm prune --omit=dev --ignore-scripts \
 && npm cache clean --force \
 && find dist -name '*.map' -delete

# One tree per image, so each ships only the code its process runs. The data plane has no UI and no
# CLI and no directory sync (that lives in the UI); the UI has no MCP transport, no Sankhya login and
# no data-plane configuration. A test keeps these lists in step with the import graph
# (test/security/process-separation.test.ts).
RUN mkdir -p /out/mcp /out/admin \
 && cp -r package.json node_modules dist /out/mcp/ \
 && cp -r package.json node_modules dist /out/admin/ \
 && rm -rf /out/mcp/dist/admin/ui /out/mcp/dist/cli /out/mcp/dist/entra \
 && rm -rf /out/admin/dist/config \
 && rm -f /out/admin/dist/http.js /out/admin/dist/stdio.js /out/admin/dist/app.js \
          /out/admin/dist/server.js /out/admin/dist/sankhya/login.js

# Runtime base: distroless debian13 (debian12 failed the HIGH/CRITICAL scan: libc6, libssl3; no shell, no package manager), numeric non-root user so the platform
# can verify runAsNonRoot. Application files stay root-owned: the process cannot rewrite its code.
FROM gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533 AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY docker/healthcheck.cjs /app/healthcheck.cjs
USER 65532:65532
STOPSIGNAL SIGTERM

# ---- Management UI + admin CLI (migrations, users, tokens). No Sankhya credentials, no /mcp. ----
FROM runtime AS admin
ARG VERSION=0.0.0
ARG REVISION=unknown
ARG CREATED=unknown
LABEL org.opencontainers.image.title="mcp-sankhya-admin" \
      org.opencontainers.image.description="Management UI and admin CLI of the MCP Sankhya server" \
      org.opencontainers.image.source="https://github.com/AykoTechnology/MCPSankhyaAddOn" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}"
COPY --from=build /out/admin/ ./
ENV ADMIN_HOST=0.0.0.0 ADMIN_PORT=8081
EXPOSE 8081
HEALTHCHECK --interval=30s --timeout=4s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "/app/healthcheck.cjs", "ADMIN_PORT", "8081", "ADMIN_PUBLIC_URL"]
CMD ["dist/admin/ui/main.js"]

# ---- Data plane: /mcp, /healthz, /readyz. The only image that holds Sankhya credentials. ----
FROM runtime AS mcp
ARG VERSION=0.0.0
ARG REVISION=unknown
ARG CREATED=unknown
LABEL org.opencontainers.image.title="mcp-sankhya" \
      org.opencontainers.image.description="Read-only MCP server over the Ayko Connect Get services" \
      org.opencontainers.image.source="https://github.com/AykoTechnology/MCPSankhyaAddOn" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}"
COPY --from=build /out/mcp/ ./
ENV MCP_HOST=0.0.0.0 MCP_PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=4s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "/app/healthcheck.cjs", "MCP_PORT", "8080"]
CMD ["dist/http.js"]
