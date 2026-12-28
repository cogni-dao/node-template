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
import { useEffect, useMemo, useState } from "react";
import {
	type GraphOption,
	GraphPicker,
} from "@/features/ai/components/GraphPicker";
import {
	CHATGPT_MODELS,
	type LlmBackend,
	ModelPicker,
} from "@/features/ai/components/ModelPicker";
import {
	agentSupportsProvider,
	connectionIdForProvider,
	hasCliAgent,
	pickCompatibleAgentId,
	pickCompatibleModelRef,
} from "@/features/ai/harness-compatibility";
import { useAgents } from "@/features/ai/hooks/useAgents";
import { useByoConnectionStatuses } from "@/features/ai/hooks/useByoConnectionStatuses";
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
	const byoStatuses = useByoConnectionStatuses();
	const agentList = agentsQuery.data?.agents;
	const availableGraphs: readonly GraphOption[] =
		agentList && agentList.length > 0
			? agentList.map((a) => ({
					graphId: a.graphId as GraphId,
					name: a.name,
					description: a.description ?? "",
				}))
			: FALLBACK_GRAPHS;
	const cliAgentAvailable = hasCliAgent(agentList);
	const hasAntigravityModels = Boolean(
		modelsQuery.data?.models.some((m) => m.ref.providerKey === "antigravity"),
	);
	const allowedProviders = useMemo<readonly LlmBackend[]>(
		() =>
			hasAntigravityModels && cliAgentAvailable
				? ["openrouter", "chatgpt", "antigravity", "local"]
				: ["openrouter", "chatgpt", "local"],
		[hasAntigravityModels, cliAgentAvailable],
	);
	const [localModel, setLocalModel] = useState(selectedModel);
	const [selectedConnectionId, setSelectedConnectionId] = useState<
		string | undefined
	>(undefined);

	// Initialize from localStorage on mount, validate against API models and loaded agents
	useEffect(() => {
		if (!modelsQuery.data) return;
		const allowSavedAntigravity = !agentsQuery.isSuccess || cliAgentAvailable;
		const eligibleApiModels = allowSavedAntigravity
			? modelsQuery.data.models
			: modelsQuery.data.models.filter(
					(m) => m.ref.providerKey !== "antigravity",
				);
		// Valid model IDs = eligible API models + ChatGPT subscription models
		const modelIds = [
			...eligibleApiModels.map((m) => m.ref.modelId),
			...CHATGPT_MODELS.map((m) => m.id),
		];
		const validated = validatePreferredModel(modelIds, defaultModelId);
		const matchedModel = eligibleApiModels.find(
			(m) => m.ref.modelId === validated,
		);
		const isChatGptModel = CHATGPT_MODELS.some((m) => m.id === validated);
		if (validated !== localModel) {
			setLocalModel(validated);
			const baseRef: ModelRef =
				matchedModel?.ref ??
				(isChatGptModel
					? { providerKey: "codex", modelId: validated }
					: { providerKey: "platform", modelId: validated });
			const hydratedConnectionId =
				baseRef.connectionId ??
				connectionIdForProvider(baseRef.providerKey, byoStatuses.data);
			const resolvedRef: ModelRef = hydratedConnectionId
				? { ...baseRef, connectionId: hydratedConnectionId }
				: baseRef;
			setSelectedConnectionId(resolvedRef.connectionId);
			onModelChange(resolvedRef);
			if (agentList && agentList.length > 0 && onGraphChange) {
				const nextGraph = pickCompatibleAgentId(
					agentList,
					selectedGraph,
					resolvedRef.providerKey,
				) as GraphId;
				if (nextGraph !== selectedGraph) onGraphChange(nextGraph);
			}
		} else if (agentList && agentList.length > 0 && onGraphChange) {
			const currentProvider =
				matchedModel?.ref.providerKey ??
				(isChatGptModel ? "codex" : "platform");
			const nextGraph = pickCompatibleAgentId(
				agentList,
				selectedGraph,
				currentProvider,
			) as GraphId;
			if (nextGraph !== selectedGraph) onGraphChange(nextGraph);
		}
	}, [
		modelsQuery.data,
		agentsQuery.isSuccess,
		cliAgentAvailable,
		byoStatuses.data,
		defaultModelId,
		localModel,
		onModelChange,
		onGraphChange,
		agentList,
		selectedGraph,
	]);

	const handleModelChange = (ref: ModelRef) => {
		setLocalModel(ref.modelId);
		setSelectedConnectionId(ref.connectionId);
		setPreferredModelId(ref.modelId);
		onModelChange(ref);
		if (onGraphChange && agentList && agentList.length > 0) {
			const nextGraph = pickCompatibleAgentId(
				agentList,
				selectedGraph,
				ref.providerKey,
			) as GraphId;
			if (nextGraph !== selectedGraph) onGraphChange(nextGraph);
		}
	};

	const handleGraphChange = (graphId: GraphId) => {
		onGraphChange?.(graphId);
		const target = agentList?.find((a) => a.graphId === graphId);
		if (!target) return;
		const matched = modelsQuery.data?.models.find(
			(m) => m.ref.modelId === localModel,
		);
		const currentProvider =
			matched?.ref.providerKey ??
			(CHATGPT_MODELS.some((m) => m.id === localModel) ? "codex" : "platform");
		if (agentSupportsProvider(target.supportedHarnesses, currentProvider)) {
			return;
		}
		const nextRef = pickCompatibleModelRef({
			supportedHarnesses: target.supportedHarnesses,
			apiModels: modelsQuery.data?.models ?? [],
			connections: byoStatuses.data,
			chatGptModels: CHATGPT_MODELS,
		});
		if (nextRef) {
			setLocalModel(nextRef.modelId);
			setSelectedConnectionId(nextRef.connectionId);
			setPreferredModelId(nextRef.modelId);
			onModelChange(nextRef);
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
