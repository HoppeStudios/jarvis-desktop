export type ComposerSteeringShortcut = "Enter" | "Alt+Enter" | null;

/** Resolve the same shortcut for the editor and the Send button's hint. */
export function composerSteeringShortcut({
  runActive,
  steeringAllowed,
  enterToSend,
  enterToSteer,
}: {
  runActive: boolean;
  steeringAllowed: boolean;
  enterToSend: boolean;
  enterToSteer?: boolean;
}): ComposerSteeringShortcut {
  if (!runActive || !steeringAllowed) return null;
  return enterToSend && enterToSteer === true ? "Enter" : "Alt+Enter";
}
