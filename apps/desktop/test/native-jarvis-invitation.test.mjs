import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { HostProcess } = await import("../../../packages/host-runtime/src/host-process.ts");
const { LiveVoiceAutomation } = await import("../electron/main/live-voice/automation.ts");
const root=fileURLToPath(new URL("../../..",import.meta.url));
const binary=process.env.PI_DESKTOP_HOST_BIN || join(root,"target","debug",`pi-desktop-host-core${process.platform==="win32"?".exe":""}`);
const pwsh=process.env.PI_JARVIS_PWSH || "pwsh";
const available=spawnSync(pwsh,["-NoProfile","-NonInteractive","-Command","$PSVersionTable.PSVersion.Major"],{encoding:"utf8",windowsHide:true});
const skip=!existsSync(binary)?"Build host-core first":available.error?.code==="ENOENT"?"PowerShell 7 required for differential fixture":false;
const script=join(root,"integrations","jarvis","wake","test-invitation.ps1");
function legacy(operation,data){
  const run=spawnSync(pwsh,["-NoProfile","-NonInteractive","-File",script,"-Fold"],{input:JSON.stringify({operation,...data}),encoding:"utf8",windowsHide:true,timeout:10000});
  assert.equal(run.status,0,run.stderr || run.error?.message);return JSON.parse(run.stdout);
}
function normalized(state){
  if(!state)return null;
  return {...state,finished:state.finished===null?null:typeof state.finished==="string"?new Date(state.finished).getTime():state.finished,
    verifyAfter:typeof state.verifyAfter==="string"?new Date(state.verifyAfter).getTime():state.verifyAfter};
}
const identity=request=>Object.fromEntries(["requestId","action","intentId","intentSequence","expectedCallId","cleanupUnanswered"].filter(key=>request[key]!==undefined).map(key=>[key,request[key]]));
async function hostFixture(t){
  const temp=await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(),"native-invitation-"));
  const host=new HostProcess({binaryPath:binary,dataDir:temp,onStderr:()=>{}});
  t.after(async()=>{await host.dispose();await rm(temp,{recursive:true,force:true});});
  await host.handshake();return host;
}

test("real Rust Host and Main preserve the legacy measured deadline, explicit retry receipt and one End",{skip,timeout:45000},async t=>{
  const host=await hostFixture(t);
  const fold=operation=>host.call("jarvis.invitation.transition",operation);
  let monotonic=0,call=null,ends=0,dispatched;
  const sent=new Promise(resolve=>{dispatched=resolve;});
  const owner={webContentsId:1,frameProcessId:2,frameRoutingId:3,url:"file:///fixture/index.html"};
  const coordinator=randomUUID();
  const manager=new LiveVoiceAutomation({now:()=>monotonic,enabled:async()=>true,owner:()=>owner,
    status:async()=>({enabled:true,settingsRevision:1,bindings:[],call}),createCoordinator:async()=>coordinator,
    observeCoordinator:async()=>{},send:()=>dispatched(),end:async()=>{ends++;call={...call,phase:"ended",mediaRelease:"confirmed"};}});
  const request={requestId:randomUUID(),action:"wake",intentId:randomUUID(),intentSequence:1,freshCoordinator:true,presenceGreeting:true};
  const {token}=await fold({operation:"begin",request:identity(request)});
  const start=manager.control(request);await sent;
  call={callId:randomUUID(),phase:"connected",userSpeaking:false,userTurnCount:0,workBinding:{workSessionId:coordinator},mediaRelease:"pending"};
  const now=Date.now(),iso=offset=>new Date(now+offset).toISOString();
  const evidence={providerReady:true,requestSent:true,transcriptReceived:true,transcriptMatches:true,measuredAudio:true,playbackActive:false,turnComplete:true,contextState:"running"};
  await manager.complete(owner,{requestId:request.requestId,callId:call.callId,greetingPlayed:true,greetingFinishedAt:now-200,greetingEvidence:evidence});
  const result=await start;
  let old=legacy("create",{request,result,now:iso(0),timeoutSeconds:10});
  let rust=await fold({operation:"connected",token,request:identity(request),result,now,timeoutSeconds:10});
  assert.deepEqual(normalized(rust.invitation),normalized(old));
  const common={intentId:request.intentId,lastSpeech:"2000-01-01T00:00:00Z",paused:false};
  for(const offset of [9800,10001]){
    const sequence=rust.invitation.intentSequence;
    const previous=legacy("poll",{...common,invitation:old,call,intentSequence:sequence,pollSequence:sequence,pollStarted:iso(offset),now:iso(offset),voicePending:false});
    rust=await fold({operation:"poll",token,call,pollSequence:sequence,pollStarted:now+offset,now:now+offset,lastSpeech:null,paused:false,voicePending:false});
    assert.equal(previous.sendEnd,Boolean(rust.request));assert.ok(rust.request);
    const end=rust.request;
    old=legacy("attempt",{invitation:previous.invitation,request:end});
    assert.deepEqual(normalized(rust.invitation),normalized(old));
    const duplicate=await fold({operation:"poll",token,call,pollSequence:end.intentSequence,pollStarted:now+offset+1,now:now+offset+1,lastSpeech:null,paused:false,voicePending:false});
    assert.equal(duplicate.request,null);
    monotonic=offset;
    const response={ok:true,result:await manager.control(end)};
    old=legacy("receipt",{...common,invitation:old,request:end,response,intentSequence:end.intentSequence,now:iso(offset+1)});
    rust=await fold({operation:"receipt",token,request:end,response,now:now+offset+1,lastSpeech:null,paused:false});
    assert.deepEqual(normalized(rust.invitation),normalized(old));
    if(offset===9800){
      assert.equal(response.result.invitationDeadlinePending,true);assert.equal(ends,0);
      const stale=await fold({operation:"poll",token,call:null,pollSequence:2,pollStarted:now+offset,now:now+offset+2,lastSpeech:null,paused:false,voicePending:false});
      assert.equal(stale.request,null);assert.ok(stale.invitation);
    }
  }
  assert.equal(ends,1);assert.equal(call.mediaRelease,"confirmed");assert.equal(rust.invitation,null);
});

test("Host restart and stale native capability cannot rearm an invitation",{skip,timeout:30000},async t=>{
  const host=await hostFixture(t),request={requestId:randomUUID(),action:"wake",intentId:randomUUID(),intentSequence:1};
  const {token}=await host.call("jarvis.invitation.transition",{operation:"begin",request});
  await host.dispose();
  const second=await hostFixture(t);
  const result=await second.call("jarvis.invitation.transition",{operation:"connected",token,request,
    result:{state:"connected",requestId:request.requestId,callId:randomUUID(),coordinatorSessionId:randomUUID()},now:Date.now(),timeoutSeconds:10});
  assert.equal(result.invitation,null);assert.equal(result.request,null);
  await assert.rejects(second.call("jarvis.invitation.transition",{operation:"cancel",token,answer:"not human"}));
});
