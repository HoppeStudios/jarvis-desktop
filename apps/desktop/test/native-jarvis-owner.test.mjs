import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {HostProcess}=await import("../../../packages/host-runtime/src/host-process.ts");
const {NativeJarvisDriver}=await import("../electron/main/jarvis/native-driver.ts");
const {createNativeQueuePort}=await import("../electron/main/jarvis/native-queue-port.ts");
const {LiveVoiceAutomation}=await import("../electron/main/live-voice/automation.ts");
const root=fileURLToPath(new URL("../../..",import.meta.url));
const binary=join(root,"target/debug/pi-desktop-host-core.exe");
const discovery=spawnSync("pwsh",["-NoProfile","-NonInteractive","-Command","(Get-Process -Id $PID).Path"],{encoding:"utf8",windowsHide:true});
const pwsh=discovery.stdout?.trim();
const skip=process.platform!=="win32"||!process.env.PI_SCRATCH_DIR||!existsSync(binary)||!pwsh?"Windows, existing host build, PowerShell and scratch required":false;
const settings={minimumConfidence:0.7,pollIntervalSeconds:2,notificationRate:0,notificationVolume:85,announcementMaxChars:900,announcementTimeoutSeconds:90,endSilenceMilliseconds:350,ambiguousSilenceMilliseconds:600,activationBehavior:"toggle",wakePhrases:["Hey Jarvis"],recognizerCulture:"en-GB",commandOverrides:{},notificationsEnabled:false};
async function until(check,label){const deadline=Date.now()+12000;while(Date.now()<deadline){if(await check())return;await delay(20);}assert.fail(typeof label==="function"?label():label);}
async function fixture(t,installed=true){
 const temp=await mkdtemp(join(process.env.PI_SCRATCH_DIR,"native-owner-path-"));let disposeDriver=async()=>{};
 const local=join(temp,"local"),wake=join(local,"JarvisWake"),data=join(temp,"host");await mkdir(join(wake,"Pi/native"),{recursive:true});await mkdir(join(wake,"data"),{recursive:true});
 if(installed){
  await writeFile(join(wake,"native-owner.json"),JSON.stringify({version:1,backend:"pi-native",pwsh,hostPath:binary,dataDir:data}));
  await writeFile(join(wake,"settings.json"),JSON.stringify(settings));
  await writeFile(join(wake,"data/pi-state.json"),JSON.stringify({paused:true,intentId:randomUUID(),intentSequence:17,lastInvitation:12345}));
  const actual=join(root,"integrations/jarvis/native/speech-adapter.ps1").replaceAll("'","''"),mutex="Local\\JarvisWakeWord.Fixture-"+randomUUID().replaceAll("-","");
  await writeFile(join(wake,"Pi/native/speech-adapter.ps1"),"param([int]$ParentPid)\n& '"+actual+"' -Fixture -FixtureOwnCapture -FixtureMutexName '"+mutex+"' -ParentPid $ParentPid\nexit $LASTEXITCODE\n");
 }
 let host;const create=async()=>{host=new HostProcess({binaryPath:binary,dataDir:data,env:{LOCALAPPDATA:local},onStderr:()=>{}});await host.handshake();return host;};await create();
 t.after(async()=>{await disposeDriver();await host.dispose();await rm(temp,{recursive:true,force:true});});
 return {temp,create,setDriver(driver){disposeDriver=()=>driver.dispose();},get host(){return host;}};
}
test("real Host + Main + inert fixture child preserve pause, cancel pending start, restart and foreign calls",{skip,timeout:45000},async t=>{
 const f=await fixture(t);let call=null,ends=0,sentResolve;let sent=new Promise(resolve=>sentResolve=resolve);const requests=[],failures=[];
 const identity={webContentsId:1,frameProcessId:2,frameRoutingId:3,url:"file:///fixture/index.html"};
 const automation=new LiveVoiceAutomation({enabled:async()=>true,status:async()=>({enabled:true,settingsRevision:1,bindings:[],call}),owner:()=>identity,
  createCoordinator:async()=>randomUUID(),send:(_owner,request)=>{if(request.action==="start")sentResolve(request);},
  end:async(_owner,request)=>{ends++;if(request.callId)call={...call,phase:"ended",mediaRelease:"confirmed"};}});
 const driver=new NativeJarvisDriver({host:()=>f.host,enabled:async()=>({enabled:true,queue:false}),automation:{status:()=>automation.status(),control:r=>{requests.push(r);return automation.control(r);}},queue:{read:async()=>assert.fail("queue disabled"),cooldown:async()=>assert.fail("no automatic call")},changed:()=>{},failure:()=>failures.push(true)});
 f.setDriver(driver);await driver.poll();assert.equal(driver.snapshot().paused,true);assert.equal(driver.snapshot().intentSequence,17);const oldOwner=driver.snapshot().ownerId;
 await driver.command("resume");await until(async()=>{await driver.poll();return driver.snapshot()?.listening;},"fixture listening receipt");
 await driver.command("toggle");const start=await sent;assert.equal(start.presenceGreeting,false);
 await driver.command("pause");await until(()=>requests.some(r=>r.expectedRequestId===start.requestId),"exact pending-start cancellation");
 assert.equal(driver.snapshot().paused,true);assert.equal(driver.snapshot().listening,false);assert.equal(ends,1);
 await driver.drain();await f.host.dispose();await f.create();await driver.poll();assert.equal(driver.snapshot().paused,true);assert.notEqual(driver.snapshot().ownerId,oldOwner);
 await assert.rejects(f.host.call("jarvis.native.control",{operation:"command",ownerId:oldOwner,action:"resume"}));await driver.poll();assert.equal(driver.snapshot().paused,true);
 await driver.command("resume");await until(async()=>{await driver.poll();return driver.snapshot()?.listening;},"resume after restart");
 call={callId:randomUUID(),phase:"connected",userTurnCount:0,userSpeaking:false,mediaRelease:"pending"};
 await driver.command("toggle");await until(async()=>{await driver.poll();return driver.snapshot()?.error;},"foreign call refused");
 assert.equal(ends,1,"foreign call must not be ended");assert.equal(call.phase,"connected");assert.equal(failures.length,0);
});
test("absent migration marker remains inert even with Jarvis opt-in",{skip,timeout:20000},async t=>{
 const f=await fixture(t,false);const packet=await f.host.call("jarvis.native.control",{operation:"sync",enabled:true});assert.equal(packet.configured,false);assert.equal(packet.status,null);assert.deepEqual(packet.controls,[]);
});
test("canonical queue adapter only runs tick/cooldown against pinned existing CLI",{skip,timeout:15000},async t=>{
 const temp=await mkdtemp(join(process.env.PI_SCRATCH_DIR,"native-queue-"));t.after(()=>rm(temp,{recursive:true,force:true}));await mkdir(join(temp,"Inbox"));
 await writeFile(join(temp,"inbox-runtime.json"),JSON.stringify({node:process.execPath}));
 await writeFile(join(temp,"Inbox/cli.mjs"),'const op=process.argv[2];if(op==="tick")console.log(JSON.stringify({pending:[{fixture:true}],lastInvitation:123}));else if(op==="cooldown")console.log(JSON.stringify({recorded:true}));else process.exit(2);');
 const port=createNativeQueuePort(temp);assert.deepEqual(await port.read(),{pendingCount:1,lastInvitation:123});await port.cooldown();
 await writeFile(join(temp,"inbox-runtime.json"),JSON.stringify({node:"relative.exe"}));await assert.rejects(port.read());
 await writeFile(join(temp,"inbox-runtime.json"),JSON.stringify({node:process.execPath}));await writeFile(join(temp,"Inbox/cli.mjs"),'console.log(JSON.stringify({pending:[],lastInvitation:"unknown"}))');await assert.rejects(port.read());
});
test("lost Host owner and disposal cannot submit a delayed automatic start",{timeout:10000},async()=>{
 let host,releaseCooldown;const status={ownerId:randomUUID(),paused:false,listening:true,desired:false,intentSequence:1,error:null};
 const request={requestId:randomUUID(),action:"start",freshCoordinator:true,presenceGreeting:true,presenceTimeoutSeconds:10,intentId:randomUUID(),intentSequence:1};let calls=0;
 host={call:async(_method,p)=>p.operation==="sync"?{configured:true,status,error:null,controls:[request]}:{configured:true,status,error:null,controls:[]}};
 const driver=new NativeJarvisDriver({host:()=>host,enabled:async()=>({enabled:true,queue:false}),automation:{status:async()=>({}),control:async request=>{if(request.action==="end")return {requestId:request.requestId,state:"cancelled"};calls++;assert.fail("stale start");}},queue:{read:async()=>({pendingCount:0,lastInvitation:0}),cooldown:()=>new Promise(resolve=>releaseCooldown=resolve)},changed:()=>{},failure:()=>{}});
 await driver.poll();host=null;releaseCooldown();await driver.dispose();assert.equal(calls,0);
});

