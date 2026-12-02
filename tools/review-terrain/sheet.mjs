import sharp from 'sharp';
const out='/tmp/adf-r2/review-terrain';
const files=process.argv.slice(2);
const w=260,h=565,label=29;
const entries=await Promise.all(files.map(async (file,i)=>{
  const x=i%4*w,y=Math.floor(i/4)*(h+label);
  const image=await sharp(out+'/'+file+'.png').resize(w,h,{fit:'contain',background:'#252123'}).toBuffer();
  const title=Buffer.from(`<svg width="${w}" height="${label}"><rect width="100%" height="100%" fill="#252123"/><text x="5" y="20" fill="white" font-family="monospace" font-size="11">${file}</text></svg>`);
  return [{input:image,left:x,top:y},{input:title,left:x,top:y+h}];
}));
await sharp({create:{width:w*Math.min(4,files.length),height:(h+label)*Math.ceil(files.length/4),channels:3,background:'#252123'}}).composite(entries.flat()).png().toFile(out+'/sheet-'+files[0]+'.png');
