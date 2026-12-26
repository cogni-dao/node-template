// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/sandbox/antigravity-auth`
 * Purpose: Drive unmodified `agy login --no-browser` inside an ephemeral sandbox folder over `execd`.
 * Scope: Detached FIFO-backed login start, code/plan exchange with strict URL & path validation,
 *   safe regular-file credential bundle collection, and explicit cleanup.
 * Invariants:
 *   - ZERO_HARDCODED_OAUTH_SECRET: invokes the official unmodified `agy login --no-browser`.
 *   - LOGIN_ID_IS_UUID: rejects non-UUID ids before constructing `/workspace/auth-<loginId>`.
 *   - USER_INPUT_VIA_BASE64_ENV: code/plan input passes through `AGY_INPUT_B64`, never shell text, never logged.
 *   - NO_SYMLINK_COLLECT: collector uses `os.walk(followlinks=False)` + `os.lstat()` + `stat.S_ISREG`.
 *   - SAFE_PGID_KILL: only kills numeric PGID > 1 read from `$DIR/pgid`.
 * Side-effects: IO (execd commands on the node sandbox)
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import { type ExecdSandboxClient, SandboxRequestError } from "./execd-client";
import { scrubSecrets } from "./sandbox-shell";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const AGY_AUTH_BUNDLE_FORMAT = "agy-home-v1" as const;
export const AGY_MAX_AUTH_FILE_BYTES = 128 * 1024;
export const AGY_MAX_AUTH_TOTAL_BYTES = 512 * 1024;
export const AGY_MAX_INPUT_BYTES = 4096;

export interface AntigravityAuthBundle {
	readonly format: typeof AGY_AUTH_BUNDLE_FORMAT;
	readonly files: Readonly<Record<string, string>>;
}

export interface AntigravityPlanOption {
	readonly index: string;
	readonly label: string;
}

export type AntigravityLoginExchangeResult =
	| { readonly status: "connected"; readonly bundle: AntigravityAuthBundle }
	| {
			readonly status: "select_plan";
			readonly plans: readonly AntigravityPlanOption[];
	  }
	| { readonly status: "error"; readonly message: string };

type MinimalExecdClient = Pick<ExecdSandboxClient, "runCommand">;

const START_LOGIN_SCRIPT = `set -e
DIR="/workspace/auth-$AGY_LOGIN_ID"
H="$DIR/home"
FIFO="$DIR/in.fifo"
OUT="$DIR/out.log"
RC="$DIR/exit.code"
PGID_FILE="$DIR/pgid"
OFFSET="$DIR/out.offset"
rm -rf "$DIR"
mkdir -p "$H/.config" "$H/.local/share" "$H/.cache"
chmod 0700 "$DIR" "$H"
mkfifo -m 0600 "$FIFO"
: > "$OUT"
echo 0 > "$OFFSET"
setsid bash -c '
  echo $$ > "$2"
  exec 3<>"$1"
  HOME="$0" XDG_CONFIG_HOME="$0/.config" XDG_DATA_HOME="$0/.local/share" XDG_CACHE_HOME="$0/.cache" \\
    DBUS_SESSION_BUS_ADDRESS="" AGY_CLI_DISABLE_AUTO_UPDATE=1 \\
    timeout -s KILL "$AGY_TIMEOUT_SECS" agy login --no-browser <&3 >"$3" 2>&1
  rc=$?
  echo "$rc" > "$4"
  exec 3>&-
' "$H" "$FIFO" "$PGID_FILE" "$OUT" "$RC" </dev/null >/dev/null 2>&1 &

for _ in $(seq 1 60); do
  URL=$(grep -oE 'https://accounts\\.google\\.com/o/oauth2/auth\\?[^[:space:]]+' "$OUT" | head -n 1 || true)
  if [ -n "$URL" ]; then
    echo "AGY_URL:$URL"
    exit 0
  fi
  if [ -f "$RC" ]; then
    echo "AGY_EXITED:$(cat "$RC")"
    cat "$OUT" | tail -c 1000
    exit 1
  fi
  sleep 0.25
done
echo "AGY_TIMEOUT"
exit 1`;

