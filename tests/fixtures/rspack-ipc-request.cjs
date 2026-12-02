"use strict";

// The request class follows the signed host request shape. The Electron
// transport records calls in memory and has no external effects.
const ipcModule = `Ipc(e,t,n){n.d(t,{client:()=>Client});class Client{
static getInstance(){return new Client}
constructor(){this.pendingRequests=new Map;bridge.subscribe("fetch-response",()=>{})}
async post(e,t,n,i,r,o,a,s){return this.sendRequest("POST",e,{body:t,headers:n,signal:i,responsePriority:r,assertRequestCurrent:o,expectedIdentity:a,onResponseHeaders:s})}
async sendRequest(m,u,o){if("/codex/dictation-stream-connect-info"!==u)return this.fetchJson(u,o);this.pendingRequests.set(u,o);bridge.dispatchMessage("fetch",u,o);return{body:{ok:true,json:{accepted:true}}}}
cancel(u){bridge.dispatchMessage("cancel-fetch",u)}
fetchJson(){return{body:{http:true}}}
}let tail=1}`;

const ipcChunk = `export const __rspack_esm_id=17;export const __webpack_modules__={${ipcModule}};`;

module.exports = { ipcModule, ipcChunk };
