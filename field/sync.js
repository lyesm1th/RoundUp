/* Field report sync: same RoundUp account; private offline outbox; no secrets in the source. */
(()=>{
'use strict';
const API="https://roundup-workspace-api.moriarty-soa.workers.dev";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let dbPromise,token=null,user=null,busy=false,initialized=false,statusLine,account,loginForm,actorLine,actions,lastError="",lastCount=0;
const el=(name,text,cls)=>{const node=document.createElement(name);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;};
function open(){
 if(!dbPromise)dbPromise=new Promise((resolve,reject)=>{
  const req=indexedDB.open("roundup-field-outbox-v1",1);
  req.onupgradeneeded=()=>req.result.createObjectStore("routes",{keyPath:"key"});
  req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 return dbPromise;
}
async function txn(mode,fn){
 const db=await open();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction("routes",mode),store=tx.objectStore("routes");let result;
  const req=fn(store);if(req)req.onsuccess=()=>result=req.result;
  tx.oncomplete=()=>resolve(result);tx.onabort=tx.onerror=()=>reject(tx.error||Error("Не вдалося зберегти чергу"));
 });
}
const get=key=>txn("readonly",s=>s.get(key)),put=job=>txn("readwrite",s=>s.put(job)),all=()=>txn("readonly",s=>s.getAll());
async function uuid(s){
 if(UUID.test(s))return s;
 const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s))).slice(0,16);
 bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
 const h=Array.from(bytes,x=>x.toString(16).padStart(2,"0")).join("");
 return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20);
}
async function call(path,method="GET",body=null,session=token){
 const headers={};if(session)headers.Authorization="Bearer "+session;
 if(body instanceof Blob)headers["Content-Type"]=body.type||"application/octet-stream";
 else if(body!==null){headers["Content-Type"]="application/json";body=JSON.stringify(body);}
 const response=await fetch(API+path,{method,headers,body,cache:"no-store",credentials:"omit",redirect:"error",signal:AbortSignal.timeout(45000)});
 const result=await response.json().catch(()=>({}));
 if(!response.ok){const e=Error(result.error||"Помилка сервера "+response.status);e.status=response.status;throw e;}return result;
}
function showStatus(text,error=false){if(!statusLine)return;statusLine.textContent=text;statusLine.classList.toggle("field-error",error);}
function render(){
 if(!initialized)return;
 loginForm.hidden=!!user;loginForm.style.display=user?"none":"grid";
 actorLine.textContent=user?"Вхід: "+user.display_name:"Увійди, щоб готовий звіт автоматично передавався в спільну базу.";
 actions.hidden=!user;actions.style.display=user?"flex":"none";
}
async function pendingCount(){
 if(!user)return 0;
 return (await all()).filter(x=>x.owner===user.id&&!x.done).reduce((sum,x)=>sum+x.items.length,0);
}

async function cloudCopy(blob){
 if(!blob||blob.size<=300*1024)return blob;
 let bitmap;
 try{
  if(window.createImageBitmap)bitmap=await createImageBitmap(blob);
  if(!bitmap)throw Error("No image decoder");
  const max=1280,scale=Math.min(1,max/Math.max(bitmap.width,bitmap.height));
  const canvas=document.createElement("canvas");
  canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
  canvas.getContext("2d",{alpha:false}).drawImage(bitmap,0,0,canvas.width,canvas.height);
  let best=blob;
  for(const q of [.76,.65,.54,.44]){
   const copy=await new Promise(resolve=>canvas.toBlob(resolve,"image/jpeg",q));
   if(copy&&copy.size<best.size)best=copy;
   if(best.size<=300*1024)break;
  }
  return best;
 }catch{return blob;}finally{bitmap?.close?.();}
}
let retryAt=0,retryDelay=60000;

