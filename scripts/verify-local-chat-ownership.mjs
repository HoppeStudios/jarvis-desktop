import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(process.env.PI_DESKTOP_SOURCE_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const require = createRequire(import.meta.url);
const asar = require(resolve(root, "node_modules/.pnpm/@electron+asar@3.4.1/node_modules/@electron/asar"));

/** Fail closed before installation if an older build would reclaim local chats. */
export function verifyLocalChatOwnership(archive) {
  let guarded = false;
  for (const member of asar.listPackage(archive)) {
    const path = member.replace(/^[/\\]+/, "");
    if (!/^out[/\\]main[/\\].*\.js$/.test(path)) continue;
    const text = asar.extractFile(archive, path).toString("utf8");
    if (!text.includes("codex-shared")) continue;
    assert(!text.includes("codex_pi_sync.import_cli"), "Refusing a build that automatically migrates local Pi chats");
    guarded ||= /registerPiSession\(([$\w]+)\)\s*\{\s*if\s*\(!this\.bindings\.has\(\1\.id\)(?:\s*\)\s*return|\s*\|\|)/.test(text);
  }
  assert(guarded, "Refusing a build without the local Pi chat ownership guard");
  return { localChatOwnershipGuard: true, automaticMigrationAbsent: true };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert(process.argv[2], "Pass the candidate app.asar");
  console.log(JSON.stringify(verifyLocalChatOwnership(resolve(process.argv[2]))));
}
