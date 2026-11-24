/** A call-scoped route, never a change to persisted/system microphone settings. */
export type LiveVirtualInput = { kind: "virtual-cable"; label: string };

export function isLiveVirtualInput(raw: unknown): raw is LiveVirtualInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const value = raw as Record<string, unknown>;
  return Object.keys(value).length === 2 && value.kind === "virtual-cable" &&
    typeof value.label === "string" && value.label.length <= 240 &&
    /^CABLE Output \([^\r\n\x00-\x1f]+\)$/.test(value.label);
}
