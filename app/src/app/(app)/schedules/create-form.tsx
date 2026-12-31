// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: app/schedules/create-form
 * Purpose: Configure an agent, prompt, cadence and timezone using existing schedule creation.
 * Scope: Form UI and catalog reads; does not schedule execution itself.
 * Invariants: Catalog availability affects this form only; explicit cadence/timezone confirmation.
 * Side-effects: IO (catalog and creation requests)
 * Links: https://cognidao.org/work/items/task.5353
 * @internal
 */
"use client";
import type { ModelRef } from "@cogni/ai-core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
	Button,
	Input,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components";
import {
	CHATGPT_MODELS,
	type LlmBackend,
	ModelPicker,
} from "@/features/ai/components/ModelPicker";
import {
	agentSupportsProvider,
	allowedBackendsForAgent,
	hasCliAgent,
	pickCompatibleModelRef,
} from "@/features/ai/harness-compatibility";
import { useAgents } from "@/features/ai/hooks/useAgents";
import { useByoConnectionStatuses } from "@/features/ai/hooks/useByoConnectionStatuses";
import { useModels } from "@/features/ai/hooks/useModels";
import { createSchedule } from "./_api/createSchedule";
import { SCHEDULE_PRESETS, TIMEZONES } from "./presentation";

export function CreateScheduleForm({
	onClose,
	onPendingChange,
}: {
	onClose: () => void;
	onPendingChange: (pending: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const [prompt, setPrompt] = useState("");
	const [agent, setAgent] = useState("");
	const [cron, setCron] = useState("");
	const [timezone, setTimezone] = useState("UTC");
	const [modelRef, setModelRef] = useState<ModelRef | null>(null);
	const agents = useAgents();
	const models = useModels();
	const byoStatuses = useByoConnectionStatuses();
	const availableAgents = agents.data?.agents ?? [];
	const selectedAgent = availableAgents.find((a) => a.graphId === agent);
	const schedulableModels = useMemo(
		() =>
			(models.data?.models ?? []).filter(
				(m) =>
					!(m.ref.providerKey === "platform" && !m.requiresPlatformCredits),
			),
		[models.data?.models],
	);
	const selectedModel =
		modelRef ??
		(models.data?.defaultRef &&
		schedulableModels.some(
			(m) =>
				m.ref.providerKey === models.data?.defaultRef?.providerKey &&
				m.ref.modelId === models.data?.defaultRef?.modelId,
		)
			? models.data.defaultRef
			: schedulableModels[0]?.ref);
	const handleAgentChange = (nextGraphId: string) => {
		setAgent(nextGraphId);
		const nextAgent = availableAgents.find((a) => a.graphId === nextGraphId);
		if (!nextAgent) return;
		const currentProvider = selectedModel?.providerKey;
		if (
			currentProvider &&
			agentSupportsProvider(nextAgent.supportedHarnesses, currentProvider)
		) {
			return;
		}
		setModelRef(
			pickCompatibleModelRef({
				supportedHarnesses: nextAgent.supportedHarnesses,
				apiModels: schedulableModels,
				connections: byoStatuses.data,
				chatGptModels: CHATGPT_MODELS,
			}),
		);
	};
	const handleModelChange = (nextRef: ModelRef) => {
		setModelRef(nextRef);
	};
	const create = useMutation({
		mutationFn: createSchedule,
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ["schedules"] });
			onPendingChange(false);
			onClose();
		},
		onSettled: () => onPendingChange(false),
	});
	const catalogError = agents.error ?? models.error;
	const cliAgentAvailable = hasCliAgent(availableAgents);
	const hasAntigravityModels = Boolean(
		models.data?.models.some((m) => m.ref.providerKey === "antigravity"),
	);
	const allowedProviders = useMemo<readonly LlmBackend[]>(
		() =>
			allowedBackendsForAgent(
				selectedAgent?.supportedHarnesses,
				hasAntigravityModels && cliAgentAvailable,
			),
		[
			selectedAgent?.supportedHarnesses,
			hasAntigravityModels,
			cliAgentAvailable,
		],
	);
	const modelCompatible = selectedModel
		? agentSupportsProvider(
				selectedAgent?.supportedHarnesses,
				selectedModel.providerKey,
			)
		: false;
	const needsConnection =
		(selectedModel?.providerKey === "antigravity" ||
			selectedModel?.providerKey === "codex") &&
		!selectedModel?.connectionId;
	const canCreate =
		prompt.trim() &&
		agent &&
		cron &&
		selectedModel &&
		modelCompatible &&
		!needsConnection &&
		!catalogError &&
		schedulableModels.length > 0;
	return (
		<form
			className="rounded-lg border bg-card p-6"
			onSubmit={(event) => {
				event.preventDefault();
				if (create.isPending || !canCreate || !selectedModel) return;
				onPendingChange(true);
				create.mutate({
					graphId: agent,
					input: {
						messages: [{ role: "user", content: prompt.trim() }],
						modelRef: selectedModel,
					},
					cron,
					timezone,
				});
			}}
		>
			<h2 className="mb-4 font-semibold text-lg">New Schedule</h2>
			{(agents.isLoading || models.isLoading) && (
				<output className="mb-4 block text-sm">
					Loading creation options…
				</output>
			)}
			{catalogError && (
				<div role="alert" className="mb-4 text-sm">
					Creation options are unavailable. Existing schedules remain
					accessible.{" "}
					<Button
						type="button"
						variant="ghost"
						onClick={() => {
							void agents.refetch();
							void models.refetch();
						}}
					>
						Try again
					</Button>
				</div>
			)}
			<div className="grid gap-4 md:grid-cols-2">
				<div className="space-y-2 md:col-span-2">
					<label htmlFor="schedule-prompt" className="font-medium text-sm">
						Prompt
					</label>
					<Input
						id="schedule-prompt"
						required
						value={prompt}
						onChange={(event) => setPrompt(event.target.value)}
						placeholder="Enter the prompt for this scheduled run..."
					/>
				</div>
				<div className="space-y-2">
					<label htmlFor="schedule-agent" className="font-medium text-sm">
						Agent
					</label>
					<Select value={agent} onValueChange={handleAgentChange}>
						<SelectTrigger id="schedule-agent">
							<SelectValue
								placeholder={
									agents.isLoading ? "Loading agents…" : "Select an agent"
								}
							/>
						</SelectTrigger>
						<SelectContent>
							{availableAgents.map((item) => (
								<SelectItem key={item.graphId} value={item.graphId}>
									{item.name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{agents.isSuccess && availableAgents.length === 0 && (
						<p className="text-muted-foreground text-sm">
							No agents are available yet.
						</p>
					)}
				</div>
				<div className="space-y-2">
					<p className="font-medium text-sm">Model</p>
					<ModelPicker
						models={schedulableModels}
						value={selectedModel?.modelId ?? ""}
						onValueChange={handleModelChange}
						disabled={models.isLoading || !schedulableModels.length}
						selectedConnectionId={selectedModel?.connectionId}
						allowedProviders={allowedProviders}
					/>
					<p className="text-muted-foreground text-xs">
						Scheduled runs require a paid platform model with credits or a
						connected BYO provider, and use a renewable 30-day authorization
						lease.
					</p>
					{needsConnection && (
						<p className="text-muted-foreground text-xs">
							Connect{" "}
							{selectedModel?.providerKey === "antigravity"
								? "Antigravity"
								: "ChatGPT"}{" "}
							in{" "}
							<a href="/profile" className="underline">
								Profile
							</a>{" "}
							before creating this schedule.
						</p>
					)}
				</div>
				<div className="space-y-2">
					<label htmlFor="schedule-frequency" className="font-medium text-sm">
						Frequency
					</label>
					<Select value={cron} onValueChange={setCron}>
						<SelectTrigger id="schedule-frequency">
							<SelectValue placeholder="Select frequency" />
						</SelectTrigger>
						<SelectContent>
							{SCHEDULE_PRESETS.map((item) => (
								<SelectItem key={item.value} value={item.value}>
									{item.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<div className="space-y-2">
					<label htmlFor="schedule-timezone" className="font-medium text-sm">
						Timezone
					</label>
					<Select value={timezone} onValueChange={setTimezone}>
						<SelectTrigger id="schedule-timezone">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{TIMEZONES.map((item) => (
								<SelectItem key={item.value} value={item.value}>
									{item.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			</div>
			{create.error && (
				<p role="alert" className="text-destructive text-sm">
					{create.error.message}
				</p>
			)}
			<div className="mt-4 flex items-end">
				<Button type="submit" disabled={!canCreate || create.isPending}>
					{create.isPending ? "Creating..." : "Create Schedule"}
				</Button>
			</div>
		</form>
	);
}
