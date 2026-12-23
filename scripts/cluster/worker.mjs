// Node 18+. Worker forwards bounded inference requests to ONE loopback API.
// No project filesystem, tool execution, arbitrary destination or model launcher.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import https from "node:https";
import tls from "node:tls";
import net from "node:net";
import dgram from "node:dgram";
import {execFileSync,spawn} from "node:child_process";
import {randomBytes,createHash,timingSafeEqual,X509Certificate} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";

const version=1, maxBytes=512*1024;
const check=(condition,reason)=>{if(!condition)throw Error(reason)};
const hash=data=>createHash("sha256").update(data).digest("hex");
const secret=()=>randomBytes(24).toString("hex");
const dir=path.resolve(process.env.GLEIPNIR_WORKER_HOME||path.join(os.homedir(),".gleipnir-worker"));
const read=file=>fs.readFileSync(path.join(dir,file),"utf8");
const write=(file,data)=>fs.writeFileSync(path.join(dir,file),data,{mode:0o600});
const config=()=>JSON.parse(read("worker.json"));
const ssl=(...args)=>execFileSync("openssl",args,{cwd:dir,stdio:"ignore",windowsHide:true});
const fingerprint=()=>hash(new X509Certificate(read("ca.pem")).raw);
const expires=()=>Date.now()+300000;
const limit=(value,min,max)=>Number.isSafeInteger(value)&&value>=min&&value<=max;
const unlink=file=>fs.rmSync(path.join(dir,file),{force:true});

export function init(host="127.0.0.1",port="9842",api="http://127.0.0.1:8092/v1") {
  check(net.isIP(host)===4&&host!=="0.0.0.0"&&limit(+port,1024,65535),"Specify one IPv4 interface and port");
  check(/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/.test(api)&&+new URL(api).port!==+port,"Loopback /v1 API required");
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  check(!fs.existsSync(path.join(dir,"ca.key")),"Already initialized");
  ssl("req","-x509","-newkey","rsa:3072","-nodes","-subj","/CN=Gleipnir Private CA","-addext","basicConstraints=critical,CA:TRUE","-days","3650","-keyout","ca.key","-out","ca.pem");
  issue("worker","serverAuth");
  write("worker.json",JSON.stringify({host,port:+port,api,slots:1,reserveMiB:2048,context:8192,tools:false,discover:false,stream:true},null,2));
  return dir;
}

function issue(name,purpose) {
  write("ext.txt","basicConstraints=critical,CA:FALSE\nextendedKeyUsage="+purpose+"\nsubjectAltName=DNS:gleipnir-"+name+"\n");
  ssl("req","-new","-newkey","rsa:2048","-nodes","-subj","/CN=gleipnir-"+name,"-keyout",name+".key","-out",name+".csr");
  ssl("x509","-req","-in",name+".csr","-CA","ca.pem","-CAkey","ca.key","-CAcreateserial","-days","365","-extfile","ext.txt","-out",name+".pem");
  unlink(name+".csr");
  unlink("ext.txt");
}

