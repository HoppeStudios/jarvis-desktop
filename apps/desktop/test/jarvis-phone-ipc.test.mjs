import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { randomUUID } from "node:crypto";
register(new URL("./helpers/ts-import-hooks.mjs",import.meta.url));
const {registerJarvisPhoneIpc}=await import("../electron/main/ipc/jarvis-phone-ipc.ts");
const {IPC}=await import("@pi-desktop/shared");
function fixture(){
 const handlers=new Map(),calls=[];
 const host={call:async(method,input)=>{calls.push({method,input});return {fixture:true};}};
 let current=host;
 registerJarvisPhoneIpc({getHost:()=>current,registrar:{handleWithEvent:(key,fn)=>handlers.set(key,fn),
  assertMainWindowSender:event=>{if(event!==true)throw Object.assign(new Error("not main"),{errorCode:"PERMISSION_DENIED"});}}});
 return {calls,call:(channel,...args)=>handlers.get(channel)(true,...args),denied:channel=>handlers.get(channel)(false),drop:()=>{current=null;}};
}
test("phone settings user path maps only status, one-use pairing and exact device revocation",async()=>{
 const h=fixture(),requestId=randomUUID(),deviceId=randomUUID(),expectedOwnerId="a".repeat(64);
 await h.call(IPC.invoke.jarvisPhoneStatus);
 await h.call(IPC.invoke.jarvisPhonePair,{requestId,expectedOwnerId});
 await h.call(IPC.invoke.jarvisPhoneRevoke,{requestId:randomUUID(),deviceId,expectedOwnerId});
 assert.deepEqual(h.calls.map(call=>call.method),Array(3).fill("jarvis.phone.control"));
 assert.equal(h.calls[0].input.action,"status");assert.deepEqual(h.calls[1].input,{action:"pair",requestId,expectedOwnerId});
 assert.equal(h.calls[2].input.deviceId,deviceId);
 assert.ok(h.calls.every(call=>!JSON.stringify(call).includes("token")));
});
test("phone administration refuses foreign windows, arbitrary paths and malformed input before Host",async()=>{
 const h=fixture();
 for(const channel of [IPC.invoke.jarvisPhoneStatus,IPC.invoke.jarvisPhonePair,IPC.invoke.jarvisPhoneRevoke])
  await assert.rejects(h.denied(channel),{errorCode:"PERMISSION_DENIED"});
 for(const value of [null,[],{requestId:randomUUID(),root:"arbitrary"},{requestId:"not-uuid"}])
  await assert.rejects(h.call(IPC.invoke.jarvisPhonePair,value),{errorCode:"INVALID_PARAMS"});
 await assert.rejects(h.call(IPC.invoke.jarvisPhoneStatus,{token:"not accepted"}),{errorCode:"INVALID_PARAMS"});
 assert.equal(h.calls.length,0);h.drop();
 await assert.rejects(h.call(IPC.invoke.jarvisPhoneStatus),{errorCode:"JARVIS_PHONE_UNAVAILABLE"});
});
