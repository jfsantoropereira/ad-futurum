import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { createTerrain } from '../../client/src/scenes/mars/terrain.js';

globalThis.fetch=async(path)=>new Response(await readFile(new URL('../../client/public'+path,import.meta.url)));
const oldUrl='file:///tmp/adf-r2/dist-backup-with-ac/assets/mars-DC4z_mx3.js';
const hooks=registerHooks({load(url,ctx,next){const r=next(url,ctx);return url===oldUrl?{...r,format:'module',source:r.source.toString()+'\nexport { lt as prior };'}:r;}});
const {prior}=await import(oldUrl);
hooks.deregister();
let seed=43501;const rnd=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
for(const site of ['jezero','korolev']){
  const t=await createTerrain(site), old=await prior(site);
  if(t.meta.detail){
    const {n,spacing_m}=t.meta.detail;
    const d=((n-1)/2-2)*spacing_m;
    let result={};
    for(const [name,xy] of [['east',(r,b)=>[d+b,r]],['west',(r,b)=>[-d-b,r]],['south',(r,b)=>[r,d+b]],['north',(r,b)=>[r,-d-b]]]){
      let a={curr:0,old:0};
      for(let k=-d+1;k<d;k+=10){
        const [x,z]=xy(k,-.001),[u,v]=xy(k,.001);
        const e=Math.abs(t.groundAt(x,z,.25)-t.groundAt(u,v,.25));
        if(e>a.curr)a={curr:e,old:Math.abs(old.groundAt(x,z,.25)-old.groundAt(u,v,.25)),x,z};
      }
      result[name]=a;
    }
    console.log('CTX edge',d,result);
  }
  if(site==='korolev'){
    for(const x of [0,1300,-4000]){
      let a=-22000,b=-4600;
      for(let i=0;i<48;i++){const m=(a+b)/2;if(t.iceDistance(x,m)>10000)a=m;else b=m;}
      const z=(a+b)/2;
      console.log('inside-ice cutoff',x,z,[-3,-1,-.25,-.001,0,.001,.25,1,3].map(d=>({z:z+d,d:t.iceDistance(x,z+d),y:t.groundAt(x,z+d,.25),old:old.groundAt(x,z+d,.25),drawn:t.heightAt(x,z+d),material:t.materialAt(x,z+d)})));
    }
  }
  for(const terrain of [old,t]){
    let sum=0; const start=performance.now();
    for(const c of [2,8,32,128])for(let i=0;i<65536;i++){
      const x=(i%256-128)*c*2,z=(Math.floor(i/256)-128)*c*2;
      sum+=terrain.groundAt(x,z,c);
    }
    console.log('mixed bake height cost',site,terrain===old?'old':'new',performance.now()-start,sum);
  }
  let max={err:0},mat=0;
  for(let i=0;i<1440;i++){
    const a=i*6.28318530718/1440,r=399.5+rnd()*.5,x=Math.cos(a)*r,z=Math.sin(a)*r,d=Math.abs(t.heightAt(x,z)-old.heightAt(x,z));
    if(d>max.err)max={err:d,x,z,r};
    mat+=+(t.materialAt(x,z)!==old.materialAt(x,z));
  }
  console.log('preservation boundary',site,max,mat);
}
