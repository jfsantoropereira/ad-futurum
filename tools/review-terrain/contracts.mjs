import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { createTerrain } from '../../client/src/scenes/mars/terrain.js';
import { computeDesign, expandParts } from '../../shared/design.js';
import { makeGround, prepareParts, makeEquipment, createSimulation, initPhysics, STEP } from '../../client/src/scenes/mars/rover/physics.js';

const oldUrl = 'file:///tmp/adf-r2/dist-backup-with-ac/assets/mars-DC4z_mx3.js';
const hooks = registerHooks({
  load(url, context, next) {
    const r = next(url, context);
    return url === oldUrl ? {...r, format:'module',source:r.source.toString()+'\nexport { lt as testCreateTerrain };'} : r;
  },
});
const {testCreateTerrain:oldTerrain}=await import(oldUrl);
hooks.deregister();
const load = async path => {
  try { return new Response(await readFile(new URL('../../client/public'+path, import.meta.url))); }
  catch { return new Response(null,{status:404}); }
};
globalThis.fetch=load;
await initPhysics();

let seed=713020;
const random=()=> ((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
const v=(x,y,z)=>new THREE.Vector3(x,y,z);
const mix=(a,b,t)=>a+(b-a)*t;
const clamp=x=>Math.min(1,Math.max(0,x));
const atlas = new Map();
const renderer = {copyTextureToTexture(src,dst,region,pos){
  atlas.set(pos.x/35+pos.y/35*29,src.image.data.slice());
}};
const cam = new THREE.PerspectiveCamera(72, .462, .3, 400000);
function active(t) {
  const g=t.group.getObjectByName('terrain').geometry;
  const patches=[];
  for(let i=0;i<g.instanceCount;i++){
    const [x,z,s,slot]=g.attributes.iNode.array.subarray(i*4,i*4+4);
    const [start,end]=g.attributes.iMorph.array.subarray(i*2,i*2+2);
    patches.push({x,z,s,start,end,h:atlas.get(slot)});
  }
  return patches;
}
function painted(p,x,z,focus) {
  const c=p.s/32, u=(x-p.x)/c,w=(z-p.z)/c;
  const i=Math.min(31,Math.floor(u)),j=Math.min(31,Math.floor(w)), fx=u-i,fz=w-j;
  const vertex=(i,j)=>{
    const n=((j+1)*35+i+1)*4, y=p.h[n], parent=p.h[n+1];
    const q=v(p.x+i*c,y,p.z+j*c);
    const d=Math.min(cam.position.distanceTo(q),focus ? focus.distanceTo(q)+6 : Infinity);
    return mix(y,parent,clamp((d-p.start)/(p.end-p.start)));
  };
  if(fx+fz<=1){const a=vertex(i,j);return a+fx*(vertex(i+1,j)-a)+fz*(vertex(i,j+1)-a);}
  const d=vertex(i+1,j+1);
  return d+(1-fx)*(vertex(i,j+1)-d)+(1-fz)*(vertex(i+1,j)-d);
}
function iceEdge(t,x) {
  let a=-1800,b=-300;
  for(let i=0;i<42;i++){const m=(a+b)/2;if(t.iceDistance(x,m)>0)a=m;else b=m;}
  return [x,(a+b)/2];
}
function stats(a) {
  const sorted=a.sort((x,y)=>x-y);
  return {n:a.length,max:sorted.at(-1),p95:sorted[Math.floor(.95*a.length)],rms:Math.hypot(...a)/Math.sqrt(a.length)};
}
function meshAndCollider(t,x,z,label) {
  const terrainY=t.heightAt(x,z), focus=v(x,terrainY+1,z);
  cam.position.set(x,terrainY+32,z+4);cam.lookAt(x,terrainY,z);
  for(let f=0;f<120;f++){t.update(cam.position,0,cam,focus);if(f>0&&!t.stats.pending)break;}
  const patch=active(t), world=new RAPIER.World({x:0,y:0,z:0}), ground=makeGround(world,t);
  const collider=ground.update(focus);
  const near=[],morphed=[],rays=[];
  let sampDiff=0, missing=0;
  const samples=t.sampleGrid(x,z,97,.25);
  for(let j=0;j<97;j++)for(let i=0;i<97;i++) sampDiff=Math.max(sampDiff,Math.abs(samples[j*97+i]-t.heightAt(x+(i-48)*.25,z+(j-48)*.25)));
  for(let k=0;k<1800;k++){
    const sx=x+(random()-.5)*24,sz=z+(random()-.5)*24;
    const expected=t.heightAt(sx,sz), p=patch.find(p=>sx>=p.x&&sx<=p.x+p.s&&sz>=p.z&&sz<=p.z+p.s);
    if(!p){missing++;continue;}
    const error=Math.abs(painted(p,sx,sz,focus)-expected);
    if(p.s===8 && Math.hypot(sx-x,sz-z)<10)near.push(error);else morphed.push(error);
    const hit=collider.castRay(new RAPIER.Ray({x:sx,y:expected+3,z:sz},{x:0,y:-1,z:0}),12,false);
    if(hit>=0)rays.push(Math.abs(3-hit));else missing++;
  }
  ground.dispose();world.free();
  console.log('contract',label,{x,z,sampDiff,near:stats(near),morphed:stats(morphed),rapier:stats(rays),missing});
}
function edgeMax(t,eye,target) {
  cam.position.set(...eye);
  cam.lookAt(...target);
  for(let f=0;f<120;f++){t.update(cam.position,0,cam);if(f>0&&!t.stats.pending)break;}
  const prev=active(t);
  let worst={delta:0}, count=0;
  for(const a of prev)for(const b of prev){
    if(a===b)continue;
    const vertical=a.x+a.s===b.x, horizontal=a.z+a.s===b.z;
    for(const isVertical of [true,false]){
      if(isVertical?!vertical:!horizontal)continue;
      const u=isVertical?'z':'x', w=isVertical?'x':'z';
      const start=Math.max(a[u],b[u]),end=Math.min(a[u]+a.s,b[u]+b.s);
      if(end<=start)continue;
      for(let k=0;k<=40;k++){
        const q=mix(start,end,k/40), x=isVertical?b[w]:q, z=isVertical?q:b[w];
        const delta=Math.abs(painted(a,x,z)-painted(b,x,z));
        count++;
        if(delta>worst.delta)worst={delta,x,z,patches:[a.s,b.s],distance:Math.hypot(x-eye[0],z-eye[2])};
      }
    }
  }
  console.log('lod seams', {eye,target,count,worst});
}
function volume(t,x,z,r,d) {
  const step=.25,N=56, X=Math.round(x/step),Z=Math.round(z/step), before=[];
  for(let j=-N;j<=N;j++)for(let i=-N;i<=N;i++)before.push(t.heightAt((X+i)*step,(Z+j)*step));
  const integral=()=>{let s=0,k=0;for(let j=-N;j<=N;j++)for(let i=-N;i<=N;i++)s+=t.heightAt((X+i)*step,(Z+j)*step)-before[k++];return s*step**2;};
  const beg=t._digVolume(), dug=t.dig(x,z,r,d), removed=integral();
  t.dump(x+3,z+2,dug.volume_m3);
  const net=integral(),stored=t._digVolume()-beg;
  console.log('volume',{x,z,dug,removed,net,stored});
}
function findSlope(t,x,z,r,goal){
  let best=[Infinity,0,0,0,0];
  for(let dz=-r;dz<=r;dz+=2)for(let dx=-r;dx<=r;dx+=2){
    const px=x+dx,pz=z+dz;
    const dh=t.heightApprox(px,pz+2)-t.heightApprox(px,pz-2), dxh=t.heightApprox(px+2,pz)-t.heightApprox(px-2,pz);
    const angle=Math.atan2(Math.hypot(dxh,dh),4)*180/Math.PI,score=Math.abs(angle-goal);
    if(score<best[0])best=[score,px,pz,dxh,dh];
  }
  return {x:best[1],z:best[2],dir:Math.atan2(-best[4],best[3])};
}
async function drive(t,name,point,direction,seconds=14) {
  const design=JSON.parse(await readFile(new URL('../../content/season0/'+name+'.json',import.meta.url)));
  const data=design.design??design, stats=computeDesign(data), specs=prepareParts(expandParts(data),stats);
  const equipment=makeEquipment(specs,stats), h=t.heightAt(point[0],point[1]), [x,z]=point;
  const pose={position:v(x,h-stats.bbox.min[1]+.01,z),rotation:new THREE.Quaternion().setFromAxisAngle(v(0,1,0),direction),linear:v(0,0,0),angular:v(0,0,0)};
  const sim=createSimulation({specs,stats,terrain:t,equipment,pose});
  const records=[];
  for(let j=0;j<seconds/STEP;j++){
    sim.step({throttle:1,steer:0,dig:false,budgetW:stats.perf.battery_max_W??1e7,rebuildGround:j%6===0});
    sim.sync(pose);
    const {position:p,rotation:q}=pose;
    if(j%6===0 || j===seconds/STEP-1){
      const clearance=p.y+stats.bbox.min[1]-t.heightAt(p.x,p.z);
      const inclination= new THREE.Vector3(0,1,0).applyQuaternion(q).y;
      records.push({x:p.x,z:p.z,y:p.y,clearance,inclination,rocks:undefined});
    }
  }
  sim.dispose();
  console.log('drive',{name,point,direction,end:records.at(-1),max:Math.max(...records.map(r=>r.clearance)),min:Math.min(...records.map(r=>r.clearance)),uprightMin:Math.min(...records.map(r=>r.inclination))});
  return records;
}
if(process.argv.includes('--lod')){
  for(const site of ['jezero','korolev']){
    atlas.clear();
    const t=await createTerrain(site,{renderer,camera:cam});
    const [tx,tz]=site==='jezero'?[-1215,-905]:[1300,-1114.5];
    const y=t.heightAt(tx,tz)+6, target=v(tx,y,tz);
    const points=Array.from({length:1600},()=>[tx+(random()-.5)*175,tz+(random()-.5)*175]);
    const locate=(patches,x,z)=>patches.find(p=>x>=p.x&&x<=p.x+p.s&&z>=p.z&&z<=p.z+p.s);
    const seaming={delta:0}, popping={delta:0};
    const counts={seams:0,pops:0};
    let last,lastD;
    for(let d=90;d<=770;d+=8){
      const x=tx+Math.sin(2.618)*d,z=tz-Math.cos(2.618)*d;
      cam.position.set(x,t.heightApprox(x,z)+Math.min(1.3+d*.038,80),z);
      cam.lookAt(target);
      for(let f=0;f<40;f++){t.update(cam.position,0,cam);if(f>0&&!t.stats.pending)break;}
      const current=active(t);
      if(last){
        for(const [x,z] of points){
          const a=locate(last,x,z),b=locate(current,x,z);
          if(!(a&&b&&a.s!==b.s))continue;
          const delta=Math.abs(painted(a,x,z)-painted(b,x,z));
          if(delta>popping.delta)Object.assign(popping,{delta,x,z,lastD,d,oldSize:a.s,newSize:b.s});
          counts.pops++;
        }
      }
      for(const a of current)for(const b of current){
        if(a===b||a.s===b.s)continue;
        const vertical=a.x+a.s===b.x,horizontal=a.z+a.s===b.z;
        for(const isVertical of [true,false]){
          if(isVertical?!vertical:!horizontal)continue;
          const u=isVertical?'z':'x',w=isVertical?'x':'z';
          const start=Math.max(a[u],b[u]),end=Math.min(a[u]+a.s,b[u]+b.s);
          if(end<=start)continue;
          for(let k=0;k<=16;k++){
            const q=mix(start,end,k/16),x=isVertical?b[w]:q,z=isVertical?q:b[w];
            if(Math.hypot(x-tx,z-tz)>115)continue;
            const delta=Math.abs(painted(a,x,z)-painted(b,x,z));
            if(delta>seaming.delta)Object.assign(seaming,{delta,x,z,patches:[a.s,b.s],d,eye:cam.position.toArray()});
            counts.seams++;
          }
        }
      }
      last=current;lastD=d;
    }
    console.log('zoom',site,'neighbor mismatch',seaming,'zoom switch mismatch',popping,counts);
    t.dispose();
  }
  process.exit();
}
for(const site of ['jezero','korolev']){
  atlas.clear();
  const t0=performance.now(), t=await createTerrain(site,{renderer,camera:cam});
  const old=await oldTerrain(site);
  const diff={height:0,material:0,coarse:0};
  for(let i=0;i<14000;i++){
    const phi=random()*6.28318530718,r=Math.sqrt(random())*400,x=Math.cos(phi)*r,z=Math.sin(phi)*r;
    diff.height=Math.max(diff.height,Math.abs(old.heightAt(x,z)-t.heightAt(x,z)));
    diff.material+=Number(old.materialAt(x,z)!==t.materialAt(x,z));
    for(const cell of [4,32,128])diff.coarse=Math.max(diff.coarse,Math.abs(old.groundAt(x,z,cell)-t.groundAt(x,z,cell)));
  }
  console.log('baseline',site,diff, 'ms',Math.round(performance.now()-t0));
  for(const terrain of [old,t]){
    let sum=0;const start=performance.now();
    for(let j=0;j<60000;j++)sum+=terrain.groundAt(1500+Math.sin(j*.0008)*900,-1900+Math.cos(j*.008)*800,4);
    console.log('height cost',site,terrain===old?'old':'new',performance.now()-start,sum);
  }
  old.dispose();
  const butte=t.features[1];
  const ledge=findSlope(t,butte.x,butte.z,Math.min(90,butte.r),32);
  const craters=site==='jezero'?[-1543,-1260]:[2020,784];
  const rim=findSlope(t,...craters,90,23);
  meshAndCollider(t,0,0,site+' origin');
  meshAndCollider(t,ledge.x,ledge.z,site+' butte ledge');
  meshAndCollider(t,rim.x,rim.z,site+' crater country');
  if(site==='korolev'){
    const [x,z]=iceEdge(t,1300);
    meshAndCollider(t,x,z-4,site+' ice cliff');
    meshAndCollider(t,x,z-44,site+' ice');
    console.log('ice boundary', Array.from({length:13},(_,i)=>{const p=z+20-i*5;return [x,p,t.iceDistance(x,p),t.heightAt(x,p),t.materialAt(x,p),t._field.iceLook(x,p,.25)];}));
    edgeMax(t,[1460,t.heightAt(1460,-470)+1.3,-470],[1300,t.heightAt(1300,-1050),-1050]);
    edgeMax(t,[1325,t.heightAt(1325,z+52)+2,z+52],[1300,t.heightAt(1300,z)+5,z]);
    await drive(t,'starter-buggy',[x,z+34],Math.PI/2,16);
    await drive(t,'pathfinder-rover',[x,z+32],Math.PI/2,22);
    await drive(t,'starter-truck',[x,z-28],-Math.PI/2,17);
    volume(t,x,z-8,1.3,.7);
  } else {
    edgeMax(t,[-900,t.heightAt(-900,-820)+8,-820],[-1215,t.heightAt(-1215,-905),-905]);
  }
  await drive(t,'starter-buggy',[ledge.x+Math.cos(ledge.dir)*-8,ledge.z+Math.sin(ledge.dir)*8],ledge.dir,12);
  await drive(t,'pathfinder-rover',[rim.x+Math.cos(rim.dir)*-8,rim.z+Math.sin(rim.dir)*8],rim.dir,12);
  volume(t,20,-20,1.3,.7);volume(t,ledge.x,ledge.z,1.3,.7);
  const rock=t.rocksNear(ledge.x,ledge.z,340).sort((a,b)=>b.radius-a.radius)[0];
  console.log('largest nearby rock',site,rock);
  if(rock){const records=await drive(t,'starter-buggy',[rock.x-2*rock.radius,rock.z],0,18);console.log('rock intersect horizontal',Math.min(...records.map(r=>Math.hypot(r.x-rock.x,r.z-rock.z))),rock.radius);}
  t.dispose();
}
globalThis.fetch=async path=>String(path).endsWith('/jezero.bin')?new Response(new Uint8Array(2),{status:200}):load(path);
const bad=await createTerrain('jezero');
console.log('truncated MOLA',{groundOutsideDetail:bad.heightAt(15000,15000),groundCentre:bad.heightAt(0,0),material:bad.materialAt(15000,15000)});
bad.dispose();
globalThis.fetch=async()=>new Response('',{status:404});
const missing=await createTerrain('korolev');
console.log('missing MOLA and meta',{ground:missing.heightAt(1300,-1040),material:missing.materialAt(1300,-1040),hasIce:!!missing.meta.ice});
missing.dispose();