const EXCHANGE_LOGIN_SCRIPT = `set -e
DIR="/workspace/auth-$AGY_LOGIN_ID"
H="$DIR/home"
FIFO="$DIR/in.fifo"
OUT="$DIR/out.log"
RC="$DIR/exit.code"
PGID_FILE="$DIR/pgid"
OFFSET_FILE="$DIR/out.offset"
if [ ! -d "$DIR" ] || [ ! -p "$FIFO" ]; then
  echo "AGY_STATE:missing"
  exit 0
fi
if [ -f "$RC" ]; then
  echo "AGY_STATE:already_exited:$(cat "$RC")"
  exit 0
fi
if [ -f "$PGID_FILE" ]; then
  PGID="$(cat "$PGID_FILE" 2>/dev/null || true)"
  case "$PGID" in
    ''|*[!0-9]*) echo "AGY_STATE:missing"; exit 0 ;;
  esac
  if [ "$PGID" -le 1 ] || ! kill -0 -- "-$PGID" 2>/dev/null; then
    echo "AGY_STATE:missing"
    exit 0
  fi
fi

CUR_LEN="$(wc -c < "$OUT" | tr -d ' ')"
echo "$CUR_LEN" > "$OFFSET_FILE"

timeout -s KILL 5 python3 -c '
import base64, os
data = base64.b64decode(os.environ["AGY_INPUT_B64"]).replace(b"\\r", b"").replace(b"\\n", b"") + b"\\n"
fd = os.open(os.environ["AGY_FIFO"], os.O_WRONLY)
try:
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]
finally:
    os.close(fd)
' 2>/dev/null || { echo "AGY_STATE:write_failed"; exit 0; }

for _ in $(seq 1 120); do
  if [ -f "$RC" ]; then
    CODE="$(cat "$RC" | tr -d '[:space:]')"
    echo "AGY_STATE:exited:$CODE"
    if [ "$CODE" = "0" ]; then
      HOME="$H" XDG_CONFIG_HOME="$H/.config" XDG_DATA_HOME="$H/.local/share" XDG_CACHE_HOME="$H/.cache" \\
        DBUS_SESSION_BUS_ADDRESS="" AGY_CLI_DISABLE_AUTO_UPDATE=1 \\
        timeout -s KILL 10 agy login --status >/dev/null 2>&1 || { echo "AGY_STATUS_FAIL"; exit 0; }
      python3 -c '
import base64, json, os, stat
home = os.environ["AGY_HOME"]
max_file = int(os.environ["AGY_MAX_FILE"])
max_total = int(os.environ["AGY_MAX_TOTAL"])
skip_dirs = {"cache", "logs", "tmp"}
files = {}
total = 0
for root, dirs, names in os.walk(home, followlinks=False):
    dirs[:] = [d for d in dirs if d.lower() not in skip_dirs and not os.path.islink(os.path.join(root, d))]
    for name in names:
        if name.endswith(".log"):
            continue
        full = os.path.join(root, name)
        st = os.lstat(full)
        if not stat.S_ISREG(st.st_mode):
            continue
        if st.st_size > max_file:
            continue
        rel = os.path.relpath(full, home).replace(os.sep, "/")
        if not rel or rel.startswith("/") or ".." in rel.split("/"):
            continue
        if total + st.st_size > max_total:
            raise SystemExit("bundle_too_large")
        with open(full, "rb") as fh:
            raw = fh.read()
        files[rel] = base64.b64encode(raw).decode("ascii")
        total += len(raw)
if not files:
    raise SystemExit("no_auth_files")
print("AGY_BUNDLE:" + json.dumps({"format": "agy-home-v1", "files": files}))
'
    else
      echo "AGY_ERR:$(tail -c 600 "$OUT" | tr '\\n' ' ')"
    fi
    exit 0
  fi

  NEW_OUT="$(tail -c +"$((CUR_LEN + 1))" "$OUT" 2>/dev/null || true)"
  if printf '%s' "$NEW_OUT" | grep -q "Select a plan"; then
    NEW_LEN="$(wc -c < "$OUT" | tr -d ' ')"
    echo "$NEW_LEN" > "$OFFSET_FILE"
    echo "AGY_STATE:select_plan"
    printf '%s\\n' "$NEW_OUT"
    exit 0
  fi
  sleep 0.25
done
echo "AGY_STATE:timeout"
exit 0`;