test("migration marker cannot transfer ownership to a different data profile",{skip,timeout:20000},async t=>{
 const f=await fixture(t),path=join(f.temp,"local/JarvisWake/native-owner.json");const marker=JSON.parse(await readFile(path,"utf8"));const other=join(f.temp,"other-profile");await mkdir(other);
 await writeFile(path,JSON.stringify({...marker,dataDir:other}));
 await assert.rejects(f.host.call("jarvis.native.control",{operation:"sync",enabled:true}),error=>error.data?.errorCode==="JARVIS_NATIVE_WRONG_PROFILE");
});
test("real native eligibility and measured greeting end exactly one unanswered fixture call",{skip,timeout:30000},async t=>{
 const f=await fixture(t);await writeFile(join(f.temp,"local/JarvisWake/settings.json"),JSON.stringify({...settings,notificationsEnabled:true,invitationTimeoutSeconds:5}));
 let call=null,ends=0,deleted=0,cooldowns=0,monotonic=0,send;const sent=new Promise(resolve=>send=resolve);const session=randomUUID();
 const identity={webContentsId:1,frameProcessId:2,frameRoutingId:3,url:"file:///fixture/index.html"};
 const automation=new LiveVoiceAutomation({now:()=>monotonic,enabled:async()=>true,status:async()=>({enabled:true,settingsRevision:1,bindings:[],call}),owner:()=>identity,
  createCoordinator:async()=>session,observeCoordinator:async()=>{},send:(_owner,r)=>{if(r.action==="start")send(r);},
  end:async()=>{ends++;call={...call,phase:"ended",mediaRelease:"confirmed"};},cleanupCoordinator:async(_owner,id,verify)=>{assert.equal(id,session);assert.equal(await verify(),true);deleted++;return "deleted";}});
 const highlights=[];const trace=[];const tracedHost={call:async(method,p)=>{const result=await f.host.call(method,p);trace.push({operation:p.operation,request:p.request,response:p.response,result});if(p.operation==="receipt"||result.controls?.length)highlights.push(trace.at(-1));if(trace.length>12)trace.shift();return result;}};const failures=[];const driver=new NativeJarvisDriver({host:()=>tracedHost,enabled:async()=>({enabled:true,queue:true}),automation,queue:{read:async()=>({pendingCount:1,lastInvitation:0}),cooldown:async()=>{cooldowns++;}},changed:()=>{},failure:()=>failures.push(true)});f.setDriver(driver);
 await driver.poll();await driver.command("resume");await until(async()=>{await driver.poll();return driver.snapshot()?.desired;},"native automatic invitation");
 const request=await sent;assert.equal(request.presenceGreeting,true);call={callId:randomUUID(),phase:"connected",userTurnCount:0,userSpeaking:false,workBinding:{workSessionId:session},mediaRelease:"pending"};
 await automation.complete(identity,{requestId:request.requestId,callId:call.callId,greetingPlayed:true,greetingFinishedAt:Date.now()-6000,greetingEvidence:{providerReady:true,requestSent:true,transcriptReceived:true,transcriptMatches:true,measuredAudio:true,playbackActive:false,turnComplete:true,contextState:"running"}});
 await driver.drain();monotonic=5001;await until(async()=>{await driver.poll();await driver.drain();return ends===1;},()=>JSON.stringify({highlights,trace:trace.slice(-2),status:driver.snapshot(),failures}));
 await driver.poll();await driver.drain();assert.equal(ends,1);assert.equal(deleted,1);assert.equal(cooldowns,1);assert.equal(call.mediaRelease,"confirmed");assert.equal(failures.length,0);
});

test("native runtime faults remain observable in tray and installer status", async()=>{
 const status={ownerId:randomUUID(),paused:true,listening:false,desired:false,intentSequence:1,error:null};
 const host={call:async()=>({configured:true,status,error:"JARVIS_NATIVE_STORAGE_FAILED",controls:[]})};
 const driver=new NativeJarvisDriver({host:()=>host,enabled:async()=>({enabled:true,queue:false}),automation:{status:async()=>({}),control:async()=>assert.fail("fault cannot start voice")},queue:{read:async()=>assert.fail("paused queue"),cooldown:async()=>assert.fail("no invitation")},changed:()=>{},failure:()=>{}});
 await driver.poll();assert.equal(driver.snapshot().error,"JARVIS_NATIVE_STORAGE_FAILED");await driver.dispose();
});
