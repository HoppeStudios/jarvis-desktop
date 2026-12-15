import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
const root=repositoryRoot();
const {build}=createRequire(join(root,"packages/agent-runtime/package.json"))("esbuild");
const fixture=String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { JarvisPhoneSettings } from "./apps/desktop/src/features/settings/voice/JarvisPhoneSettings";
import { jarvisPhoneEnglish } from "./packages/i18n/src/jarvis-phone";
const calls=[];
const device="10000000-0000-4000-8000-000000000001";
let revoked=false,expiry=null,failPair=false,resolvePair=null,delayPair=false,ownerId="a".repeat(64);
const originalNow=Date.now;
let advance=0;
Date.now=()=>originalNow()+advance;
const t=(key,values={})=>{
 let text=jarvisPhoneEnglish[key.replace("jarvisPhone.","")] || key;
 for(const [key,value]of Object.entries(values))text=text.replace("{{"+key+"}}",String(value));
 return text;
};
window.piDesktop={platform:"win32",on:()=>()=>{},invoke:async(channel,input)=>{
 calls.push({channel,input});
 if(channel.endsWith("/phone/status"))return{ok:true,data:{version:1,ownerId,active:false,
  devices:[{id:device,name:"Phone <img onerror=unsafe>",revoked}],pairingExpiresAt:expiry}};
 if(channel.endsWith("/phone/pair")){
  if(failPair){failPair=false;return{ok:false,error:{code:"JARVIS_PHONE_UNAVAILABLE",message:"fixture lost receipt"}};}
  expiry=Date.now()+120000;
  const response={ok:true,data:{requestId:input.requestId,link:"jarvis-phone://pair?data=Zml4dHVyZQ==",expiresAt:expiry,
   qrDataUrl:"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n1sAAAAASUVORK5CYII="}};
  if(delayPair)await new Promise(resolve=>{resolvePair=resolve;});
  return response;
 }
 if(channel.endsWith("/phone/revoke")){if(input.deviceId!==device)throw Error("wrong device");revoked=true;return{ok:true,data:{requestId:input.requestId,revoked:true}};}
 throw Error("Unexpected IPC "+channel);
}};
const view=createRoot(document.getElementById("root"));
const render=()=>flushSync(()=>view.render(React.createElement(JarvisPhoneSettings,{t})));
const button=label=>[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===label);
async function waitFor(predicate,message){for(let i=0;i<100;i++){if(predicate())return;await new Promise(requestAnimationFrame);}throw Error(message);}
const pairCalls=()=>calls.filter(c=>c.channel.endsWith("/phone/pair"));
const qr=()=>document.querySelector('img[alt="One-use phone pairing QR code"]');
render();
window.phoneProbe=async()=>{
 await waitFor(()=>button("Pair phone")&&!button("Pair phone").disabled,"bridge status missing");
 const noAutomaticPair=pairCalls().length===0;
 const namesEscaped=!document.querySelector("img")&&document.body.textContent.includes("<img onerror=unsafe>");
 failPair=true;
 button("Pair phone").click();
 await waitFor(()=>document.querySelector('[role="alert"]'),"lost response must be visible");
 const lostId=pairCalls()[0].input.requestId;
 delayPair=true;
 button("Pair phone").click();button("Pair phone").click();
 await waitFor(()=>resolvePair,"pair not dispatched");
 const oneInFlight=pairCalls().length===2;
 resolvePair();delayPair=false;
 await waitFor(qr,"QR not shown");
 const retrySameId=pairCalls()[1].input.requestId===lostId;
 const privateLink=document.querySelector("textarea").readOnly && document.querySelector("textarea").value.startsWith("jarvis-phone://pair?data=");
 expiry=null;button("Refresh").click();
 await waitFor(()=>!qr(),"used code must disappear");
 button("Revoke").click();
 await waitFor(()=>document.body.textContent.includes("No paired phones."),"device must be revoked");
 const exactRevoke=calls.find(c=>c.channel.endsWith("/phone/revoke")).input.deviceId===device;
 button("Pair phone").click();await waitFor(qr,"second QR missing");
 advance=121000;button("Refresh").click();await waitFor(()=>!qr(),"expired QR must disappear");
 delayPair=true;resolvePair=null;button("Pair phone").click();await waitFor(()=>resolvePair,"consumed pair missing");
 expiry=null;resolvePair();delayPair=false;
 await waitFor(()=>!button("Refresh").disabled,"consumed receipt not settled");
 const consumedReceiptHidden=!qr();
 button("Refresh").click();await waitFor(()=>!qr(),"clear consumed fixture");
 delayPair=true;resolvePair=null;button("Pair phone").click();await waitFor(()=>resolvePair,"rotated pair missing");
 ownerId="b".repeat(64);resolvePair();delayPair=false;
 await waitFor(()=>!button("Refresh").disabled,"rotated receipt not settled");
 const rotatedReceiptHidden=!qr();
 expiry=null;button("Refresh").click();await waitFor(()=>!qr(),"clear rotated fixture");
 delayPair=true;resolvePair=null;button("Pair phone").click();await waitFor(()=>pairCalls().length===6,"late pair missing");
 flushSync(()=>view.unmount());resolvePair();await new Promise(requestAnimationFrame);
 const lateResultHidden=!document.querySelector("img")&&!document.querySelector("textarea");
 Date.now=originalNow;
 return {noAutomaticPair,namesEscaped,oneInFlight,retrySameId,privateLink,exactRevoke,lateResultHidden,consumedReceiptHidden,rotatedReceiptHidden,
  noVoiceCommands:calls.every(c=>c.channel.includes("/jarvis/phone/"))};
};
`;

test("phone settings pair, retry, consume, revoke and unmount user path without a second app or microphone",{timeout:60000,
 skip:process.platform==="linux"&&!process.env.DISPLAY?"Isolated Electron needs a display":false},async()=>{
 const temp=await mkdtemp(join(process.env.PI_SCRATCH_DIR||tmpdir(),"phone-settings-"));
 try{
  await build({stdin:{contents:fixture,resolveDir:root,sourcefile:"phone-settings.tsx",loader:"tsx"},
   outfile:join(temp,"renderer.js"),bundle:true,platform:"browser",format:"esm",jsx:"automatic",
   define:{"process.env.NODE_ENV":'"production"'},alias:{"@pi-desktop/shared":join(root,"packages/shared/src/index.ts"),
    "@pi-desktop/i18n":join(root,"packages/i18n/src/index.ts"),react:join(root,"apps/desktop/node_modules/react"),
    "react-dom":join(root,"apps/desktop/node_modules/react-dom"),i18next:join(root,"apps/desktop/node_modules/i18next"),
    "react-i18next":join(root,"apps/desktop/node_modules/react-i18next")},nodePaths:[join(root,"apps/desktop/node_modules")]});
  await writeFile(join(temp,"index.html"),`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'"><div id="root"></div><script type="module" src="renderer.js"></script>`);
  await writeFile(join(temp,"main.cjs"),`
const{app,BrowserWindow}=require("electron");const path=require("node:path");
app.setPath("userData",path.join(__dirname,"profile"));
app.whenReady().then(async()=>{const win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
try{await win.loadFile(path.join(__dirname,"index.html"));const result=await win.webContents.executeJavaScript("window.phoneProbe()");console.log("PHONE_PROBE "+JSON.stringify(result));app.exit(0);}
catch(error){console.error(error?.stack||error);app.exit(1);}});
`);
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const child=spawn(resolveElectronBinary(root).electronBinary,[join(temp,"main.cjs")],{env,stdio:["ignore","pipe","pipe"],windowsHide:true});
  let output="";for(const stream of[child.stdout,child.stderr])stream.on("data",chunk=>{output+=chunk;});
  const timer=setTimeout(()=>child.kill("SIGKILL"),45000);
  let code;try{code=await new Promise((resolve,reject)=>{child.once("error",reject);child.once("close",resolve);});}finally{clearTimeout(timer);}
  assert.equal(code,0,output.slice(-6000));
  const line=output.split(/\r?\n/).find(line=>line.startsWith("PHONE_PROBE "));assert.ok(line,output.slice(-6000));
  assert.deepEqual(JSON.parse(line.slice("PHONE_PROBE ".length)),{noAutomaticPair:true,namesEscaped:true,oneInFlight:true,
   retrySameId:true,privateLink:true,exactRevoke:true,lateResultHidden:true,consumedReceiptHidden:true,rotatedReceiptHidden:true,noVoiceCommands:true});
 }finally{await rm(temp,{recursive:true,force:true});}
});