export function invite() {
  check(!fs.existsSync(path.join(dir,"owner")),"Revoke existing coordinator first");
  issue("controller","clientAuth");
  const code=secret();
  write("invite",JSON.stringify({digest:hash(code),expires:expires()}));
  return fingerprint()+"."+code;
}
export function revoke(){
  for(const file of ["owner","invite","controller.key","controller.pem"])unlink(file);
}
const owner=()=>{try{return read("owner")}catch{return ""}};
async function bounded(stream,cap=maxBytes) {
  const chunks=[];let size=0;
  for await(const chunk of stream){
    size+=chunk.length;check(size<=cap,"Payload too large");chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
function processor(){
  const cpus=os.cpus();
  return {arch:process.arch,cpu:cpus[0]?.model||process.arch,threads:os.availableParallelism?.()||cpus.length||1};
}
function memory(){
  let free=os.freemem(),total=os.totalmem();
  if(process.platform==="linux"){
    try{
      const data=fs.readFileSync("/proc/meminfo","utf8");
      free=Number(data.match(/MemAvailable:\s+(\d+)/)[1])*1024;
      const group=fs.readFileSync("/proc/self/cgroup","utf8").match(/^0::(\/.*)$/m)?.[1]||"/";
      const root="/sys/fs/cgroup";
      let at=root+path.resolve("/",group);
      while(at.startsWith(root)){
        try{
          const max=Number(fs.readFileSync(at+"/memory.max","utf8"));
          if(Number.isFinite(max)){
            total=Math.min(total,max);
            free=Math.min(free,Math.max(0,max-Number(fs.readFileSync(at+"/memory.current","utf8"))));
          }
        }catch{}
        at=path.dirname(at);
      }
    }catch{}
  }
  return {free:Math.floor(free/1048576),total:Math.floor(total/1048576)};
}
function telemetry(){
  let temperature;
  if(process.platform==="linux"){
    try{
      const root="/sys/class/thermal/";
      const values=fs.readdirSync(root).filter(x=>/^thermal_zone\d+$/.test(x)).slice(0,16).flatMap(x=>{
        try{return [Number(fs.readFileSync(root+x+"/temp","utf8"))/1000]}catch{return []}
      }).filter(t=>t>0&&t<150);
      if(values.length)temperature=Math.round(Math.max(...values));
    }catch{}
  }
  return {temperature,load:Math.round(os.loadavg()[0]*100)/100};
}
async function sensors(){
  const {execFile}=await import("node:child_process");
  return new Promise(resolve=>execFile("nvidia-smi",["--query-gpu=name,memory.free,memory.total,temperature.gpu","--format=csv,noheader,nounits"],{windowsHide:true,timeout:1500,maxBuffer:4096},(err,data)=>resolve(err?null:data.trim().slice(0,256))));
}

// Only keep completion text and counters. Never execute upstream tool calls.
async function streamResult(body,job){
  const decoder=new TextDecoder();
  let text="",buffer="",usage,timings,done=false,truncated=false,bytes=0;
  const line=s=>{
    if(!s.startsWith("data:"))return;
    const json=s.slice(5).trim();
    if(json==="[DONE]"){done=true;return}
    if(!json)return;
    const event=JSON.parse(json);
    if(event.usage)usage=event.usage;
    if(event.timings)timings=event.timings;
    const choice=event.choices?.[0];
    if(choice?.finish_reason){
      done=true;
      if(choice.finish_reason==="length")truncated=true;
    }
    if(choice?.delta?.content){
      text+=choice.delta.content;
      check(text.length<=64000,"Oversized response");
      job.generated=Math.ceil(text.length/3.5);
    }
  };
  for await(const chunk of body){
    bytes+=chunk.length;
    check(bytes<8*1024*1024,"Stream limit");
    buffer+=decoder.decode(chunk,{stream:true});
    const lines=buffer.split(/\r?\n/);buffer=lines.pop();
    for(const s of lines)line(s);
  }
  line(buffer+decoder.decode());
  check(done,"Incomplete stream");
  check(!truncated,"Response truncated at token limit");
  return {choices:[{message:{content:text}}],usage,timings};
}

async function backend(cfg,payload,signal,job){
  const url=cfg.api+(payload?"/chat/completions":"/models");
  const sendReq=async bodyObj=>fetch(url,{method:bodyObj?"POST":"GET",redirect:"error",signal,
    headers:{"Content-Type":"application/json",...(process.env.GLEIPNIR_WORKER_API_KEY?{Authorization:"Bearer "+process.env.GLEIPNIR_WORKER_API_KEY}:{})},
    body:bodyObj?JSON.stringify(bodyObj):undefined});
  let res=await sendReq(payload);
  if((res.status===400||res.status===422)&&payload?.stream_options){
    void res.body?.cancel().catch(()=>{});
    const {stream_options:_ignored,...fallback}=payload;
    res=await sendReq(fallback);
  }
  if(!res.ok||!res.body){
    void res.body?.cancel().catch(()=>{});
    throw Error("Backend HTTP "+res.status);
  }
  if(job&&res.headers.get("content-type")?.includes("text/event-stream"))return streamResult(res.body,job);
  return bounded(res.body);
}

const beacon="gleipnir-discovery-1";
function advertise(cfg){
  const socket=dgram.createSocket({type:"udp4",reuseAddr:true});
  let closed=false;
  const close=()=>{if(!closed){closed=true;try{socket.close()}catch{}}};
  socket.on("error",close);
  socket.on("message",(data,peer)=>{
    if(data.toString()===beacon)socket.send(beacon+" "+cfg.port,peer.port,peer.address);
  });
  socket.bind(39842,()=>{try{socket.addMembership("239.255.98.42",cfg.host)}catch{close()}});
  return {close};
}
async function discover(){
  const found=new Set();
  await Promise.all(Object.values(os.networkInterfaces()).flat().filter(i=>i.family==="IPv4"&&!i.internal).map(async i=>{
    const socket=dgram.createSocket("udp4");
    socket.on("error",()=>{});
    socket.on("message",(data,peer)=>{
      const [type,port]=data.toString().split(" ");
      if(type===beacon&&limit(+port,1024,65535)&&found.size<32)found.add(peer.address+":"+port);
    });
    try{
      socket.bind(0,i.address,()=>{
        try{socket.setMulticastTTL(1);socket.setMulticastInterface(i.address);socket.send(beacon,39842,"239.255.98.42")}catch{}
      });
      await delay(1200);
    }finally{socket.close()}
  }));
  return [...found];
}

export function serve(){
  const rates=new Map();
  const cfg=config();
  check(net.isIP(cfg.host)===4&&cfg.host!=="0.0.0.0"&&limit(cfg.port,1024,65535)&&/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/.test(cfg.api)&&limit(+new URL(cfg.api).port,1,65535)&&+new URL(cfg.api).port!==cfg.port&&limit(cfg.slots,1,8)&&limit(cfg.context,1024,1048576)&&limit(cfg.reserveMiB,512,1048576),"Invalid worker.json");
  const jobs=new Map();
  let lastRate=null;
  const active=()=>[...jobs.values()].filter(j=>j.state==="running");
  const paused=()=>fs.existsSync(path.join(dir,"paused"));
  const stop=(j,reason)=>{if(j.state==="running"){j.state="failed";j.reason=reason;j.control.abort()}};
  const trimJobs=()=>{
    while(jobs.size>=128){
      const old=[...jobs.entries()].find(([,j])=>j.state!=="running");
      if(!old)break;
      jobs.delete(old[0]);
    }
  };
  const timer=setInterval(()=>{
    const now=Date.now(),trusted=owner(),ram=memory();
    for(const [id,j] of jobs){
      if(j.owner!==trusted){stop(j,"Revoked");jobs.delete(id);continue}
      if(j.deadline<=now)stop(j,"Expired");
      if(ram.free<cfg.reserveMiB)stop(j,"Low RAM");
      if(j.deadline+600000<now)jobs.delete(id);
    }
  },1000);
  const udp=cfg.discover?advertise(cfg):null;
  const ca=read("ca.pem");
  const server=https.createServer({ca,key:read("worker.key"),cert:read("worker.pem")+ca,requestCert:true,rejectUnauthorized:false,minVersion:"TLSv1.2",handshakeTimeout:10000,requestTimeout:10000,headersTimeout:8000},async(req,res)=>{
    const send=(data,code=200)=>{
      if(res.headersSent||res.writableEnded)return;
      res.writeHead(code,{"content-type":"application/json","cache-control":"no-store","connection":"close"});
      res.end(JSON.stringify({version,...data}));
    };
    try{
      check(req.method==="POST"&&req.url==="/v1","Protocol");
      const peer=req.socket.getPeerCertificate();
      const trustedOwner=owner();
      const authed=!!(req.socket.authorized&&peer.raw&&trustedOwner&&hash(peer.raw)===trustedOwner);
      const q=await bounded(req,!authed?1024:maxBytes);
      check(owner()===trustedOwner,"Access denied");
      check(q.version===version,"Protocol mismatch");
      if(q.op==="pair"){
        check(!trustedOwner&&fs.existsSync(path.join(dir,"invite")),"Pairing closed");
        const offer=JSON.parse(read("invite"));
        const given=Buffer.from(hash(String(q.code)),"hex");
        const expected=typeof offer.digest==="string"?Buffer.from(offer.digest,"hex"):Buffer.alloc(0);
        check(offer.expires>Date.now()&&given.length===expected.length&&timingSafeEqual(given,expected),"Wrong or expired code");
        const cert=read("controller.pem"),key=read("controller.key");
        unlink("invite");unlink("controller.key");
        write("owner",hash(new X509Certificate(cert).raw));
        return send({cert,key});
      }
      check(authed,"Access denied");
      const identity=trustedOwner;
      if(q.op==="info"){
        let apiError;
        const [models,gpu]=await Promise.all([backend(cfg,null,AbortSignal.timeout(3000)).catch(e=>{
          apiError=/^Backend HTTP \d{3}$/.test(e.message)?e.message:"API unavailable";
          return null;
        }),q.probe?null:sensors()]);
        check(owner()===identity,"Access denied");
        const list=Array.isArray(models?.data)?models.data.slice(0,32).map(m=>String(m.id).slice(0,128)):[];
        return send({name:os.hostname(),models:list,apiError,waitStatus:true,...telemetry(),...processor(),
          ...memory(),gpu,lastRate,rates:[...rates.values()],slots:cfg.slots,active:active().length,context:cfg.context,tools:false,paused:paused(),reserve:cfg.reserveMiB});
      }
      if(q.op==="revoke"){revoke();rates.clear();lastRate=null;return send({ok:true})}
      check(/^[a-f0-9-]{36}$/.test(q.id),"Invalid task");
      const prev=jobs.get(q.id);
      if(prev)check(prev.owner===identity,"Access denied");
      if(q.op==="cancel"){
        if(prev)stop(prev,"Cancelled");
        else{trimJobs();if(jobs.size<128)jobs.set(q.id,{owner:identity,state:"failed",reason:"Cancelled",deadline:Date.now()})}
        return send({ok:true});
      }
      if(q.op==="status" && prev && limit(q.waitMs,1,3500)){
        const until=Date.now()+q.waitMs;
        while(prev.state==="running" && Date.now()<until && !res.destroyed){
          await new Promise(done=>setTimeout(done,Math.min(100,until-Date.now())));
        }
        check(owner()===identity,"Access denied");
      }
      const snapshot=prev?{state:prev.state,reason:prev.reason,result:prev.result,generated:prev.generated}:{state:"unknown"};
      if(q.op==="status")return send(snapshot);
      check(q.op==="submit","Unknown operation");
      const input=q.input,digest=hash(JSON.stringify(input));
      if(prev){check(prev.digest===digest,"Conflicting task");return send(snapshot)}
      trimJobs();
      check(!paused(),"Worker paused");
      check(jobs.size<128&&active().length<cfg.slots,"Busy");
      const headroom=input.extraMiB??0;
      check(limit(headroom,0,1048576),"Invalid RAM requirement");
      const committed=active().reduce((sum,item)=>sum+(item.extraMiB||0),0);
      check(memory().free>=cfg.reserveMiB+committed+headroom,"Low RAM");
      check(typeof input.model==="string"&&input.model.length>0&&input.model.length<=128&&typeof input.prompt==="string"&&limit(input.tokens,1,4096)&&limit(input.ms,1000,600000),"Invalid task");
      check(input.prompt.length/2+input.tokens<=cfg.context,"Context limit");
      const started=Date.now();
      const j={owner:identity,digest,extraMiB:headroom,state:"running",control:new AbortController(),deadline:Date.now()+input.ms};
      jobs.set(q.id,j);
      send({state:j.state});
      const reqPayload={messages:[{role:"user",content:input.prompt}],model:input.model,max_tokens:input.tokens,stream:!!cfg.stream,
        ...(cfg.stream?{stream_options:{include_usage:true}}:{})};
      void backend(cfg,reqPayload,j.control.signal,j)
        .then(data=>{
          if(j.state!=="running")return;
          if(j.deadline<=Date.now())return stop(j,"Expired");
          if(j.owner!==owner())return stop(j,"Revoked");
          check(data.choices?.[0]?.finish_reason!=="length","Response truncated at token limit");
          const text=data.choices?.[0]?.message?.content;
          check(typeof text==="string"&&text.trim()&&text.length<=64000,"Empty or oversized response");
          j.result={text,usage:data.usage&&{prompt_tokens:data.usage.prompt_tokens,completion_tokens:data.usage.completion_tokens}};
          const elapsed=Math.max(1,Date.now()-started);
          const counted=Number.isSafeInteger(data.usage?.completion_tokens)&&data.usage.completion_tokens>0
            ? data.usage.completion_tokens
            : (Number.isFinite(j.generated)&&j.generated>0?j.generated:0);
          const timedRate=typeof data.timings?.predicted_per_second==="number"&&Number.isFinite(data.timings.predicted_per_second)&&data.timings.predicted_per_second>0
            ? Math.round(data.timings.predicted_per_second*10)/10
            : null;
          lastRate=counted>0?Math.round(10000*counted/elapsed)/10:timedRate;
          if(lastRate>0&&["search","analysis","review","patch"].includes(input.role)){
            const key=JSON.stringify([input.role,input.model]);
            const rate=Math.round((rates.has(key)?rates.get(key).rate*.7+lastRate*.3:lastRate)*10)/10;
            rates.delete(key);
            rates.set(key,{model:input.model,role:input.role,rate});
            if(rates.size>128)rates.delete(rates.keys().next().value);
          }
          j.state="complete";
        }).catch(err=>{
          const msg=err instanceof Error&&!("code" in err)&&err.message?err.message.slice(0,120):"Local API failed";
          stop(j,msg);
        });
    }catch(error){
      const msg=error&&typeof error==="object"&&"code" in error?"Worker I/O error":String(error?.message||"Invalid request").slice(0,160);
      send({error:msg},400);
    }
  });
  const cleanup=()=>{clearInterval(timer);udp?.close()};
  server.on("error",cleanup);
  server.on("close",()=>{cleanup();for(const j of active())stop(j,"Stopping")});
  server.maxConnections=32;
  server.listen(cfg.port,cfg.host);
  return server;
}

function endpoint(address){
  const [host,port,...rest]=address.split(":");
  check(!rest.length&&net.isIP(host)===4&&limit(+port,1024,65535),"IPv4:port required");
  return {host,port:+port,servername:"gleipnir-worker",minVersion:"TLSv1.2"};
}
// Bootstrap obtains public certificates only. The invitation pins the CA before any secret is sent.
function pinnedCA(address,pin){
  return new Promise((resolve,reject)=>{
    const sock=tls.connect({...endpoint(address),rejectUnauthorized:false},()=>{
      const leaf=sock.getPeerCertificate(true);
      const root=leaf.issuerCertificate?.raw;
      sock.destroy();
      if(!root||hash(root)!==pin)return reject(Error("Worker certificate mismatch"));
      resolve(new X509Certificate(root).toString());
    });
    sock.setTimeout(4500,()=>sock.destroy(Error("Timeout")));
    sock.on("error",reject);
  });
}
function request(auth,q){
  return new Promise((resolve,reject)=>{
    const req=https.request({...endpoint(auth.address),ca:auth.ca,key:auth.key,cert:auth.cert,
      path:"/v1",method:"POST",agent:false,signal:AbortSignal.timeout(8000)},async res=>{
      try{
        const reply=await bounded(res);
        check(reply.version===version,"Protocol mismatch");
        check(res.statusCode===200,String(reply.error||"Failed").slice(0,160));
        resolve(reply);
      }catch(e){reject(e)}
    });
    req.on("error",reject);
    req.end(JSON.stringify({...q,version}));
  });
}

export async function client(q,home){
  if(q.op==="discover")return discover();
  if(q.op==="pair"){
    const [pin,code]=q.code.trim().split(".");
    check(/^[a-f0-9]{48}$/.test(code),"Invalid code");
    const ca=await pinnedCA(q.address,pin);
    fs.mkdirSync(home,{recursive:true,mode:0o700});
    const {cert,key}=await request({address:q.address,ca},{op:"pair",code});
    const node=secret(),auth={address:q.address,ca,key,cert};
    fs.writeFileSync(path.join(home,node),JSON.stringify(auth),{mode:0o600,flag:"wx"});
    return {node};
  }
  check(/^[a-f0-9]{48}$/.test(q.node),"Invalid node");
  const file=path.join(home,q.node);
  if(q.op==="forget"){fs.rmSync(file,{force:true});return {ok:true}}
  const auth=JSON.parse(fs.readFileSync(file,"utf8"));
  if(q.op==="revoke"){
    await request(auth,{op:"revoke"});
    fs.unlinkSync(file);
    return {ok:true};
  }
  check(["submit","status","cancel","info"].includes(q.op),"Unknown operation");
  return request(auth,{op:q.op,id:q.id,input:q.input,probe:q.probe,waitMs:q.waitMs});
}

// Administrator must verify and pin the coordinator in known_hosts first.
export function reverseArgs(target,remote,worker,port=22){
  check(typeof target==="string"&&/^[a-zA-Z_][\w.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(target),"Expected user@host");
  check(limit(+remote,1024,65535)&&limit(+worker,1024,65535)&&limit(+port,1,65535),"Invalid ports");
  return ["-F","none","-NT","-oBatchMode=yes","-oStrictHostKeyChecking=yes","-oForwardAgent=no",
    "-oExitOnForwardFailure=yes","-oServerAliveInterval=10","-oServerAliveCountMax=3",
    "-p",String(+port),"-R","127.0.0.1:"+(+remote)+":127.0.0.1:"+(+worker),target];
}
async function reverse([target,remote,port]){
  const cfg=config();
  check(cfg.host==="127.0.0.1","Reverse tunnel requires a loopback Worker");
  const params=reverseArgs(target,remote,cfg.port,port);
  let stopped=false,child;
  const ctrl=new AbortController();
  for(const sig of ["SIGTERM","SIGINT"])process.once(sig,()=>{stopped=true;ctrl.abort();child?.kill()});
  while(!stopped){
    child=spawn("ssh",params,{stdio:["ignore","ignore","inherit"],windowsHide:true});
    await new Promise((resolve,reject)=>{
      child.once("error",reject);
      child.once("exit",resolve);
    });
    if(!stopped)await delay(15000,undefined,{signal:ctrl.signal}).catch(()=>{});
  }
}

async function main([op,...args]){
  if(op==="client"){
    try{console.log(JSON.stringify({ok:await client(await bounded(process.stdin),args[0])}))}
    catch(e){console.log(JSON.stringify({error:e.code||e.message.slice(0,160)}))}
    return;
  }
  switch(op){
    case "reverse":await reverse(args);break;
    case "doctor":{
      let openssl="";
      try{openssl=execFileSync("openssl",["version"],{encoding:"utf8",windowsHide:true}).trim()}catch{}
      const ready=Number(process.versions.node.split(".")[0])>=18&&/^OpenSSL 3\./.test(openssl);
      console.log({...processor(),...memory(),platform:process.platform,node:process.version,openssl:openssl||"missing",ready});
      if(!ready){console.error("See REQUIREMENTS.md — install Node.js 18+ and OpenSSL 3 on PATH");process.exitCode=1}
      break;
    }
    case "init":console.log(init(...args));break;
    case "invite":console.log("Single use, valid 5 minutes:\n"+invite());break;
    case "revoke":revoke();break;
    case "pause":write("paused","1");break;
    case "resume":unlink("paused");break;
    case "serve":{
      const s=serve();
      for(const sig of ["SIGTERM","SIGINT"])process.on(sig,()=>{s.close();s.closeAllConnections()});
      break;
    }
    case "status":{
      const c=config();
      console.log({...processor(),host:c.host,port:c.port,paired:!!owner(),paused:fs.existsSync(path.join(dir,"paused")),...memory()});
      break;
    }
    case "service":{
      check(!process.env.GLEIPNIR_WORKER_HOME,"Service requires default worker directory");
      const windows=process.platform==="win32";
      const bin=process.execPath,script=fileURLToPath(import.meta.url);
      if(windows){
        const task="GleipnirWorker";
        const exe=(...a)=>execFileSync("schtasks.exe",a,{stdio:"inherit"});
        if(args[0]==="remove"){try{exe("/End","/TN",task)}catch{}exe("/Delete","/TN",task,"/F");break}
        exe("/Create","/SC","ONLOGON","/TN",task,"/TR",'"'+bin+'" "'+script+'" serve',"/RL","LIMITED");
        exe("/Run","/TN",task);
      }else{
        const folder=path.join(os.homedir(),".config/systemd/user");
        const name="gleipnir-worker.service",unit=path.join(folder,name);
        const system=(...a)=>execFileSync("systemctl",["--user",...a],{stdio:"inherit"});
        if(args[0]==="remove"){system("disable","--now",name);fs.rmSync(unit);system("daemon-reload");break}
        fs.mkdirSync(folder,{recursive:true});
        check(!/[%$"\r\n\\]/.test(script+bin),"Unsupported service path");
        fs.writeFileSync(unit,'[Unit]\nDescription=Gleipnir Worker\n[Service]\nExecStart="'+bin+'" "'+script+'" serve\nRestart=on-failure\nUMask=0077\nNoNewPrivileges=yes\n[Install]\nWantedBy=default.target\n',{flag:"wx"});
        system("daemon-reload");system("enable","--now",name);
      }
      break;
    }
    default:console.log("doctor | reverse user@host coordinatorPort [sshPort] | init [IPv4] [port] [local /v1 URL] | serve | invite | revoke | pause | resume | status | service [remove]");
  }
}
if(process.argv[1]&&fs.existsSync(process.argv[1])&&fs.realpathSync.native(process.argv[1])===fs.realpathSync.native(fileURLToPath(import.meta.url))){
  main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1});
}
