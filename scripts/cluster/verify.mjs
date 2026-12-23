import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFile} from "node:child_process";
import {fileURLToPath} from "node:url";
import https from "node:https";
import http from "node:http";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";

test("mutual TLS, six independent nodes, deduplication and revocation",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gleipnir test "));
  const home=path.join(root,"clients");
  const servers=[];
  let offline=false,stream=false,truncated=false,count=0,peak=0,calls=0,held=true;
  const api=http.createServer(async(req,res)=>{
    if(offline){res.writeHead(503);return res.end()}
    if(req.url==="/v1/models")return res.end(JSON.stringify({data:[{id:"mock"}]}));
    calls++;peak=Math.max(peak,++count);
    res.on("close",()=>count--);
    while(held&&!res.destroyed)await delay(10);
    if(stream){
      res.setHeader("content-type","text/event-stream");
      res.write('data: {"choices":[{"delta":{"content":"Поток"}}]}\r\n\r\n');
      if(truncated)return res.end('data: {"choices":[{"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
      return res.end('data: {"usage":{"completion_tokens":3,"prompt_tokens":5}}\n\ndata: [DONE]\n\n');
    }
    res.end(JSON.stringify({choices:[{message:{content:"Успех"},finish_reason:truncated?"length":"stop"}],usage:{prompt_tokens:8,completion_tokens:2}}));
  }).listen(0,"127.0.0.1");
  await once(api,"listening");
  t.after(()=>{
    held=false;delete process.env.GLEIPNIR_WORKER_HOME;
    for(const s of [...servers,api]){s.closeAllConnections();s.close()}
    fs.rmSync(root,{recursive:true,force:true});
  });
  const nodes=[];
  for(let i=0;i<6;i++){
    const d=path.join(root,String(i));process.env.GLEIPNIR_WORKER_HOME=d;
    const w=await import("./worker.mjs?node="+i);
    const temp=http.createServer().listen(0,"127.0.0.1");
    await once(temp,"listening");const port=temp.address().port;temp.close();
    w.init("127.0.0.1",port,"http://127.0.0.1:"+api.address().port+"/v1");
    const cfg=path.join(d,"worker.json");
    fs.writeFileSync(cfg,JSON.stringify({...JSON.parse(fs.readFileSync(cfg)),reserveMiB:512}));
    const server=w.serve();servers.push(server);await once(server,"listening");
    const address="127.0.0.1:"+port,code=w.invite();
    const pair={op:"pair",address,code};
    if(!i)await assert.rejects(w.client({...pair,code:"00"+code},home),/mismatch/);
    const {node}=await w.client(pair,home);
    await assert.rejects(w.client(pair,home),/closed/);
    const id=randomUUID();
    const call=(op,extra={})=>w.client({node,id,op,...extra},home);
    call.node=node;
    nodes.push(call);
  }
  const input={prompt:"Пример",model:"mock",role:"analysis",ms:process.arch==="riscv64"?180000:30000,tokens:80};
  await Promise.all(nodes.map(n=>n("submit",{input})));
  for(let i=0;i<100&&peak<6;i++)await delay(20);
  assert.equal(peak,6);
  const call=nodes[0];
  assert.equal((await call("submit",{input})).state,"running");
  await assert.rejects(call("submit",{input:{...input,prompt:"other"}}),/Conflicting/);
  await assert.rejects(call("submit",{input,id:randomUUID()}),/Busy/);
  assert.equal((await call("info")).arch,process.arch);
  assert.equal((await call("info")).models[0],"mock");
  offline=true;
  const unavailable=await call("info",{probe:true});
  assert.equal(unavailable.apiError,"Backend HTTP 503");
  assert.equal(unavailable.waitStatus,true);
  offline=false;
  const waiting=call("status",{waitMs:2500});
  await delay(120);
  await call("cancel");
  assert.equal((await waiting).state,"failed");
  held=false;
  await Promise.all(nodes.slice(1).map(async node=>{
    for(let i=0;i<50&&(await node("status")).state==="running";i++)await delay(20);
  }));
  assert.equal((await call("status")).state,"failed");
  for(const n of nodes.slice(1))assert.equal((await n("status")).result.text,"Успех");
  // A lost acknowledgement can lead to a retry after the original job finished.
  for(const n of nodes)assert.deepEqual(await n("submit",{input}),await n("status"));
  assert.equal(calls,6);
  const rates=(await nodes[1]("info")).rates;
  assert.ok(rates.some(r=>r.model==="mock"&&r.role==="analysis"&&r.rate>0));
  await assert.rejects(call("submit",{id:randomUUID(),input:{...input,extraMiB:-1}}),/Invalid RAM/);
  await assert.rejects(call("submit",{id:randomUUID(),input:{...input,extraMiB:1048576}}),/Low RAM/);
  const cli=()=>new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,[fileURLToPath(new URL("./worker.mjs",import.meta.url)),"client",home],
      {windowsHide:true},(err,out)=>err?reject(err):resolve(out));
    child.stdin.end(JSON.stringify({op:"info",node:call.node}));
  });
  assert.deepEqual(JSON.parse(await cli()).ok.models,["mock"]);
  const saved=path.join(home,call.node),credential=fs.readFileSync(saved);
  const auth=JSON.parse(credential);
  const [host,port]=auth.address.split(":");
  const badVersion=await new Promise((resolve,reject)=>{
    const request=https.request({...auth,host,port,servername:"gleipnir-worker",method:"POST",path:"/v1"},res=>{
      let data="";res.on("data",chunk=>data+=chunk);res.on("end",()=>resolve(JSON.parse(data)));
    });
    request.on("error",reject);request.end(JSON.stringify({op:"info",version:99}));
  });
  assert.match(badVersion.error,/Protocol mismatch/);
  const paused=path.join(root,"0","paused");
  fs.writeFileSync(paused,"1");
  await assert.rejects(call("submit",{input,id:randomUUID()}),/paused/);
  fs.unlinkSync(paused);
  stream=true;
  const id=randomUUID();
  await call("submit",{input,id});
  for(let i=0;i<50&&(await call("status",{id})).state==="running";i++)await delay(20);
  const answer=await call("status",{id});
  assert.equal(answer.result.text,"Поток");
  assert.equal(answer.result.usage.completion_tokens,3);
  truncated=true;
  for(stream of [false,true]){
    const id=randomUUID();
    await call("submit",{input,id});
    for(let i=0;i<50&&(await call("status",{id})).state==="running";i++)await delay(20);
    const failed=await call("status",{id});
    assert.equal(failed.state,"failed");
    assert.match(failed.reason,/truncated/);
    assert.equal(failed.result,undefined);
  }
  await call("revoke");
  fs.writeFileSync(saved,credential);
  await assert.rejects(call("info"),/denied/);
  await call("forget");
  await assert.rejects(call("info"));
  // Forget must succeed even when the local key file is already missing.
  assert.deepEqual(await call("forget"),{ok:true});
});

