// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Shared sandboxed-iframe `srcDoc` shell builder for `entryType=html` knowledge entries.
 * Ships paired `:root` (light) and `.dark` token blocks aligned with role names in
 * `@cogni/ui-theme/theme.css`, intentionally diverging on `--chart-*`, `--radius: 0.75rem`,
 * dark `--card: 224 22% 9.5%`, and dark `--destructive: 0 91% 71%`. `--surface-well`,
 * `--info`, and `--color-info` are shell-local additions; `--color-*` store raw HSL triplets
 * for alpha syntax without nested `var()` (`ONE_RENDERER_FOR_ALL_NODES`, `SHELL_IS_INLINE`).
 * Nodes override brand variables through `HtmlShellOptions`, never by forking the shell.
 */

export type RenderTheme = "light" | "dark";

export interface HtmlShellOptions {
	/** Optional `:root { ... }` CSS declarations appended after `LIGHT_TOKEN_BLOCK`. */
	readonly brandLightCss?: string;
	/** Optional `.dark { ... }` CSS declarations appended after `DARK_TOKEN_BLOCK`. */
	readonly brandDarkCss?: string;
}

export const LIGHT_TOKEN_BLOCK = `:root {
  --background: 210 40% 96.1%;
  --foreground: 222 47% 11%;
  --card: 0 0% 100%;
  --card-foreground: 222 47% 11%;
  --surface-well: 210 40% 98%;
  --popover: 0 0% 100%;
  --popover-foreground: 222 47% 11%;
  --primary: 217 91% 45%;
  --primary-foreground: 0 0% 100%;
  --secondary: 210 40% 96.1%;
  --secondary-foreground: 222 47% 11%;
  --muted: 214 32% 91.4%;
  --muted-foreground: 215 19% 35%;
  --accent: 212 39% 93.5%;
  --accent-foreground: 222 47% 11%;
  --destructive: 0 74% 39%;
  --border: 214 25% 84%;
  --input: 216 15% 55%;
  --ring: 217 91% 45%;
  --chart-1: 217 80% 46%;
  --chart-2: 160 68% 32%;
  --chart-3: 26 90% 30%;
  --chart-4: 263 65% 50%;
  --chart-5: 345 75% 46%;
  --success: 142 72% 23.5%;
  --warning: 26 90% 30%;
  --danger: 0 74% 39%;
  --info: 217 91% 38%;
  --color-success: 142 72% 23.5%;
  --color-warning: 26 90% 30%;
  --color-danger: 0 74% 39%;
  --color-info: 217 91% 38%;
  --radius: 0.75rem;
  --font-sans: "Manrope", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
}`;

export const DARK_TOKEN_BLOCK = `.dark {
  --background: 240 10% 3.9%;
  --foreground: 220 9% 93.5%;
  --card: 224 22% 9.5%;
  --card-foreground: 220 9% 93.5%;
  --surface-well: 226 30% 6.8%;
  --popover: 240 6% 7.1%;
  --popover-foreground: 220 9% 93.5%;
  --primary: 217 91% 65%;
  --primary-foreground: 240 10% 3.9%;
  --secondary: 222 22% 14%;
  --secondary-foreground: 220 9% 93.5%;
  --muted: 222 22% 12%;
  --muted-foreground: 215 16% 66%;
  --accent: 222 22% 16%;
  --accent-foreground: 220 9% 93.5%;
  --destructive: 0 91% 71%;
  --border: 220 18% 18%;
  --input: 215 16% 32%;
  --ring: 217 91% 65%;
  --chart-1: 213 94% 68%;
  --chart-2: 158 64% 52%;
  --chart-3: 43 96% 56%;
  --chart-4: 263 85% 74%;
  --chart-5: 350 89% 70%;
  --success: 158 64% 52%;
  --warning: 43 96% 56%;
  --danger: 0 91% 71%;
  --info: 213 94% 68%;
  --color-success: 158 64% 52%;
  --color-warning: 43 96% 56%;
  --color-danger: 0 91% 71%;
  --color-info: 213 94% 68%;
}`;

