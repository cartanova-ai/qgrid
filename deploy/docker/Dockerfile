# syntax=docker/dockerfile:1.7
FROM node:26.12.1-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*

# Speech aligner for OpenAI speech and transcription timing: onnxruntime-node (linux-x64 binaries only; keep the version
# equal to packages/api's devDependency) and the MMS-FA int8 model (CC BY-NC 4.0, see NOTICE). These
# layers come before Claude Code and qgrid so a release does not make servers download them again.
ARG ONNXRUNTIME_VERSION=1.31.1
RUN --mount=type=cache,target=/root/.npm \
    npm install --global --ignore-scripts --no-audit --no-fund "onnxruntime-node@${ONNXRUNTIME_VERSION}" \
    && cd /usr/local/lib/node_modules/onnxruntime-node/bin/napi-v6 \
    && rm -rf darwin win32 linux/arm64
# URL sources default to mode 600 and the server runs as `node`, so the file gets 644. The directory
# is created first: ADD would otherwise create /opt/qgrid with the same 644 mode (no traversal).
RUN mkdir -p /opt/qgrid/models
ADD --chmod=644 --checksum=sha256:d93c3b2f62e9fc42a61964867944ecb8733069882ed9352b5ad2df9ce26e198a \
    https://github.com/cartanova-ai/qgrid/releases/download/aligner-model-v1/mms-300m-fa-int8.onnx \
    /opt/qgrid/models/mms-300m-fa-int8.onnx
COPY MODEL-NOTICE.md /opt/qgrid/models/NOTICE.md
ENV QGRID_ALIGNER_MODEL=/opt/qgrid/models/mms-300m-fa-int8.onnx
# Antigravity CLI for the antigravity provider (qgrid requires >= 1.5.8). The URL and SHA-512 come from
# the official installer's manifest (.../manifests/linux_amd64.json). The binary is root-owned, so the
# `node` user cannot self-update it. Each antigravity account keeps its agy login in its own HOME under
# QGRID_ANTIGRAVITY_HOME_DIR; mount a volume there.
ARG AGY_VERSION=1.5.22
ARG AGY_BUILD=5241614164164608
ARG AGY_SHA512=eeaee801572073a8fa8c1b9faaac62fd2d7e9b76e8b9bd27d5f14707cfa5c64ee8661e08e57ebba8a25efe0714c5fe9d029a29e0412c352eb6714c9699d1fb35
RUN <<'EOF'
set -eu
node --input-type=module - <<'NODE'
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";

const url = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${process.env.AGY_VERSION}-${process.env.AGY_BUILD}/linux-x64/cli_linux_x64.tar.gz`;
const res = await fetch(url);
if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} downloading ${url}`);
const hash = createHash("sha512");
await pipeline(
  res.body,
  async function* (src) {
    for await (const chunk of src) {
      hash.update(chunk);
      yield chunk;
    }
  },
  createWriteStream("/tmp/agy.tar.gz"),
);
const actual = hash.digest("hex");
if (actual !== process.env.AGY_SHA512) {
  throw new Error(`SHA-512 mismatch for ${url}: expected ${process.env.AGY_SHA512}, got ${actual}`);
}
NODE
tar -xzf /tmp/agy.tar.gz -C /tmp antigravity
install -m 755 /tmp/antigravity /usr/local/bin/agy
rm -f /tmp/agy.tar.gz /tmp/antigravity
install -d -m 700 -o node -g node /home/node/.qgrid /home/node/.qgrid/antigravity
EOF
ENV QGRID_ANTIGRAVITY_HOME_DIR=/home/node/.qgrid/antigravity

ARG CLAUDE_VERSION=2.1.354
RUN --mount=type=cache,target=/root/.npm \
    npm install --global --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_VERSION}"

ARG QGRID_VERSION
RUN --mount=type=bind,source=qgrid-cli.tgz,target=/tmp/qgrid-cli.tgz \
    --mount=type=cache,target=/root/.npm \
    test -n "$QGRID_VERSION" \
    && npm install --global --ignore-scripts --no-audit --no-fund /tmp/qgrid-cli.tgz \
    && test "$(node -p 'require("/usr/local/lib/node_modules/@cartanova/qgrid-cli/package.json").version')" = "$QGRID_VERSION"

COPY entrypoint.mjs /opt/qgrid/entrypoint.mjs
LABEL org.opencontainers.image.source="https://github.com/cartanova-ai/qgrid" \
    org.opencontainers.image.version="${QGRID_VERSION}"
USER node
WORKDIR /usr/local/lib/node_modules/@cartanova/qgrid-cli/bundle
EXPOSE 44900
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "node", "/opt/qgrid/entrypoint.mjs"]
