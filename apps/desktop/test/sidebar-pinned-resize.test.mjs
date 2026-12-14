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
  clampSidebarPinnedHeight,
  loadSidebarPinnedHeight,
} from "../src/lib/sidebar-preferences.ts";

const here = dirname(fileURLToPath(import.meta.url));
const sidebarSource = readFileSync(join(here, "../src/components/Sidebar.tsx"), "utf8");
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

test("the pinned section exposes a keyboard-accessible horizontal resize handle", () => {
  assert.match(sidebarSource, /sidebar-pinned-resize-handle/);
  assert.match(sidebarSource, /role="separator"/);
  assert.match(sidebarSource, /aria-orientation="horizontal"/);
  assert.match(sidebarSource, /SIDEBAR_PINNED_HEIGHT_MIN/);
  assert.match(sidebarSource, /SIDEBAR_PINNED_HEIGHT_MAX/);
});

test("the pinned body height is driven by the --sidebar-pinned-height variable", () => {
  assert.match(sidebarCss, /--sidebar-pinned-height/);
  assert.match(sidebarCss, /\.sidebar-pinned-resize-handle/);
});