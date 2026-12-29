// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/edo-capability`
 * Purpose: Factory that wraps KnowledgeStorePort and EdoResolverPort as an EdoCapability with auto-commit on every write.
 * Scope: Pure mapping + composition. Does not load env vars or manage lifecycle.
 * Invariants:
 *   - EDO_TOOLS_ATOMIC: each method writes entry + edges + commit in one call.
 *   - AUTO_COMMIT_ON_WRITE: every write triggers one dolt_commit.
 *   - RESOLVER_IDEMPOTENT (recordOutcome): double-firing returns existing state.
 * Side-effects: none (delegates I/O to ports)
 * Links: https://node-template.cognidao.org/knowledge/edo-loop-contract
 * @public
 */

import type {
  ChainNodeEntry,
  DecideParams,
  EdoCapability,
  EdoToolCapability,
  GetChainParams,
  GetChainResult,
  HypothesizeParams,
  KnowledgeEntry,
  RecordOutcomeParams,
  RecordOutcomeResult,
  WriteAttribution,
} from "./contracts.js";

import { attributedCommitMessage } from "./attribution.js";
import {
  type KnowledgeGate,
  KnowledgeGateError,
  noHumanQuotesGate,
  runGateChain,
} from "./domain/gates/index.js";
import { assertCitationReplay } from "./domain/write-replay.js";
import type { EdoResolverPort } from "./port/edo-resolver.port.js";
import type { KnowledgeStorePort } from "./port/knowledge-store.port.js";

const CONFIDENCE_AGENT_DEFAULT = 30;

import { toKnowledgeRow as toEntry } from "./domain/schemas.js";

/**
 * Create an EdoCapability backed by KnowledgeStorePort + EdoResolverPort.
 * Each method writes entry + edges + commit atomically (one commit per call).
 *
 * `recordOutcome` additionally calls `EdoResolverPort.resolveHypothesis`,
 * which writes the outcome + citation + recomputes confidence on the
 * hypothesis. Idempotent on already-resolved hypotheses.
 */
export interface EdoCapabilityOptions {
  /** Gates checked on `title` and `content` before writes; defaults to `[noHumanQuotesGate]`. */
  readonly gates?: readonly KnowledgeGate[];
}

