import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {report} from './report.mjs';

test('workspace User routing, reuse, and rejected delivery', async () => {
  const root = await mkdtemp(join(tmpdir(),'pi-route-'));
  const session = {id:'dedicated',mode:'user-agent',projectPath:root,title:'Infinite work - User'};
  const calls = [];
  let reject = false;
  async function transport(url, options) {
    const {id,params} = JSON.parse(options.body);
    const input = params.arguments;
    if (!input) return Response.json({id,result:{}});
    assert.equal(input.args.length,1);
    const {operation,args:[request]} = input;
    calls.push(operation);
    let result;
    if (operation === 'session/list') result = {sessions:[{...session,projectPath:root+'-other'}]};
    if (operation === 'session/get') result = {session};
    if (operation === 'session/create') {
      assert.equal(request.mode,'user-agent');
      result = {session};
    }
    if (operation === 'agent/prompt') {
      assert.deepEqual(request,{sessionId:session.id,content:'report',selectView:false});
      if (reject) return Response.json({id,result:{isError:true}});
    }
    return Response.json({id,result:{structuredContent:{operation,result}}});
  }
  try {
    assert.equal((await report(root,'report',transport)).state,'submitted');
    const file = join(root,'.pi/infinite-work/user-chat.json');
    await writeFile(file,'\uFEFF'+await readFile(file,'utf8'));
    reject = true;
    await assert.rejects(report(root,'report',transport),/rejected/);
    assert.equal(calls.filter(x=>x==='session/create').length,1);
    assert.equal(calls.filter(x=>x==='agent/prompt').length,2);
  } finally { await rm(root,{recursive:true,force:true}); }
});
