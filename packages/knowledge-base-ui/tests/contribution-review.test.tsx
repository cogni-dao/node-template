// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * @vitest-environment jsdom
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
	ContributionCommitsList,
	ContributionDiffView,
	ContributionParityBanner,
	computeDiffStats,
	computeLineDiff,
} from "../src/contribution-review.js";
import { normalizeKnowledgeHtmlNavigation } from "../src/knowledge-html-frame.js";

afterEach(cleanup);

describe("normalizeKnowledgeHtmlNavigation (bug.0090)", () => {
	it("normalizes SVG <a href> and xlink:href anchors via setAttribute without throwing", () => {
		const input = `<!doctype html><html><body>
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
        <a id="svg-rel" href="/knowledge/target"><text>Go</text></a>
        <a id="svg-xlink" xlink:href="/knowledge/legacy"><text>Legacy</text></a>
        <a id="svg-empty-xlink" href="" xlink:href="/knowledge/fallback"><text>Fallback</text></a>
        <a id="svg-bad" xlink:href="javascript:alert(1)"><text>Bad</text></a>
      </svg>
      <a id="html-rel" href="/work/items/task.0001">Task</a>
      <a id="html-bad" href="javascript:void(0)">Unsafe</a>
    </body></html>`;

		const out = normalizeKnowledgeHtmlNavigation(
			input,
			"https://node-template.cognidao.org/knowledge/demo",
		);
		const parsed = new DOMParser().parseFromString(out, "text/html");

		const svgRel = parsed.getElementById("svg-rel");
		expect(svgRel?.getAttribute("href")).toBe(
			"https://node-template.cognidao.org/knowledge/target",
		);
		expect(svgRel?.getAttribute("target")).toBe("_top");
		expect(svgRel?.getAttribute("rel")).toBe("noopener noreferrer");

		const svgXlink = parsed.getElementById("svg-xlink");
		expect(svgXlink?.getAttribute("href")).toBe(
			"https://node-template.cognidao.org/knowledge/legacy",
		);
		expect(svgXlink?.getAttribute("xlink:href")).toBeNull();
		expect(svgXlink?.getAttribute("target")).toBe("_top");

		const svgBad = parsed.getElementById("svg-bad");
		expect(svgBad?.getAttribute("href")).toBeNull();
		expect(svgBad?.getAttribute("xlink:href")).toBeNull();

		const svgEmptyXlink = parsed.getElementById("svg-empty-xlink");
		expect(svgEmptyXlink?.getAttribute("href")).toBe(
			"https://node-template.cognidao.org/knowledge/fallback",
		);
		expect(svgEmptyXlink?.getAttribute("xlink:href")).toBeNull();

		const htmlRel = parsed.getElementById("html-rel");
		expect(htmlRel?.getAttribute("href")).toBe(
			"https://node-template.cognidao.org/work/items/task.0001",
		);
		expect(parsed.getElementById("html-bad")?.getAttribute("href")).toBeNull();
	});
});

describe("computeLineDiff", () => {
	it("computes added/removed/context lines and folds long unchanged runs", () => {
		const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join(
			"\n",
		);
		const after = ["a", "b", "c", "d", "e", "f", "g", "H", "i", "j"].join("\n");
		const diff = computeLineDiff(before, after, 1);
		expect(diff.some((l) => l.kind === "gap")).toBe(true);
		expect(diff.some((l) => l.kind === "removed" && l.text === "h")).toBe(true);
		expect(diff.some((l) => l.kind === "added" && l.text === "H")).toBe(true);
	});

	it("handles identical texts and CRLF-only differences with an empty diff", () => {
		expect(computeLineDiff("same", "same")).toEqual([]);
		expect(computeLineDiff("a\nb", "a\r\nb")).toEqual([]);
	});

	it("falls back to prefix/suffix diff above MAX_LCS_CELLS", () => {
		const bigA = Array.from({ length: 420 }, (_, i) => `line-${i}`);
		const bigB = [...bigA];
		bigB[210] = "line-210-edited";
		const diff = computeLineDiff(bigA.join("\n"), bigB.join("\n"), 1);
		expect(
			diff.some((l) => l.kind === "removed" && l.text === "line-210"),
		).toBe(true);
		expect(
			diff.some((l) => l.kind === "added" && l.text === "line-210-edited"),
		).toBe(true);
	});
});

