import type { GlobalPermissionMode, PermissionMode } from "@pi-desktop/shared";

/**
 * The modes a Plan/Goal approval may hand back. `allow-everything` is
 * deliberately excluded: the host denies Write/Edit/plugins inside a contract
 * mode above every permission mode, so an approval can never grant it.
 */
export type ApprovalPermissionMode = Extract<
  GlobalPermissionMode,
  "ask" | "accept-edits" | "auto"
>;

export const PLAN_APPROVAL_FALLBACK_MODE: ApprovalPermissionMode = "ask";

function isApprovalMode(value: unknown): value is ApprovalPermissionMode {
  return value === "ask" || value === "accept-edits" || value === "auto";
}

export function readPlanApprovalMode(
  permissionMode?: PermissionMode,
  defaultPermissionMode?: GlobalPermissionMode,
): ApprovalPermissionMode {
  if (isApprovalMode(permissionMode)) return permissionMode;
  return isApprovalMode(defaultPermissionMode)
    ? defaultPermissionMode
    : PLAN_APPROVAL_FALLBACK_MODE;
}