async function drain(force=false){
 if(!user||!token||busy||!navigator.onLine||(!force&&Date.now()<retryAt))return;
 const actor=user.id,session=token;busy=true;lastError="";
 const current=()=>user?.id===actor&&token===session;
 try{
  const jobs=(await all()).filter(x=>x.owner===actor&&!x.done);
  lastCount=jobs.reduce((sum,x)=>sum+x.items.length,0);
  if(!jobs.length){retryAt=0;retryDelay=60000;return;}
  let failed=0;
  // Send GPS and notes for the entire route first, even if R2 is unavailable.
  for(const job of jobs){
   for(const item of job.items){
    if(!current())return;
    if(item.receipt)continue;
    showStatus("Передаємо GPS-точки та коментарі…");
    try{
     item.receipt=await call("/v1/import-visit","POST",item.payload,session);
     await put(job);
    }catch(error){
     if(error.status===401||error.status===429||!error.status||error.status>=500)throw error;
     failed++;lastError=error.message;
    }
   }
  }
  // Photos are independently retryable. A rejected photo never blocks other points.
  for(const job of jobs){
   for(const item of job.items){
    if(!item.receipt)continue;
    for(const photo of item.photos){
     if(photo.sent)continue;
     if(!current())return;
     showStatus("Передаємо фотографії · "+lastCount+" незавершених точок");
     try{
      if(!photo.cloudPrepared){photo.cloudBlob=await cloudCopy(photo.blob);photo.cloudPrepared=true;await put(job);}
      await call("/v1/visits/"+item.receipt.visitId+"/photos/"+photo.id,"PUT",photo.cloudBlob,session);
      photo.sent=true;photo.blob=null;photo.cloudBlob=null;await put(job);
     }catch(error){
      if(error.status===401||error.status===429||!error.status||error.status>=500)throw error;
      failed++;lastError=error.message;
     }
    }
   }
   job.items=job.items.filter(item=>!item.receipt||item.photos.some(photo=>!photo.sent));
   job.done=job.items.length===0;await put(job);
  }
  lastCount=await pendingCount();
  if(lastCount||failed)showStatus("GPS передано для підтверджених точок; залишилось "+lastCount+" незавершених записів. "+lastError,true);
  else {retryAt=0;retryDelay=60000;showStatus("Усі готові звіти цього акаунта синхронізовано.");}
  if(lastCount){retryAt=Date.now()+retryDelay;retryDelay=Math.min(retryDelay*2,1800000);}
 }catch(error){
  lastError=error.message;
  retryAt=Date.now()+(error.status===507?1800000:retryDelay);retryDelay=Math.min(retryDelay*2,1800000);
  if(error.status===401){token=null;user=null;render();showStatus("Сесія завершена. Увійди знову; чергу збережено.",true);}
  else {lastCount=await pendingCount().catch(()=>lastCount);showStatus("У черзі: "+lastCount+" · "+lastError+". Непередані дані та фото залишилися на пристрої.",true);}
 }finally{busy=false;}
}
async function queueReport(meta,objects){
 if(!user||!token){showStatus("Звіт залишився локально. Увійди й сформуй його повторно.");return false;}
 const owner=user.id,key=String(meta.id);
 const existing=await get(key);
 if(existing){
  if(existing.owner!==owner)throw Error("Цей звіт уже прив’язаний до іншого акаунта.");
  if(existing.done){showStatus("Цей звіт уже синхронізовано. Для змін використовуй картку об’єкта.");return true;}
  void drain();return true;
 }
 const items=[];
 for(let i=0;i<objects.length;i++){
  const obj=objects[i],id=await uuid(String(obj.id)),objectId=await uuid("roundup-field-object-v1|"+id);
  const day=new Date(obj.capturedAt);if(!Number.isFinite(day.getTime()))throw Error("Некоректна дата виїзду");
  const visitDate=new Date(day.getTime()-day.getTimezoneOffset()*60000).toISOString().slice(0,10);
  const payload={id,objectId,projectId:"field",title:String(obj.title||"").trim()||"Об'єкт "+String(i+1).padStart(2,"0"),lat:Number(obj.location.lat),lon:Number(obj.location.lon),visitDate,note:["Польовий об’їзд: "+String(meta.title||""),obj.comment||""].filter(Boolean).join("\n").slice(0,3900)};
  const photos=[];
  for(let j=0;j<obj.photos.length;j++){const p=obj.photos[j];photos.push({id:await uuid(String(p.id||id+"-"+j)),blob:p.blob,sent:false});}
  items.push({payload,photos});
 }
 if(user?.id!==owner)throw Error("Змінився акаунт.");
 await put({key,owner,items,done:false,createdAt:new Date().toISOString()});
 showStatus("Звіт надійно збережено у черзі. Передаємо автоматично.");
 void drain();return true;
}

