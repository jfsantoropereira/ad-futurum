import { chromium } from 'playwright';
import sharp from 'sharp';

const root='http://127.0.0.1:4419', out='/tmp/adf-r2/review-terrain';
const threePath=(await (await fetch(root+'/src/render.js')).text()).match(/import \* as THREE from "([^"]+)"/)[1];
const browser=await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']});
try{
  const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true});
  await page.goto(root+'/#/mars/korolev?look=ac&at=12',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>window.__adf?.ready&&window.__adf.scene.terrain.meta.site==='korolev',null,{timeout:180000,polling:100});
  await page.evaluate(()=>window.__adf.flight.pause());
  for(const run of [
    {name:'level-near',xz:[1378,-1005],target:[1300,-1114],eye:1.3},
    {name:'level-far',xz:[1460,-470],target:[1300,-1114],eye:1.3},
    {name:'ledge-far',xz:[1540,-390],target:[1300,-1114],eye:70},
    {name:'scarp-distance',xz:[2490,640],target:[1300,-1114],eye:85},
  ].filter(run=>!process.env.REVIEW_STABILITY||run.name===process.env.REVIEW_STABILITY)){
    const res=await page.evaluate(async ({threePath,run})=>{
      const {scene:s,renderer:r}=window.__adf, t=s.terrain, camera=s.camera;
      const THREE=await import(threePath);
      const gl=r.getContext(), w=gl.drawingBufferWidth,h=gl.drawingBufferHeight;
      const model=t.group.getObjectByName('terrain'), rocks=t.group.getObjectByName('rocks');
      const {xz,target,eye}=run;
      const [x,z]=xz,point=new THREE.Vector3(target[0],t.heightAt(...target)+12,target[1]);
      Object.assign(s.orbit,{tx:target[0],tz:target[1],yaw:150,pitch:6,dist:Math.hypot(target[0]-x,target[1]-z),ty:0});
      s.update(1/60);
      const setup=(shift=0)=>{
        camera.position.set(x+shift,t.heightAt(x+shift,z)+eye,z);
        camera.lookAt(point);
        camera.near=.3;
        camera.updateProjectionMatrix();
        t.update(camera.position,0,camera);
      };
      for(let i=0;i<120;i++)setup();
      s.light.heightShadow.flush();
      const frames=[];
      function rt(bits){
        return new THREE.WebGLRenderTarget(w,h,{colorSpace:THREE.SRGBColorSpace,depthTexture:new THREE.DepthTexture(w,h,bits===16?THREE.UnsignedShortType:THREE.UnsignedIntType)});
      }
      const targets={16:rt(16),24:rt(24)};
      async function draw(id,bits) {
        r.setRenderTarget(targets[bits]);
        r.clear(true,true,true);
        s.render(r);
        const bytes=new Uint8Array(w*h*4), px=new Uint8Array(bytes.length);
        gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,bytes);
        for(let j=0;j<h;j++)px.set(bytes.subarray(j*w*4,(j+1)*w*4),(h-j-1)*w*4);
        const depth=gl.getParameter(gl.DEPTH_BITS);
        const data=await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(new Blob([px]));});
        return {id,bits:depth,rocks:t.stats.rocks,nodes:t.stats.nodes,data};
      }
      frames.push(await draw('16',16),await draw('24',24));
      setup(.05);
      frames.push(await draw('16-shift',16),await draw('24-shift',24));
      if(run.name==='ledge-far'){
        model.geometry.setDrawRange(0,32*32*6);
        frames.push(await draw('16-no-skirts',16),await draw('24-no-skirts',24));
        model.geometry.setDrawRange(0,Infinity);
        rocks.visible=false;
        frames.push(await draw('16-no-rocks',16),await draw('24-no-rocks',24));
        model.geometry.setDrawRange(0,32*32*6);
        frames.push(await draw('16-no-skirts-rocks',16),await draw('24-no-skirts-rocks',24));
        model.geometry.setDrawRange(0,Infinity);
        rocks.visible=true;
      }
      r.setRenderTarget(null);
      Object.values(targets).forEach(x=>x.dispose());
      return {w,h,frames};
    },{threePath,run});
    const read=new Map();
    for(const f of res.frames){
      const px=Buffer.from(f.data,'base64');read.set(f.id,px);
      console.log(run.name,f.id,f.bits,f.nodes,f.rocks);
      await sharp(px,{raw:{width:res.w,height:res.h,channels:4}}).png().toFile(out+'/korolev-'+run.name+'-'+f.id+'.png');
    }
    const comparisons=[['16','24'],['16','16-shift'],['24','24-shift']];
    for(const suffix of ['no-skirts-rocks','no-skirts','no-rocks'])if(read.has('16-'+suffix))comparisons.push(['16-'+suffix,'24-'+suffix]);
    for(const [k1,k2] of comparisons){
      const a=read.get(k1),b=read.get(k2);
      const heat=Buffer.alloc(res.w*res.h*3);
      const lum=(p,i)=>p[i]*.299+p[i+1]*.587+p[i+2]*.114;
      let delta25=0, delta64=0, strongIce=0, ice=0;
      for(let i=0;i<a.length;i+=4){
        const d=Math.abs(lum(a,i)-lum(b,i));
        delta25+=+(d>25); delta64+=+(d>64);
        const blue=a[i+2]>a[i]*.96&&a[i+2]>120&&b[i+2]>b[i]*.96&&b[i+2]>120;
        ice+=+blue; if(blue&&d>25)strongIce++;
        const o=i/4*3;
        heat[o]=Math.min(255,d*5);heat[o+1]=Math.min(255,d*2);
      }
      console.log('diff',run.name,k1,k2,{delta25,delta64,strongIce,ice});
      await sharp(heat,{raw:{width:res.w,height:res.h,channels:3}}).png().toFile(out+'/korolev-'+run.name+'-'+k1+'-'+k2+'-diff.png');
    }
  }
} finally {await browser.close();}
