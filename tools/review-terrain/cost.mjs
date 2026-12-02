import { chromium } from 'playwright';
const root='http://127.0.0.1:4419';
const browser=await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']});
try{
  const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true});
  await page.addInitScript(()=>{
    window.reviewAllocations=[];
    for(const name of ['texStorage2D','renderbufferStorage','renderbufferStorageMultisample']){
      const p=WebGL2RenderingContext.prototype,fn=p[name];
      p[name]=function(...args){
        window.reviewAllocations.push([name,...args]);
        return fn.apply(this,args);
      };
    }
  });
  for(const site of ['jezero','korolev']){
    const hash='#/mars/'+site+'?look=ac&at=16.67';
    const start=Date.now();
    if(page.url()==='about:blank')await page.goto(root+'/'+hash,{waitUntil:'domcontentloaded'});
    else await page.evaluate(h=>{location.hash=h;},hash);
    await page.waitForFunction(h=>window.__adf?.ready&&window.__adf.route.hash===h&&window.__adf.scene.terrain.meta.site===h.split('/')[2].split('?')[0],hash,{timeout:180000,polling:100});
    console.log('ready',site,Date.now()-start);
    const result=await page.evaluate(()=>{
      const A=window.__adf,{scene:s,renderer:r}=A,terrain=s.terrain;
      A.flight.pause();
      function measure() {
        for(let i=0;i<100;i++){s.update(1/60);if(i>=4&&!terrain.stats.pending)break;}
        s.light.heightShadow.flush();
        r.info.autoReset=false;
        r.info.reset();
        s.light.invalidate();
        const gl=r.getContext(),start=performance.now();
        s.render(r);
        const px=new Uint8Array(4);
        gl.readPixels(gl.drawingBufferWidth>>1,gl.drawingBufferHeight>>1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);
        const record={mainAndShadow:{...r.info.render},memory:{...r.info.memory},softwareMs:performance.now()-start,terrain:{...terrain.stats},screen:[gl.drawingBufferWidth,gl.drawingBufferHeight]};
        r.info.reset();
        r.info.autoReset=true;
        return record;
      }
      const plain=measure(), all=[];
      for(const dist of [140,220,380]){
        Object.assign(s.orbit,{tx:0,tz:0,yaw:180,pitch:36,dist,ty:0});
        all.push(measure());
      }
      const gl=r.getContext(), classes=['RGBA32F','RG16F','DEPTH_COMPONENT24','DEPTH_COMPONENT16','RGBA8','R8','SRGB8_ALPHA8','RGBA4','DEPTH24_STENCIL8'];
      return {plain,all,allocations:window.reviewAllocations.map(([name,target,...v])=>[name,target,...v.map(e=>classes.find(k=>gl[k]===e)||e)])};
    });
    console.log(site,JSON.stringify(result));
  }
}finally{await browser.close();}
