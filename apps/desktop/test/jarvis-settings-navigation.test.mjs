import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
const require=createRequire(new URL("../../../packages/agent-runtime/package.json",import.meta.url));
const {build}=require("esbuild");
const ts=require("typescript");
test("native tray uses the same trusted inactive settings navigation and discards stale renderer waits",async t=>{
 const root=await mkdtemp(join(process.env.PI_SCRATCH_DIR||tmpdir(),"jarvis-settings-navigation-"));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const output=join(root,"out/main/index.mjs");
 await build({entryPoints:[fileURLToPath(new URL("../electron/main/jarvis/settings-navigation.ts",import.meta.url))],
  outfile:output,bundle:true,platform:"node",format:"esm"});
 const {showJarvisSettings}=await import(pathToFileURL(output).href);
 const url=pathToFileURL(join(root,"out/renderer/index.html")).href;
 const sends=[],reveals=[];
 const frame={url,processId:2,routingId:3,send:(channel,payload)=>sends.push({channel,payload})};
 const contents={id:1,mainFrame:frame,getURL:()=>url,isDestroyed:()=>false};
 const window={webContents:contents,isDestroyed:()=>false,isVisible:()=>true,showInactive:()=>reveals.push(true),
  focus:()=>assert.fail("must not steal focus")};
 assert.deepEqual(showJarvisSettings(window),{dispatched:true,visible:true});
 assert.equal(reveals.length,1);assert.deepEqual(sends[0].payload,{action:"settings"});
 assert.throws(()=>showJarvisSettings(null),{errorCode:"LIVE_INVALID_OWNER"});
 frame.url="https://untrusted.invalid";
 assert.throws(()=>showJarvisSettings(window),{errorCode:"LIVE_INVALID_OWNER"});frame.url=url;
 const source=await readFile(new URL("../electron/main/bootstrap/app-lifecycle.ts",import.meta.url),"utf8");
 const ast=ts.createSourceFile("app-lifecycle.ts",source,ts.ScriptTarget.Latest,true);
 let navigation;
 function visit(node){if(ts.isFunctionDeclaration(node)&&node.name?.text==="openJarvisSettingsFromTray")navigation=node.getText(ast);ts.forEachChild(node,visit);}
 visit(ast);assert.ok(navigation);
 const state={mainWindow:window,quitting:false};let ready,entered,arrived;
 const prepare=()=>{arrived=new Promise(resolve=>{entered=resolve;});};prepare();
 const target=vm.runInNewContext("let trayActivationGeneration=0;\n"+navigation+"\n({open:openJarvisSettingsFromTray,supersede:()=>++trayActivationGeneration})",{
  state,ensureWindow:async()=>{},waitForMenuRenderer:()=>new Promise(resolve=>{ready=resolve;entered();}),showJarvisSettings});
 const first=target.open();await arrived;ready(true);await first;
 assert.equal(reveals.length,2);
 prepare();const stale=target.open();await arrived;target.supersede();ready(true);await stale;
 assert.equal(reveals.length,2);
 prepare();const replaced=target.open();await arrived;state.mainWindow=null;ready(true);await replaced;
 assert.equal(reveals.length,2);
 const stopping=target.open();await stopping;
 assert.equal(reveals.length,2);
});
