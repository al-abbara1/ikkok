const WebSocket=require('ws');
const url='ws://localhost:8099';
function cli(name,kit,map){return new Promise(res=>{const ws=new WebSocket(url);const c={ws,name,log:[],me:null,id:0,ps:[],hits:[],msgs:0};
 ws.on('message',d=>{const m=JSON.parse(d);const hs=m.t==='batch'?m.m:[m];for(const x of hs){c.msgs++;
  if(x.t==='kits'){c.menu=x;ws.send(JSON.stringify({t:'join',name,kit,map}));}
  if(x.t==='hello')c.id=x.id; if(x.t==='kit')c.kit=x; if(x.t==='map')c.map=x.name;
  if(x.t==='s'){c.me=x.me;c.ps=x.ps;} if(x.t==='hit')c.hits.push(x); if(x.t==='chat')c.log.push(x.m); if(x.t==='blk')c.blk=x;}});
 ws.on('open',()=>setTimeout(()=>res(c),300));});}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
 const a=await cli('Alice','mace','default'), b=await cli('Bob','spear','default');
 console.log('menu kits',a.menu.kits.length,'maps',a.menu.maps.map(m=>m.id),'a.map',a.map,'kit',a.kit.name,'inv',a.kit.inv.length);
 console.log('a me',a.me&&a.me.slice(0,5),'b sees',b.ps.length);
 // place b right next to a: loop inputs; stand still and measure
 const inp=(c,k,yaw,pitch,h)=>c.ws.send(JSON.stringify({t:'in',k,yaw,pitch,h,e:0}));
 for(let i=0;i<20;i++){inp(a,0,0,0,17);inp(b,0,0,0,52);await sleep(20);}
 // teleport via server internals is unavailable; walk toward each other is unreliable, so spam attacks and check swing/cooldown
 a.ws.send(JSON.stringify({t:'atk',h:17}));await sleep(100);
 console.log('a.cd',a.me[11]);
 // wind charge
 a.ws.send(JSON.stringify({t:'in',k:0,yaw:0,pitch:-45,h:18,e:0}));await sleep(50);
 a.ws.send(JSON.stringify({t:'wind',h:18}));await sleep(300);
 console.log('wind vy after',a.me[3],'ground',a.me[4]);
 // chat + commands
 a.ws.send(JSON.stringify({t:'chat',m:'hello'}));a.ws.send(JSON.stringify({t:'chat',m:'!top'}));await sleep(600);
 console.log('chat b',b.log.slice(-4));
 // measure snapshot rate
 const m0=a.msgs;await sleep(1000);console.log('msgs/s',a.msgs-m0);
 // statue world
 const s=await cli('Sam','elytra','statue');console.log('statue',s.map,s.me.slice(0,3),s.ps.length);
 // many players
 const many=[];for(let i=0;i<60;i++)many.push(await cli('B'+i,'duelist',i%2?'default':'statue'));
 await sleep(1000);console.log('60 bots joined; a sees',a.ps.length,'ps; status:');
 const st=await (await fetch('http://localhost:8099/')).json();console.log(JSON.stringify(st));
 for(const c of [a,b,s,...many])c.ws.close();process.exit(0);
})();
