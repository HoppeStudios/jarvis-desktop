import type { Mode, PlanningState } from "@pi-desktop/shared";

/**
 * Which sessions the plan proposal pipeline (ADR 0053) speaks for
 * (ADR mode-definitions).
 *
 * The pipeline owns the mode of Agent and Plan sessions: entering Plan,
 * submitting a proposal and resolving it move the session between the two.
 * Goal runs as a staged mode and user modes have no proposal, yet host-core
 * still answers `planning` for every session that is not in Agent. That
 * answer must not show Plan-style planning copy for those sessions and must
 * not rename them to `plan`. A legacy Goal proposal that still awaits
 * approval keeps its approval state so it can be resolved.
 */
export function planningOwnsMode(mode: Mode | undefined): boolean {
  return mode === undefined || mode === "agent" || mode === "plan";
}

/** The planning state the renderer shows for a session in `mode`. */
export function visiblePlanningState(
  mode: Mode | undefined,
  hostState: PlanningState,
  proposalPending: boolean,
): PlanningState {
  if (planningOwnsMode(mode) || hostState === "inactive") return hostState;
  return hostState === "awaiting_approval" && proposalPending ? "awaiting_approval" : "inactive";
}

/**
 * An approved legacy Goal proposal returns to Agent — but only when the
 * approval is a transition this renderer just observed.
 *
 * host-core keeps `goal` as the session mode until the run closes, and a
 * retained approved checkpoint stays approved forever. Renaming on retained
 * state therefore wrote `agent` on every `plans.changed` and every session
 * restore while the Host kept answering `goal`: the sidebar flickered between
 * the two and the mode selector fought the user. Evidence of an approval we
 * never saw is not evidence — the Host's own session read settles it.
 *
 * `plan` is never demoted here either: host-core owns the Plan mode and
 * already writes `mode = 'agent'` itself when a plan resolves
 * (crates/host-core/src/plans/approval.rs), and the renderer refreshes on
 * `inactive` (events-slice). A bare `inactive` read is only the absence of a
 * negotiation, so rewriting Plan to Agent locally would snap the mode chip
 * back behind the user's back.
 */
export function modeAfterPlanningUpdate(
  mode: Mode | undefined,
  hostState: PlanningState,
  projectedMode: () => Mode,
  approvalJustGranted?: boolean,
): Mode {
  // Plan is owned by the Host: a bare `inactive` read is not a demotion.
  if (mode === "plan" && hostState === "inactive") return mode;
  if (mode === undefined || planningOwnsMode(mode)) return projectedMode();
  if (mode === "goal" && approvalJustGranted === true && hostState === "inactive") return "agent";
  return mode;
}
