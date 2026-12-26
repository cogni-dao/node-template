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

	it("wraps light-mode fragments without dark class and escapes title", () => {
		const html = buildHtmlShell("<p>Hello</p>", 'Title <"A">', "light");
		expect(html).toContain('<html lang="en">');
		expect(html).toContain("<title>Title &lt;&quot;A&quot;&gt;</title>");

		const lightBg = extractVar(html, ":root", "--background");
		const lightCard = extractVar(html, ":root", "--card");
		const lightWell = extractVar(html, ":root", "--surface-well");

		expect(new Set([lightBg, lightCard, lightWell]).size).toBe(3);
	});

	it("supports optional brand overrides without forking the shell", () => {
		const html = buildHtmlShell("<p>Branded</p>", "Brand", "dark", {
			brandLightCss: "--primary: 160 65% 22%;",
			brandDarkCss: "--primary: 160 65% 45%;",
		});
		expect(extractVar(html, ":root", "--primary")).toBe("160 65% 22%");
		expect(extractVar(html, ".dark", "--primary")).toBe("160 65% 45%");
	});

	it("includes data-graph explainer utilities and stays strictly inline", () => {
		const html = buildHtmlShell("<div />", "Test", "dark");
		for (const cls of [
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
	});
});