const CLEANUP_LOGIN_SCRIPT = `DIR="/workspace/auth-$AGY_LOGIN_ID"
if [ -f "$DIR/pgid" ]; then
  PGID="$(cat "$DIR/pgid" 2>/dev/null || true)"
  case "$PGID" in
    ''|*[!0-9]*) ;;
    *)
      if [ "$PGID" -gt 1 ]; then
        kill -KILL -- "-$PGID" 2>/dev/null || true
      fi
      ;;
  esac
fi
rm -rf "$DIR"`;

function assertUuid(loginId: string): void {
	if (!UUID_RE.test(loginId)) {
		throw new SandboxRequestError("login id is not a UUID", null);
	}
}

/** Validates Google's OAuth authorize URL host and path strictly. */
export function isValidAntigravityAuthorizeUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		return (
			parsed.protocol === "https:" &&
			parsed.hostname === "accounts.google.com" &&
			parsed.pathname === "/o/oauth2/auth"
		);
	} catch {
		return false;
	}
}

/** Strictly validates an opaque `agy-home-v1` bundle before encryption or hydration. */
export function validateAntigravityAuthBundle(
	value: unknown,
): AntigravityAuthBundle | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const obj = value as Record<string, unknown>;
	if (obj.format !== AGY_AUTH_BUNDLE_FORMAT) return null;
	const files = obj.files;
	if (files === null || typeof files !== "object" || Array.isArray(files)) {
		return null;
	}
	const out: Record<string, string> = {};
	let totalBytes = 0;
	for (const [relPath, b64] of Object.entries(
		files as Record<string, unknown>,
	)) {
		if (
			typeof relPath !== "string" ||
			relPath.length === 0 ||
			relPath.startsWith("/") ||
			relPath.includes("\0") ||
			relPath.includes("\\") ||
			relPath
				.split("/")
				.some((seg) => seg === "" || seg === "." || seg === "..")
		) {
			return null;
		}
		if (typeof b64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
			return null;
		}
		const decodedBytes = Buffer.from(b64, "base64").byteLength;
		if (decodedBytes > AGY_MAX_AUTH_FILE_BYTES) return null;
		totalBytes += decodedBytes;
		if (totalBytes > AGY_MAX_AUTH_TOTAL_BYTES) return null;
		out[relPath] = b64;
	}
	if (Object.keys(out).length === 0) return null;
	return { format: AGY_AUTH_BUNDLE_FORMAT, files: out };
}

function parsePlanOptions(rawText: string): AntigravityPlanOption[] {
	const plans: AntigravityPlanOption[] = [];
	for (const line of rawText.split(/\r?\n/)) {
		const match = /^\s*(\d+)[).:-]\s+(.+?)\s*$/.exec(line);
		if (match?.[1] && match[2]) {
			plans.push({ index: match[1], label: scrubSecrets(match[2]) });
		}
	}
	return plans;
}

/** Starts unmodified `agy login --no-browser` detached in `/workspace/auth-<loginId>`. */
export async function startAntigravityLogin(
	client: MinimalExecdClient,
	params: { readonly loginId: string; readonly timeoutSecs?: number },
): Promise<{ readonly authorizeUrl: string }> {
	assertUuid(params.loginId);
	const timeoutSecs = Math.min(Math.max(params.timeoutSecs ?? 600, 60), 900);
	try {
		const result = await client.runCommand({
			command: START_LOGIN_SCRIPT,
			timeoutMs: 25_000,
			envs: {
				AGY_LOGIN_ID: params.loginId,
				AGY_TIMEOUT_SECS: String(timeoutSecs),
			},
		});
		const match = /^AGY_URL:(https:\/\/\S+)\s*$/m.exec(result.output);
		if (result.exitCode === 0 && match?.[1]) {
			const authorizeUrl = match[1].trim();
			if (!isValidAntigravityAuthorizeUrl(authorizeUrl)) {
				await cancelAntigravityLogin(client, params.loginId).catch(() => {});
				throw new SandboxRequestError(
					"Antigravity returned an unexpected authorization URL host",
					null,
				);
			}
			return { authorizeUrl };
		}
		await cancelAntigravityLogin(client, params.loginId).catch(() => {});
		throw new SandboxRequestError(
			"Failed to start Antigravity login session",
			null,
		);
	} catch (err) {
		await cancelAntigravityLogin(client, params.loginId).catch(() => {});
		throw err;
	}
}

