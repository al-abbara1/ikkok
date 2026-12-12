const WebSocket=require('ws');const url='ws://localhost:8097';
function cli(name,kit){return new Promise(res=>{const ws=new WebSocket(url);const c={ws,me:null,id:0,log:[]};
 ws.on('message',d=>{const m=JSON.parse(d);for(const x of (m.t==='batch'?m.m:[m])){
  if(x.t==='kits')ws.send(JSON.stringify({t:'join',name,kit,map:'default'}));
  if(x.t==='hello')c.id=x.id;if(x.t==='s')c.me=x.me;if(x.t==='chat')c.log.push(x.m);}});
 ws.on('open',()=>setTimeout(()=>res(c),300));});}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{const a=await cli('A','spear'),b=await cli('B','duelist');
 console.log('ids',a.id,b.id,'b',b.me.slice(0,3));
 a.ws.send(JSON.stringify({t:'chat',m:'!tp '+b.id}));await sleep(500);
 console.log('a',a.me.slice(0,3),'log',a.log.slice(-2));process.exit(0)})();