let mobileActor=null,mobileSeen=new Set(),mobileMessages=new Map(),mobilePlans=[],mobileCursor="",mobileCursorId="",mobileLast=0,mobileFull=0,mobilePlanAt=0,mobileBusy=false,mobileDialog=null,mobileContent=null;
let mobileLastKeys=new Set();
const mobileDay=()=>new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,10);
function mobileItems(){return [...mobilePlans.map(p=>({...p,kind:"plan",key:"plan:"+p.id+":"+p.planned_date+":"+p.revision+":"+(p.planned_date<mobileDay()?"overdue":p.planned_date===mobileDay()?"today":"tomorrow")})),...Array.from(mobileMessages.values()).sort((a,b)=>b.created_at.localeCompare(a.created_at)).map(m=>({...m,kind:"message",key:"msg:"+m.id}))];}
function resetMobileInbox(){mobileActor=null;mobileLastKeys.clear();mobileSeen=new Set();mobileMessages.clear();mobilePlans=[];mobileCursor=mobileCursorId="";mobileLast=mobileFull=mobilePlanAt=0;if(mobileDialog?.open)mobileDialog.close();const banner=document.getElementById("fieldInboxBanner");if(banner)banner.hidden=true;paintMobileBell();}
function paintMobileBell(){const bell=document.getElementById("fieldInboxBtn");if(!bell)return;bell.hidden=!user;const n=mobileItems().filter(x=>!mobileSeen.has(x.key)).length;bell.textContent="🔔"+(n?" "+n:"");bell.setAttribute("aria-label","Сповіщення"+(n?", непрочитаних: "+n:""));}
function mobileRead(keys){for(const key of keys)mobileSeen.add(key);try{localStorage.setItem("roundup-inbox-"+mobileActor,JSON.stringify(Array.from(mobileSeen).slice(-2000)));}catch{}paintMobileBell();}
function mobileButton(label,fn){const b=el("button",label,"btn btn-soft");b.type="button";b.onclick=fn;return b;}
function renderMobileInbox(){
 if(!mobileContent||!mobileDialog?.open||mobileContent.dataset.view!=="inbox")return;
 mobileContent.replaceChildren(mobileButton("Позначити всі прочитаними",()=>{mobileRead(mobileItems().map(x=>x.key));renderMobileInbox();}));
 const items=mobileItems();
 if(!items.length)mobileContent.append(el("p","Немає нових повідомлень або найближчих виїздів."));
 for(const item of items){
  const card=el("article",undefined,"field-inbox-item"+(mobileSeen.has(item.key)?"":" unread"));
  card.append(el("strong",item.title),el("small",item.kind==="plan"?(item.planned_date<mobileDay()?"Прострочено":item.planned_date===mobileDay()?"Сьогодні":"Завтра")+" · "+item.planned_date+" · "+item.manager_name:"💬 "+(item.sender_name||"Колега")+" · "+new Date(item.created_at).toLocaleString("uk-UA")),el("p",item.kind==="plan"?item.note||"Запланований виїзд":item.body));
  card.append(mobileButton("Відкрити чат",()=>{mobileRead([item.key]);void openMobileChat(item);}),mobileButton("Прочитано",()=>{mobileRead([item.key]);renderMobileInbox();}));mobileContent.append(card);
 }
}
async function openMobileChat(item){
 const actor=user?.id,session=token;mobileContent.dataset.view="chat";mobileContent.replaceChildren(mobileButton("← Сповіщення",()=>{mobileContent.dataset.view="inbox";renderMobileInbox();}),el("h3",item.title));
 const messages=el("div"),reply=el("textarea");reply.placeholder="Коментар до об’єкта";reply.maxLength=4000;mobileContent.append(messages,reply);
 async function refresh(){const r=await call("/v1/objects/"+item.object_id+"/messages","GET",null,session);if(user?.id!==actor||!mobileContent.contains(messages))return;messages.replaceChildren();for(const msg of r.messages||[]){const line=el("article",undefined,"field-inbox-item");line.append(el("strong",msg.sender_name),el("p",msg.body));messages.append(line);}}
 const send=mobileButton("Надіслати",async()=>{if(!reply.value.trim())return;send.disabled=true;try{await call("/v1/objects/"+item.object_id+"/messages","POST",{body:reply.value},session);reply.value="";await refresh();}catch(e){messages.append(el("p",e.message));}finally{send.disabled=false;}});
 mobileContent.append(send,mobileButton("Оновити чат",()=>void refresh().catch(e=>messages.append(el("p",e.message)))));try{await refresh();}catch(e){messages.append(el("p",e.message));}
}
async function pollMobileInbox(force=false){
 if(!user||!token){if(mobileActor)resetMobileInbox();return;}
 if(mobileBusy||!navigator.onLine||(!force&&Date.now()-mobileLast<(document.hidden?60000:20000)))return;
 const actor=user.id,session=token;mobileBusy=true;mobileLast=Date.now();
 try{
  if(mobileActor!==actor){mobileActor=actor;mobileLastKeys.clear();mobileSeen=new Set();mobileMessages.clear();mobilePlans=[];mobileCursor=mobileCursorId="";mobileFull=mobilePlanAt=0;try{mobileSeen=new Set(JSON.parse(localStorage.getItem("roundup-inbox-"+actor)||"[]"));}catch{}}
  const full=!mobileFull||Date.now()-mobileFull>300000,plans=force||Date.now()-mobilePlanAt>180000;
  const old=new Set(mobileLastKeys);let after=full?new Date(Date.now()-7*86400000).toISOString():mobileCursor,afterId=full?"":mobileCursorId;
  const collected=[];
  for(let i=0;i<5;i++){
   let path="/v1/notifications?after="+encodeURIComponent(after)+(afterId?"&afterId="+encodeURIComponent(afterId):"");
   if(plans&&i===0)path+="&reminders=1&day="+mobileDay();
   const r=await call(path,"GET",null,session);if(user?.id!==actor||token!==session)return;
   if(Array.isArray(r.reminders)){mobilePlans=r.reminders;mobilePlanAt=Date.now();}
   collected.push(...(r.notifications||[]));after=r.nextAfter||after;afterId=r.nextAfterId||afterId;if((r.notifications||[]).length<100)break;
  }
  if(full){mobileMessages.clear();mobileFull=Date.now();}
  for(const msg of collected)mobileMessages.set(msg.id,msg);
  for(const [id,msg] of mobileMessages)if(Date.parse(msg.created_at)<Date.now()-7*86400000)mobileMessages.delete(id);
  mobileCursor=after;mobileCursorId=afterId;paintMobileBell();renderMobileInbox();
  const count=mobileItems().filter(x=>!old.has(x.key)&&!mobileSeen.has(x.key)).length;mobileLastKeys=new Set(mobileItems().map(x=>x.key));
  if(count){const banner=document.getElementById("fieldInboxBanner");banner.textContent="🔔 Нові сповіщення: "+count;banner.hidden=false;}
 }catch(e){if(e.status===401){user=null;token=null;resetMobileInbox();render();}else if(e.status===403){resetMobileInbox();}}finally{mobileBusy=false;}
}
function initMobileInbox(){
 const bell=document.getElementById("fieldInboxBtn");if(!bell)return;
 mobileDialog=el("dialog",undefined,"field-inbox-dialog");mobileDialog.append(el("h2","Сповіщення"),mobileButton("Закрити",()=>mobileDialog.close()));mobileContent=el("div");mobileDialog.append(mobileContent);document.body.append(mobileDialog);
 const banner=el("button","", "field-inbox-banner");banner.id="fieldInboxBanner";banner.hidden=true;banner.type="button";document.body.append(banner);
 const open=()=>{banner.hidden=true;mobileContent.dataset.view="inbox";if(!mobileDialog.open)mobileDialog.showModal();renderMobileInbox();void pollMobileInbox(true);};
 bell.onclick=open;banner.onclick=open;paintMobileBell();setInterval(()=>void pollMobileInbox(),10000);document.addEventListener("visibilitychange",()=>{if(!document.hidden)void pollMobileInbox(true);});
}


