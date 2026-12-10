import {
  AutonomyLevel,
  DroidInteractionMode,
  ReasoningEffort,
  type DroidSession,
  type ModelInfo,
} from "./droid-sdk.cjs";
import type { ProviderCatalog, ProviderConfigState } from "@getpaseo/plugin/server/provider";
import { billingPool, type StandardUsage } from "./pools";

export const modes = [
  { id: "ask", label: "Ask", description: "Ask before actions" },
  { id: "spec", label: "Spec", description: "Plan before implementation" },
  { id: "auto-low", label: "Auto low", description: "File edits and read-only commands" },
  { id: "auto-medium", label: "Auto medium", description: "Reversible development commands" },
  { id: "auto-high", label: "Auto high", description: "Commands without approval prompts", isUnattended: true },
];

export function modeSettings(mode = "ask") {
  if (!modes.some((entry) => entry.id === mode)) throw new Error(`Unknown Droid mode: ${mode}`);
  return {
    interactionMode: mode === "spec" ? DroidInteractionMode.Spec : DroidInteractionMode.Auto,
    autonomyLevel: mode === "auto-low" ? AutonomyLevel.Low
      : mode === "auto-medium" ? AutonomyLevel.Medium
      : mode === "auto-high" ? AutonomyLevel.High : AutonomyLevel.Off,
  };
}

/** Honor the session's organization policy; older CLI versions omit this list. */
export function sessionModes(settings: Pick<DroidSession["settings"], "availableAutonomyLevels">) {
  const levels = settings.availableAutonomyLevels;
  return levels === undefined ? modes : modes.filter((entry) => levels.includes(modeSettings(entry.id).autonomyLevel));
}

export function reasoning(value?: string): ReasoningEffort | undefined {
  if (value === undefined) return undefined;
  if (!Object.values(ReasoningEffort).includes(value as ReasoningEffort))
    throw new Error(`Unknown Droid reasoning effort: ${value}`);
  return value as ReasoningEffort;
}

function localTime(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const VENDOR_LABELS: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI", google: "Google", xai: "xAI", factory: "Factory" };

function vendorLabel(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  return VENDOR_LABELS[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** Keep each vendor's models adjacent (vendors in first-seen order), as Droid's own picker groups them. */
function groupByVendor(models: ModelInfo[]): ModelInfo[] {
  const order = new Map<string, number>();
  for (const model of models) {
    const key = model.modelProvider ?? "";
    if (!order.has(key)) order.set(key, order.size);
  }
  return models
    .map((model, index) => ({ model, index, rank: order.get(model.modelProvider ?? "") ?? 0 }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.model);
}

/**
 * With `standard` unavailable, Standard-pool models are marked not selectable.
 * Paseo's picker hides such models (it has no greyed-out state), but they stay in
 * this catalog, so a session already on one can still be opened.
 */
export function presentCatalog(models: ModelInfo[], standard?: StandardUsage): ProviderCatalog {
  const blocked = standard?.status === "unavailable" ? standard : undefined;
  return {
    models: groupByVendor(models.filter((model) => !model.disabled)).map((model) => {
      const multiplier = typeof model.tokenMultiplier === "number" && Number.isFinite(model.tokenMultiplier) && model.tokenMultiplier >= 0
        ? model.tokenMultiplier : undefined;
      const unavailable = blocked !== undefined && billingPool(model) === "standard";
      return {
        id: model.id,
        label: multiplier === undefined ? model.displayName : `${model.displayName} · ${multiplier}×`,
        ...(unavailable ? {
          isSelectable: false,
          description: blocked.resetAt
            ? `Standard usage limit reached. Available again ${localTime(blocked.resetAt)}.`
            : "Standard usage limit reached.",
        } : vendorLabel(model.modelProvider) === undefined ? {} : { description: vendorLabel(model.modelProvider) }),
        thinkingOptions: model.supportedReasoningEfforts.map((id) => ({ id, label: id })),
        defaultThinkingOptionId: model.defaultReasoningEffort,
        metadata: {
          displayName: model.displayName,
          noImageSupport: model.noImageSupport ?? false,
          ...(multiplier === undefined ? {} : { tokenMultiplier: multiplier }),
        },
      };
    }),
    modes,
    defaultMode: "ask",
  };
}

export function configState(native: Pick<DroidSession, "settings">, catalog: ProviderCatalog): ProviderConfigState {
  const settings = native.settings;
  const mode = settings.interactionMode === DroidInteractionMode.Spec ? "spec"
    : settings.autonomyLevel === AutonomyLevel.Off ? "ask" : `auto-${settings.autonomyLevel}`;
  const model = catalog.models.find((entry) => entry.id === settings.modelId);
  return {
    model: settings.modelId,
    mode,
    thinkingOption: settings.reasoningEffort,
    models: catalog.models,
    modes: sessionModes(settings),
    thinkingOptions: model?.thinkingOptions ?? [],
    settings: [],
  };
}
