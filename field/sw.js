const CACHE='roundup-field-v1.4.0';
const ASSETS=['./','./index.html','./styles.css','./storage.js','./zip.js','./app.js','./manifest.webmanifest','./icons/icon.svg','./icons/icon-192.png','./icons/icon-512.png','./icons/icon-maskable.png','./icons/apple-touch-icon.png','./sync.js'];
self.addEventListener('install',event=>{event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(ASSETS)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET'||new URL(event.request.url).origin!==self.location.origin)return;
  event.respondWith(caches.match(event.request).then(cached=>cached || fetch(event.request).then(response=>{if(response.ok){const copy=response.clone();caches.open(CACHE).then(cache=>cache.put(event.request,copy));}return response;})));
});

self.addEventListener('push',event=>{
 let kind='message';try{kind=event.data?.json()?.kind==='reminder'?'reminder':'message';}catch{}
 const body=kind==='reminder'?'Є заплановані або прострочені виїзди. Відкрийте RoundUp.':'Є нові повідомлення. Відкрийте RoundUp.';
 event.waitUntil(self.registration.showNotification('RoundUp',{body,icon:'./icons/icon-192.png',badge:'./icons/icon-192.png',tag:'roundup-'+kind,data:{kind},renotify:false}));
});
self.addEventListener('notificationclick',event=>{
 event.notification.close();
 event.waitUntil((async()=>{const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
 for(const client of windows){if(client.url.startsWith(self.registration.scope)){await client.focus();return;}}
 await self.clients.openWindow(self.registration.scope);})());
});
