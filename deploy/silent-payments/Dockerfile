# The two Silent Payments services; pick one with `--target`:
#   docker build -f deploy/silent-payments/Dockerfile --target tweak-server -t sp-tweak-server .
#   docker build -f deploy/silent-payments/Dockerfile --target scan-node -t sp-scan-node .
# The build context is the repository root.

# Same Bun as `packageManager` in the root package.json, which wrote bun.lock.
FROM oven/bun:1.3.14-alpine AS deps
WORKDIR /app
# bun.lock covers every workspace, so a frozen install needs all of their manifests, even though
# only the two services are installed. Add new workspaces here.
COPY package.json bun.lock tsconfig.json ./
COPY apps/extension/package.json ./apps/extension/
COPY apps/scan-node/package.json ./apps/scan-node/
COPY apps/tweak-server/package.json ./apps/tweak-server/
COPY apps/web/package.json ./apps/web/
COPY packages/appkit-injected-adapter/package.json ./packages/appkit-injected-adapter/
COPY packages/smplx-compiler/package.json ./packages/smplx-compiler/
COPY packages/sp-core/package.json ./packages/sp-core/
COPY packages/tx-manifest/package.json ./packages/tx-manifest/
# Not the root package: it depends on the wasm builds from the submodules.
RUN bun install --frozen-lockfile --production \
	--filter @humid/scan-node --filter @humid/tweak-server

FROM oven/bun:1.3.14-alpine AS runtime
WORKDIR /app
# The services multiply curve points in libsecp256k1 through Bun's FFI, tens of times faster than
# their JavaScript fallback; the log's "Curve arithmetic" line names the one in use.
RUN apk add --no-cache libsecp256k1
ENV NODE_ENV=production HOST=0.0.0.0
COPY --from=deps /app ./
COPY packages/sp-core ./packages/sp-core
# The image's unprivileged user owns the volume, so a service never runs as root.
RUN install -d -o bun -g bun /data
USER bun
VOLUME /data

FROM runtime AS tweak-server
ENV PORT=3352 DB_PATH=/data/tweak-server.db
COPY apps/tweak-server ./apps/tweak-server
EXPOSE 3352
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
	CMD wget -q -O /dev/null http://127.0.0.1:3352/v1/info || exit 1
CMD ["bun", "apps/tweak-server/src/index.ts"]

FROM runtime AS scan-node
ENV PORT=3353 DB_PATH=/data/scan-node.db
COPY apps/scan-node ./apps/scan-node
EXPOSE 3353
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
	CMD wget -q -O /dev/null http://127.0.0.1:3353/v1/info || exit 1
# `bun <file>`, not `bun run <file>`: in this pruned workspace `bun run` does not treat the file as
# the entry point (import.meta.main is false), so main() never runs and the container exits 0.
CMD ["bun", "apps/scan-node/src/index.ts"]
