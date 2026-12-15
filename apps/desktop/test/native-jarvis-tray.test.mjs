import assert from "node:assert/strict";
import test from "node:test";
import {register} from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs",import.meta.url));
const {nativeJarvisMenu}=await import("../electron/main/jarvis/native-tray.ts");
const labels={nativeUnavailable:"unavailable",nativePaused:"paused",nativeListening:"listening",nativeStarting:"starting",nativeResume:"resume",nativePause:"pause",nativeEnd:"end"};
test("existing tray reflects Host state and routes pause, explicit resume, End and errors",async()=>{
 let status={ownerId:"fixture",paused:true,listening:false,desired:false,intentSequence:1,error:null};const commands=[];let failed;
 const error=new Promise(resolve=>failed=resolve);
 const driver={snapshot:()=>status,command:async action=>{commands.push(action);if(action==="end")throw Error("fixture refusal");}};
 let menu=nativeJarvisMenu(driver,labels,false,failed);assert.equal(menu[0].label,"paused");assert.equal(menu[2].enabled,false);menu[1].click();
 status={...status,paused:false,listening:true,desired:true};menu=nativeJarvisMenu(driver,labels,false,failed);assert.equal(menu[0].label,"listening");menu[1].click();menu[2].click();await error;
 assert.deepEqual(commands,["resume","pause","end"]);assert.equal(nativeJarvisMenu(driver,labels,true,failed)[1].enabled,false);
 assert.equal(nativeJarvisMenu(null,labels,false,failed)[0].label,"unavailable");assert.equal(nativeJarvisMenu(null,labels,false,failed)[1].enabled,false);
 status={...status,error:"JARVIS_NATIVE_ADAPTER_LOST"};assert.equal(nativeJarvisMenu(driver,labels,false,failed)[0].label,"unavailable");
});
