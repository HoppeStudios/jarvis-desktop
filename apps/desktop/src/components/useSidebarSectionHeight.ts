import { useCallback, useEffect, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { SIDEBAR_RESIZE_STEP } from "../lib/sidebar-resize.ts";

type SidebarSectionResizeState = {
  pointerId: number;
  startY: number;
  startHeight: number;
  currentHeight: number;
  handle: HTMLDivElement;
};

/**
 * Marks the document while a sidebar list separator is dragged, so the whole
 * window shows the row-resize cursor instead of whatever sits under it.
 */
const SECTION_RESIZE_ATTRIBUTE = "data-sidebar-section-resizing";

/**
 * Height of one sidebar list section, driven by its own separator.
 *
 * Both the pinned list and the Recent list are resizable this way, and the two
 * heights are independent: each section owns a persisted preference, so a
 * dragged separator survives a restart and a double-click restores that
 * section's default. Dragging down grows the list, dragging up shrinks it.
 *
 * The hook owns the pointer bookkeeping only. The separator element itself
 * stays with the section that renders it, which keeps its label, aria values
 * and styling next to the list it describes.
 */
export function useSidebarSectionHeight({
  clamp,
  load,
  save,
  defaultValue,
  min,
  max,
}: {
  clamp: (value: number) => number;
  load: () => number;
  save: (value: number) => void;
  defaultValue: number;
  min: number;
  max: number;
}) {
  const [height, setHeight] = useState(load);
  const [resizing, setResizing] = useState(false);
  const stateRef = useRef<SidebarSectionResizeState | null>(null);

  const finish = useCallback((commit: boolean) => {
    const state = stateRef.current;
    if (!state) return;
    stateRef.current = null;
    document.documentElement.removeAttribute(SECTION_RESIZE_ATTRIBUTE);
    // A cancelled drag restores the stored height instead of keeping the
    // in-flight value the caller never committed.
    const next = commit ? state.currentHeight : load();
    setHeight(next);
    if (commit) save(next);
    if (state.handle.hasPointerCapture(state.pointerId)) {
      state.handle.releasePointerCapture(state.pointerId);
    }
    setResizing(false);
  }, [load, save]);

  /* A section removed mid-drag must not leave the drag cursor set. */
  useEffect(() => () => {
    if (!stateRef.current) return;
    stateRef.current = null;
    document.documentElement.removeAttribute(SECTION_RESIZE_ATTRIBUTE);
  }, []);

  const start = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || stateRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    const startHeight = clamp(height);
    stateRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight,
      currentHeight: startHeight,
      handle: event.currentTarget,
    };
    setResizing(true);
    document.documentElement.setAttribute(SECTION_RESIZE_ATTRIBUTE, "true");
    event.currentTarget.setPointerCapture(event.pointerId);
  }, [clamp, height]);

  const move = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const state = stateRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    // Dragging down grows the list; dragging up shrinks it.
    state.currentHeight = clamp(
      state.startHeight + (event.clientY - state.startY),
    );
    setHeight(state.currentHeight);
  }, [clamp]);

  const end = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (stateRef.current?.pointerId !== event.pointerId) return;
    finish(true);
  }, [finish]);

  const cancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (stateRef.current?.pointerId !== event.pointerId) return;
    finish(false);
  }, [finish]);

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const current = clamp(height);
    const next = event.key === "Home"
      ? min
      : event.key === "End"
        ? max
        : current + (event.key === "ArrowDown" ? SIDEBAR_RESIZE_STEP : -SIDEBAR_RESIZE_STEP);
    const clamped = clamp(next);
    if (clamped === current) return;
    setHeight(clamped);
    save(clamped);
  }, [clamp, height, max, min, save]);

  const reset = useCallback(() => {
    if (stateRef.current) finish(false);
    setHeight(defaultValue);
    save(defaultValue);
  }, [defaultValue, finish, save]);

  return { height, resizing, start, move, end, cancel, onKeyDown, reset };
}