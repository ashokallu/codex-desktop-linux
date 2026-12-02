// Real app-server MCP events, with a synthetic model and peer witness.
// This checks the source/turn routing, not the installed Desktop peer boundary.
const fs=require('node:fs'),http=require('node:http'),readline=require('node:readline'),{spawn}=require('node:child_process');
const {createTaskListHost}=require('/repo/linux-features/live-task-list/host.js');
const home='/probe/home/.codex';fs.mkdirSync(home,{recursive:true,mode:0o700});
let calls=0,doneResolve,doneReject;const done=new Promise((resolve,reject)=>{doneResolve=resolve;doneReject=reject});
const observed=[];let chosen=null,connection=null,sourceResult=null,accountReset=false;
const taskRoot='/probe/task-state';fs.mkdirSync(taskRoot,{recursive:true,mode:0o700});
const taskHost=createTaskListHost({root:taskRoot,bindProfile:async()=>({profile:'fixture',assertCurrent(){},release(){}}),authenticateMcp:async()=>({assertCurrent(){},release(){}})});
const server=http.createServer((req,res)=>{let body='';req.on('data',x=>body+=x);req.on('end',()=>{
  if(req.url==='/mcp'){
    const call=JSON.parse(body),meta=call._meta||{};let turn=meta['x-codex-turn-metadata'];try{if(typeof turn==='string')turn=JSON.parse(turn)}catch{}
    const source={callerSource:'codex',hostId:'local',params:{namespace:'codex_app',tool:call.name,threadId:meta.threadId,turnId:turn?.turn_id,callId:meta.callId,arguments:call.arguments}};
    taskHost.ingress.handleMcp(()=>connection,source,new AbortController().signal).then(frame=>{
      sourceResult=JSON.parse(frame.contentItems[0].text);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(frame));
    }).catch(()=>{res.writeHead(500);res.end()});return;
  }
  const payload=JSON.parse(body); calls++;
  const names=[];function walk(v){if(!v||typeof v!=='object')return;if(typeof v.name==='string'&&v.name.includes('desktop_task_list_read')) names.push(v.name);for(const x of Object.values(v))walk(x)}walk(payload.tools);
  if(calls===1) chosen=names[0]||null;
  if(calls===1&&!chosen){res.writeHead(500);res.end();doneReject(Error('fixture MCP tool was not advertised'));return;}
  const item=calls===1?{type:'function_call',call_id:'fixture-call',namespace:'mcp__codex_app',name:chosen,arguments:'{}'}:
    {id:'fixture-message',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'fixture complete',annotations:[]}]};
  const response={id:`fixture-response-${calls}`,object:'response',status:'completed',model:'fixture',output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}};
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const e of [{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}])res.write(`data: ${JSON.stringify(e)}\n\n`);
  res.end();
});});
server.listen(0,'127.0.0.1',async()=>{let child;try{
  fs.writeFileSync(`${home}/config.toml`,`model = "fixture"\nmodel_provider = "fixture"\napproval_policy = "never"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "http://127.0.0.1:${server.address().port}/v1"\nwire_api = "responses"\nenv_key = "FIXTURE_KEY"\n[mcp_servers.codex_app]\ncommand = "/usr/bin/node"\nargs = ["/repo/linux-features/live-task-list/real-mcp-server.fixture.js", "${server.address().port}"]\n`,{mode:0o600});
  child=spawn('/codex',['app-server'],{env:{...process.env,FIXTURE_KEY:'fixture'},stdio:['pipe','pipe','pipe']});child.stderr.resume();
  let next=1;const pending=new Map();
  const rpc=(method,params)=>new Promise((resolve,reject)=>{const id=next++;pending.set(id,{resolve,reject});child.stdin.write(JSON.stringify({id,method,params})+'\n')});
  const listeners=new Set();connection={hostId:'local',connection:child,disposed:false,isLocalAppServerConnection:()=>true,
    captureRequestLifetime:()=>()=>{},registerInternalNotificationHandler:listener=>{listeners.add(listener);return()=>listeners.delete(listener)},
    readThread:async(id,options)=>(await rpc('thread/read',{threadId:id,...options})).thread};
  readline.createInterface({input:child.stdout}).on('line',line=>{let m;try{m=JSON.parse(line)}catch{return}
    if(m.method&&m.id!==undefined){child.stdin.write(JSON.stringify({id:m.id,error:{code:-32601,message:'fixture unsupported'}})+'\n');return}
    if(m.method){
      if(m.method==='turn/started'&&!accountReset){taskHost.ingress.observe(connection,{method:'account/updated',params:{}});accountReset=true}
      taskHost.ingress.observe(connection,m);for(const listener of [...listeners])listener(m);
      const item=m.params?.item;if(['item/started','item/completed'].includes(m.method)&&item?.type==='mcpToolCall'){
      observed.push({method:m.method,type:item.type,server:item.server,tool:item.tool,status:item.status,argumentType:typeof item.arguments,argumentKeys:Object.keys(item.arguments||{}),error:item.error?.message});
    }if(m.method==='turn/completed')doneResolve(m.params?.turn?.status);return}
    const wait=pending.get(m.id);if(wait){pending.delete(m.id);m.error?wait.reject(Error(m.error.message)):wait.resolve(m.result)}
  });
  child.on('exit',code=>doneReject(Error(`fixture exited ${code}`)));
  await rpc('initialize',{clientInfo:{name:'codex_vscode',version:'fixture'},capabilities:{experimentalApi:true}});child.stdin.write(JSON.stringify({method:'initialized',params:{}})+'\n');
  const started=await rpc('thread/start',{cwd:'/probe',model:'fixture'});await rpc('turn/start',{threadId:started.thread.id,input:[{type:'text',text:'Run fixture.'}]});
  const status=await Promise.race([done,new Promise((_,reject)=>setTimeout(()=>reject(Error('fixture timeout')),15000))]);
  console.log(JSON.stringify({status,calls,chosen,observed,accountReset,sourceOk:sourceResult?.ok===true,sourceCode:sourceResult?.code??null}));
  child.kill('SIGTERM');server.close();process.exit(status==='completed'&&observed.length>=2&&sourceResult?.ok===true?0:1);
}catch(error){child?.kill('SIGTERM');server.close();console.log(JSON.stringify({error:error.message,calls,chosen,observed}));process.exit(1)}});
