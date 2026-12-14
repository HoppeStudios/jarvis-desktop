import { readComposerSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const composerSource = await readComposerSource();

test("Agent and Plan permission menus present only effective selectable modes", () => {
  const permissionControlSource = composerSource.slice(
    composerSource.indexOf('className="composer-permission"'),
    composerSource.indexOf('<div className="composer-right">'),
  );

  assert.match(
    permissionControlSource,
    /\["ask", "accept-edits", "auto", "allow-everything"\] as const/,
  );
  assert.match(
    permissionControlSource,
    /aria-checked=\{composerPermissionMode === candidate\}/,
  );
  assert.match(
    permissionControlSource,
    /\{t\(PERMISSION_MODE_I18N_KEYS\[candidate\]\)\}/,
  );
  assert.doesNotMatch(permissionControlSource, /permissionInherit/);
  assert.doesNotMatch(permissionControlSource, /\["inherit",/);
});

test("Goal presents the effective permission and retains the shared permission picker", () => {
  const permissionControlSource = composerSource.slice(
    composerSource.indexOf('className="composer-permission"'),
    composerSource.indexOf('<div className="composer-right">'),
  );
  assert.match(composerSource, /const composerPermissionMode: Exclude<PermissionMode, "inherit"> =\s*effectivePermissionMode;/);
  assert.match(permissionControlSource, /aria-haspopup="menu"/);
  assert.match(permissionControlSource, /disabled=\{controlsBlocked\}/);
  assert.match(permissionControlSource, /await onSelect\(candidate\)/);
  assert.match(composerSource, /mode === "goal" && permissive/);
});
for (const mode of ["plan", "goal"]) {
  test(`${mode} allows selecting and displaying allow-everything in the production picker`, async (t) => {
    const { slotSsr } = await import("./helpers/slot-ssr.mjs");
    const ssr = await slotSsr(t);
    const { ComposerPermissionPicker } = await ssr.load("/src/features/chat/composer/ComposerPermissionPicker.tsx");
    const selected = [];
    const opened = [];
    const picker = ComposerPermissionPicker({
      t: (key) => key, mode, composerPermissionMode: "ask",
      permissionOpen: true, controlsBlocked: false,
      setPermissionOpen: (open) => opened.push(open),
      onCloseOtherMenus: () => {}, onSelect: (permission) => selected.push(permission),
    });
    const choice = picker.props.children.find((child) => child.key === "allow-everything");
    assert.equal(choice.props.disabled, false);
    await choice.props.onClick();
    assert.deepEqual(opened, [false]);
    assert.deepEqual(selected, ["allow-everything"]);
    const selectedPicker = ComposerPermissionPicker({
      ...picker.props, t: (key) => key, mode, composerPermissionMode: selected[0],
      controlsBlocked: false, permissionOpen: true,
    });
    const checkedChoice = selectedPicker.props.children.find((child) => child.key === selected[0]);
    assert.equal(checkedChoice.props["aria-checked"], true);
    assert.equal(checkedChoice.props.children[0].props.children, "chat.permissionAllowEverything");
    const trigger = selectedPicker.props.trigger({ current: null });
    assert.equal(trigger.props.children[0].props.children, "chat.permissionAllowEverything");
  });
}