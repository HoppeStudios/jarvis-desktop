import { THINKING_LEVELS, type ModelBinding, type ThinkingLevel } from "./types.js";

/** Legacy agy catalog: one full model ID per supported reasoning level. */
export function antigravityVariant(id: string): { modelId: string; level: ThinkingLevel } | undefined {
  const match = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/.exec(id);
  return match && match[1] && match[2]
    ? { modelId: match[1], level: match[2] === "none" ? "off" : match[2] as ThinkingLevel }
    : undefined;
}

/** Only group matching provider-labelled variants, never unrelated -high routes. */
export function groupAntigravityModels(models: readonly ModelBinding[]): ModelBinding[] {
  const result = new Map<string, ModelBinding>();
  for (const binding of models) {
    const variant = antigravityVariant(binding.id);
    const label = /^(.+?) \((none|minimal|low|medium|high|xhigh|max)\)$/i.exec(binding.alias ?? "");
    const effort = label?.[2]?.toLowerCase();
    if (!variant || !label || variant.level !== (effort === "none" ? "off" : effort)) {
      const current = result.get(binding.id);
      result.set(binding.id, current && !binding.thinkingLevels.length
        ? { ...binding, thinkingLevels: current.thinkingLevels, defaultThinkingLevel: current.defaultThinkingLevel }
        : binding);
      continue;
    }
    const current = result.get(variant.modelId);
    result.set(variant.modelId, {
      ...(current ?? { ...binding, id: variant.modelId, alias: label[1], defaultThinkingLevel: variant.level }),
      thinkingLevels: THINKING_LEVELS.filter(level => level === variant.level || current?.thinkingLevels.includes(level)),
    });
  }
  return [...result.values()].map(binding => binding.thinkingLevels.length
    ? binding : { ...binding, thinkingLevels: ["off"] });
}

/** Read old session/default selections without changing persisted IDs. */
export function antigravitySelection(models: readonly ModelBinding[], id: string) {
  const grouped = groupAntigravityModels(models);
  const exact = grouped.find(binding => binding.id === id);
  if (exact) return { binding: exact, legacyLevel: undefined };
  const variant = antigravityVariant(id);
  if (!variant) return undefined;
  const binding = grouped.find(row => row.id === variant.modelId && row.thinkingLevels.includes(variant.level));
  return binding ? { binding, legacyLevel: variant.level } : undefined;
}