export function createEdoCapability(
  store: KnowledgeStorePort,
  resolver: EdoResolverPort,
  options: EdoCapabilityOptions = {}
): EdoCapability {
  const gates = options.gates ?? [noHumanQuotesGate];

  async function enforceGates(input: {
    id: string;
    domain: string;
    title: string;
    content: string;
    entryType: "hypothesis" | "decision" | "outcome";
  }): Promise<void> {
    if (gates.length === 0) return;
    const result = await runGateChain(gates, input, {});
    if (!result.ok) {
      throw new KnowledgeGateError(result.errors);
    }
  }

  return {
    async hypothesize(
      params: HypothesizeParams,
      attribution: WriteAttribution
    ): Promise<KnowledgeEntry> {
      await enforceGates({
        id: params.id,
        domain: params.domain,
        title: params.title,
        content: params.content,
        entryType: "hypothesis",
      });
      return store.withWrite(
        {
          operationId: `edo.hypothesize:${params.id}`,
          message: attributedCommitMessage(
            `edo: hypothesize '${params.id}'`,
            attribution
          ),
        },
        async (write) => {
          // Existing request identity includes its complete evidence edge set.
          if (await write.getKnowledge(params.id)) {
            assertCitationReplay(
              params.id,
              await write.listCitationsByCitingId(params.id),
              "evidence_for",
              params.evidenceForIds ?? []
            );
          }
          // 1. Write the hypothesis row. Adapter enforces HYPOTHESIS_HAS_EVALUATE_AT.
          const entry = await write.addKnowledge({
            id: params.id,
            domain: params.domain,
            title: params.title,
            content: params.content,
            entryType: "hypothesis",
            confidencePct: params.confidencePct ?? CONFIDENCE_AGENT_DEFAULT,
            sourceType: params.sourceType,
            sourceRef: params.sourceRef ?? null,
            tags: params.tags ?? null,
            evaluateAt: params.evaluateAt,
            resolutionStrategy: params.resolutionStrategy ?? null,
          });

          // 2. Write evidence_for edges (if any).
          for (const evidenceId of params.evidenceForIds ?? []) {
            await write.addCitation({
              citingId: params.id,
              citedId: evidenceId,
              citationType: "evidence_for",
            });
          }

          // 3. One commit per hypothesize call.

          return toEntry(entry);
        }
      );
    },

    async decide(
      params: DecideParams,
      attribution: WriteAttribution
    ): Promise<KnowledgeEntry> {
      await enforceGates({
        id: params.id,
        domain: params.domain,
        title: params.title,
        content: params.content,
        entryType: "decision",
      });
      return store.withWrite(
        {
          operationId: `edo.decide:${params.id}`,
          message: attributedCommitMessage(
            `edo: decide '${params.id}'`,
            attribution
          ),
        },
        async (write) => {
          if (await write.getKnowledge(params.id)) {
            assertCitationReplay(
              params.id,
              await write.listCitationsByCitingId(params.id),
              "derives_from",
              [params.derivesFromHypothesisId]
            );
          }
          // 1. Write the decision row.
          const entry = await write.addKnowledge({
            id: params.id,
            domain: params.domain,
            title: params.title,
            content: params.content,
            entryType: "decision",
            confidencePct: params.confidencePct ?? CONFIDENCE_AGENT_DEFAULT,
            sourceType: params.sourceType,
            sourceRef: params.sourceRef ?? null,
            tags: params.tags ?? null,
          });

          // 2. Write derives_from edge. Adapter enforces
          //    CITATION_TARGET_EXISTS_AT_WRITE + EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE
          //    (the cited row must be entry_type='hypothesis').
          await write.addCitation({
            citingId: params.id,
            citedId: params.derivesFromHypothesisId,
            citationType: "derives_from",
          });

          return toEntry(entry);
        }
      );
    },

    async recordOutcome(
      params: RecordOutcomeParams,
      attribution: WriteAttribution
    ): Promise<RecordOutcomeResult> {
      await enforceGates({
        id: params.id,
        domain: params.domain,
        title: params.title,
        content: params.content,
        entryType: "outcome",
      });
      // resolveHypothesis writes outcome + citation + recomputes confidence +
      // commits — all enforced through the same port.
      const result = await resolver.resolveHypothesis({
        hypothesisId: params.hypothesisId,
        domain: params.domain,
        outcomeId: params.id,
        outcomeTitle: params.title,
        outcomeContent: params.content,
        edge: params.edge,
        sourceType: params.sourceType,
        sourceRef: params.sourceRef ?? null,
        sourceNode: params.sourceNode ?? null,
        attribution,
      });

      const outcome = await store.getKnowledge(result.outcomeId);
      if (!outcome) {
        throw new Error(
          `recordOutcome: outcome row '${result.outcomeId}' missing after resolve`
        );
      }

      return {
        outcome: toEntry(outcome),
        hypothesisId: params.hypothesisId,
        resolvedConfidence: result.resolvedConfidence,
        citationId: result.citationId,
        alreadyResolved: result.alreadyResolved,
      };
    },

    async getChain(params: GetChainParams): Promise<GetChainResult> {
      const walkOpts: {
        direction?: "out" | "in" | "both";
        maxDepth?: number;
        maxNodes?: number;
        signal?: AbortSignal;
      } = {};
      if (params.direction !== undefined) walkOpts.direction = params.direction;
      if (params.maxDepth !== undefined) walkOpts.maxDepth = params.maxDepth;
      if (params.maxNodes !== undefined) walkOpts.maxNodes = params.maxNodes;
      if (params.signal !== undefined) walkOpts.signal = params.signal;
      const nodes = await resolver.walkChain(params.rootId, walkOpts);
      const [firstNode] = nodes;
      if (!firstNode) {
        throw new Error(`getChain: root entry '${params.rootId}' not found`);
      }
      const chain: ChainNodeEntry[] = nodes.map((n) => ({
        entry: toEntry(n.entry),
        depth: n.depth,
        edgeFromParent: n.edgeFromParent
          ? {
              citationType: n.edgeFromParent.citationType,
              direction: n.edgeFromParent.direction,
            }
          : null,
      }));
      return { root: toEntry(firstNode.entry), chain };
    },
  };
}

/**
 * The EDO capability as a tool sees it: each write is attributed at call time by the host's `attribution` function (the run scope's
 * acting principal, its requester and its run), so a tool never names or builds an attribution. Routes call the full capability with
 * their own route attribution.
 */
export function bindEdoToolCapability(
  edo: EdoCapability,
  attribution: () => WriteAttribution
): EdoToolCapability {
  return {
    hypothesize: async (params) => edo.hypothesize(params, attribution()),
    decide: async (params) => edo.decide(params, attribution()),
    recordOutcome: async (params) => edo.recordOutcome(params, attribution()),
    getChain: (params) => edo.getChain(params),
  };
}