export const BASE_CSS = `*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; min-height: 100%; }
html, body { background: hsl(var(--background)); }
body {
  padding: 20px 22px;
  color: hsl(var(--foreground));
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
h1, h2, h3, h4 { margin: 0 0 12px; font-weight: 600; letter-spacing: -0.01em; }
h1 { font-size: 22px; }
h2 { font-size: 16px; }
h3 { font-size: 14px; }
p { margin: 0 0 8px; }
a { color: hsl(var(--primary)); text-decoration: none; }
a:hover { text-decoration: underline; }
hr { border: 0; border-top: 1px solid hsl(var(--border)); margin: 16px 0; }
svg { max-width: 100%; height: auto; display: block; }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { padding: 6px 10px; text-align: left; border-bottom: 1px solid hsl(var(--border)); }
th { color: hsl(var(--muted-foreground)); font-weight: 500; text-transform: uppercase; letter-spacing: 0.05em; font-size: 11px; }
code { font-family: var(--font-mono); font-size: 0.92em; padding: 1px 5px; border-radius: 4px; background: hsl(var(--muted)); color: hsl(var(--foreground)); }`;

export const UTILITY_CSS = `.cogni-card {
  background: hsl(var(--card));
  color: hsl(var(--card-foreground));
  border: 1px solid hsl(var(--border));
  border-radius: var(--radius);
  padding: 16px;
}
.cogni-panel-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: hsl(var(--muted-foreground));
  margin: 0 0 12px;
}
.cogni-grid {
  display: grid;
  gap: 16px;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
}
.cogni-divider {
  border: 0;
  border-top: 1px solid hsl(var(--border));
  margin: 16px 0;
}
.cogni-kv {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  margin-bottom: 4px;
}
.cogni-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid hsl(var(--border));
  background: hsl(var(--muted));
  color: hsl(var(--muted-foreground));
  white-space: nowrap;
}
.cogni-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  display: inline-block;
  background: currentColor;
  flex-shrink: 0;
}
.cogni-pill-success {
  background: hsl(var(--color-success) / 0.13);
  border-color: hsl(var(--color-success) / 0.32);
  color: hsl(var(--color-success));
}
.cogni-pill-info {
  background: hsl(var(--color-info) / 0.13);
  border-color: hsl(var(--color-info) / 0.32);
  color: hsl(var(--color-info));
}
.cogni-pill-warning {
  background: hsl(var(--color-warning) / 0.13);
  border-color: hsl(var(--color-warning) / 0.34);
  color: hsl(var(--color-warning));
}
.cogni-pill-destructive {
  background: hsl(var(--destructive) / 0.13);
  border-color: hsl(var(--destructive) / 0.32);
  color: hsl(var(--destructive));
}
.cogni-mono { font-family: var(--font-mono); }
.cogni-muted { color: hsl(var(--muted-foreground)); }
.cogni-svg-container {
  --cogni-tone: var(--muted);
  fill: hsl(var(--cogni-tone) / 0.08);
  stroke: hsl(var(--cogni-tone) / 0.55);
  stroke-width: 2;
  rx: 24;
  ry: 24;
}
.cogni-svg-node {
  --cogni-tone: var(--muted);
  fill: hsl(var(--cogni-tone) / 0.18);
  stroke: hsl(var(--cogni-tone) / 0.7);
  stroke-width: 2;
  rx: 16;
  ry: 16;
}
.cogni-svg-label {
  fill: hsl(var(--foreground));
  font-family: var(--font-sans);
  font-weight: 500;
  font-size: 14px;
  text-anchor: middle;
  dominant-baseline: middle;
}
.cogni-svg-arrow {
  stroke: hsl(var(--muted-foreground));
  stroke-width: 2;
  fill: none;
}
.cogni-shell {
  max-width: 1080px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cogni-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.cogni-header h1 {
  margin: 0;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: hsl(var(--foreground));
}
.cogni-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.cogni-callout {
  --cogni-tone: var(--destructive);
  display: grid;
  grid-template-columns: minmax(260px, 340px) 1fr;
  align-items: center;
  gap: 16px;
  background: hsl(var(--cogni-tone) / 0.06);
  border: 1px solid hsl(var(--cogni-tone) / 0.32);
  border-left: 4px solid hsl(var(--cogni-tone));
  border-radius: var(--radius);
  padding: 12px 16px;
}
.cogni-callout h2 {
  font-size: 14px;
  font-weight: 700;
  color: hsl(var(--cogni-tone));
  margin: 0 0 4px;
}
.cogni-callout p {
  font-size: 12.5px;
  color: hsl(var(--muted-foreground));
  line-height: 1.45;
  margin: 0;
}
.cogni-callout strong { color: hsl(var(--foreground)); }
.cogni-grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.cogni-card-accent {
  --cogni-tone: var(--primary);
  background: hsl(var(--card));
  color: hsl(var(--card-foreground));
  border: 1px solid hsl(var(--border));
  border-top: 3px solid hsl(var(--cogni-tone));
  border-radius: var(--radius);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cogni-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.cogni-card-title {
  font-size: 14.5px;
  font-weight: 700;
  color: hsl(var(--foreground));
}
.cogni-card-sub {
  font-size: 11px;
  color: hsl(var(--muted-foreground));
  font-family: var(--font-mono);
  margin-top: 2px;
}
.cogni-chart-well {
  background: hsl(var(--surface-well));
  border: 1px solid hsl(var(--border));
  border-radius: calc(var(--radius) - 4px);
  padding: 6px;
}
.cogni-chart-well svg {
  width: 100%;
  height: auto;
  display: block;
}
.cogni-points {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: hsl(var(--muted-foreground));
}
.cogni-points li {
  display: flex;
  gap: 7px;
  align-items: flex-start;
}
.cogni-points strong { color: hsl(var(--foreground)); }
.cogni-icon {
  --cogni-tone: var(--foreground);
  font-weight: 700;
  flex-shrink: 0;
  color: hsl(var(--cogni-tone));
}
.cogni-flow-bar {
  background: hsl(var(--card));
  border: 1px solid hsl(var(--border));
  border-radius: calc(var(--radius) - 2px);
  padding: 10px 14px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.cogni-flow-label {
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: hsl(var(--muted-foreground));
}
.cogni-flow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  font-weight: 600;
  color: hsl(var(--foreground));
}
.cogni-step {
  padding: 4px 10px;
  border-radius: 7px;
  background: hsl(var(--muted));
  border: 1px solid hsl(var(--border));
}
.cogni-step-active {
  background: hsl(var(--color-success) / 0.13);
  border-color: hsl(var(--color-success) / 0.35);
  color: hsl(var(--color-success));
}
.cogni-arrow {
  color: hsl(var(--muted-foreground));
  font-weight: 700;
}
.cogni-footer {
  font-size: 10.5px;
  color: hsl(var(--muted-foreground));
  font-family: var(--font-mono);
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}
@media (max-width: 760px) {
  .cogni-grid-3,
  .cogni-callout {
    grid-template-columns: 1fr;
  }
}`;

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function buildStyleBlock(options?: HtmlShellOptions): string {
	const parts = [LIGHT_TOKEN_BLOCK];
	const lightBrand = options?.brandLightCss?.trim();
	if (lightBrand) {
		parts.push(`:root {\n${lightBrand}\n}`);
	}
	parts.push(DARK_TOKEN_BLOCK);
	const darkBrand = options?.brandDarkCss?.trim();
	if (darkBrand) {
		parts.push(`.dark {\n${darkBrand}\n}`);
	}
	parts.push(BASE_CSS, UTILITY_CSS);
	return parts.join("\n");
}

/**
 * Wrap author content in the themed inline shell. Full HTML documents that already
 * declare `<!doctype>` or `<html>` are returned verbatim for backward compatibility.
 */
export function buildHtmlShell(
	content: string,
	title: string,
	theme: RenderTheme = "dark",
	options?: HtmlShellOptions,
): string {
	const looksLikeFullDoc = /^\s*<!doctype|^\s*<html/i.test(content);
	if (looksLikeFullDoc) return content;

	const htmlClass = theme === "dark" ? ' class="dark"' : "";
	const style = buildStyleBlock(options);
	return `<!doctype html>
<html lang="en"${htmlClass}>
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(title)}</title>
<style>${style}</style>
</head>
<body>
${content}
</body>
</html>`;
}
