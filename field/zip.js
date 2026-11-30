/* Маленький ZIP writer без бібліотек/CDN. Метод STORE: фото JPG уже стиснуті. */
(() => {
  const encoder = new TextEncoder();
  const crcTable = new Uint32Array(256);
  for (let i=0; i<256; i++) {
    let c=i;
    for (let j=0;j<8;j++) c = c&1 ? (0xedb88320 ^ (c>>>1)) : (c>>>1);
    crcTable[i]=c>>>0;
  }
  function crc32(bytes) {
    let c=0xffffffff;
    for (const b of bytes) c=crcTable[(c^b)&255]^(c>>>8);
    return (c^0xffffffff)>>>0;
  }
  function dosTime(date) {
    const d=date instanceof Date?date:new Date(date);
    const year=Math.min(2107,Math.max(1980,d.getFullYear()));
    return {t:(d.getHours()<<11)|(d.getMinutes()<<5)|(d.getSeconds()>>1),d:((year-1980)<<9)|((d.getMonth()+1)<<5)|d.getDate()};
  }
  function write16(view,offset,v){view.setUint16(offset,v,true);}
  function write32(view,offset,v){view.setUint32(offset,v>>>0,true);}
  function buffer(length){const b=new Uint8Array(length);return {b,v:new DataView(b.buffer)};}
  const assertPath=(name)=>{if (!name || name.startsWith('/') || name.includes('..') || name.includes('\\')) throw new Error('Небезпечний шлях у ZIP');};
  async function create(entries, onProgress=()=>{}) {
    if(entries.length > 65535) throw new Error('Завелика кількість файлів');
    const pieces=[],central=[];let offset=0, idx=0;
    const stamp=dosTime(new Date());
    for (const entry of entries) {
      assertPath(entry.name);
      const name=encoder.encode(entry.name);
      if(name.length>65535) throw new Error('Надто довге ім’я файла');
      let data;
      if (entry.data instanceof Uint8Array) data=entry.data;
      else if(entry.data instanceof Blob) data=new Uint8Array(await entry.data.arrayBuffer());
      else data=encoder.encode(String(entry.data));
      if (data.length>0xffffffff || offset>0xffffffff) throw new Error('ZIP більше 4 ГБ не підтримується');
      const crc=crc32(data);
      const loc=buffer(30+name.length);
      write32(loc.v,0,0x04034b50);write16(loc.v,4,20);write16(loc.v,6,0x0800);
      write16(loc.v,8,0);write16(loc.v,10,stamp.t);write16(loc.v,12,stamp.d);
      write32(loc.v,14,crc);write32(loc.v,18,data.length);write32(loc.v,22,data.length);
      write16(loc.v,26,name.length);write16(loc.v,28,0);loc.b.set(name,30);
      pieces.push(loc.b,data);
      const cen=buffer(46+name.length);
      write32(cen.v,0,0x02014b50);write16(cen.v,4,20);write16(cen.v,6,20);
      write16(cen.v,8,0x0800);write16(cen.v,10,0);write16(cen.v,12,stamp.t);write16(cen.v,14,stamp.d);
      write32(cen.v,16,crc);write32(cen.v,20,data.length);write32(cen.v,24,data.length);
      write16(cen.v,28,name.length);write16(cen.v,30,0);write16(cen.v,32,0);
      write16(cen.v,34,0);write16(cen.v,36,0);write32(cen.v,38,0);write32(cen.v,42,offset);
      cen.b.set(name,46);central.push(cen.b);
      offset+=loc.b.length+data.length;
      onProgress(++idx,entries.length);
      await new Promise(r=>setTimeout(r,0)); // не блокуємо інтерфейс на 100 об'єктах
    }
    const centralSize=central.reduce((s,c)=>s+c.length,0);
    const end=buffer(22);
    write32(end.v,0,0x06054b50);write16(end.v,4,0);write16(end.v,6,0);
    write16(end.v,8,entries.length);write16(end.v,10,entries.length);
    write32(end.v,12,centralSize);write32(end.v,16,offset);write16(end.v,20,0);
    return new Blob([...pieces,...central,end.b],{type:'application/zip'});
  }
  window.ObizdZip={create};
})();
