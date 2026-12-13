import { sessionFindQuery, findSessionMetadata } from "./mcp-session-find";
import type { McpControlOperation, McpJsonSchema } from "./mcp-control";
import type { LanOrganization } from "./lan-webui/organization";

export const archiveOperation: McpControlOperation = {
  id: "session/archive", channel: "internal:session-archive", risk: "write",
  description: "Archive one session in the sidebar without stopping its active turn.",
  argumentShape: ["sessionId"],
};

export function archiveTool(
  objectSchema: (properties: Record<string, McpJsonSchema>, required: string[]) => McpJsonSchema,
  stringSchema: (description?: string) => McpJsonSchema,
) {
  return {
    name: "pi_session_archive", description: archiveOperation.description,
    inputSchema: objectSchema({ sessionId: stringSchema("Session id.") }, ["sessionId"]),
    operationId: archiveOperation.id,
    toArgs: (input: Record<string, unknown>) => [input.sessionId],
  };
}

/** Presentation-only mutation through the shared catalog owner; never touches runtime state. */
export async function archiveSession(
  args: readonly unknown[], organization: Pick<LanOrganization, "read" | "patch">,
  inventory: () => Promise<unknown>,
): Promise<{ sessionId: string; archived: true }> {
  const sessionId = args[0];
  if (args.length !== 1 || typeof sessionId !== "string" || !sessionId.trim() || sessionId !== sessionId.trim()) {
    throw Object.assign(new Error("One non-empty sessionId is required"), { code: "INVALID_PARAMS" });
  }
  const value = await inventory();
  const sessions = (value as { sessions?: Array<{ id?: string }> } | null)?.sessions;
  if (!Array.isArray(sessions) || !sessions.some(session => session.id === sessionId)) {
    throw Object.assign(new Error("Session not found"), { code: "NOT_FOUND" });
  }
  organization.patch({ kind: "session", key: sessionId, patch: { archived: true } }, true);
  if (organization.read().sessionMeta[sessionId]?.archived !== true) {
    throw new Error("Session archive readback failed");
  }
  return { sessionId, archived: true };
}


/** Internal inventory-backed session metadata operations share one narrow boundary. */
export function sessionMetadataOperations(hasInventory: boolean, hasOrganization: boolean): McpControlOperation[] {
  if (!hasInventory) return [];
  return [
    ...(hasOrganization ? [archiveOperation] : []),
    { id: "session/find", channel: "internal:session-find", risk: "read",
      description: "Find approximate chat titles across one native metadata inventory, without paging, transcripts, navigation or live-status claims.", argumentShape: ["query"] },
  ];
}

export async function invokeSessionMetadata(
  operationId: string, args: readonly unknown[], organization: Pick<LanOrganization, "read" | "patch"> | undefined,
  inventory: () => Promise<unknown>, preferences: () => unknown,
): Promise<unknown> {
  if (operationId === "session/archive" && organization) return archiveSession(args, organization, inventory);
  const query = sessionFindQuery(args);
  return findSessionMetadata(await inventory(), query, preferences());
}
