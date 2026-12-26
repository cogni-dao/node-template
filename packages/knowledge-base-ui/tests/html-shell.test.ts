// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import { buildHtmlShell } from "../src/html-shell.js";

function extractVar(css: string, scope: ":root" | ".dark", name: string) {
	const re =
		scope === ":root" ? /:root\s*\{([^}]*)\}/g : /\.dark\s*\{([^}]*)\}/g;
	const matches = [...css.matchAll(re)];
	expect(matches.length, `missing ${scope} block`).toBeGreaterThan(0);
	let found: string | undefined;
	for (const m of matches) {
		const varMatch = m[1].match(new RegExp(`${name}:\\s*([^;]+);`));
		if (varMatch) found = varMatch[1].trim();
	}
	return found;
}

function extractColorKeys(css: string, scope: ":root" | ".dark"): string[] {
	const re =
		scope === ":root" ? /:root\s*\{([^}]*)\}/g : /\.dark\s*\{([^}]*)\}/g;
	const keys = new Set<string>();
	for (const m of css.matchAll(re)) {
		for (const vm of m[1].matchAll(/(--[a-z0-9-]+)\s*:/g)) {
			if (!["--radius", "--font-sans", "--font-mono"].includes(vm[1])) {
				keys.add(vm[1]);
			}
		}
	}
	return [...keys].sort();
}

describe("buildHtmlShell", () => {
	it("wraps dark-mode fragments with distinct paired surfaces and legible destructive", () => {
		const html = buildHtmlShell(
			"<div class='cogni-shell'>hi</div>",
			"Test",
			"dark",
		);
		expect(html).toContain('<html lang="en" class="dark">');

		const darkBg = extractVar(html, ".dark", "--background");
		const darkCard = extractVar(html, ".dark", "--card");
		const darkWell = extractVar(html, ".dark", "--surface-well");
		const darkDestructive = extractVar(html, ".dark", "--destructive");

		expect(darkBg).toBeTruthy();
		expect(darkCard).toBeTruthy();
		expect(darkWell).toBeTruthy();
		expect(new Set([darkBg, darkCard, darkWell]).size).toBe(3);
		expect(darkDestructive).toBe("0 91% 71%");
	});

	it("wraps light-mode fragments with WCAG-AA status tokens and escapes titles", () => {
		const html = buildHtmlShell("<p>Hello</p>", 'Title <"A" & B>', "light");
		expect(html).toContain('<html lang="en">');
		expect(html).toContain(
			"<title>Title &lt;&quot;A&quot; &amp; B&gt;</title>",
		);

		const lightBg = extractVar(html, ":root", "--background");
		const lightCard = extractVar(html, ":root", "--card");
		const lightWell = extractVar(html, ":root", "--surface-well");

		expect(new Set([lightBg, lightCard, lightWell]).size).toBe(3);
		expect(extractVar(html, ":root", "--warning")).toBe("26 90% 30%");
		expect(extractVar(html, ":root", "--color-success")).toBe("142 72% 23.5%");
		expect(extractVar(html, ":root", "--color-info")).toBe("217 91% 38%");
		expect(extractVar(html, ":root", "--destructive")).toBe("0 74% 39%");
		expect(extractColorKeys(html, ".dark")).toEqual(
			extractColorKeys(html, ":root"),
		);
	});

	it("supports optional brand overrides without forking the shell", () => {
		const html = buildHtmlShell("<p>Branded</p>", "Brand", "dark", {
			brandLightCss: "--primary: 160 65% 22%;",
			brandDarkCss: "--primary: 160 65% 45%;",
		});
		expect(extractVar(html, ":root", "--primary")).toBe("160 65% 22%");
		expect(extractVar(html, ".dark", "--primary")).toBe("160 65% 45%");
	});

	it("retains all 15 baseline classes, adds data-graph utilities, and stays inline", () => {
		const html = buildHtmlShell("<div />", "Test", "dark");
		for (const cls of [
			".cogni-card",
			".cogni-panel-title",
			".cogni-grid",
			".cogni-divider",
			".cogni-kv",
			".cogni-pill",
			".cogni-pill-success",
			".cogni-pill-warning",
			".cogni-pill-destructive",
			".cogni-mono",
			".cogni-muted",
			".cogni-svg-container",
			".cogni-svg-node",
			".cogni-svg-label",
			".cogni-svg-arrow",
			".cogni-shell",
			".cogni-callout",
			".cogni-grid-3",
			".cogni-card-accent",
			".cogni-chart-well",
			".cogni-points",
			".cogni-flow-bar",
			".cogni-pill-info",
			".cogni-dot",
		]) {
			expect(html).toContain(cls);
		}
		expect(html).not.toMatch(/<script\b/i);
		expect(html).not.toMatch(/<link\b/i);
	});

	it("passes full HTML documents through verbatim", () => {
		const doc = "<!doctype html><html><body>raw</body></html>";
		expect(buildHtmlShell(doc, "Raw", "dark")).toBe(doc);
		const htmlOnly = "  <html><body>raw</body></html>";
		expect(buildHtmlShell(htmlOnly, "Raw", "light")).toBe(htmlOnly);
	});
});
