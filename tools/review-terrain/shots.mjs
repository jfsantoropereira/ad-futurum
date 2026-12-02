import { chromium } from 'playwright';
import sharp from 'sharp';
import { readFile, writeFile } from 'node:fs/promises';
import { localSolarTime } from '../../shared/marstime.js';

const out = '/tmp/adf-r2/review-terrain';
const root = 'http://127.0.0.1:4419';
const threePath = (await (await fetch(root+'/src/render.js')).text()).match(/import \* as THREE from "([^"]+)"/)[1];
const sites = process.env.REVIEW_SITE ? [process.env.REVIEW_SITE] : ['jezero', 'korolev'];
const view = (tx, tz, yaw, pitch, dist) => ({ tx, tz, yaw, pitch, dist });
const frames = {
  jezero: [
    ['base', 16.67, view(-650,-1280,150,11,800)],
    ['wide', 7, view(-500,-900,140,12,1500)],
    ['butte', 12, view(-1215,-905,190,5,320)],
    ['ground', 7, view(-520,-1010,150,1.5,28), { eye: true, moves: [0,0.008,0.016] }],
    ['crater', 19, view(-463,-989,124,35,180)],
    ['night', 23, view(-650,-1280,150,6,300)],
    ['skyline', 16.67, view(880,-380,68,2,1700)],
    ['crater-floor', 12, view(-1218,-1169,70,10,50), {eye:true}],
    ['crater-rings',16.67,view(-910,-1830,195,55,365)],
    ['base-landmark',19,view(-650,-1280,235,9,480)],
    ['stress',12,view(0,0,170,42,235)],
    ['lod-before',16.67,view(-1215,-905,150,6,538),{lod:true}],
    ['lod-after',16.67,view(-1215,-905,150,6,546),{lod:true}],
  ],
  korolev: [
    ['base', 7, view(1610,-650,140,12,700)],
    ['wide', 16.67, view(1500,-800,130,14,1500)],
    ['ice-near', 12, view(1300,-1010,150,5,110), { eye: true, moves: [0,0.008,0.016] }],
    ['ice-far', 12, view(1250,-950,150,8,650), { moves: [0,0.008,0.016], bits: [16,24] }],
    ['ice-distant', 16.67, view(1300,-1010,150,2,2300), { eye: true, moves: [0,0.012,0.024], bits: [16,24] }],
    ['cliff', 19, view(1130,-260,200,6,300)],
    ['crater', 12, view(1765,390,166,45,175)],
    ['night', 23, view(1300,-1010,150,6,250)],
    ['ice-inland-wall',12,view(0,-13980,360,2,200), {eye:true}],
    ['ice-inland-overhead',16.67,view(0,-13980,17,58,290)],
    ['base-rover-height',7,view(1630,-790,150,3,26), {eye:true}],
    ['crater-floor',12,view(1911,-617,205,8,49), {eye:true}],
    ['crater-rings',16.67,view(2220,-400,72,55,440)],
    ['stress',12,view(0,0,160,41,235)],
    ['lod-before',12,view(1300,-1114.5,150,6,90),{lod:true}],
    ['lod-after',12,view(1300,-1114.5,150,6,98),{lod:true}],
  ],
};
const layout = { portrait: [390,844,2,true], landscape: [844,390,2,true], desktop: [1280,800,1,false] };
function time(site, hour) {
  const lon = site === 'jezero' ? 77.4508 : 165.3487;
  let t = Date.now();
  for (let i = 0; i < 5; i++) t += ((hour - localSolarTime(lon, t) + 36) % 24 - 12) * 3698968.5;
  return t;
}
function measure(a,b,w,h) {
  const rgb = Buffer.alloc(w*h*3);
  const counts = { above12:0, above25:0, coreAbove25:0, coreIcePixels:0 };
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){
    const i=(y*w+x)*4, o=(y*w+x)*3;
    const l = (p,j) => p[j]*.299+p[j+1]*.587+p[j+2]*.114;
    const d=Math.abs(l(a,i)-l(b,i));
    if(d>12) counts.above12++;
    if(d>25) counts.above25++;
    if(x>2 && x<w-3 && y>3 && y<h-4 && a[i+2]>a[i]*.95 && a[i+2]>110 &&
       [i-12,i+12,i-w*12,i+w*12].every(j => a[j+2]>a[j]*.95 && a[j+2]>110 && Math.abs(l(a,j)-l(a,i))<14)) {
      counts.coreIcePixels++;
      if(d>25) counts.coreAbove25++;
    }
    rgb[o]=Math.min(255,d*5); rgb[o+1]=Math.min(255,d*2);
  }
  return {counts,rgb};
}
const browser = await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']});
try {
  for (const mode of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(layout)) {
    const [width,height,dpr,mobile] = layout[mode];
    const page = await browser.newPage({viewport:{width,height},deviceScaleFactor:dpr,isMobile:mobile,hasTouch:mobile});
    page.on('pageerror', e=>console.log('page error', e.message));
    await page.addInitScript(() => {
      const proto=WebGL2RenderingContext.prototype, original=proto.drawElements;
      proto.drawElements=function(...args){
        window.reviewFirstDraw ??= performance.now();
        return original.apply(this,args);
      };
    });
    for (const site of sites) {
      const hash = '#/mars/'+site+'?look=ac&at=16.67';
      let start=Date.now();
      if (page.url()==='about:blank') await page.goto(root+'/'+hash,{waitUntil:'domcontentloaded'});
      else await page.evaluate(h=>{location.hash=h;},hash);
      await page.waitForFunction(h=>window.__adf?.ready&&window.__adf.route.hash===h&&window.__adf.scene.terrain.meta.site===h.split('/')[2].split('?')[0],hash,{timeout:180000,polling:100});
      console.log(mode,site,'readyWallMs',Date.now()-start);
      await page.evaluate(() => window.__adf.flight.pause());
      const jobs = [['default',16.67,null],...(mode==='portrait'?frames[site]:frames[site].filter(([k])=>['base','wide','butte','ice-far','night'].includes(k)).map(([k,h,o])=>[k,h,o]))].filter(([name])=>process.env.REVIEW_VIEW ? process.env.REVIEW_VIEW.split(',').includes(name) : !['crater-floor','crater-rings','base-landmark','ice-inland-wall','ice-inland-overhead','base-rover-height','stress','lod-before','lod-after'].includes(name));
      const timeJobs=process.env.REVIEW_REPEAT ? jobs.flatMap(([label,hour,orbit,opts={}])=>[7,16.67,19,23].filter(h=>h!==hour).map(h=>[label+'-hour-'+h,h,orbit,{eye:opts.eye}])) : jobs;
      for (const [name,hour,orbit,options={}] of timeJobs) {
        const r = await page.evaluate(async ({orbit,date,options,threePath}) => {
          const {scene:sc,renderer:r}=window.__adf;
          const THREE=await import(threePath);
          const gl = r.getContext();
          const w=gl.drawingBufferWidth, h=gl.drawingBufferHeight;
          sc.state.timeOverride=date;
          if(orbit) Object.assign(sc.orbit,orbit,{ty:0});
          const cam=sc.camera, tr=sc.terrain;
          const timing=[];
          const step=() => {
            const t=performance.now();
            sc.update(1/60);
            if(options.eye){
              cam.position.y=tr.heightAt(cam.position.x,cam.position.z)+1.3;
              cam.near=.325; cam.updateProjectionMatrix();
              cam.lookAt(sc.orbit.tx,tr.heightApprox(sc.orbit.tx,sc.orbit.tz)+1.7,sc.orbit.tz);
              tr.update(cam.position,0,cam);
            }
            if(options.lod){
              const {tx,tz,yaw,dist}=sc.orbit, a=yaw*Math.PI/180;
              const x=tx+Math.sin(a)*dist,z=tz-Math.cos(a)*dist;
              cam.position.set(x,tr.heightApprox(x,z)+Math.min(1.3+dist*.038,80),z);
              cam.lookAt(tx,tr.heightAt(tx,tz)+6,tz);
              tr.update(cam.position,0,cam);
            }
            timing.push(performance.now()-t);
          };
          for(let f=0;f<80;f++){step(); if(f>=1 && !tr.stats.pending)break;}
          sc.light.heightShadow.flush();
          const raw=[];
          const y0=sc.orbit.yaw;
          for(const bits of options.bits||[0]){
            const rt=bits?new THREE.WebGLRenderTarget(w,h,{colorSpace:THREE.SRGBColorSpace,depthTexture:new THREE.DepthTexture(w,h,bits===16?THREE.UnsignedShortType:THREE.UnsignedIntType)}):null;
            for(const move of options.moves||[0]){
              sc.orbit.yaw=y0+move;
              if(bits){cam.near=.3;cam.updateProjectionMatrix();}
              step();
              if(bits){cam.near=.3;cam.updateProjectionMatrix();tr.update(cam.position,0,cam);}
              r.setRenderTarget(rt);
              const boundBits=gl.getParameter(gl.DEPTH_BITS);
              const t=performance.now();
              sc.render(r);
              const px=new Uint8Array(w*h*4);
              gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,px);
              const samples={...r.info.render,textures:r.info.memory.textures,nodes:tr.stats.nodes,rocks:tr.stats.rocks,near:cam.near,far:cam.far,gpuSoftwareMs:performance.now()-t,boundBits};
              const flipped=new Uint8Array(px.length);
              for(let j=0;j<h;j++) flipped.set(px.subarray(j*w*4,(j+1)*w*4),(h-j-1)*w*4);
              const bytes=await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(new Blob([flipped]));});
              raw.push({bits,move,samples,bytes});
            }
            r.setRenderTarget(null); rt?.dispose();
          }
          sc.orbit.yaw=y0;
          return {w,h,raw,timing,firstDraw:window.reviewFirstDraw, camera:cam.position.toArray()};
        },{orbit,date:time(site,hour),options,threePath});
        const prior = new Map();
        for(const f of r.raw){
          const tag=[site,mode,name,f.bits?'d'+f.bits:'',f.move?'move'+f.move:''].filter(Boolean).join('-');
          const rgba=Buffer.from(f.bytes,'base64');
          await sharp(rgba,{raw:{width:r.w,height:r.h,channels:4}}).png().toFile(out+'/'+tag+'.png');
          if(prior.has(f.bits)){
            const {counts,rgb}=measure(prior.get(f.bits),rgba,r.w,r.h);
            await sharp(rgb,{raw:{width:r.w,height:r.h,channels:3}}).png().toFile(out+'/'+tag+'-diff.png');
            console.log(tag, JSON.stringify(counts));
          }
          prior.set(f.bits,rgba);
          console.log(tag, JSON.stringify(f.samples));
        }
        if(prior.has(16)&&prior.has(24)){
          const {counts,rgb}=measure(prior.get(16),prior.get(24),r.w,r.h);
          await sharp(rgb,{raw:{width:r.w,height:r.h,channels:3}}).png().toFile(out+'/'+[site,mode,name,'d16-d24-diff'].join('-')+'.png');
          console.log('depth comparison',name,JSON.stringify(counts));
        }
        await writeFile(out+'/'+[site,mode,name,'metrics'].join('-')+'.json', JSON.stringify({timing:r.timing,firstDraw:r.firstDraw,camera:r.camera},null,2));
      }
    }
    await page.close();
  }
} finally {await browser.close();}
