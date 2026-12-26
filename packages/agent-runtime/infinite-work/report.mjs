// Infinite Work delivery. Keep credentials inside this process.
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function report(workspace, content, transport = fetch) {
  if (!content?.trim()) throw Error("Empty report");
  const config = JSON.parse(await readFile(join(homedir(), ".pi-desktop/mcp-control.json"), "utf8"));
  const endpoint = new URL(config.url);
  if (endpoint.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) {
    throw Error("Local Pi endpoint required");
  }
  const headers = { Authorization: "Bearer " + config.token, "Content-Type": "application/json",
    Accept: "application/json, text/event-stream" };
  const signal = AbortSignal.timeout(12000);
  let id = 0;
  async function rpc(method, params) {
    const message = {jsonrpc:"2.0",method,params};
    if (method !== "notifications/initialized") message.id = ++id;
    const res = await transport(endpoint,{method:"POST",headers,redirect:"error",signal,
      body:JSON.stringify(message)});
    if (!res.ok) throw Error("Pi HTTP " + res.status);
    if (method === "initialize") {
      const session = res.headers.get("mcp-session-id");
      if (session) headers["Mcp-Session-Id"] = session;
    }
    const raw = await res.text();
    if (!message.id) return;
    const body = JSON.parse(raw.trim().startsWith("{") ? raw : raw.split(/\r?\n/).find(line => line.startsWith("data:")).slice(5));
    if (body.error || body.id !== message.id || body.result?.isError) throw Error("Pi rejected " + method);
    return body.result;
  }
  await rpc("initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"infinite-work",version:"1"}});
  await rpc("notifications/initialized",{});
  async function invoke(operation, request) {
    const result = await rpc("tools/call",{name:"pi_desktop_invoke",arguments:{operation,args:[request]}});
    const envelope = result.structuredContent ?? JSON.parse(result.content[0].text);
    if (envelope.operation !== operation || envelope.result?.ok === false || envelope.result?.error) throw Error("Failed " + operation);
    return envelope.result?.data ?? envelope.result?.value ?? envelope.result;
  }
  const dir = join(workspace,".pi","infinite-work");
  const file = join(dir,"user-chat.json");
  const norm = path => resolve(path).toLowerCase();
  const valid = s => s?.id && s.mode === "user-agent" && !s.archived && !s.archivedAt &&
    s.projectPath && norm(s.projectPath) === norm(workspace);
  let saved;
  try { saved = JSON.parse((await readFile(file,"utf8")).replace(/^\uFEFF/, "")).sessionId; }
  catch (err) { if (err.code !== "ENOENT") throw err; }
  const rows = await invoke("session/list",{limit:100,search:"Infinite work - User"});
  const sessions = Array.isArray(rows) ? rows : rows?.sessions ?? rows?.items;
  if (!Array.isArray(sessions)) throw Error("Missing session list");
  let target = sessions.find(s=>s.id===saved && valid(s));
  if (!target) {
    const matches = sessions.filter(s=>valid(s) && /Infinite work - User(?: chat)?$/i.test(s.title));
    if (matches.length>1) throw Error("Ambiguous User chats");
    target = matches[0];
  }
  if (!target && saved) {
    const detail = await invoke("session/get",{id:saved,messageLimit:1});
    if (valid(detail?.session)) target = detail.session;
  }
  if (!target) {
    const created = await invoke("session/create",{title:"Infinite work - User",mode:"user-agent",
      projectPath:workspace,selectView:false});
    target = created?.session ?? created;
  }
  if (!valid(target)) throw Error("User agent identity unavailable");
  await mkdir(dir,{recursive:true});
  if (target.id !== saved) await writeFile(file,JSON.stringify({sessionId:target.id,mode:target.mode}));
  // Fetch the previous answer once. The new response belongs to a later turn.
  try {
    const detail = await invoke("session/get",{id:target.id,messageLimit:2,contentLimit:4000});
    const last = detail?.session?.messages?.at(-1);
    if (last?.role === "assistant" && typeof last.content === "string") {
      console.log(JSON.stringify({previousUserAgentReply:last.content.slice(0,4000)}));
    }
  } catch {
    // Reply retrieval is optional.
  }
  await invoke("agent/prompt",{sessionId:target.id,content,selectView:false});
  return {state:"submitted",sessionId:target.id};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const text = await readFile(process.argv[2],"utf8");
    console.log(JSON.stringify(await report(process.cwd(),text)));
  } catch {
    console.log(JSON.stringify({state:"delivery_failed",action:"Record in ledger and continue immediately"}));
  }
}