let pushButton=null,pushLine=null,pushBusy=false;
const pushSupported=()=>("serviceWorker" in navigator)&&("PushManager" in window)&&("Notification" in window);
async function pushRegistration(){
 if(!pushSupported())throw Error("Push не підтримується. На iPhone додайте RoundUp на головний екран.");
 return await Promise.race([navigator.serviceWorker.ready,new Promise((_,reject)=>setTimeout(()=>reject(Error("Service Worker ще не готовий")),10000))]);
}
function pushKeyBytes(value){return Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/").padEnd(Math.ceil(value.length/4)*4,"=")),c=>c.charCodeAt(0));}
async function registerPush(reg,session,actor,create){
 const key=(await call("/v1/push/key","GET",null,session)).publicKey;
 if(user?.id!==actor||token!==session)throw Error("Акаунт змінено.");
 let sub=await reg.pushManager.getSubscription();
 const bytes=pushKeyBytes(key);
 if(sub?.options?.applicationServerKey){const old=new Uint8Array(sub.options.applicationServerKey);if(old.length!==bytes.length||old.some((x,i)=>x!==bytes[i])){await sub.unsubscribe();sub=null;}}
 if(!sub&&create)sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
 if(!sub)return false;
 if(user?.id!==actor||token!==session){await sub.unsubscribe();throw Error("Акаунт змінено.");}
 await call("/v1/push/subscribe","POST",sub.toJSON(),session);
 return true;
}
async function refreshPush(rebind=false){
 if(!pushButton)return;
 pushButton.hidden=!user;
 if(!user)return;
 if(!pushSupported()){pushButton.disabled=true;pushLine.textContent="Push недоступний у цьому браузері. На iPhone встановіть PWA на головний екран.";return;}
 if(Notification.permission==="denied"){pushButton.disabled=true;pushLine.textContent="Сповіщення вимкнені в налаштуваннях браузера.";return;}
 pushButton.disabled=pushBusy;
 try{
  const reg=await pushRegistration(),sub=await reg.pushManager.getSubscription();
  if(!user)return;
  if(sub&&rebind&&Notification.permission==="granted")await registerPush(reg,token,user.id,false);
  const active=!!(await reg.pushManager.getSubscription());
  pushButton.textContent=active?"Вимкнути push":"Увімкнути push";
  pushLine.textContent=active?"Push увімкнено на цьому пристрої. Сповіщення не містять даних об’єкта.":"Дозволяє отримувати нагадування та повідомлення навіть після закриття додатка.";
 }catch(e){pushLine.textContent=e.message;}
}
async function togglePush(){
 if(pushBusy||!user||!token)return;
 pushBusy=true;pushButton.disabled=true;
 const session=token,actor=user.id;
 try{
  // Permission must be requested directly from the click gesture.
  if(Notification.permission!=="granted"&&await Notification.requestPermission()!=="granted")throw Error("Дозвіл на сповіщення не надано.");
  const reg=await pushRegistration(),sub=await reg.pushManager.getSubscription();
  if(sub){await call("/v1/push/unsubscribe","POST",{endpoint:sub.endpoint},session);await sub.unsubscribe();}
  else await registerPush(reg,session,actor,true);
 }catch(e){pushLine.textContent=e.message;return;}
 finally{pushBusy=false;pushButton.disabled=false;}
 await refreshPush();
}
async function removePush(session){
 if(!pushSupported())return;
 try{const reg=await navigator.serviceWorker.getRegistration();const sub=await reg?.pushManager.getSubscription();if(sub){try{await call("/v1/push/unsubscribe","POST",{endpoint:sub.endpoint},session);}finally{await sub.unsubscribe();}}}catch{}
}

function init(){
 if(initialized)return;account=document.getElementById("roundupAccount");if(!account)return;initialized=true;
 account.append(el("h2","Спільне середовище RoundUp"));actorLine=el("p");account.append(actorLine);
 loginForm=el("form");
 const username=el("input");username.autocomplete="username";username.placeholder="Логін";username.required=true;username.maxLength=80;
 const password=el("input");password.type="password";password.autocomplete="current-password";password.placeholder="Пароль";password.required=true;password.maxLength=128;
 const u=el("label","Логін"),p=el("label","Пароль");u.append(username);p.append(password);
 const sign=el("button","Увійти","btn btn-dark");sign.type="submit";loginForm.append(u,p,sign);account.append(loginForm);
 actions=el("div",undefined,"field-actions");const retry=el("button","Синхронізувати зараз","btn btn-soft");retry.type="button";retry.onclick=()=>void drain(true);
 const logout=el("button","Вийти","btn btn-outline");logout.type="button";logout.onclick=async()=>{
  if(busy||pushBusy){showStatus("Спочатку заверши поточну передачу або дочекайся повідомлення про помилку.");return;}
  const session=token;user=null;token=null;resetMobileInbox();render();pushLine.textContent="";showStatus("Вийшли. Незавершені звіти залишились у черзі свого акаунта.");
  if(session){await removePush(session);try{await call("/v1/logout","POST",null,session);}catch{}}
 };
 pushButton=el("button","Увімкнути push","btn btn-soft");pushButton.type="button";pushButton.onclick=()=>void togglePush();pushButton.hidden=true;
 pushLine=el("p","","field-push-status");actions.append(retry,pushButton,logout);account.append(actions,pushLine);
 statusLine=el("p","ZIP-звіти працюють також без входу.");statusLine.setAttribute("role","status");statusLine.setAttribute("aria-live","polite");account.append(statusLine);
 loginForm.onsubmit=async e=>{
  e.preventDefault();sign.disabled=true;showStatus("Авторизація…");
  try{
   const r=await call("/v1/login","POST",{login:username.value.trim(),password:password.value},null);
   password.value="";token=r.apiToken;user=r.user;render();paintMobileBell();void refreshPush(true);void pollMobileInbox(true);
   const count=await pendingCount();showStatus(count?"Незавершених точок у черзі: "+count:"Увійшли. Готові звіти синхронізуватимуться автоматично.");
   void drain();
  }catch(error){showStatus(error.message,true);}finally{sign.disabled=false;}
 };
 initMobileInbox();render();window.addEventListener("online",()=>void drain(true));setInterval(()=>{if(lastCount>0)void drain();},60000);
}
window.RoundUpFieldSync={init,queueReport};
})();