/** Submits the user's authorization code, callback URL, or plan index to the running `agy login` process. */
export async function completeAntigravityLogin(
	client: MinimalExecdClient,
	params: { readonly loginId: string; readonly input: string },
): Promise<AntigravityLoginExchangeResult> {
	assertUuid(params.loginId);
	const sanitized = params.input.replace(/[\r\n]+/g, "").trim();
	if (
		sanitized.length === 0 ||
		Buffer.byteLength(sanitized, "utf8") > AGY_MAX_INPUT_BYTES
	) {
		return {
			status: "error",
			message: "Authorization input is invalid or too long.",
		};
	}

	const inputB64 = Buffer.from(sanitized, "utf8").toString("base64");
	let result: { exitCode: number; output: string };
	try {
		result = await client.runCommand({
			command: EXCHANGE_LOGIN_SCRIPT,
			timeoutMs: 45_000,
			envs: {
				AGY_LOGIN_ID: params.loginId,
				AGY_INPUT_B64: inputB64,
				AGY_FIFO: `/workspace/auth-${params.loginId}/in.fifo`,
				AGY_HOME: `/workspace/auth-${params.loginId}/home`,
				AGY_MAX_FILE: String(AGY_MAX_AUTH_FILE_BYTES),
				AGY_MAX_TOTAL: String(AGY_MAX_AUTH_TOTAL_BYTES),
			},
		});
	} catch (err) {
		await cancelAntigravityLogin(client, params.loginId).catch(() => {});
		throw err;
	}

	const stateMatch = /^AGY_STATE:(\S+)$/m.exec(result.output);
	const state = stateMatch?.[1] ?? "unknown";

	if (state === "select_plan") {
		const markerIdx = result.output.indexOf("AGY_STATE:select_plan");
		const rest =
			markerIdx >= 0
				? result.output.slice(markerIdx + "AGY_STATE:select_plan".length)
				: "";
		const plans = parsePlanOptions(rest);
		if (plans.length > 0) {
			return { status: "select_plan", plans };
		}
		await cancelAntigravityLogin(client, params.loginId).catch(() => {});
		return {
			status: "error",
			message:
				"Antigravity requested plan selection, but no options were parsed.",
		};
	}

	if (state === "exited:0") {
		const bundleMatch = /^AGY_BUNDLE:(\{.*\})\s*$/m.exec(result.output);
		await cancelAntigravityLogin(client, params.loginId).catch(() => {});
		if (!bundleMatch?.[1]) {
			return {
				status: "error",
				message: "Sign-in succeeded, but credential capture failed.",
			};
		}
		try {
			const bundle = validateAntigravityAuthBundle(JSON.parse(bundleMatch[1]));
			if (!bundle) {
				return {
					status: "error",
					message: "Captured Antigravity credentials failed validation.",
				};
			}
			return { status: "connected", bundle };
		} catch {
			return {
				status: "error",
				message: "Captured Antigravity credentials could not be parsed.",
			};
		}
	}

	await cancelAntigravityLogin(client, params.loginId).catch(() => {});
	if (state === "missing" || state.startsWith("already_exited:")) {
		return {
			status: "error",
			message: "Sign-in session expired. Please start again.",
		};
	}
	if (state === "timeout") {
		return {
			status: "error",
			message: "Timed out waiting for Antigravity sign-in confirmation.",
		};
	}
	const errLine = /^AGY_ERR:(.*)$/m.exec(result.output)?.[1];
	return {
		status: "error",
		message: errLine
			? `Sign-in failed: ${scrubSecrets(errLine).slice(0, 200)}`
			: "Antigravity sign-in failed. Please try again.",
	};
}

/** Kills any detached login process group and deletes `/workspace/auth-<loginId>`. */
export async function cancelAntigravityLogin(
	client: MinimalExecdClient,
	loginId: string,
): Promise<void> {
	assertUuid(loginId);
	await client.runCommand({
		command: CLEANUP_LOGIN_SCRIPT,
		timeoutMs: 15_000,
		envs: { AGY_LOGIN_ID: loginId },
	});
}
