import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
const out='/tmp/adf-r2/review-terrain';
const samples=JSON.parse(await readFile(out+'/memory.json','utf8')).filter(entry=>entry.gc);
const width=780,height=370;
const mib=1024**2;
const chart={l:75,t:55,w:667,h:241,min:0,max:64};
const xx=ms=>chart.l+Math.min(600000,ms)/600000*chart.w;
const yy=bytes=>chart.t+(1-(bytes/mib-chart.min)/(chart.max-chart.min))*chart.h;
const series=samples.map(x=>xx(x.elapsed).toFixed(1)+','+yy(x.gc).toFixed(1)).join(' ');
const guides=[0,16,32,48,64].map(m=>`<line x1="${chart.l}" x2="${chart.l+chart.w}" y1="${yy(m*mib)}" y2="${yy(m*mib)}" stroke="#343a45"/><text x="${chart.l-9}" y="${yy(m*mib)+5}" text-anchor="end">${m}</text>`).join('');
const axes=[0,2,4,6,8,10].map(m=>`<text x="${xx(m*60000)}" y="320" text-anchor="middle">${m}</text>`).join('');
const end=samples.at(-1);
const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
<rect width="100%" height="100%" fill="#191c23"/>
<g fill="#d6d8e1" font-family="monospace" font-size="15">
<text x="75" y="31" font-size="22">Korolev retained JS heap (MiB)</text>${guides}${axes}
<text x="408" y="346" text-anchor="middle">Minutes of scripted movement</text>
<polyline points="${series}" fill="none" stroke="#9ed4fb" stroke-width="3" stroke-linejoin="round"/>
<circle cx="${xx(end.elapsed)}" cy="${yy(end.gc)}" r="4" fill="#9ed4fb"/>
</g></svg>`;
await sharp(Buffer.from(svg)).png().toFile(out+'/memory-trend.png');
console.log('MiB after GC',samples[0].gc/mib,end.gc/mib,'elapsed',end.elapsed);
