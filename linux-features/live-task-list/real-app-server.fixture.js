"use strict";
const fs=require("fs"),http=require("http"),readline=require("readline"),vm=require("vm"),{spawn}=require("child_process");
const {createTaskListHost}=require("/repo/linux-features/live-task-list/host.js");
const {applyCoreHookSource}=require("/repo/linux-features/live-task-list/core-hook.js");
const {applyCoreIngressSource}=require("/repo/linux-features/acp-task-ui/host-native-origin.js");
const root="/probe/state"; fs.mkdirSync(root,{mode:0o700});
const home="/probe/home/.codex";fs.mkdirSync(home,{recursive:true,mode:0o700});
const flags={modelToolAdvertised:false,receivedCoreRequest:false,rootShapeRecognized:false,stored:false};
const allowPolicy=process.env.FIXTURE_POLICY==="allow";
const withAcp=process.env.FIXTURE_ACP==="on";
let calls=0, coreResult=null, doneResolve, doneReject;
const done=new Promise((resolve,reject)=>{doneResolve=resolve;doneReject=reject});
const server=http.createServer((req,res)=>{
  let body="";req.on("data",chunk=>body+=chunk);req.on("end",()=>{
    const payload=JSON.parse(body);calls++;
    flags.modelToolAdvertised=flags.modelToolAdvertised||JSON.stringify(payload.tools||[]).includes("desktop_task_list_update");
    const item=calls===1?{type:"function_call",call_id:"fixture-call",namespace:"codex_app",name:"desktop_task_list_update",
      arguments:JSON.stringify({expectedGeneration:null,expectedRevision:0,operationId:"fixture-op",operations:[{type:"add",text:"fixture task"}]})}:
      {id:"msg-fixture",type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"fixture complete",annotations:[]}]};
    const response={id:`resp-${calls}`,object:"response",status:"completed",model:"fixture",output:[item],
      usage:{input_tokens:1,output_tokens:1,total_tokens:2}};
    const events=[{type:"response.created",response:{...response,status:"in_progress",output:[]}},
      {type:"response.output_item.done",output_index:0,item},{type:"response.completed",response}];
    res.writeHead(200,{"content-type":"text/event-stream"});for(const event of events)res.write(`data: ${JSON.stringify(event)}\n\n`);res.end();
  });
});
server.listen(0,"127.0.0.1",async()=>{
  let child;
  try {
    const port=server.address().port;
    fs.writeFileSync(`${home}/config.toml`,`model = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nenv_key = "FIXTURE_KEY"\n`,{mode:0o600});
    child=spawn("/codex",["app-server"],{env:{...process.env,FIXTURE_KEY:"fixture"},stdio:["pipe","pipe","pipe"]});
    child.stderr.resume();let next=1;const pending=new Map(),listeners=new Set();
    const rpc=(method,params)=>new Promise((resolve,reject)=>{const id=next++;pending.set(id,{resolve,reject});child.stdin.write(JSON.stringify({id,method,params})+"\n");});
    const decoder='class FixtureConnection{request(e){for(let{methods:t,handler:n}of(this.requestUserInputAutoResolution.observeServerRequest(e),this.internalServerRequestHandlers)){n(e)}return "upstream"}'+
      'notify(e){this.requestUserInputAutoResolution.observeServerNotification(e)}'+
      'async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}}';
    const base=withAcp?applyCoreIngressSource(decoder):decoder;
    const patched=applyCoreHookSource(base);if(patched===base)throw Error("fixture hook unavailable");
    const context={exports:{},require,Buffer};
    vm.runInNewContext(`${patched};exports.Connection=FixtureConnection;`,context);
    const connection=new context.exports.Connection();
    Object.assign(connection,{hostId:"local",connection:child,disposed:false,isLocalAppServerConnection:()=>true,
      captureRequestLifetime:()=>()=>{if(connection.disposed)throw Error("closed")},
      registerInternalNotificationHandler:listener=>{listeners.add(listener);return()=>listeners.delete(listener)},
      readThread:async(threadId,options)=>{const thread=(await rpc("thread/read",{threadId,...options})).thread;
        flags.rootShapeRecognized=thread?.id===threadId&&thread?.sessionId===threadId&&thread?.parentThreadId===null&&thread?.source==="vscode";return thread;},
      requestUserInputAutoResolution:{observeServerRequest(){},observeServerNotification(){}},internalServerRequestHandlers:[],
      userVerification:{remove(){}},turnCwds:{observeClientResponse(response){coreResult=response.result;child.stdin.write(JSON.stringify(response)+"\n");}}});
    const {ingress,coordinator}=createTaskListHost({root,bindProfile:async()=>({profile:"fixture",assertCurrent(){},release(){}}),
      authorizePolicy:allowPolicy?async()=>({assertCurrent(){}}):async()=>{throw Error('fixture denied');}});
    context.__codexLinuxLiveTaskListIngressV1=ingress;
    readline.createInterface({input:child.stdout}).on("line",line=>{
      let message;try{message=JSON.parse(line)}catch{return}
      if(message.method&&message.id!==undefined){
        if(message.method!=="item/tool/call"){child.stdin.write(JSON.stringify({id:message.id,error:{code:-32601,message:"fixture unsupported"}})+"\n");return;}
        flags.receivedCoreRequest=true;
        const route=connection.request(message);if(route?.routeKind!=="server_request_internal")doneReject(Error("fixture request was not claimed"));return;
      }
      if(message.method){connection.notify(message);for(const listener of [...listeners])listener(message);
        if(message.method==="turn/completed")doneResolve(message.params);return;}
      const wait=pending.get(message.id);if(wait){pending.delete(message.id);message.error?wait.reject(Error(message.error.message)):wait.resolve(message.result);}
    });
    child.on("exit",code=>{if(!connection.disposed)doneReject(Error(`fixture CLI exited ${code}`));});
    await rpc("initialize",{clientInfo:{name:"codex_vscode",version:"fixture"},capabilities:{experimentalApi:true}});
    child.stdin.write(JSON.stringify({method:"initialized",params:{}})+"\n");
    const spec={type:"namespace",name:"codex_app",description:"Fixture tools",tools:[{type:"function",name:"desktop_task_list_update",
      description:"Fixture task list",inputSchema:{type:"object",additionalProperties:true}}]};
    const started=await rpc("thread/start",{cwd:"/probe",model:"fixture",dynamicTools:[spec]});
    await rpc("turn/start",{threadId:started.thread.id,input:[{type:"text",text:"Run the fixture tool."}]});
    const deadline=new Promise((_,reject)=>setTimeout(()=>reject(Error("fixture deadline")),15000));
    const finished=await Promise.race([done,deadline]);
    const result=await coordinator.start({kind:"read",scope:{profile:"fixture",rootTask:started.thread.id},input:{},assertCurrent(){}}).result;
    flags.stored=result.ok&&result.value.items.length===1&&result.value.items[0].text==="fixture task";
    let coreCode = null;
    try { coreCode = JSON.parse(coreResult?.contentItems?.[0]?.text ?? '{}').code ?? null; } catch {}
    console.log(JSON.stringify({flags,turnStatus:finished.turn?.status,coreSuccess:coreResult?.success===true,coreCode,providerCalls:calls}));
    const correct=flags.modelToolAdvertised&&flags.receivedCoreRequest&&flags.rootShapeRecognized&&
      flags.stored===allowPolicy&&(coreResult?.success===true)===allowPolicy;
    connection.disposed=true;child.kill("SIGTERM");server.close();process.exit(correct?0:1);
  }catch(error){if(child)child.kill("SIGTERM");server.close();console.log(JSON.stringify({flags,error:String(error.message)}));process.exit(1);}
});
