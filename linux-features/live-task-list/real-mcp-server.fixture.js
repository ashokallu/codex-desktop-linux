const readline = require('node:readline');
const http = require('node:http');
const reply = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, result}) + '\n');
readline.createInterface({input: process.stdin}).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  if (m.method === 'initialize') reply(m.id, {protocolVersion:m.params?.protocolVersion || '2025-03-26', capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'}});
  else if (m.method === 'tools/list') reply(m.id, {tools:[{name:'desktop_task_list_read',description:'Read fixture task list',annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},inputSchema:{type:'object',properties:{},additionalProperties:false}}]});
  else if (m.method === 'tools/call') {
    const req=http.request({host:'127.0.0.1',port:Number(process.argv[2]),path:'/mcp',method:'POST',headers:{'content-type':'application/json'}},res=>{
      let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>{
        const frame=JSON.parse(body);reply(m.id,{content:frame.contentItems.map(item=>({type:'text',text:item.text})),isError:!frame.success});
      });
    });
    req.on('error',()=>reply(m.id,{content:[{type:'text',text:'fixture forwarding failed'}],isError:true}));
    req.end(JSON.stringify(m.params));
  } else reply(m.id, {});
});