describe("computeDiffStats", () => {
	it("counts added and removed lines matching computeLineDiff", () => {
		expect(computeDiffStats("", "")).toEqual({ added: 0, removed: 0 });
		expect(computeDiffStats("same", "same")).toEqual({ added: 0, removed: 0 });
		expect(computeDiffStats("a\nb\nc", "a\nB\nc\nd")).toEqual({
			added: 2,
			removed: 1,
		});
	});
});

describe("ContributionParityBanner", () => {
	it("separates blocking introduced static link errors from collapsible pre-existing debt and warnings", () => {
		render(
			<ContributionParityBanner
				parity={{
					ok: false,
					checkedEntries: 2,
					sameHubLinks: 4,
					missingCitations: 2,
					missingTargets: 0,
					unlinkedCitations: 0,
					issues: [
						{
							entryId: "a",
							targetId: "new-target",
							code: "missing_citation",
							severity: "error",
							inTable: true,
							introducedByDiff: true,
							message: "new missing",
						},
						{
							entryId: "b",
							targetId: "old-target",
							code: "missing_citation",
							severity: "error",
							inTable: false,
							introducedByDiff: false,
							message: "legacy",
						},
						{
							entryId: "c",
							targetId: "warn-target",
							code: "unlinked_citation",
							severity: "warning",
							inTable: false,
							introducedByDiff: true,
							message: "warn",
						},
					],
				}}
			/>,
		);
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toContain("new-target");
		expect(alert.textContent).toMatch(/static link check/i);
		expect(alert.textContent).toMatch(/not a quality review/i);
		expect(
			screen.getByText(/pre-existing static link issue.*not a quality review/i),
		).toBeTruthy();
		expect(
			screen.getByText(/static link warning.*not a quality review/i),
		).toBeTruthy();
	});

	it("renders nothing when clean and alerts plainly when ok:false with empty issues or truncated", () => {
		const { container, rerender } = render(
			<ContributionParityBanner
				parity={{
					ok: true,
					checkedEntries: 1,
					sameHubLinks: 2,
					missingCitations: 0,
					missingTargets: 0,
					unlinkedCitations: 0,
					issues: [],
				}}
			/>,
		);
		expect(container.firstChild).toBeNull();

		rerender(
			<ContributionParityBanner
				parity={{
					ok: false,
					checkedEntries: 10,
					sameHubLinks: 20,
					missingCitations: 3,
					missingTargets: 1,
					unlinkedCitations: 0,
					truncated: true,
					issues: [],
				}}
			/>,
		);
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toMatch(/static link check failed/i);
		expect(alert.textContent).toMatch(/not a quality review/i);
		expect(alert.textContent).toContain("3 missing citations");
		expect(
			screen.getByText(/static link check report truncated/i),
		).toBeTruthy();
	});
});

