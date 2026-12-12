const WebSocket=require('ws');const url='ws://localhost:8098';
function cli(name,kit){return new Promise(res=>{const ws=new WebSocket(url);const c={ws,hits:[],log:[],me:null,id:0};
 ws.on('message',d=>{const m=JSON.parse(d);for(const x of (m.t==='batch'?m.m:[m])){
  if(x.t==='kits')ws.send(JSON.stringify({t:'join',name,kit,map:'default'}));
  if(x.t==='hello')c.id=x.id;if(x.t==='s')c.me=x.me;if(x.t==='hit')c.hits.push(x);if(x.t==='chat')c.log.push(x.m);if(x.t==='kit')c.kit=x;}});
 ws.on('open',()=>setTimeout(()=>res(c),300));});}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));const J=o=>JSON.stringify(o);
(async()=>{
 const a=await cli('Alice','spear'),b=await cli('Bob','duelist');
 a.ws.send(J({t:'chat',m:'!tp '+b.id}));await sleep(300);
 // Bob is at +z of Alice? Alice placed at z+2 of bob; yaw 0 faces -z => facing Bob
 b.ws.send(J({t:'in',k:0,yaw:0,pitch:0,h:57,e:0}));
 for(let i=0;i<16;i++){const yw=[0,180,270,90][i%4];for(let r=0;r<3;r++){a.ws.send(J({t:'in',k:0,yaw:yw,pitch:0,h:52,e:0}));a.ws.send(J({t:'atk',h:52}));await sleep(300);} await sleep(700);if(b.me[8]<=0)break;}
 console.log('bob hp',b.me[8],'hits',b.hits.length,'last',JSON.stringify(b.hits[b.hits.length-1]));
 console.log('log',a.log.filter(x=>/killed|died|smash/.test(x)));
 if(b.me[8]<=0){b.ws.send(J({t:'respawn',kit:'mace'}));await sleep(300);console.log('respawned hp',b.me[8],'kit',b.kit.name);}
 process.exit(0);})();
