import { chromium } from 'playwright';
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const url='http://127.0.0.1:4419';
const out='/tmp/adf-r2/review-terrain';
const threePath=(await (await fetch(url+'/src/render.js')).text()).match(/import \* as THREE from "([^"]+)"/)[1];
const mode=process.argv[2]||'range';
const browser=await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist','--enable-precise-memory-info','--js-flags=--expose-gc']});
try{
  const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true});
  page.on('pageerror',e=>console.log('page error',e.message));
  await page.route('**/src/gfx/heightShadow.js*',async route=>{
    const response=await route.fetch();
    const source=(await response.text()).replace(
      'flush(f) { this.update(f || focus, 1e9); this.update(f || focus, 1e9); }',
      'flush(f) { const t = performance.now(); this.update(f || focus, 1e9); this.update(f || focus, 1e9); (window.reviewBakes ??= []).push(performance.now()-t); }');
    await route.fulfill({response,body:source});
  });
  const cdp=await page.context().newCDPSession(page);
  async function go(site,query=''){
    const hash='#/mars/'+site+'?look=ac&at=16.67'+query;
    const start=Date.now();
    if(page.url()==='about:blank')await page.goto(url+'/'+hash);
    else await page.evaluate(h=>{location.hash=h;},hash);
    await page.waitForFunction(h=>window.__adf?.ready&&window.__adf.route.hash===h&&window.__adf.scene.terrain.meta.site===h.split('/')[2].split('?')[0],hash,{timeout:180000,polling:100});
    await page.evaluate(()=>window.__adf.flight.pause());
    console.log('ready',site,query,Date.now()-start, await page.evaluate(()=>window.reviewBakes));
  }
  await page.addInitScript(()=>{
    const orig=WebGL2RenderingContext.prototype.drawElements;
    WebGL2RenderingContext.prototype.drawElements=function(...args){
      if(this.getParameter(this.DRAW_FRAMEBUFFER_BINDING)===null)window.reviewFirstFrame??=performance.now();
      return orig.apply(this,args);
    };
  });
  async function snapshot(name) {
    const raw=await page.evaluate(async()=>{
      const {scene,renderer}=window.__adf, gl=renderer.getContext(), w=gl.drawingBufferWidth,h=gl.drawingBufferHeight;
      scene.light.heightShadow.flush();
      scene.render(renderer);
      const bytes=new Uint8Array(w*h*4), px=new Uint8Array(w*h*4);
      gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,bytes);
      for(let row=0;row<h;row++)px.set(bytes.subarray(row*w*4,(row+1)*w*4),(h-row-1)*w*4);
      return {w,h,data:await new Promise(resolve=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.readAsDataURL(new Blob([px]));})};
    });
    await sharp(Buffer.from(raw.data,'base64'),{raw:{width:raw.w,height:raw.h,channels:4}}).png().toFile(out+'/'+name+'.png');
    console.log('saved',name);
  }
  if(mode==='memory'){
    await go('korolev');
    const samples=[];
    const before=await page.evaluate(()=>({first:window.reviewFirstFrame,bakes:window.reviewBakes,navPerf:performance.getEntriesByType('navigation')[0]?.domContentLoadedEventEnd}));
    console.log('navigation',before);
    const start=Date.now();
    let j=0;
    await cdp.send('HeapProfiler.collectGarbage');
    while(true){
      const elapsed=Date.now()-start;
      const res=await page.evaluate(({j,elapsed})=>{
        const {scene:s,renderer:r}=window.__adf, terrain=s.terrain;
        const {orbit}=s, t=[];
        let uploads=0, refreshes=0;
        const mesh=terrain.group.getObjectByName('rocks').children[0];
        for(let i=0;i<20;i++){
          const k=j*20+i;
          Object.assign(orbit,{tx:Math.cos(k/75)*2100,tz:Math.sin(k/75)*2100,dist:280+215*Math.cos(k/47),yaw:k*1.0%360,pitch:3+Math.sin(k/52)**2*38});
          const before=terrain.stats.uploads, rev=mesh.instanceMatrix.version;
          const began=performance.now();
          s.update(1/60);
          t.push(performance.now()-began);
          uploads+=terrain.stats.uploads-before;
          refreshes+=+(mesh.instanceMatrix.version!==rev);
        }
        const tm=[...t].sort((a,b)=>a-b);
        return {elapsed,p50:tm[10],p95:tm[18],max:tm.at(-1),uploads,refreshes,stats:{...terrain.stats},memory:performance.memory.usedJSHeapSize,textures:r.info.memory.textures,geometries:r.info.memory.geometries};
      },{j,elapsed});
      samples.push(res);
      if(j%10===0 || elapsed>=600000){await cdp.send('HeapProfiler.collectGarbage');res.gc=(await cdp.send('Runtime.getHeapUsage')).usedSize;console.log('memory',res);}
      await writeFile(out+'/memory.json',JSON.stringify(samples,null,2));
      if(elapsed>=600000)break;
      j++;
      await new Promise(r=>setTimeout(r,1200));
    }
    await go('jezero');
    await go('korolev');
    await cdp.send('HeapProfiler.collectGarbage');
    console.log('after switches',await cdp.send('Runtime.getHeapUsage'),await page.evaluate(()=>window.__adf.renderer.info.memory));
  } else if(mode==='orbit'){
    for(const site of ['jezero','korolev']){
      await go(site);
      const result=await page.evaluate(()=>{
        const {scene:s}=window.__adf, terrain=s.terrain;
        const distribution=(x)=>{
          x.sort((a,b)=>a-b);
          return {p50:x[Math.floor(x.length*.5)],p95:x[Math.floor(x.length*.95)],max:x.at(-1)};
        };
        return [false,true].map(pan=>{
          const t=[],terrainTimes=[],refreshTimes=[],patchTimes=[];
          const mesh=terrain.group.getObjectByName('rocks').children[0];
          const raw=terrain.update;
          terrain.update=(...args)=>{
            const before=performance.now();
            const ret=raw(...args);
            terrainTimes.push(performance.now()-before);
            return ret;
          };
          if(pan)window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyW'}));
          for(let i=0;i<360;i++){
            s.orbit.yaw+=.45;
            const upl=terrain.stats.uploads, ver=mesh.instanceMatrix.version, time=performance.now();
            s.update(1/60);
            t.push(performance.now()-time);
            if(mesh.instanceMatrix.version!==ver)refreshTimes.push(terrainTimes.at(-1));
            if(terrain.stats.uploads!==upl)patchTimes.push(terrainTimes.at(-1));
          }
          if(pan)window.dispatchEvent(new KeyboardEvent('keyup',{code:'KeyW'}));
          terrain.update=raw;
          return {pan,all:distribution(t),terrain:distribution(terrainTimes),refreshAndTerrain:distribution(refreshTimes),patchAndTerrain:distribution(patchTimes),refreshes:refreshTimes.length,framesBuildingPatches:patchTimes.length};
        });
      });
      console.log('orbit cpu',site,JSON.stringify(result));
    }
  } else if(mode==='drive'){
    await page.route('**/src/scenes/mars/index.js*',async route=>{
      const response=await route.fetch();
      const source=(await response.text()).replace('spawn: rangeSpawn(id),','spawn: route.query.sx == null ? rangeSpawn(id) : {x:+route.query.sx,z:+route.query.sz,heading:+route.query.heading},');
      if(!source.includes('route.query.sx'))throw Error('Review spawn override no longer matches scene source');
      await route.fulfill({response,body:source});
    });
    const drives=[
      ['jezero','butte','starter-buggy',-1244.77,-1001,-1.59928,11],
      ['jezero','crater','pathfinder-rover',-1237,-1235,1.29,15],
      ['jezero','boulder','starter-buggy',-1188.66,-922.65234,0,16],
      ['korolev','ice-foot','pathfinder-rover',1300,-1082.49,Math.PI/2,17],
      ['korolev','ice-lip','starter-truck',1300,-1142.49,-Math.PI/2,17],
      ['korolev','ice-inland','starter-truck',0,-13935,Math.PI/2,18],
      ['korolev','crater','pathfinder-rover',1900,-545,Math.PI/2,14],
    ];
    for(const [site,name,file,x,z,heading,seconds] of drives){
      await go(site,'&file=/content/season0/'+file+'.json&sx='+x+'&sz='+z+'&heading='+heading);
      const data=await page.evaluate(({x,z,seconds,name})=>{
        const {scene:s}=window.__adf,tr=s.terrain,rover=s.rover;
        const rock=name==='boulder'?tr.rocksNear(x,z,40).sort((a,b)=>b.radius-a.radius)[0]:null;
        const samples=[];
        let midAt=0,min=Infinity;
        const init=rover.object.position.toArray();
        window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyW'}));
        for(let j=0;j<seconds*60;j++){
          s.update(1/60);
          if(j%4)continue;
          const p=rover.object.position,f=tr.heightAt(p.x,p.z),up=1-2*(rover.object.quaternion.x**2+rover.object.quaternion.z**2);
          const d=rock?Math.hypot(p.x-rock.x,p.y-rock.y,p.z-rock.z):0;
          if(rock&&d<min){min=d;midAt=j;}
          samples.push({x:p.x,y:p.y,z:p.z,alt:p.y-f,up,d,frame:j});
          if(name==='boulder'&&d<rock.radius*.6)break;
        }
        window.dispatchEvent(new KeyboardEvent('keyup',{code:'KeyW'}));
        return {init,rock,min,midAt,samples};
      },{x,z,seconds,name});
      console.log('range drive',site,name,{init:data.init,last:data.samples.at(-1),rock:data.rock,nearest:data.min,minAlt:Math.min(...data.samples.map(x=>x.alt)),maxAlt:Math.max(...data.samples.map(x=>x.alt)),upMin:Math.min(...data.samples.map(x=>x.up))});
      await writeFile(out+'/'+site+'-drive-'+name+'.json',JSON.stringify(data,null,2));
      await snapshot(site+'-portrait-drive-'+name);
    }
  } else {
    const designs=(await (await fetch(url+'/api/designs')).json()).designs;
    const id=designs.find(x=>x.name==='Mole 1').id;
    for(const site of ['jezero','korolev']){
      await go(site,'&test='+id);
      const result=await page.evaluate(()=>{
        const {scene:s,renderer:r}=window.__adf;
        const el=document.querySelector('.hud .br button');
        const rover=s.rover;
        const dt=1/60;
        const timing=[], terrainTimes=[];
        const update=s.terrain.update.bind(s.terrain);
        s.terrain.update=(...args)=>{const begin=performance.now();const ret=update(...args);terrainTimes.push(performance.now()-begin);return ret;};
        window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyW'}));
        function advance(count){for(let i=0;i<count;i++){const start=performance.now();s.update(dt);timing.push(performance.now()-start);}}
        advance(90);
        el.click();
        advance(540);
        window.dispatchEvent(new KeyboardEvent('keyup',{code:'KeyW'}));
        const excavated=s.terrain._digVolume(), loaded=rover.state.hopper_kg;
        const ts=x=>{x.sort((a,b)=>a-b);return {p50:x[Math.floor(x.length*.5)],p95:x[Math.floor(x.length*.95)],max:x.at(-1)}};
        return {excavated,loaded,position:rover.object.position.toArray(),frame:ts(timing),terrain:ts(terrainTimes),firstFrame:window.reviewFirstFrame,bakes:window.reviewBakes};
      });
      console.log('range digging',site,result);
      await snapshot(site+'-portrait-range-dig');
      const dump=await page.evaluate(()=>{
        const {scene:s}=window.__adf;
        Array.from(document.querySelectorAll('.hud .br button')).find(e=>e.textContent.trim()==='DUMP').click();
        for(let i=0;i<24;i++)s.update(1/60);
        return {volume:s.terrain._digVolume(),loaded:s.rover.state.hopper_kg};
      });
      console.log('range dump',site,dump);
      await snapshot(site+'-portrait-range-dump');
    }
  }
} finally {await browser.close();}
