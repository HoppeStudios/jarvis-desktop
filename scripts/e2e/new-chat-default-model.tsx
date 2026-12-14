import { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import type { AppSettings } from "@pi-desktop/shared";
import { NewChatModelRow } from "../../apps/desktop/src/components/settings/NewChatModelRow";
import { inheritedSessionModelBinding } from "../../apps/desktop/src/lib/session-model";
import { useAppStore } from "./fixtures/composer-model-selection-store";
const provider = { id: "local", name: "Local", enabled: true, authKind: "none", models: [{ id: "alpha" }, { id: "beta" }, { id: "gpt-image-1" }] };
useAppStore.setState({ providers: [provider as never], providerModels: {} });
let saved = { imageGenerationModels: [{ providerId: "local", modelId: "gpt-image-1" }] } as AppSettings;
let rejectSave = false;
const writes: unknown[] = [];
let errorToasts = 0;
useAppStore.setState({ showToast: () => { errorToasts++; } });
function Fixture() {
  const [settings, setSettings] = useState(saved);
  return <NewChatModelRow settings={settings} saveSettings={async patch => {
    if (rejectSave) throw Error("fixture write failed");
    saved = JSON.parse(JSON.stringify({ ...settings, ...patch })); writes.push(patch); setSettings(saved);
  }} />;
}
const host = document.createElement("div"); document.body.append(host);
let root = createRoot(host);
const wait = () => new Promise(resolve => setTimeout(resolve, 30));
function check(value: unknown, message: string) { if (!value) throw Error(message); }
function clickText(text: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === text);
  check(button, "Missing button: " + text); button!.click();
}
async function open() {
  const trigger = document.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"], [aria-haspopup="menu"]');
  check(trigger, "Missing model picker"); trigger!.click(); await wait();
}
Object.assign(globalThis, { newChatDefaultModelProbe: async () => {
  await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  flushSync(() => root.render(<Fixture />)); await wait();
  await open(); check(!document.body.textContent?.includes("gpt-image-1"), "Image-only endpoint offered");
  clickText("Local · alpha"); await wait();
  check(saved.newChatModel?.modelId === "alpha", "Fixed preference not saved");
  root.unmount(); root = createRoot(host); flushSync(() => root.render(<Fixture />)); await wait();
  check(host.textContent?.includes("Local · alpha"), "Saved model not restored");
  const recentModels = [{ providerId: "local", modelId: "beta" }];
  check(inheritedSessionModelBinding({ providers: [provider], settings: saved, recentModels }).modelId === "alpha", "Recency overrode default");
  check(inheritedSessionModelBinding({ providers: [provider], settings: saved, recentModels, draft: recentModels[0] }).modelId === "beta", "Explicit chat selection changed");
  rejectSave = true; await open(); clickText("Most recently used"); await wait();
  check(errorToasts === 1 && saved.newChatModel?.modelId === "alpha", "Failed save changed preference or hid error");
  rejectSave = false; await open(); clickText("Most recently used"); await wait();
  check(saved.newChatModel === null, "Recent selection not persisted as null");
  check(inheritedSessionModelBinding({ providers: [provider], settings: saved, recentModels }).modelId === "beta", "Recency not restored");
  return { ok: true, writes: writes.length, errorToasts };
} });
