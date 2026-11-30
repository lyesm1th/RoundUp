(() => {
  'use strict';
  const store=window.ObizdStorage;
  const zip=window.ObizdZip;
  const MAX_OBJECTS=100, MAX_PHOTOS=3, FRESH_LOCATION_MS=15*60*1000;
  const $=id=>document.getElementById(id);
  const els={
    network:$('networkStatus'),today:$('todayLabel'),route:$('routeName'),statObjects:$('statObjects'),statPhotos:$('statPhotos'),statCoords:$('statCoords'),
    objectOrdinal:$('objectOrdinal'),photoGrid:$('photoGrid'),photoEmpty:$('photoEmpty'),camera:$('cameraInput'),gallery:$('galleryInput'),takePhoto:$('takePhotoBtn'),pickGallery:$('galleryBtn'),
    gpsHeading:$('gpsHeading'),gpsDetails:$('gpsDetails'),gpsAge:$('gpsAge'),gpsBtn:$('geoBtn'),gpsToggle:$('manualGpsToggle'),gpsForm:$('manualGpsForm'),gpsLat:$('manualLat'),gpsLon:$('manualLon'),saveManual:$('saveManualGps'),
    title:$('objectTitle'),comment:$('objectComment'),alert:$('formAlert'),add:$('addObjectBtn'),cancelEdit:$('cancelEditBtn'),emptyList:$('emptyList'),list:$('objectsList'),listCount:$('listCount'),
    footerCount:$('footerCount'),saveStatus:$('saveStatus'),generate:$('generateBtn'),reportCard:$('reportCard'),reportInfo:$('reportInfo'),newRoute:$('newRouteBtn'),actions:$('exportActions'),share:$('shareBtn'),download:$('downloadBtn'),toast:$('toast'),capture:$('captureSection')
  };
  const state={objects:[],meta:null,draft:newDraft(),editingId:null,prepared:null,preparing:false,geoBusy:false,photoBusy:false,saveDraftTimer:null,toastTimer:null,previewUrls:[],listUrls:[],storageOkay:true};
  function newDraft(){return {title:'',comment:'',location:null,photos:[]};}
  function id(){return typeof crypto!=='undefined' && crypto.randomUUID ? crypto.randomUUID() : 'o-'+Date.now()+'-'+Math.random().toString(36).slice(2,11);}
  function escapeHTML(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
  function two(n){return String(n).padStart(2,'0');}
  const dateTitle=()=>new Intl.DateTimeFormat('uk-UA',{day:'2-digit',month:'2-digit',year:'numeric'}).format(new Date());
  const displayTime=(d)=>new Intl.DateTimeFormat('uk-UA',{hour:'2-digit',minute:'2-digit'}).format(new Date(d));
  const count=(n)=>String(n).padStart(2,'0');
  const niceCoord=(n)=>Number(n).toFixed(6);
  const shortTitle=(obj,index)=>obj.title?.trim() || `Об'єкт ${two(index+1)}`;
  const mapUrl=loc=>`https://www.google.com/maps?q=${loc.lat},${loc.lon}`;
  const safeName=(n)=>String(n).normalize('NFKD').replace(/[^a-zA-Z0-9\-_.]+/g,'-').replace(/^-+|-+$/g,'').slice(0,55)||'obizd';
  function toast(s){els.toast.textContent=s;els.toast.classList.add('visible');clearTimeout(state.toastTimer);state.toastTimer=setTimeout(()=>els.toast.classList.remove('visible'),3800);}
  function alertMessage(s){els.alert.textContent=s;els.alert.classList.remove('hidden');els.alert.scrollIntoView({behavior:'smooth',block:'nearest'});}
  function clearAlert(){els.alert.classList.add('hidden');}
  function dateWithin(value,ms){return value && Date.now()-new Date(value).getTime() <= ms && Date.now()-new Date(value).getTime()>=-60000;}
  function photoCount(){return state.objects.reduce((sum,o)=>sum+o.photos.length,0);}
  function updateNetwork(){const offline=!navigator.onLine;els.network.classList.toggle('offline',offline);els.network.innerHTML=`<span class="net-dot"></span> ${offline?'Офлайн':'На зв’язку'}`;}
  function updateNumbers(){
    const n=state.objects.length;
    els.statObjects.textContent=count(n);els.statPhotos.textContent=count(photoCount());els.statCoords.textContent=count(state.objects.filter(x=>x.location).length);
    els.listCount.textContent=n;els.footerCount.textContent=`${n} / 100`;
    els.objectOrdinal.textContent=`${two(Math.min(n+1,100))} / 100`;
    els.generate.disabled=n===0||state.preparing;els.add.disabled=!state.storageOkay||state.photoBusy||(n>=MAX_OBJECTS&&!state.editingId);
    els.add.innerHTML=state.editingId?'Зберегти зміни <span class="btn-arrow">↗</span>':'<span class="large-plus">+</span> Додати об’єкт до об’їзду <span class="btn-arrow">↗</span>';
    els.cancelEdit.classList.toggle('hidden',!state.editingId);
  }
  function invalidateReport(){state.prepared=null;els.reportCard.classList.add('hidden');els.actions.classList.add('hidden');}
  async function saveSettings(){if(!state.storageOkay)return;try{await store.setSetting('route',state.meta);}catch(err){storageFailure(err);}}
  function scheduleDraft(){
    if(!state.storageOkay)return;
    clearTimeout(state.saveDraftTimer);
    state.saveDraftTimer=setTimeout(async()=>{
      try {await store.setSetting('draft',state.draft);els.saveStatus.textContent='Збережено на пристрої';}
      catch(err){storageFailure(err);}
    },250);
  }
  async function flushDraft(){
    clearTimeout(state.saveDraftTimer);
    await store.setSetting('draft',state.draft);
    els.saveStatus.textContent='Збережено на пристрої';
  }
  function storageFailure(err){state.storageOkay=false;els.saveStatus.textContent='Помилка пам’яті';alertMessage('Не вдалося зберегти дані на пристрої: '+(err?.message||err)+' Спробуй звільнити місце або відкрити додаток у звичайному режимі браузера.');els.add.disabled=true;toast('Проблема з локальним сховищем');}
  function renderPhotos(){
    for(const u of state.previewUrls)URL.revokeObjectURL(u);state.previewUrls=[];
    els.photoGrid.innerHTML='';els.photoEmpty.classList.toggle('hidden',state.draft.photos.length>0);
    state.draft.photos.forEach((photo,i)=>{
      const u=URL.createObjectURL(photo.blob);state.previewUrls.push(u);
      const tile=document.createElement('div');tile.className='photo-tile';
      const img=document.createElement('img');img.src=u;img.alt=`Фото ${i+1}`;tile.append(img);
      const remove=document.createElement('button');remove.className='photo-remove';remove.type='button';remove.setAttribute('aria-label',`Видалити фото ${i+1}`);remove.textContent='×';
      remove.addEventListener('click',()=>{state.draft.photos.splice(i,1);renderPhotos();scheduleDraft();clearAlert();});
      tile.append(remove);els.photoGrid.append(tile);
    });
    const full=state.draft.photos.length>=MAX_PHOTOS;
    els.takePhoto.disabled=full||state.photoBusy;els.pickGallery.disabled=full||state.photoBusy;
  }
  function renderGps(){
    const loc=state.draft.location;
    if(!loc){els.gpsHeading.textContent='Координати не отримано';els.gpsDetails.textContent='Натисни «Визначити GPS»';els.gpsAge.textContent='Координати мають бути актуальними';return;}
    els.gpsHeading.textContent=`${niceCoord(loc.lat)}, ${niceCoord(loc.lon)}`;
    els.gpsDetails.textContent=loc.source==='manual'?'Введено вручну':`GPS · точність ±${Math.round(loc.accuracy||0)} м`;
    const age=Math.max(0,Math.floor((Date.now()-new Date(loc.at).getTime())/60000));
    els.gpsAge.textContent=age===0?'Щойно визначено':`Зафіксовано ${age} хв тому${age>=15&&loc.source!=='manual'?' · онови перед додаванням':''}`;
  }
  function renderObjects(){
    for(const u of state.listUrls)URL.revokeObjectURL(u);state.listUrls=[];
    els.list.innerHTML='';els.emptyList.classList.toggle('hidden',state.objects.length>0);
    for (let i=state.objects.length-1;i>=0;i--){
      const obj=state.objects[i];
      const item=document.createElement('article');item.className='object-item';
      const thumb=document.createElement('img');thumb.className='object-photo';thumb.alt=`Знімок об'єкта ${i+1}`;
      if(obj.photos[0]){const url=URL.createObjectURL(obj.photos[0].blob);state.listUrls.push(url);thumb.src=url;}
      item.append(thumb);
      const main=document.createElement('div');main.className='object-main';
      const loc=obj.location;
      main.innerHTML=`<div class="object-top"><span class="object-number">ТОЧКА ${two(i+1)}</span><span class="object-time">${escapeHTML(displayTime(obj.capturedAt))}</span></div>
        <div class="object-name">${escapeHTML(shortTitle(obj,i))}</div>
        <div class="object-location"><a href="${escapeHTML(mapUrl(loc))}" target="_blank" rel="noopener noreferrer" title="Відкрити на карті">⌖ ${niceCoord(loc.lat)}, ${niceCoord(loc.lon)}</a></div>
        ${obj.comment?`<p class="object-comment">${escapeHTML(obj.comment)}</p>`:''}
        <div class="object-meta">${obj.photos.length} фото · ${loc.source==='manual'?'координати вручну':`GPS ±${Math.round(loc.accuracy||0)} м`}</div>
        <div class="object-controls"><button type="button" data-edit="${escapeHTML(obj.id)}">Редагувати</button><button class="danger" type="button" data-delete="${escapeHTML(obj.id)}">Видалити</button></div>`;
      main.querySelector('[data-edit]').addEventListener('click',()=>editObject(obj.id));
      main.querySelector('[data-delete]').addEventListener('click',()=>deleteObject(obj.id));
      item.append(main);els.list.append(item);
    }
    updateNumbers();
  }
  function formFromDraft(){els.title.value=state.draft.title||'';els.comment.value=state.draft.comment||'';renderPhotos();renderGps();}
  async function resetDraft(){state.draft=newDraft();state.editingId=null;formFromDraft();updateNumbers();try{await flushDraft();}catch(err){storageFailure(err);}}
  function editObject(objId){
    const obj=state.objects.find(o=>o.id===objId);if(!obj)return;
    state.editingId=objId;
    state.draft={title:obj.title,comment:obj.comment,location:{...obj.location},photos:[...obj.photos]};
    formFromDraft();updateNumbers();clearAlert();scheduleDraft();
    els.capture.scrollIntoView({behavior:'smooth',block:'start'});toast('Редагуєш збережений об’єкт');
  }
  async function deleteObject(objId){
    const obj=state.objects.find(o=>o.id===objId);if(!obj)return;
    if(!confirm(`Видалити «${obj.title||'Об’єкт'}» разом із фото?`))return;
    try{await store.remove(objId);state.objects=state.objects.filter(o=>o.id!==objId);if(state.editingId===objId)await resetDraft();invalidateReport();renderObjects();toast('Об’єкт видалено');}
    catch(err){storageFailure(err);}
  }
  async function locate(){
    if(state.geoBusy)return;
    if(!navigator.geolocation){alertMessage('Геолокація недоступна. Використовуй HTTPS або введи координати вручну.');return;}
    state.geoBusy=true;els.gpsBtn.disabled=true;els.gpsHeading.textContent='Пошук GPS-сигналу…';els.gpsDetails.textContent='Дозволь доступ до місцезнаходження в браузері';
    try{
      const position=await new Promise((res,rej)=>navigator.geolocation.getCurrentPosition(res,rej,{enableHighAccuracy:true,timeout:20000,maximumAge:0}));
      const {latitude,longitude,accuracy}=position.coords;
      if(!Number.isFinite(latitude)||!Number.isFinite(longitude))throw Error('Отримано некоректні координати');
      state.draft.location={lat:latitude,lon:longitude,accuracy:Math.round(accuracy),source:'gps',at:new Date(position.timestamp||Date.now()).toISOString()};
      renderGps();scheduleDraft();toast('GPS-координати отримано');clearAlert();
    }catch(err){
      renderGps();let message='Не вдалося визначити GPS. ';if(err.code===1)message+='Перевір дозвіл на геолокацію в налаштуваннях браузера.';
      else if(err.code===3)message+='Час очікування вичерпано. Спробуй на відкритому просторі.';
      else message+='Спробуй ще раз або введи координати вручну.';
      alertMessage(message);
    }finally{state.geoBusy=false;els.gpsBtn.disabled=false;}
  }
  function parseCoord(raw){const s=String(raw).trim().replace(',','.').replace(/\s/g,'');return s?Number(s):NaN;}
  function saveManualGeo(){
    const lat=parseCoord(els.gpsLat.value),lon=parseCoord(els.gpsLon.value);
    if(!Number.isFinite(lat)||!Number.isFinite(lon)||lat < -90||lat>90||lon < -180||lon>180){alertMessage('Введи широту від −90 до 90 та довготу від −180 до 180, наприклад 49.839684 і 24.029717.');return;}
    state.draft.location={lat,lon,accuracy:null,source:'manual',at:new Date().toISOString()};
    els.gpsForm.classList.add('hidden');els.gpsToggle.textContent='Ввести вручну';renderGps();scheduleDraft();clearAlert();toast('Координати збережено');
  }
  async function normalizeImage(file){
    const MAX_DIM=1600, QUALITY=.78;
    const url=URL.createObjectURL(file);
    let bitmap=null,img=null;
    try{
      try {if(window.createImageBitmap)bitmap=await createImageBitmap(file,{imageOrientation:'from-image'});}catch(_){}
      if(!bitmap){img=await new Promise((resolve,reject)=>{const i=new Image();i.onload=()=>resolve(i);i.onerror=()=>reject(new Error('Не вдалося прочитати фото'));i.src=url;});}
      const w=bitmap?.width||img.naturalWidth,h=bitmap?.height||img.naturalHeight;
      if(!w||!h)throw new Error('Фото не має розмірів');
      const scale=Math.min(1,MAX_DIM/Math.max(w,h));
      const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(w*scale));canvas.height=Math.max(1,Math.round(h*scale));
      canvas.getContext('2d',{alpha:false}).drawImage(bitmap||img,0,0,canvas.width,canvas.height);
      const blob=await new Promise(res=>canvas.toBlob(res,'image/jpeg',QUALITY));
      if(!blob)throw new Error('Не вдалося стиснути фото');
      return {id:id(),blob,mime:'image/jpeg',extension:'jpg',addedAt:new Date().toISOString(),originalName:file.name||'camera.jpg'};
    }catch(err){
      // Для HEIC/невідомих форматів лишаємо оригінал, не втрачаємо кадр.
      if(!file.type.startsWith('image/')&&!/\.(heic|heif)$/i.test(file.name||''))throw err;
      const ext=(file.name?.split('.').pop()||'jpg').toLowerCase().replace(/[^a-z0-9]/g,'').slice(0,8);
      return {id:id(),blob:file,mime:file.type||'application/octet-stream',extension:ext||'jpg',addedAt:new Date().toISOString(),originalName:file.name||'photo'};
    }finally{if(bitmap?.close)bitmap.close();URL.revokeObjectURL(url);}
  }
  async function addPhotos(fileList){
    if(!fileList?.length)return;
    const available=MAX_PHOTOS-state.draft.photos.length;
    if(available<=0){toast(`Максимум ${MAX_PHOTOS} фото на об'єкт`);return;}
    state.photoBusy=true;els.add.disabled=true;renderPhotos();
    try{
      let ok=0;
      for(const file of Array.from(fileList).slice(0,available)){
        if(file.size>45*1024*1024){toast(`Фото «${file.name}» завелике (понад 45 МБ)`);continue;}
        const photo=await normalizeImage(file);
        state.draft.photos.push(photo);ok++;renderPhotos();
        try{await flushDraft();}catch(err){storageFailure(err);return;}
      }
      if(ok){clearAlert();toast(`Додано ${ok} фото`);}
      if(fileList.length>available)toast(`Для одного об'єкта можна додати до ${MAX_PHOTOS} фото`);
      if(ok&&!state.draft.location)locate();
    }catch(err){alertMessage('Помилка обробки зображення: '+err.message);}
    finally{state.photoBusy=false;renderPhotos();updateNumbers();}
  }
  async function saveObject(){
    if(!state.storageOkay){alertMessage('Сховище недоступне. Дані не можна безпечно зберегти.');return;}
    clearAlert();
    if(state.objects.length>=MAX_OBJECTS&&!state.editingId){alertMessage('В одному об’їзді максимум 100 об’єктів. Сформуй звіт і почни новий.');return;}
    if(!state.draft.photos.length){alertMessage('Спочатку додай хоча б одне фото об’єкта.');return;}
    if(!state.draft.location){alertMessage('Необхідні координати об’єкта. Натисни кнопку GPS або введи вручну.');return;}
    if(!state.editingId&&state.draft.location.source==='gps'&&!dateWithin(state.draft.location.at,FRESH_LOCATION_MS)){
      alertMessage('GPS-координатам більше 15 хвилин. Онови геомітку, щоб не додати новий об’єкт за старою адресою.');return;
    }
    const existing=state.objects.find(o=>o.id===state.editingId);
    const obj={id:existing?.id||id(),title:state.draft.title.trim(),comment:state.draft.comment.trim(),
      capturedAt:existing?.capturedAt||new Date().toISOString(),updatedAt:new Date().toISOString(),location:{...state.draft.location},photos:state.draft.photos.map(p=>({...p}))};
    els.add.disabled=true;
    try{
      await store.put(obj);
      if(existing)state.objects=state.objects.map(x=>x.id===obj.id?obj:x);else state.objects.push(obj);
      const wasEditing=!!existing;
      await resetDraft();invalidateReport();renderObjects();
      toast(wasEditing?'Зміни збережено':`Об'єкт ${state.objects.length} додано до об'їзду`);
      if(!wasEditing && state.objects.length<MAX_OBJECTS){els.capture.scrollIntoView({behavior:'smooth',block:'start'});}
    }catch(err){storageFailure(err);}finally{updateNumbers();}
  }
  function getExportData(){
    const entries=[];const objects=[];const geoFeatures=[];const csvRows=[];
    state.objects.forEach((obj,i)=>{
      const n=i+1,order=String(n).padStart(3,'0'),title=shortTitle(obj,i),loc=obj.location;
      const photos=obj.photos.map((p,j)=>({
        path:`фото/об'єкт-${order}/фото-${String(j+1).padStart(2,'0')}.${(p.extension||'jpg').replace(/[^a-z0-9]/g,'')}`,
        mime_type:p.mime,added_at:p.addedAt,original_name:p.originalName
      }));
      obj.photos.forEach((p,j)=>entries.push({name:photos[j].path,data:p.blob}));
      const exported={id:obj.id,number:n,title,comment:obj.comment,captured_at:obj.capturedAt,updated_at:obj.updatedAt,
        location:{latitude:loc.lat,longitude:loc.lon,accuracy_m:loc.accuracy??null,source:loc.source,captured_at:loc.at},
        maps_url:mapUrl(loc),photos};
      objects.push(exported);
      geoFeatures.push({type:'Feature',geometry:{type:'Point',coordinates:[loc.lon,loc.lat]},properties:{id:obj.id,number:n,title,comment:obj.comment,captured_at:obj.capturedAt,accuracy_m:loc.accuracy??null,location_source:loc.source,photos:photos.map(p=>p.path)}});
      csvRows.push([n,obj.id,title,obj.comment,loc.lat,loc.lon,loc.accuracy??'',loc.source,obj.capturedAt,photos.map(p=>p.path).join(' | ')]);
      // Сумісний із «Замірником Lite» per-object JSON (schemaVersion 2).
      const legacy={schemaVersion:2,roundupFieldId:obj.id,object:title,geo:{lat:loc.lat,lng:loc.lon,acc:loc.accuracy??null,at:loc.at},
        meta:{client:'',phone:'',manager:'',comment:obj.comment},commonDetails:{},units:'mm',exportedAt:new Date().toISOString(),siteSketch:[],
        measurements:[{id:`inspection-${n}`,type:'inspection',category:'inspection',number:1,name:title,title,
          data:{note:obj.comment},details:{},photos:photos.map((p,j)=>({id:obj.photos[j].id,measurementId:`inspection-${n}`,caption:'',originalName:obj.photos[j].originalName,mimeType:p.mime_type,path:p.path}))}]};
      entries.push({name:`об'єкти/об'єкт-${order}/дані.json`,data:JSON.stringify(legacy,null,2)});
    });
    const manifest={schema:'obizd-route/v1',schema_version:1,report_id:state.meta.id,title:state.meta.title,
      created_at:state.meta.createdAt,exported_at:new Date().toISOString(),coordinate_system:'WGS84 (EPSG:4326)',object_count:objects.length,photo_count:photoCount(),objects};
    const quoteCSV=x=>'"'+String(x??'').replace(/"/g,'""').replace(/\r?\n/g,' ')+'"';
    const csv='\uFEFF'+[['№','ID','Об’єкт','Коментар','Широта','Довгота','Точність (м)','Джерело','Дата','Файли фото'],...csvRows].map(row=>row.map(quoteCSV).join(';')).join('\r\n');
    const geojson={type:'FeatureCollection',name:state.meta.title,features:geoFeatures};
    const readme=`ОБ'ЇЗД — архів польового звіту\n\nНазва: ${state.meta.title}\nОб'єктів: ${objects.length}\nФото: ${photoCount()}\nКоординати: WGS84, десяткові градуси\n\nФАЙЛИ:\nзвіт.json — усі об'єкти, коментарі, координати й шляхи фото.\nкарта.geojson — точки GeoJSON для карт та інтерпритатора.\nтаблиця.csv — об'єкти для Excel (UTF-8 BOM, роздільник крапка з комою).\nфото/ — фотографії.\nоб'єкти/об'єкт-###/дані.json — пооб'єктний формат, близький до "Замірник Lite" schemaVersion=2.\n\nКожен об'єкт відповідає одній GPS-точці. Координати в архіві записані числовими полями latitude/longitude та lat/lng. Файли фото шукайте за відносними шляхами від кореня ZIP.\n\nФото з галереї мають час додавання в журнал; EXIF може бути видалено після оптимізації фото. Географічні координати зберігаються окремо в JSON.\n\nЗберігайте ZIP як резервну копію: дані на пристрої можуть бути видалені браузером.\n`;
    return [...entries,{name:'звіт.json',data:JSON.stringify(manifest,null,2)},{name:'карта.geojson',data:JSON.stringify(geojson,null,2)},{name:'таблиця.csv',data:csv},{name:'ЧИТАЙ_МЕНЕ.txt',data:readme}];
  }
  function getReportFilename(){return `obizd-${new Date().toISOString().slice(0,10)}-${safeName(state.meta.title)}.zip`;}
  async function generateReport(){
    if(state.preparing||!state.objects.length)return;
    if(state.editingId){alertMessage('Зараз відкрито редагування об’єкта. Збережи зміни або скасуй їх перед звітом.');return;}
    state.preparing=true;els.generate.disabled=true;els.generate.textContent='Підготовка архіву…';els.actions.classList.add('hidden');
    try{
      await new Promise(r=>setTimeout(r,25));
      const entries=getExportData();
      const archive=await zip.create(entries,(done,total)=>{els.generate.textContent=`Архівування: ${Math.round(done/total*100)}%`;});
      const name=getReportFilename();
      const file=new File([archive],name,{type:'application/zip'});
      state.prepared={file,name};
      els.reportInfo.textContent=`${state.objects.length} об’єктів · ${photoCount()} фото · ${(file.size/1024/1024).toFixed(1)} МБ`;
      els.reportCard.classList.remove('hidden');els.actions.classList.remove('hidden');
      els.reportCard.scrollIntoView({behavior:'smooth',block:'nearest'});
      toast('Звіт готовий: ZIP збережи за потреби');
      try {
        const sync=await window.RoundUpFieldSync.queueReport(state.meta,state.objects);
        els.reportInfo.textContent += sync ? ' · поставлено в чергу RoundUp' : ' · увійди у RoundUp і сформуй звіт повторно для синхронізації';
      }catch(err){els.reportInfo.textContent+=' · не передано: '+err.message;}
    }catch(err){alertMessage('Не вдалося створити архів: '+err.message);}finally{
      state.preparing=false;els.generate.disabled=state.objects.length===0;els.generate.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3v12m0 0 5-5m-5 5-5-5M4 17v4h16v-4"/></svg> Сформувати звіт <span class="btn-arrow">↗</span>';
    }
  }
  async function startNewRoute(){
    if(!state.prepared){toast('Перед новим об’їздом спочатку сформуй архів');return;}
    if(!confirm('Почати новий об’їзд? Попередній ZIP із фото залишиться в локальному архіві.'))return;
    try{
      await store.archive({id:state.meta.id,title:state.meta.title,name:state.prepared.name,file:state.prepared.file,createdAt:new Date().toISOString()});
      await store.clearObjects();
      void renderLocalArchives();
      state.objects=[];state.meta={id:id(),title:`Об’їзд ${dateTitle()}`,createdAt:new Date().toISOString()};
      els.route.value=state.meta.title;await saveSettings();await resetDraft();invalidateReport();renderObjects();
      window.scrollTo({top:0,behavior:'smooth'});toast('Новий об’їзд створено');
    }catch(err){storageFailure(err);}
  }
  async function renderLocalArchives(){
    const root=document.getElementById("fieldLocalArchives");if(!root)return;
    try{
      const records=await store.archives();root.replaceChildren();
      if(!records.length){root.textContent="Збережених об’їздів поки немає.";return;}
      for(const record of records.sort((a,b)=>b.createdAt.localeCompare(a.createdAt))){
        const button=document.createElement("button");button.type="button";button.className="btn btn-soft";
        button.textContent=record.title+" · ZIP";button.onclick=()=>{const url=URL.createObjectURL(record.file);const link=document.createElement("a");link.href=url;link.download=record.name;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);};root.append(button);
      }
    }catch(err){root.textContent="Локальний архів недоступний: "+err.message;}
  }
  function downloadReport(){if(!state.prepared)return;const url=URL.createObjectURL(state.prepared.file);const a=document.createElement('a');a.href=url;a.download=state.prepared.name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);toast('ZIP завантажено. Його можна прикріпити в Telegram чи іншому месенджері.');}
  async function shareReport(){
    if(!state.prepared)return;
    const file=state.prepared.file;
    if(navigator.share&&(!navigator.canShare||navigator.canShare({files:[file]}))){
      try{await navigator.share({files:[file],title:state.meta.title,text:`Об'їзд: ${state.objects.length} об'єктів, ${photoCount()} фото.`});return;}
      catch(err){if(err.name==='AbortError')return;toast('Надсилання напряму недоступне: завантаж ZIP і прикріпи його в месенджері.');downloadReport();return;}
    }
    downloadReport();
  }
  function bind(){
    window.addEventListener('online',updateNetwork);window.addEventListener('offline',updateNetwork);
    els.route.addEventListener('input',()=>{state.meta.title=els.route.value;saveSettings();invalidateReport();});
    els.title.addEventListener('input',()=>{state.draft.title=els.title.value;scheduleDraft();});
    els.comment.addEventListener('input',()=>{state.draft.comment=els.comment.value;scheduleDraft();});
    els.takePhoto.addEventListener('click',()=>els.camera.click());els.pickGallery.addEventListener('click',()=>els.gallery.click());
    els.camera.addEventListener('change',async()=>{const files=els.camera.files;await addPhotos(files);els.camera.value='';});
    els.gallery.addEventListener('change',async()=>{const files=els.gallery.files;await addPhotos(files);els.gallery.value='';});
    els.gpsBtn.addEventListener('click',locate);
    els.gpsToggle.addEventListener('click',()=>{const showing=els.gpsForm.classList.toggle('hidden');els.gpsToggle.textContent=showing?'Ввести вручну':'Згорнути';});
    els.saveManual.addEventListener('click',saveManualGeo);
    els.add.addEventListener('click',saveObject);els.cancelEdit.addEventListener('click',async()=>{await resetDraft();toast('Редагування скасовано');});
    els.generate.addEventListener('click',generateReport);els.share.addEventListener('click',shareReport);els.download.addEventListener('click',downloadReport);els.newRoute.addEventListener('click',startNewRoute);
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)renderGps();});
  }
  async function init(){
    updateNetwork();els.today.textContent=dateTitle();bind();
    window.RoundUpFieldSync.init();
    if('serviceWorker' in navigator&&(location.protocol==='https:'||location.hostname==='localhost')){
      navigator.serviceWorker.register('./sw.js').catch(()=>{});
    }
    if(!window.isSecureContext&&location.protocol!=='file:')toast('Для GPS та камери потрібне HTTPS');
    try{
      const [objects,meta,draft]=await Promise.all([store.list(),store.getSetting('route'),store.getSetting('draft')]);
      state.objects=(objects||[]).sort((a,b)=>new Date(a.capturedAt)-new Date(b.capturedAt));
      state.meta=meta||{id:id(),title:`Об'їзд ${dateTitle()}`,createdAt:new Date().toISOString()};
      state.draft=draft||newDraft();
      if(!meta)await saveSettings();
      els.route.value=state.meta.title;
      if(state.draft?.photos?.length||state.draft?.title||state.draft?.comment)toast('Незавершену чернетку відновлено');
      formFromDraft();renderObjects();
      void renderLocalArchives();
      if(navigator.storage?.persist)navigator.storage.persist().catch(()=>{});
    }catch(err){state.meta={id:id(),title:`Об'їзд ${dateTitle()}`,createdAt:new Date().toISOString()};els.route.value=state.meta.title;storageFailure(err);renderObjects();}
  }
  init();
})();