test("worker refuses a new job below its memory reserve",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gleipnir ram "));
  process.env.GLEIPNIR_WORKER_HOME=root;
  const w=await import("./worker.mjs?lowram");
  const temp=http.createServer().listen(0,"127.0.0.1");
  await once(temp,"listening");const port=temp.address().port;temp.close();
  w.init("127.0.0.1",port,"http://127.0.0.1:"+(port-1)+"/v1");
  const cfg=path.join(root,"worker.json");
  fs.writeFileSync(cfg,JSON.stringify({...JSON.parse(fs.readFileSync(cfg)),reserveMiB:1048576}));
  const s=w.serve();
  t.after(()=>{
    delete process.env.GLEIPNIR_WORKER_HOME;s.closeAllConnections();s.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  await once(s,"listening");
  const {node}=await w.client({op:"pair",address:"127.0.0.1:"+port,code:w.invite()},root);
  await assert.rejects(w.client({op:"submit",node,id:randomUUID(),input:{}},root),/Low RAM/);
});

test("reverse tunnel pins the coordinator and binds only loopback",async()=>{
  const {reverseArgs}=await import("./worker.mjs");
  const argv=reverseArgs("owner@control.test",19842,9842,2222);
  assert.ok(argv.includes("127.0.0.1:19842:127.0.0.1:9842"));
  assert.match(argv.join(" "),/StrictHostKeyChecking=yes/);
  assert.match(argv.join(" "),/ForwardAgent=no/);
  assert.throws(()=>reverseArgs("-oProxyCommand@control",19842,9842));
  assert.throws(()=>reverseArgs("owner@control",80,9842));
});
