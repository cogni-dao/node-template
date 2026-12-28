// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/ai/chat/components/ChatComposerExtras`
 * Purpose: Provides composer toolbar extras for chat including model selection, graph selection, and voice input.
 * Scope: Smart component managing model selection state, localStorage persistence, and API data synchronization. Does not implement model fetching or localStorage utilities (delegates to hooks and preferences module).
 * Invariants: Validates localStorage preference against API models.
 * Side-effects: global (localStorage via preferences module), IO (API fetch via useModels hook)
 * Notes: Designed to be passed as composerLeft slot to kit Thread.
 * Links: ModelPicker component, GraphPicker component, useModels hook, model-preference module
 * @public
 */

"use client";

import type { GraphId, ModelRef } from "@cogni/ai-core";
import { useEffect, useState } from "react";
import {
	type GraphOption,
	GraphPicker,
} from "@/features/ai/components/GraphPicker";
import {
	CHATGPT_MODELS,
	type LlmBackend,
	ModelPicker,
} from "@/features/ai/components/ModelPicker";
import { useAgents } from "@/features/ai/hooks/useAgents";
import { useModels } from "@/features/ai/hooks/useModels";
import {
	setPreferredModelId,
	validatePreferredModel,
} from "@/features/ai/preferences/model-preference";

const FALLBACK_GRAPHS: readonly GraphOption[] = [
	{
		graphId: "langgraph:cogni" satisfies GraphId,
		name: "Cogni",
		description:
			"Node operator — reads goals and work, manages authorized recurring jobs",
	},
	{
		graphId: "langgraph:work-prioritizer" satisfies GraphId,
		name: "Work Prioritizer",
		description:
			"Triages open work: scores, goal links, status routes and cancels, or changes nothing",
	},
];

/** Default graph ID - exported for page initialization */
export const DEFAULT_GRAPH_ID: GraphId = "langgraph:cogni";

export interface ChatComposerExtrasProps {
	selectedModel: string;
	onModelChange: (ref: ModelRef) => void;
	defaultModelId: string;
	balance?: number;
	selectedGraph?: GraphId;
	onGraphChange?: (graphId: GraphId) => void;
}

export function ChatComposerExtras({
	selectedModel,
	onModelChange,
	defaultModelId,
	balance = 0,
	selectedGraph = DEFAULT_GRAPH_ID,
	onGraphChange,
}: Readonly<ChatComposerExtrasProps>) {
	const modelsQuery = useModels();
	const agentsQuery = useAgents();
	const availableGraphs: readonly GraphOption[] =
		agentsQuery.data?.agents && agentsQuery.data.agents.length > 0
			? agentsQuery.data.agents.map((a) => ({
					graphId: a.graphId as GraphId,
					name: a.name,
					description: a.description ?? "",
				}))
			: FALLBACK_GRAPHS;
	const hasAntigravityModels = Boolean(
		modelsQuery.data?.models.some((m) => m.ref.providerKey === "antigravity"),
	);
	const allowedProviders: readonly LlmBackend[] = hasAntigravityModels
		? ["openrouter", "chatgpt", "antigravity", "local"]
		: ["openrouter", "chatgpt", "local"];
	const [localModel, setLocalModel] = useState(selectedModel);
	const [selectedConnectionId, setSelectedConnectionId] = useState<
		string | undefined
	>(undefined);

	// Initialize from localStorage on mount, validate against API models
	useEffect(() => {
		if (modelsQuery.data) {
			// Valid model IDs = API models (platform, antigravity, local) + ChatGPT subscription models
			const modelIds = [
				...modelsQuery.data.models.map((m) => m.ref.modelId),
				...CHATGPT_MODELS.map((m) => m.id),
			];
			const validated = validatePreferredModel(modelIds, defaultModelId);
			const matchedModel = modelsQuery.data.models.find(
				(m) => m.ref.modelId === validated,
			);
			if (validated !== localModel) {
				setLocalModel(validated);
				if (
					matchedModel?.ref.providerKey === "antigravity" &&
					!selectedGraph.startsWith("antigravity:")
				) {
					onGraphChange?.("antigravity:agent" as GraphId);
				}
				onModelChange(
					matchedModel?.ref ?? { providerKey: "platform", modelId: validated },
				);
			}
		}
	}, [
		modelsQuery.data,
		defaultModelId,
		localModel,
		selectedGraph,
		onGraphChange,
		onModelChange,
	]);

	const handleModelChange = (ref: ModelRef) => {
		setLocalModel(ref.modelId);
		setSelectedConnectionId(ref.connectionId);
		setPreferredModelId(ref.modelId);
		if (
			ref.providerKey === "antigravity" &&
			!selectedGraph.startsWith("antigravity:")
		) {
			onGraphChange?.("antigravity:agent" as GraphId);
		} else if (
			(ref.providerKey === "platform" ||
				ref.providerKey === "openai-compatible") &&
			(selectedGraph.startsWith("antigravity:") ||
				selectedGraph.startsWith("codex:"))
		) {
			onGraphChange?.(DEFAULT_GRAPH_ID);
		} else if (
			ref.providerKey === "codex" &&
			selectedGraph.startsWith("antigravity:")
		) {
			onGraphChange?.(DEFAULT_GRAPH_ID);
		}
		onModelChange(ref);
	};

	const handleGraphChange = (graphId: GraphId) => {
		onGraphChange?.(graphId);
		if (graphId.startsWith("antigravity:")) {
			const agModel = modelsQuery.data?.models.find(
				(m) => m.ref.providerKey === "antigravity",
			);
			if (agModel) {
				handleModelChange(agModel.ref);
			}
		} else if (graphId.startsWith("codex:")) {
			handleModelChange({
				providerKey: "codex",
				modelId: CHATGPT_MODELS[0].id,
			});
		} else if (graphId.startsWith("langgraph:")) {
			const activeModel = modelsQuery.data?.models.find(
				(m) => m.ref.modelId === localModel,
			);
			if (activeModel?.ref.providerKey === "antigravity") {
				const fallback =
					modelsQuery.data?.defaultRef ??
					modelsQuery.data?.models.find(
						(m) => m.ref.providerKey !== "antigravity",
					)?.ref;
				if (fallback) handleModelChange(fallback);
			}
		}
	};

	return (
		<div className="flex items-center gap-1">
			<ModelPicker
				models={modelsQuery.data?.models ?? []}
				value={localModel}
				onValueChange={handleModelChange}
				disabled={modelsQuery.isLoading || modelsQuery.isError}
				balance={balance}
				selectedConnectionId={selectedConnectionId}
				allowedProviders={allowedProviders}
			/>
			<GraphPicker
				graphs={availableGraphs}
				value={selectedGraph}
				onValueChange={handleGraphChange}
				disabled={!onGraphChange}
			/>
		</div>
	);
}
