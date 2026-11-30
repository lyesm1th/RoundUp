// RFC 8291 aes128gcm Web Push and RFC 8292 VAPID, using Worker WebCrypto only.
const utf8=s=>new TextEncoder().encode(s);
const join=(...arrays)=>{const bytes=new Uint8Array(arrays.reduce((n,a)=>n+a.length,0));let i=0;for(const a of arrays){bytes.set(a,i);i+=a.length;}return bytes;};
export function b64url(bytes){return btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");}
export function decode64(value){if(typeof value!=="string"||!/^[A-Za-z0-9_-]+$/.test(value))throw Error("Invalid base64url");return Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/").padEnd(Math.ceil(value.length/4)*4,"=")),x=>x.charCodeAt(0));}
export function validEndpoint(value){
 if(typeof value!=="string"||value.length>2048)return false;
 try{const u=new URL(value),h=u.hostname;return u.protocol==="https:"&&!u.username&&!u.password&&!u.port&&!u.hash&&u.pathname.length>1&&
 (h==="fcm.googleapis.com"||h==="updates.push.services.mozilla.com"||h==="web.push.apple.com"||h.endsWith(".push.apple.com")||h.endsWith(".notify.windows.com"));}
 catch{return false;}
}
export async function newVapid(){
 const pair=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
 return {private_jwk:JSON.stringify(await crypto.subtle.exportKey("jwk",pair.privateKey)),public_key:b64url(new Uint8Array(await crypto.subtle.exportKey("raw",pair.publicKey)))};
}
export async function loadVapid(db,create=false){
 let key=await db.prepare("SELECT private_jwk,public_key FROM push_config WHERE id=1").first();
 if(!key&&create){const next=await newVapid();await db.prepare("INSERT OR IGNORE INTO push_config(id,private_jwk,public_key) VALUES(1,?,?)").bind(next.private_jwk,next.public_key).run();key=await db.prepare("SELECT private_jwk,public_key FROM push_config WHERE id=1").first();}
 return key;
}
async function hkdf(secret,salt,info,length){
 const key=await crypto.subtle.importKey("raw",secret,"HKDF",false,["deriveBits"]);
 return new Uint8Array(await crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",salt,info},key,length*8));
}
export async function encryptPush(subscription,kind){
 const receiver=decode64(subscription.p256dh),auth=decode64(subscription.auth_secret);
 if(receiver.length!==65||receiver[0]!==4||auth.length!==16)throw Error("Invalid push keys");
 const peer=await crypto.subtle.importKey("raw",receiver,{name:"ECDH",namedCurve:"P-256"},false,[]);
 const pair=await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},true,["deriveBits"]);
 const sender=new Uint8Array(await crypto.subtle.exportKey("raw",pair.publicKey));
 const secret=new Uint8Array(await crypto.subtle.deriveBits({name:"ECDH",public:peer},pair.privateKey,256));
 const ikm=await hkdf(secret,auth,join(utf8("WebPush: info\0"),receiver,sender),32);
 const salt=crypto.getRandomValues(new Uint8Array(16));
 const cek=await hkdf(ikm,salt,utf8("Content-Encoding: aes128gcm\0"),16);
 const nonce=await hkdf(ikm,salt,utf8("Content-Encoding: nonce\0"),12);
 const key=await crypto.subtle.importKey("raw",cek,{name:"AES-GCM"},false,["encrypt"]);
 const plaintext=join(utf8(JSON.stringify({kind:kind==="reminder"?"reminder":"message"})),new Uint8Array([2]));
 const encrypted=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce},key,plaintext));
 const header=new Uint8Array(5);new DataView(header.buffer).setUint32(0,4096);header[4]=sender.length;
 return join(salt,header,sender,encrypted);
}
export async function vapidAuthorization(config,endpoint,epoch=Math.floor(Date.now()/1000)){
 const key=await crypto.subtle.importKey("jwk",JSON.parse(config.private_jwk),{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
 const signed=b64url(utf8(JSON.stringify({typ:"JWT",alg:"ES256"})))+"."+b64url(utf8(JSON.stringify({aud:new URL(endpoint).origin,exp:epoch+43200,sub:"https://roundup-field.moriarty-soa.workers.dev/"})));
 const signature=new Uint8Array(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key,utf8(signed)));
 return "vapid t="+signed+"."+b64url(signature)+", k="+config.public_key;
}
async function deliver(db,config,subscription,kind){
 if(!validEndpoint(subscription.endpoint))return false;
 try{
   const body=await encryptPush(subscription,kind);
   const res=await fetch(subscription.endpoint,{method:"POST",redirect:"error",signal:AbortSignal.timeout(12000),headers:{Authorization:await vapidAuthorization(config,subscription.endpoint),TTL:"3600",Urgency:"normal","Content-Encoding":"aes128gcm","Content-Type":"application/octet-stream"},body});
   if(res.status===404||res.status===410)await db.prepare("DELETE FROM push_subscriptions WHERE endpoint_hash=? AND updated_at=?").bind(subscription.endpoint_hash,subscription.updated_at).run();
   return res.ok;
 }catch{return false;}
}
const active="u.active=1 AND t.user_id=u.id AND t.revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM password_sessions ps WHERE ps.token_id=t.id AND ps.expires_at<=?)";
const visible="(u.role='admin' OR (o.status='pending' AND o.created_by=u.id) OR EXISTS(SELECT 1 FROM object_access a WHERE a.object_id=o.id AND a.user_id=u.id))";
export async function messagePush(db,objectId,senderId){
 const config=await loadVapid(db);if(!config)return;
 const {results=[]}=await db.prepare("SELECT s.* FROM push_subscriptions s JOIN users u ON u.id=s.user_id JOIN api_tokens t ON t.id=s.token_id JOIN objects o ON o.id=? WHERE u.id<>? AND "+active+" AND "+visible+" LIMIT 25").bind(objectId,senderId,new Date().toISOString()).all();
 for(let i=0;i<results.length;i+=5)await Promise.allSettled(results.slice(i,i+5).map(s=>deliver(db,config,s,"message")));
}
export async function reminderPush(db,scheduledTime){
 const config=await loadVapid(db);if(!config)return;
 const parts=Object.fromEntries(new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Kyiv",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(scheduledTime)).map(p=>[p.type,p.value]));
 const day=parts.year+"-"+parts.month+"-"+parts.day,tomorrow=new Date(Date.parse(day+"T00:00:00Z")+86400000).toISOString().slice(0,10);
 const {results=[]}=await db.prepare("SELECT s.* FROM push_subscriptions s JOIN users u ON u.id=s.user_id JOIN api_tokens t ON t.id=s.token_id WHERE "+active+" AND COALESCE(s.last_reminder_day,'')<>? AND EXISTS(SELECT 1 FROM planned_visits p JOIN objects o ON o.id=p.object_id WHERE p.status='planned' AND p.planned_date<=? AND (u.role='admin' OR p.manager_id=u.id) AND "+visible+") ORDER BY s.endpoint_hash LIMIT 25").bind(new Date().toISOString(),day,tomorrow).all();
 for(let i=0;i<results.length;i+=5)await Promise.allSettled(results.slice(i,i+5).map(async s=>{if(await deliver(db,config,s,"reminder"))await db.prepare("UPDATE push_subscriptions SET last_reminder_day=? WHERE endpoint_hash=? AND updated_at=?").bind(day,s.endpoint_hash,s.updated_at).run();}));
}
