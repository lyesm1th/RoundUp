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
  if(busy){showStatus("Спочатку заверши поточну передачу або дочекайся повідомлення про помилку.");return;}
  const session=token;user=null;token=null;render();showStatus("Вийшли. Незавершені звіти залишились у черзі свого акаунта.");
  if(session)try{await call("/v1/logout","POST",null,session);}catch{}
 };
 actions.append(retry,logout);account.append(actions);
 statusLine=el("p","ZIP-звіти працюють також без входу.");statusLine.setAttribute("role","status");statusLine.setAttribute("aria-live","polite");account.append(statusLine);
 loginForm.onsubmit=async e=>{
  e.preventDefault();sign.disabled=true;showStatus("Авторизація…");
  try{
   const r=await call("/v1/login","POST",{login:username.value.trim(),password:password.value},null);
   password.value="";token=r.apiToken;user=r.user;render();
   const count=await pendingCount();showStatus(count?"Незавершених точок у черзі: "+count:"Увійшли. Готові звіти синхронізуватимуться автоматично.");
   void drain();
  }catch(error){showStatus(error.message,true);}finally{sign.disabled=false;}
 };
 render();window.addEventListener("online",()=>void drain(true));setInterval(()=>{if(lastCount>0)void drain();},60000);
}
window.RoundUpFieldSync={init,queueReport};
})();
