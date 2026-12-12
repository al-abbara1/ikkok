const WebSocket=require('ws');const url='ws://localhost:8096';const J=JSON.stringify;
function cli(name,kit){return new Promise(res=>{const ws=new WebSocket(url);const c={ws,me:null,id:0,log:[],ev:[],snaps:0,frames:0};
 ws.on('message',d=>{c.frames++;const m=JSON.parse(d);for(const x of (m.t==='batch'?m.m:[m])){
  if(x.t==='kits')ws.send(J({t:'join',name,kit,map:'default'}));
  if(x.t==='hello')c.id=x.id;if(x.t==='s'){c.me=x.me;c.snaps++;c.ps=x.ps}
  if(['web','loot','lootrm','lootno','webs'].includes(x.t))c.ev.push(x);if(x.t==='chat')c.log.push(x.m);}});
 ws.on('open',()=>setTimeout(()=>res(c),300));});}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
 const a=await cli('Alice','classic'),b=await cli('Bob','duelist');
 // 1. cadence
 const s0=a.snaps,f0=a.frames;await sleep(2000);console.log('snapshots/s',(a.snaps-s0)/2,'frames/s',(a.frames-f0)/2);
 // 2. inventory broadcast: Bob holds totem? put near
 a.ws.send(J({t:'chat',m:'!tp '+b.id}));await sleep(200);
 b.ws.send(J({t:'inv',tt:{57:1,50:16,19:8,3:64,51:1,59:16,20:1}}));
 b.ws.send(J({t:'in',k:0,yaw:0,pitch:0,h:57,e:0}));await sleep(200);
 const e=a.ps.find(q=>q[0]===b.id);console.log('Alice sees Bob held',e&&e[11],'offhand',e&&e[13],'(57 sword / 51 totem)');
 b.ws.send(J({t:'in',k:0,yaw:0,pitch:0,h:17,e:0}));await sleep(200); // mace not owned
 console.log('Bob claims mace (not owned) -> held seen as',a.ps.find(q=>q[0]===b.id)[11]);
 // 3. web slow-down
 a.ws.send(J({t:'in',k:1,yaw:0,pitch:0,h:52,e:0}));let p0=a.me[2];await sleep(500);let free=Math.abs(a.me[2]-p0);
 a.ws.send(J({t:'in',k:0,yaw:0,pitch:0,h:52,e:0}));await sleep(300);
 a.ws.send(J({t:'chat',m:'!web'}));await sleep(100);
 a.ws.send(J({t:'in',k:1,yaw:0,pitch:0,h:52,e:0}));p0=a.me[2];await sleep(500);let slow=Math.abs(a.me[2]-p0);
 console.log('moved free',free.toFixed(2),'in web',slow.toFixed(2));
 // 4. fall damage cancelled in web
 a.ws.send(J({t:'in',k:0,yaw:0,pitch:0,h:52,e:0}));await sleep(1500);
 const hp0=a.me[8];a.ws.send(J({t:'chat',m:'!y 25'}));await sleep(2500);console.log('fall 25 into web: hp',hp0,'->',a.me[8]);
 // 5. loot death/throw/claim
 a.ws.send(J({t:'inv',tt:{52:1,17:1,18:30,3:64}}));await sleep(100);
 a.ws.send(J({t:'loot',kind:'throw',items:[[17,1],[18,10],[51,5]]}));await sleep(200);
 const lp=b.ev.filter(x=>x.t==='loot');console.log('Bob got pile',JSON.stringify(lp[lp.length-1]));
 const pid=lp[lp.length-1].id;b.ws.send(J({t:'claim',id:pid,ty:17,n:1}));await sleep(200);
 b.ws.send(J({t:'claim',id:pid,ty:17,n:1}));await sleep(200);
 console.log('events',b.ev.filter(x=>x.t==='lootrm'||x.t==='lootno').map(x=>x.t+':'+(x.ty||'')+':'+(x.by||'')).join(' '));
 process.exit(0);})();