describe("ContributionDiffView and ContributionCommitsList", () => {
	it("defaults collapsed with summary bar and diffstats, expands on demand, and hides toggle on confidence-only rows", () => {
		render(
			<ContributionDiffView
				entries={[
					{
						changeType: "modified",
						rowId: "demo-atom",
						before: {
							id: "demo-atom",
							title: "Old title",
							content: "line 1\nold line",
							useWhen: "old trigger",
							domain: "meta",
							entryType: "guide",
							confidencePct: 30,
							tags: ["alpha", "old"],
						},
						after: {
							id: "demo-atom",
							title: "New title",
							content: "line 1\nnew line",
							useWhen: "new trigger",
							domain: "meta",
							entryType: "guide",
							confidencePct: 50,
							tags: ["alpha", "new"],
						},
						changedFields: [
							"content",
							"title",
							"useWhen",
							"tags",
							"confidencePct",
						],
					},
					{
						changeType: "modified",
						rowId: "conf-only",
						before: {
							id: "conf-only",
							title: "Conf only",
							content: "unchanged",
							domain: "meta",
							entryType: "finding",
							confidencePct: 30,
						},
						after: {
							id: "conf-only",
							title: "Conf only",
							content: "unchanged",
							domain: "meta",
							entryType: "finding",
							confidencePct: 45,
						},
						changedFields: ["confidencePct"],
					},
				]}
				citations={[]}
				hrefFor={(id) => `/knowledge/${id}`}
				renderMarkdown={(content) => (
					<div data-testid="md-preview">{content}</div>
				)}
				renderHtml={(html, title) => (
					<div data-testid="html-preview">
						{title}:{html}
					</div>
				)}
			/>,
		);

		expect(screen.getByText("2 entries")).toBeTruthy();
		expect(screen.getAllByText("+1").length).toBeGreaterThanOrEqual(2);
		expect(screen.getAllByText("−1").length).toBeGreaterThanOrEqual(2);
		expect(screen.queryByText("old line")).toBeNull();
		expect(screen.queryByText("new line")).toBeNull();
		expect(
			screen.queryByRole("button", { name: "Expand conf-only" }),
		).toBeNull();
		expect(screen.getAllByRole("button", { name: /Expand/ })).toHaveLength(2);
		expect(screen.queryByText("guide")).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "Expand demo-atom" }));
		expect(screen.getByText("guide")).toBeTruthy();
		expect(screen.getByText("old line")).toBeTruthy();
		expect(screen.getByText("new line")).toBeTruthy();
		expect(screen.queryByText(/^Changed:/)).toBeNull();
		expect(screen.queryByText("−old")).toBeNull();
		expect(screen.queryByText("+new")).toBeNull();
		expect(screen.getByText("Old title")).toBeTruthy();
		expect(screen.getByText("New title")).toBeTruthy();
		expect(screen.queryByTestId("md-preview")).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "Rendered preview" }));
		expect(screen.getByTestId("md-preview")).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
		expect(screen.queryByText("old line")).toBeNull();
		expect(screen.queryByTestId("md-preview")).toBeNull();
		expect(screen.getByRole("button", { name: "Expand all" })).toBeTruthy();

		// Clicking the stretched toggle button expands the row (preserving selected view mode).
		fireEvent.click(screen.getByRole("button", { name: "Expand demo-atom" }));
		expect(screen.getByTestId("md-preview")).toBeTruthy();
	});

	it("omits confidence on added rows, excludes content/tags from metaOnlyHint, and omits ID when absent", () => {
		const { rerender } = render(
			<ContributionDiffView
				entries={[
					{
						changeType: "added",
						rowId: "brand-new",
						before: null,
						after: {
							id: "brand-new",
							title: "New atom",
							content: "hello",
							domain: "meta",
							entryType: "finding",
							confidencePct: 50,
						},
						changedFields: ["content", "confidencePct"],
					},
					{
						changeType: "modified",
						rowId: "meta-edit",
						before: {
							id: "meta-edit",
							title: "Meta",
							content: "same",
							useWhen: "old",
							domain: "meta",
							entryType: "guide",
							tags: ["a"],
						},
						after: {
							id: "meta-edit",
							title: "Meta",
							content: "same",
							useWhen: "new",
							domain: "meta",
							entryType: "guide",
							tags: ["b"],
						},
						changedFields: ["content", "tags", "useWhen"],
					},
				]}
				hrefFor={(id) => `/knowledge/${id}`}
				renderMarkdown={(c) => <p>{c}</p>}
				renderHtml={(h) => <p>{h}</p>}
			/>,
		);
		expect(screen.queryByText(/confidence 50%/)).toBeNull();
		expect(screen.getByText("useWhen")).toBeTruthy();
		rerender(
			<ContributionCommitsList
				audit={{
					branch: "contrib/no-id",
					baseCommit: "aaa111222333",
					headCommit: null,
					mergedCommit: null,
					closedReason: null,
					resolvedAt: null,
					resolvedBy: null,
				}}
				commits={[]}
			/>,
		);
		expect(screen.queryByText("ID")).toBeNull();
		expect(screen.getByText("aaa1112223")).toBeTruthy();
	});

	it("keeps closedReason and error visible while collapsing metadata and commits without Branch or AGENT badge", () => {
		const { container, rerender } = render(
			<ContributionCommitsList
				audit={{
					contributionId: "contrib-test-1",
					branch: "contrib/test-1",
					baseCommit: "aaa111222333",
					headCommit: "bbb444555666",
					mergedCommit: "(0be4t6sb661ftfln5rca68qovh33leki",
					closedReason: "superseded by newer branch",
					resolvedAt: "2026-12-27T19:05:00.000Z",
					resolvedBy: "user-admin",
					idempotencyKey: "idem-key-1",
				}}
				commits={[
					{
						contributionId: "contrib-test-1",
						seq: 1,
						commitHash: "bbb444555666",
						principalKind: "agent",
						principalId: "agent-1",
						authSource: "bearer",
						message: "Initial commit",
						editCount: 2,
						sourceRef: "contribution:contrib-test-1:1",
						createdAt: "2026-12-27T19:00:00.000Z",
					},
				]}
			/>,
		);
		expect(screen.getByText("superseded by newer branch")).toBeTruthy();
		expect(screen.getByText("Details · 1 commit")).toBeTruthy();
		expect(screen.getByText("contrib-test-1")).toBeTruthy();
		expect(screen.queryByText("contrib/test-1")).toBeNull();
		expect(screen.queryByText(/^agent$/i)).toBeNull();
		expect(screen.getByText("0be4t6sb66")).toBeTruthy();
		const details = container.querySelector("details");
		expect(details?.open).toBe(false);
		expect(screen.getByText("Initial commit").getAttribute("title")).toBe(
			"Initial commit (2 edits)",
		);
		expect(screen.getByText("bbb4445")).toBeTruthy();
		expect(screen.queryByText("#1")).toBeNull();
		expect(screen.queryByText("2 edits")).toBeNull();

		rerender(<ContributionCommitsList commits={[]} />);
		expect(screen.getByText("Details")).toBeTruthy();
		expect(screen.getByText("No commits recorded.")).toBeTruthy();

		rerender(<ContributionCommitsList error="commits fetch failed" />);
		expect(screen.getByRole("alert").textContent).toBe("commits fetch failed");
		expect(container.querySelector("details")).toBeNull();
		expect(screen.queryByText("No commits recorded.")).toBeNull();

		rerender(<ContributionCommitsList isLoading />);
		expect(screen.getByText("Details · loading commits…")).toBeTruthy();
		expect(screen.getByRole("status").textContent).toContain("Loading commits");
	});

	it("supports HTML Before/After/Source diff preview toggles when expanded", () => {
		render(
			<ContributionDiffView
				defaultExpanded
				entries={[
					{
						changeType: "modified",
						rowId: "demo-visual",
						before: {
							id: "demo-visual",
							title: "Visual",
							content: "<svg><text>old</text></svg>",
							domain: "meta",
							entryType: "html",
						},
						after: {
							id: "demo-visual",
							title: "Visual",
							content: "<svg><text>new</text></svg>",
							domain: "meta",
							entryType: "html",
						},
						changedFields: ["content"],
					},
				]}
				hrefFor={(id) => `/knowledge/${id}`}
				renderMarkdown={(c) => <p>{c}</p>}
				renderHtml={(html, title) => (
					<div data-testid="html-box">
						{title}:{html}
					</div>
				)}
			/>,
		);
		expect(screen.getByTestId("html-box").textContent).toContain("new");
		fireEvent.click(screen.getByRole("button", { name: "Before preview" }));
		expect(screen.getByTestId("html-box").textContent).toContain("old");
		fireEvent.click(screen.getByRole("button", { name: "Source diff" }));
		expect(screen.queryByTestId("html-box")).toBeNull();
		expect(screen.getByText("<svg><text>new</text></svg>")).toBeTruthy();
	});
});
