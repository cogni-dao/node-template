// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: app/schedules/presentation
 * Purpose: Shared labels for schedule configuration and run history.
 * Scope: Pure presentation; does not infer execution health.
 * Invariants: Unknown cadence retains its literal expression and timezone.
 * Side-effects: none
 * Links: https://cognidao.org/work/items/task.5353
 * @internal
 */
export const SCHEDULE_PRESETS = [
  { label: "Every minute", value: "* * * * *" },
  { label: "Every 2 minutes", value: "*/2 * * * *" },
  { label: "Every 5 minutes", value: "*/5 * * * *" },
  { label: "Every 10 minutes", value: "*/10 * * * *" },
  { label: "Every 15 minutes", value: "*/15 * * * *" },
  { label: "Every 30 minutes", value: "*/30 * * * *" },
  { label: "Hourly", value: "0 * * * *" },
  { label: "Daily at 9:00 AM", value: "0 9 * * *" },
  { label: "Daily at 6:00 PM", value: "0 18 * * *" },
  { label: "Weekly (Monday 9 AM)", value: "0 9 * * 1" },
];

export const TIMEZONES = [
  { label: "UTC", value: "UTC" },
  { label: "Eastern (US)", value: "America/New_York" },
  { label: "Pacific (US)", value: "America/Los_Angeles" },
  { label: "Central European", value: "Europe/Paris" },
  { label: "Manila", value: "Asia/Manila" },
];

export function cadence(cron: string) {
  return SCHEDULE_PRESETS.find((item) => item.value === cron)?.label ?? cron;
}
export function schedulePrompt(input: Record<string, unknown>): string {
  const messages = input.messages;
  if (!Array.isArray(messages)) return "";
  return messages
    .map((message: unknown) =>
      message && typeof message === "object" && "content" in message
        ? String(message.content ?? "")
        : ""
    )
    .filter(Boolean)
    .join("\n\n");
}
export function schedulePreview(input: Record<string, unknown>): string {
  const messages = input.messages;
  const first = Array.isArray(messages) ? messages[0] : undefined;
  return first && typeof first === "object" && "content" in first
    ? String(first.content ?? "")
    : "—";
}

export function scheduleModel(input: Record<string, unknown>): string {
  const ref = input.modelRef;
  if (
    ref &&
    typeof ref === "object" &&
    "modelId" in ref &&
    typeof ref.modelId === "string" &&
    ref.modelId
  ) {
    return ref.modelId;
  }
  return typeof input.model === "string" && input.model ? input.model : "—";
}
export function agentLabel(graphId: string) {
  return graphId.split(":").at(-1) ?? graphId;
}

const PAUSE_REASON_LABELS: Record<string, string> = {
  grant_expired:
    "Authorization lease expired. Click Enable or Resume to renew for 30 days.",
  grant_revoked:
    "Authorization grant was revoked. Delete and recreate this schedule to run it again.",
  insufficient_credits:
    "Paused because credits ran out. Add credits, then resume.",
  free_tier_not_eligible:
    "Free-tier models cannot run on schedules. Choose a paid or connected BYO model, then resume.",
  schedule_free_tier_not_allowed:
    "Free-tier models cannot run on schedules. Choose a paid or connected BYO model, then resume.",
  negative_balance:
    "Paused because the billing account balance is negative. Add credits, then resume.",
  invalid_schedule_input:
    "Paused due to an invalid configuration (missing model). Update the model, then resume.",
  owner_credential_inactive:
    "Paused because the owning agent's active key is missing or expired. Rotate or confirm a key, then resume.",
  principal_stopped:
    "Paused because the owning agent is stopped by an operator.",
  schedule_role_revoked:
    "Paused because the owning agent lacks an active schedule:manage grant.",
  org_suspended:
    "Paused because the billing organization is suspended.",
  org_disconnected:
    "Paused because the billing organization is disconnected.",
  bill_to_not_allowed:
    "Paused because this schedule is no longer authorized to charge its billing account.",
};

export function formatPauseReason(
  pausedReason: string | null | undefined,
  adminPaused = false
): string | null {
  const trimmed = pausedReason?.trim();
  if (!trimmed) {
    return adminPaused ? "Paused by operator." : null;
  }
  const known = PAUSE_REASON_LABELS[trimmed];
  if (known) return known;
  return adminPaused ? `Paused by operator: ${trimmed}` : trimmed;
}

export interface GrantLeaseSummary {
  readonly label: string;
  readonly tone: "normal" | "warning" | "expired";
  readonly showRenew: boolean;
}

const DAY_MS = 86_400_000;

export function formatGrantLease(
  grantExpiresAt: string | null | undefined,
  now: Date = new Date()
): GrantLeaseSummary | null {
  if (!grantExpiresAt) return null;
  const expiresMs = Date.parse(grantExpiresAt);
  if (Number.isNaN(expiresMs)) return null;
  const diffMs = expiresMs - now.getTime();
  if (diffMs <= 0) {
    return { label: "Lease expired", tone: "expired", showRenew: true };
  }
  const daysLeft = Math.ceil(diffMs / DAY_MS);
  if (daysLeft <= 7) {
    return {
      label: daysLeft === 1 ? "Lease ends in 1d" : `Lease ends in ${daysLeft}d`,
      tone: "warning",
      showRenew: true,
    };
  }
  return {
    label: `Lease ${daysLeft}d left`,
    tone: "normal",
    showRenew: false,
  };
}

export { formatRunTime as runTime } from "@cogni/scheduling/presentation";
