import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  SIDEBAR_PINNED_HEIGHT_DEFAULT,
  SIDEBAR_PINNED_HEIGHT_KEY,
  SIDEBAR_PINNED_HEIGHT_MAX,
  SIDEBAR_PINNED_HEIGHT_MIN,
  SIDEBAR_RECENT_HEIGHT_DEFAULT,
  SIDEBAR_RECENT_HEIGHT_KEY,
  SIDEBAR_RECENT_HEIGHT_MAX,
  SIDEBAR_RECENT_HEIGHT_MIN,
  clampSidebarPinnedHeight,
  clampSidebarRecentHeight,
  loadSidebarPinnedHeight,
  loadSidebarRecentHeight,
} from "../src/lib/sidebar-preferences.ts";

const here = dirname(fileURLToPath(import.meta.url));
const sidebarSource = readFileSync(join(here, "../src/components/Sidebar.tsx"), "utf8");
const recentSectionSource = readFileSync(
  join(here, "../src/components/SidebarRecentSessionsSection.tsx"),
  "utf8",
);
const resizeHookSource = readFileSync(
  join(here, "../src/components/useSidebarSectionHeight.ts"),
  "utf8",
);
const sidebarCss = readFileSync(join(here, "../src/styles/sidebar-threads.css"), "utf8");

test("pinned height constants keep a usable range around the default", () => {
  assert.equal(SIDEBAR_PINNED_HEIGHT_KEY, "pi.desktop.sidebarPinnedHeight");
  assert.equal(SIDEBAR_PINNED_HEIGHT_MIN, 60);
  assert.equal(SIDEBAR_PINNED_HEIGHT_DEFAULT, 233);
  assert.equal(SIDEBAR_PINNED_HEIGHT_MAX, 600);
});

test("clampSidebarPinnedHeight clamps to the range and repairs non-finite input", () => {
  assert.equal(clampSidebarPinnedHeight(30), SIDEBAR_PINNED_HEIGHT_MIN);
  assert.equal(clampSidebarPinnedHeight(9999), SIDEBAR_PINNED_HEIGHT_MAX);
  assert.equal(clampSidebarPinnedHeight(Number.NaN), SIDEBAR_PINNED_HEIGHT_DEFAULT);
  assert.equal(clampSidebarPinnedHeight(Number.POSITIVE_INFINITY), SIDEBAR_PINNED_HEIGHT_DEFAULT);
  assert.equal(clampSidebarPinnedHeight(233.4), 233);
  assert.equal(clampSidebarPinnedHeight(300), 300);
});

test("loadSidebarPinnedHeight falls back to the default without stored preferences", () => {
  // No localStorage exists in the node test runtime, so load must return the default.
  assert.equal(loadSidebarPinnedHeight(), SIDEBAR_PINNED_HEIGHT_DEFAULT);
});

test("the Recent list owns its own height preference and range", () => {
  assert.equal(SIDEBAR_RECENT_HEIGHT_KEY, "pi.desktop.sidebarRecentHeight");
  assert.notEqual(SIDEBAR_RECENT_HEIGHT_KEY, SIDEBAR_PINNED_HEIGHT_KEY);
  assert.equal(SIDEBAR_RECENT_HEIGHT_MIN, 60);
  // The default is the ten-row list the section showed before it was resizable.
  assert.equal(SIDEBAR_RECENT_HEIGHT_DEFAULT, 291);
  assert.equal(SIDEBAR_RECENT_HEIGHT_MAX, 600);
  assert.equal(clampSidebarRecentHeight(10), SIDEBAR_RECENT_HEIGHT_MIN);
  assert.equal(clampSidebarRecentHeight(9999), SIDEBAR_RECENT_HEIGHT_MAX);
  assert.equal(clampSidebarRecentHeight(Number.NaN), SIDEBAR_RECENT_HEIGHT_DEFAULT);
  assert.equal(loadSidebarRecentHeight(), SIDEBAR_RECENT_HEIGHT_DEFAULT);
});

test("both sections expose a keyboard-accessible horizontal resize handle", () => {
  assert.match(sidebarSource, /sidebar-section-resize-handle/);
  assert.match(sidebarSource, /role="separator"/);
  assert.match(sidebarSource, /aria-orientation="horizontal"/);
  assert.match(sidebarSource, /SIDEBAR_PINNED_HEIGHT_MIN/);
  assert.match(sidebarSource, /SIDEBAR_PINNED_HEIGHT_MAX/);
  assert.match(sidebarSource, /SIDEBAR_RECENT_HEIGHT_MIN/);
  assert.match(sidebarSource, /SIDEBAR_RECENT_HEIGHT_MAX/);
  // One shared handle renderer drives both sections.
  assert.match(sidebarSource, /section: "pinned",/);
  assert.match(sidebarSource, /section: "recent",/);
});

test("the Recent section renders the separator below its list body", () => {
  const handle = recentSectionSource.indexOf("{resizeHandle}");
  const body = recentSectionSource.indexOf('className="sidebar-session-group-body standalone"');
  assert.ok(body > -1, "the Recent body must exist");
  assert.ok(handle > body, "the separator must follow the list body");
  // A filled section has nothing below it, so it keeps no separator row.
  assert.match(recentSectionSource, /has-resize-handle/);
});

test("the shared resize hook drives both lists from independent state", () => {
  assert.match(resizeHookSource, /data-sidebar-section-resizing/);
  assert.match(resizeHookSource, /SIDEBAR_RESIZE_STEP/);
  // Pointer, keyboard and double-click reset all live in the shared hook.
  assert.match(resizeHookSource, /setPointerCapture/);
  assert.match(resizeHookSource, /releasePointerCapture/);
});

test("the body heights are driven by their own CSS variables", () => {
  assert.match(sidebarCss, /--sidebar-pinned-height/);
  assert.match(sidebarCss, /--sidebar-recent-height/);
  assert.match(sidebarCss, /\.sidebar-section-resize-handle/);
  assert.doesNotMatch(sidebarCss, /sidebar-pinned-resize-handle/);
});

test("the separator is a full-width bar rather than a small centered pill", () => {
  const handle = sidebarCss.slice(
    sidebarCss.indexOf(".sidebar-section-resize-handle {"),
    sidebarCss.indexOf(".sidebar-section-resize-handle::after {"),
  );
  // The whole strip is the pointer target and shows the row-resize cursor.
  assert.match(handle, /cursor: row-resize/);
  assert.match(handle, /touch-action: none/);
  const line = sidebarCss.slice(
    sidebarCss.indexOf(".sidebar-section-resize-handle::after {"),
    sidebarCss.indexOf(".sidebar-section-resize-handle:hover,"),
  );
  assert.match(line, /left: 8px/);
  assert.match(line, /right: 8px/);
  assert.doesNotMatch(line, /width: 32px/);
  // Faint at rest, so the resizable edge is discoverable before hover.
  assert.match(line, /opacity: 0\.45/);
});