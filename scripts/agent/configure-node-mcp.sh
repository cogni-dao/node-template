#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
#
# Module: scripts/agent/configure-node-mcp.sh
# Purpose: Opt-in generator for gitignored, chmod-600 `.mcp.json` pointing Streamable HTTP
#   clients (e.g. Cursor or explicit `--target test|local` overrides) at this node's
#   `/api/v1/mcp` endpoint plus the shared `node-template` foundation MCP on forked nodes
#   when `COGNI_NODE_TEMPLATE_API_KEY` is set. For default multi-harness Conductor setup
#   (Antigravity, Codex, Claude Code), use `scripts/agent/install-node-mcp.sh` instead.
# Side-effects: Writes `.mcp.json` (mode 0600) in the repository root using strictly
#   target-scoped literal keys (no cross-environment fallback to prod `COGNI_NODE_API_KEY`);
#   never prints secrets or puts API keys on command argv. Exits 0 with a notice when
#   `.env.cogni` or the target key is absent.
# Links: https://node-template.cognidao.org/knowledge/use-node-mcp-bootstrap,
#   https://node-template.cognidao.org/knowledge/credential-handling-invariants

set -euo pipefail

TARGET="${COGNI_MCP_TARGET:-prod}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      if [[ $# -lt 2 ]]; then
        printf 'warn: configure-node-mcp: --target requires a value (prod|test|local)\n' >&2
        exit 1
      fi
      TARGET="$2"
      shift 2
      ;;
    --target=*)
      TARGET="${1#--target=}"
      shift
      ;;
    -h|--help)
      printf 'Usage: %s [--target prod|test|local]\n' "$0"
      printf 'Env: COGNI_MCP_TARGET, COGNI_MCP_URL (https:// or loopback http://), PORT (default 3200)\n'
      exit 0
      ;;
    *)
      printf 'warn: configure-node-mcp: unknown argument %s\n' "$1" >&2
      exit 1
      ;;
  esac
done

case "$TARGET" in
  prod|test|local) ;;
  *)
    printf 'warn: configure-node-mcp: invalid --target %s (expected prod|test|local)\n' "$TARGET" >&2
    exit 1
    ;;
esac

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO_ROOT"

ENV_FILE=".env.cogni"
if [[ ! -f "$ENV_FILE" ]]; then
  printf 'notice: configure-node-mcp: %s not found; skipped .mcp.json\n' "$ENV_FILE"
  exit 0
fi

# Derive node slug from .cogni/repo-spec.yaml intent.name (matches scripts/agent/session-cognition.sh).
NODE_SLUG=""
if [[ -f .cogni/repo-spec.yaml ]]; then
  NODE_SLUG="$(awk '
    /^intent:/ { in_intent = 1; next }
    in_intent && /^[^[:space:]]/ { in_intent = 0 }
    in_intent && /^[[:space:]]+name:/ {
      sub(/^[[:space:]]+name:[[:space:]]*/, ""); gsub(/["'"'"']/, ""); print; exit
    }
  ' .cogni/repo-spec.yaml 2>/dev/null)"
fi

if [[ -n "${COGNI_MCP_URL:-}" ]]; then
  MCP_URL="$COGNI_MCP_URL"
else
  case "$TARGET" in
    local)
      MCP_URL="http://localhost:${PORT:-3200}/api/v1/mcp"
      ;;
    test)
      case "$NODE_SLUG" in
        operator|cogni-template|"") MCP_URL="https://test.cognidao.org/api/v1/mcp" ;;
        *) MCP_URL="https://${NODE_SLUG}-test.cognidao.org/api/v1/mcp" ;;
      esac
      ;;
    prod)
      case "$NODE_SLUG" in
        operator|cogni-template|"") MCP_URL="https://cognidao.org/api/v1/mcp" ;;
        *) MCP_URL="https://${NODE_SLUG}.cognidao.org/api/v1/mcp" ;;
      esac
      ;;
  esac
fi

if ! command -v node >/dev/null 2>&1; then
  printf 'warn: configure-node-mcp: node not found; skipped .mcp.json\n' >&2
  exit 0
fi

TARGET="$TARGET" NODE_SLUG="$NODE_SLUG" MCP_URL="$MCP_URL" ENV_FILE="$ENV_FILE" node <<'EOF'
const fs = require("node:fs");
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function readEnv(filePath) {
  const map = new Map();
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (val) map.set(key, val);
  }
  return map;
}

function isSafeMcpUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return false;
    if (u.protocol === "https:") return true;
    return (
      u.protocol === "http:" &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

const env = readEnv(process.env.ENV_FILE);
const target = process.env.TARGET;
const slug = process.env.NODE_SLUG || "";
const mcpUrl = process.env.MCP_URL;

if (target === "local") {
  const rawPort = process.env.PORT || "3200";
  const portNum = Number(rawPort);
  if (!/^\d{1,5}$/.test(rawPort) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    console.error("warn: configure-node-mcp: invalid PORT; refusing to write .mcp.json");
    process.exit(1);
  }
} else if (!process.env.COGNI_MCP_URL && slug && !DNS_LABEL_RE.test(slug)) {
  console.error("warn: configure-node-mcp: invalid node slug; refusing to write .mcp.json");
  process.exit(1);
}

if (!isSafeMcpUrl(mcpUrl)) {
  console.error("warn: configure-node-mcp: refusing invalid or unsafe MCP URL");
  process.exit(1);
}

// Strict target-scoped keys only: never leak prod COGNI_NODE_API_KEY to test or local.
const keyName =
  target === "test"
    ? "COGNI_CANDIDATE_NODE_API_KEY"
    : target === "local"
      ? "COGNI_NODE_API_KEY_LOCAL"
      : "COGNI_NODE_API_KEY";

const nodeKey = env.get(keyName);
if (!nodeKey) {
  console.log(`notice: configure-node-mcp: ${keyName} not set in ${process.env.ENV_FILE}; skipped .mcp.json`);
  process.exit(0);
}

const mcpServers = {
  "cogni-node": {
    type: "http",
    url: mcpUrl,
    headers: {
      Authorization: `Bearer ${nodeKey}`,
    },
  },
};

const templateKey = env.get("COGNI_NODE_TEMPLATE_API_KEY");
if (slug && slug !== "node-template" && templateKey) {
  mcpServers["node-template"] = {
    type: "http",
    url: "https://node-template.cognidao.org/api/v1/mcp",
    headers: {
      Authorization: `Bearer ${templateKey}`,
    },
  };
}

const path = require("node:path");

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

writeJsonAtomic(".mcp.json", { mcpServers });

console.log(
  `configured .mcp.json (target=${target}, url=${mcpUrl}, servers=${Object.keys(mcpServers).join(",")}, mode=0600)`
);
EOF
