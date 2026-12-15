import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
register(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "helpers/ts-import-hooks.mjs")));
const {jarvisSessionPolicy}=await import("../electron/main/jarvis/execution-policy.ts");
test("Jarvis preserves the selected model while retaining effort, account and permission boundaries",()=>{
 const defaults={jarvisEnabled:true,defaultProviderId:"default"};
 assert.deepEqual(jarvisSessionPolicy({},defaults),{providerId:"default",thinkingLevel:"medium",fastMode:true});
 const result=jarvisSessionPolicy({modelId:"other",thinkingLevel:"high",fastMode:false,providerId:"selected-live-account",permissionMode:"ask"},defaults);
 assert.equal(result.modelId,"other");assert.equal(result.fastMode,true);assert.equal(result.thinkingLevel,"high");
 assert.equal(result.providerId,"selected-live-account");assert.equal(result.permissionMode,"ask");
 const config=jarvisSessionPolicy({mode:"agent",fastMode:false},defaults,false);
 assert.equal(Object.hasOwn(config,"providerId"),false);assert.equal(Object.hasOwn(config,"thinkingLevel"),false);
 assert.equal(Object.hasOwn(config,"modelId"),false);
 const existing={modelId:"other",fastMode:false};assert.equal(jarvisSessionPolicy(existing,{jarvisEnabled:false}),existing);
});

test("Jarvis does not replace Qwen or Astra during creation or model changes",()=>{
 for(const [providerId,modelId] of [["local-basalt","Qwen4-35B-A3B-Unbound"],["openai-account","gpt-6.2-astra"]]) {
  for(const creating of [true,false]) {
   const selected={mode:"agent",providerId,modelId,thinkingLevel:"high",permissionMode:"ask"};
   const actual=jarvisSessionPolicy(selected,{jarvisEnabled:true,defaultProviderId:"different-account"},creating);
   assert.equal(actual.providerId,providerId);
   assert.equal(actual.modelId,modelId);
   assert.equal(actual.thinkingLevel,"high");
   assert.equal(actual.permissionMode,"ask");
  }
 }
});
