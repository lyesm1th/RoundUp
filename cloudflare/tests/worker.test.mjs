import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.mjs";

const api = "https://roundup.example.test";
const validId = "6f7c8d35-2a43-4af5-9bb7-b12f2256d112";
const managerId = "8e147afa-3bb3-497d-a91a-8faf2a5a32e7";
const secret = "test-only-setup-secret-please-do-not-reuse-in-production";
function makeRequest(path, method = "GET", json, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (json !== undefined) headers["content-type"] = "application/json";
  return new Request(api + path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
}
function mockDb(user = { id: managerId, display_name: "Олег", role: "manager" }, opts = {}) {
  const calls = [];
  const db = {
    calls,
    prepare(sql) {
      const item = {
        sql, args: [],
        bind(...args) { item.args = args; return item; },
        async first() {
          if (sql.includes("FROM api_tokens")) return user;
          if (sql.includes("SELECT * FROM user_credentials")) return opts.credential ?? null;
          if (sql.includes("SELECT id,display_name,role FROM users")) return opts.target ?? null;
          if (sql.includes("SELECT user_id FROM user_credentials WHERE login")) return opts.loginOwner ?? null;
          if (sql.includes("SELECT o.* FROM objects o WHERE o.id=?")) return opts.visibleObject ?? null;
          if (sql.includes("SELECT can_edit FROM object_access")) return opts.canEdit ?? null;
          if (sql.includes("SELECT id,created_by FROM objects")) return opts.existingObject ?? null;
          if (sql.includes("SELECT id FROM objects WHERE id")) return opts.objectExists ?? null;
          if (sql.includes("SELECT id FROM users WHERE id=? AND role=")) return opts.responsibleManager ?? null;
          if (sql.includes("SELECT manager_id FROM visits")) return null;
          if (sql.includes("SELECT sender_id FROM messages")) return null;
          return null;
        },
        async all() {
          if (sql.includes("FROM users WHERE id IN")) return { results: opts.knownUsers ?? [] };
          return { results: [] };
        },
        async run() { return { meta: { changes: opts.updateChanges ?? 1 } }; }
      };
      calls.push(item);
      return item;
    },
    async batch(statements) { calls.push({ batch: statements.length }); return statements.map(() => ({ success: true })); }
  };
  return db;
}
async function jsonResponse(request, db, env = {}) {
  const response = await worker.fetch(request, { DB: db, ...env });
  return { status: response.status, body: await response.json() };
}
const bearer = { authorization: "Bearer ru_" + "a".repeat(64) };

test("public health endpoint does not depend on D1 availability", async () => {
  const { status, body } = await jsonResponse(makeRequest("/v1/health"), undefined);
  assert.equal(status, 200);
  assert.equal(body.status, "ok");
});
test("database must be configured; silently running without D1 is forbidden", async () => {
  const { status } = await jsonResponse(makeRequest("/v1/objects"), undefined);
  assert.equal(status, 503);
});
test("requests without a valid bearer token are rejected", async () => {
  const db = mockDb();
  const a = await jsonResponse(makeRequest("/v1/objects"), db);
  const b = await jsonResponse(makeRequest("/v1/objects", "GET", undefined, { authorization: "Bearer bogus" }), db);
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
});
test("manager cannot grant or revoke access by direct API call", async () => {
  const db = mockDb();
  const result = await jsonResponse(makeRequest("/v1/objects/" + validId + "/assignments", "PUT", { userIds: [managerId] }, bearer), db);
  assert.equal(result.status, 403);
  assert.equal(db.calls.some(c => c.sql?.includes("DELETE FROM object_access")), false);
});
test("unassigned object cannot be fetched by another manager", async () => {
  const db = mockDb();
  const result = await jsonResponse(makeRequest("/v1/objects/" + validId, "GET", undefined, bearer), db);
  assert.equal(result.status, 404);
  assert.ok(db.calls.some(c => c.sql?.includes("object_access") && c.sql?.includes("created_by")));
});
test("manager object list is filtered in SQL, not only UI", async () => {
  const db = mockDb();
  const result = await jsonResponse(makeRequest("/v1/objects", "GET", undefined, bearer), db);
  assert.equal(result.status, 200);
  const query = db.calls.find(c => c.sql?.startsWith("SELECT o.*,COALESCE(c.stage"));
  assert.ok(query);
  assert.match(query.sql, /EXISTS \(SELECT 1 FROM object_access/);
  assert.deepEqual(query.args.slice(2), ["manager", managerId, managerId]);
});
test("read-only assignment cannot edit", async () => {
  const db = mockDb(undefined, { visibleObject: { id: validId, status: "assigned", created_by: "someone-else", title: "Об'єкт", lat: 49.8, lon: 24, revision: 1 }, canEdit: { can_edit: 0 } });
  const result = await jsonResponse(makeRequest("/v1/objects/" + validId, "PATCH", { expectedRevision: 1, title: "Спроба" }, bearer), db);
  assert.equal(result.status, 403);
});
test("outdated object revision is rejected instead of overwriting teammates", async () => {
  const db = mockDb(undefined, { visibleObject: { id: validId, status: "pending", created_by: managerId, title: "Назва", lat: 49.8, lon: 24, revision: 2 }, updateChanges: 0 });
  const result = await jsonResponse(makeRequest("/v1/objects/" + validId, "PATCH", { expectedRevision: 1, title: "Нова назва" }, bearer), db);
  assert.equal(result.status, 409);
});
test("new objects from a manager start pending until director assigns access", async () => {
  const db = mockDb();
  const result = await jsonResponse(makeRequest("/v1/objects", "POST", { id: validId, title: "Склад Львів", lat: 49.84, lon: 24.03 }, bearer), db);
  assert.equal(result.status, 201);
  assert.equal(result.body.status, "pending");
  const insert = db.calls.find(c => c.sql?.startsWith("INSERT INTO objects("));
  assert.ok(insert.sql.includes("'pending'"));
});
test("client-provided object IDs support idempotent offline retries", async () => {
  const db = mockDb(undefined, { existingObject: { id: validId, created_by: managerId } });
  const result = await jsonResponse(makeRequest("/v1/objects", "POST", { id: validId, title: "Склад Львів" }, bearer), db);
  assert.equal(result.status, 200);
  assert.equal(result.body.alreadyExists, true);
});
test("setup cannot run without a strong configured secret", async () => {
  const db = mockDb();
  const result = await jsonResponse(makeRequest("/v1/setup", "POST", { displayName: "Директор" }), db);
  assert.equal(result.status, 503);
});
test("bootstrap accepts correct secret exactly once via database guard", async () => {
  const db = mockDb();
  const denied = await jsonResponse(makeRequest("/v1/setup", "POST", { displayName: "Директор" }, { "x-roundup-setup-secret": "wrong" }), db, { ROUNDUP_SETUP_SECRET: secret });
  assert.equal(denied.status, 403);
  const ok = await jsonResponse(makeRequest("/v1/setup", "POST", { displayName: "Директор" }, { "x-roundup-setup-secret": secret }), db, { ROUNDUP_SETUP_SECRET: secret });
  assert.equal(ok.status, 201);
  assert.match(ok.body.apiToken, /^ru_[a-f0-9]{64}$/);
  assert.ok(db.calls.some(c => c.sql?.includes("setup_guard")));
});
test("API rejects browser origins that were not explicitly allowed", async () => {
  const db = mockDb();
  const result = await jsonResponse(makeRequest("/v1/objects", "GET", undefined, { ...bearer, origin: "https://evil.example" }), db);
  assert.equal(result.status, 403);
});
test("manager cannot open another object's chat", async () => {
  const db = mockDb();
  const result = await jsonResponse(makeRequest("/v1/objects/" + validId + "/messages", "GET", undefined, bearer), db);
  assert.equal(result.status, 404);
});

test("password bootstrap creates credential and expiring session", async () => {
  const db=mockDb();
  const result=await jsonResponse(makeRequest("/v1/setup","POST",{displayName:"Director",login:"director",password:"test-password-123"},{ "x-roundup-setup-secret":secret }),db,{ROUNDUP_SETUP_SECRET:secret});
  assert.equal(result.status,201);
  const c=db.calls.find(x=>x.sql?.startsWith("INSERT INTO user_credentials"));
  assert.ok(c);
  assert.equal(c.args[1],"director");
  assert.notEqual(c.args[3],"test-password-123");
  assert.equal(c.args[3].length,64);
  assert.ok(db.calls.some(x=>x.sql?.startsWith("INSERT INTO password_sessions")));
});
test("manager cannot reset another user's password",async()=>{
  const result=await jsonResponse(makeRequest("/v1/users/"+validId+"/password","POST",{login:"director",password:"test-password-123"},bearer),mockDb());
  assert.equal(result.status,403);
});

test("users can rename their own profile without replacing identity",async()=>{
  const db=mockDb();
  const result=await jsonResponse(makeRequest("/v1/me","PATCH",{displayName:"New Manager"},bearer),db);
  assert.equal(result.status,200);
  assert.equal(result.body.user.id,managerId);
  assert.equal(result.body.user.display_name,"New Manager");
  assert.deepEqual(db.calls.find(x=>x.sql?.startsWith("UPDATE users SET display_name")).args,["New Manager",managerId]);
});
test("director may edit a manager profile",async()=>{
  const db=mockDb({id:validId,display_name:"Director",role:"admin"},{target:{id:managerId,role:"manager"},credential:{login:"oldmanager"}});
  const result=await jsonResponse(makeRequest("/v1/users/"+managerId+"/profile","PATCH",{displayName:"Renamed manager",login:"newmanager"},bearer),db);
  assert.equal(result.status,200);
  assert.equal(result.body.user.login,"newmanager");
  assert.ok(db.calls.some(x=>x.sql?.startsWith("UPDATE user_credentials SET login")));
});
test("manager cannot rename another account",async()=>{
  const db=mockDb();
  const result=await jsonResponse(makeRequest("/v1/users/"+validId+"/profile","PATCH",{displayName:"Changed"},bearer),db);
  assert.equal(result.status,403);
  assert.ok(!db.calls.some(x=>x.sql?.startsWith("UPDATE users")));
});
test("profile name validation rejects blank name",async()=>{
  const result=await jsonResponse(makeRequest("/v1/me","PATCH",{displayName:" "},bearer),mockDb());
  assert.equal(result.status,400);
});

test("manager cannot plan another manager's visit",async()=>{
  const db=mockDb(undefined,{visibleObject:{id:validId,status:"pending",created_by:managerId}});
  const result=await jsonResponse(makeRequest("/v1/objects/"+validId+"/plans","POST",{plannedDate:"2026-12-02",managerId:validId},bearer),db);
  assert.equal(result.status,403);
  assert.ok(!db.calls.some(x=>x.sql?.startsWith("INSERT INTO planned_visits")));
});
test("manager can plan own visible object; planned and actual visits are separate",async()=>{
  const db=mockDb(undefined,{visibleObject:{id:validId,status:"pending",created_by:managerId}});
  const result=await jsonResponse(makeRequest("/v1/objects/"+validId+"/plans","POST",{plannedDate:"2026-12-02",note:"Next visit"},bearer),db);
  assert.equal(result.status,201);
  assert.ok(db.calls.some(x=>x.sql?.startsWith("INSERT INTO planned_visits")));
  assert.ok(!db.calls.some(x=>x.sql?.startsWith("INSERT INTO visits(")));
});
test("CRM stage is not an assignment status and requires edit permission",async()=>{
  const db=mockDb(undefined,{visibleObject:{id:validId,status:"assigned",created_by:"someone"},canEdit:{can_edit:0}});
  const result=await jsonResponse(makeRequest("/v1/objects/"+validId+"/stage","PATCH",{stage:"completed",expectedRevision:0},bearer),db);
  assert.equal(result.status,403);
  assert.ok(!db.calls.some(x=>x.sql?.startsWith("INSERT INTO object_crm")));
});
test("calendar query includes object ACL and only personal plans for managers",async()=>{
  const db=mockDb();
  const result=await jsonResponse(makeRequest("/v1/plans?month=2026-12","GET",undefined,bearer),db);
  assert.equal(result.status,200);
  const q=db.calls.find(x=>x.sql?.includes("FROM planned_visits p JOIN objects"));
  assert.ok(q.sql.includes("object_access"));
  assert.deepEqual(q.args,["2026-12-%","","manager",managerId,"manager",managerId,managerId]);
});

test("manager cannot set the primary responsible manager",async()=>{
  const db=mockDb();
  const result=await jsonResponse(makeRequest("/v1/objects/"+validId+"/responsible","PUT",{userId:managerId},bearer),db);
  assert.equal(result.status,403);
  assert.ok(!db.calls.some(x=>x.sql?.startsWith("INSERT INTO object_responsible")));
});
test("director appoints a responsible manager without deleting other access",async()=>{
  const db=mockDb({id:validId,display_name:"Director",role:"admin"},{objectExists:{id:validId},responsibleManager:{id:managerId}});
  const result=await jsonResponse(makeRequest("/v1/objects/"+validId+"/responsible","PUT",{userId:managerId},bearer),db);
  assert.equal(result.status,200);
  assert.equal(result.body.responsibleId,managerId);
  assert.ok(db.calls.some(x=>x.sql?.startsWith("INSERT INTO object_access")));
  assert.ok(db.calls.some(x=>x.sql?.startsWith("INSERT INTO object_responsible")));
  assert.ok(!db.calls.some(x=>x.sql?.startsWith("DELETE FROM object_access")));
});
test("director cannot appoint a blocked or unknown manager",async()=>{
  const db=mockDb({id:validId,display_name:"Director",role:"admin"},{objectExists:{id:validId}});
  const result=await jsonResponse(makeRequest("/v1/objects/"+validId+"/responsible","PUT",{userId:managerId},bearer),db);
  assert.equal(result.status,400);
  assert.ok(!db.calls.some(x=>x.sql?.startsWith("INSERT INTO object_access")));
});
test("clearing responsibility does not revoke object access",async()=>{
  const db=mockDb({id:validId,display_name:"Director",role:"admin"},{objectExists:{id:validId}});
  const result=await jsonResponse(makeRequest("/v1/objects/"+validId+"/responsible","PUT",{userId:null},bearer),db);
  assert.equal(result.status,200);
  assert.equal(result.body.responsibleId,null);
  assert.ok(!db.calls.some(x=>x.sql?.startsWith("DELETE FROM object_access")));
});

test("automatic import atomically creates a manager-owned object and visit",async()=>{
 const db=mockDb();
 const r=await jsonResponse(makeRequest("/v1/import-visit","POST",{id:managerId,objectId:validId,title:"Test site",lat:49.84,lon:24.03,visitDate:"2026-11-30"},bearer),db);
 assert.equal(r.status,201);assert.equal(r.body.objectId,validId);
 assert.ok(db.calls.some(x=>x.sql?.startsWith("INSERT INTO object_responsible")&&x.args[1]===managerId));
 assert.ok(db.calls.some(x=>x.sql?.startsWith("INSERT INTO import_receipts")));
});
test("automatic import refuses invalid GPS or alias payload",async()=>{
 const db=mockDb();
 const r=await jsonResponse(makeRequest("/v1/import-visit","POST",{id:managerId,objectId:validId,title:"Test site",lat:999,lon:24.03,visitDate:"2026-11-30"},bearer),db);
 assert.equal(r.status,400);
 assert.ok(!db.calls.some(x=>x.sql?.startsWith("INSERT INTO objects")));
});

test("import repeat and manager ownership are durable in real SQLite",async()=>{
 const {DatabaseSync}=await import("node:sqlite");
 const {readFileSync}=await import("node:fs");
 const sql=new DatabaseSync(":memory:");
 sql.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
 sql.exec("PRAGMA foreign_keys=ON");
 const admin="b45d5ff2-d75b-46c2-aad3-253720c16382";
 const other="c45d5ff2-d75b-46c2-aad3-253720c16382";
 const when="2026-11-30T10:00:00.000Z";
 for(const [id,name,role] of [[managerId,"Manager","manager"],[admin,"Admin","admin"],[other,"Other","manager"]])sql.prepare("INSERT INTO users(id,display_name,role,created_at) VALUES(?,?,?,?)").run(id,name,role,when);
 let actor={id:managerId,display_name:"Manager",role:"manager"};
 const db={prepare(query){const item={query,params:[],bind(...params){item.params=params;return item},async first(){if(query.includes("FROM api_tokens"))return actor;return sql.prepare(query).get(...item.params)||null},async all(){return{results:sql.prepare(query).all(...item.params)}},async run(){const result=sql.prepare(query).run(...item.params);return{meta:{changes:result.changes}}}};return item},async batch(items){sql.exec("BEGIN");try{const out=[];for(const item of items)out.push(await item.run());sql.exec("COMMIT");return out}catch(e){sql.exec("ROLLBACK");throw e}}};
 const first={id:"d45d5ff2-d75b-46c2-aad3-253720c16382",objectId:validId,title:"House 12",lat:49.84,lon:24.03,visitDate:"2026-11-29"};
 const send=data=>jsonResponse(makeRequest("/v1/import-visit","POST",data,bearer),db);
 assert.equal((await send(first)).status,201);
 assert.equal((await send(first)).body.alreadyExists,true);
 const second={...first,id:"e45d5ff2-d75b-46c2-aad3-253720c16382",objectId:"f45d5ff2-d75b-46c2-aad3-253720c16382",lat:49.84003,visitDate:"2026-11-30"};
 const r=await send(second);assert.equal(r.status,201);assert.equal(r.body.objectId,validId);
 assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM objects").get().n,1);
 assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM visits").get().n,2);
 assert.equal(sql.prepare("SELECT user_id FROM object_responsible WHERE object_id=?").get(validId).user_id,managerId);
 actor={id:other,role:"manager"};
 assert.equal((await send(first)).status,404);
 actor={id:admin,role:"admin"};
 const list=await jsonResponse(makeRequest("/v1/objects","GET",undefined,bearer),db);
 assert.equal(list.body.objects[0].assigned_ids,managerId);
 sql.close();
});

test("field CORS accepts only the intended field origin and approved routes",async()=>{
 const origin="https://roundup-field-lyesm1th.pages.dev";
 const pre=await worker.fetch(new Request(api+"/v1/import-visit",{method:"OPTIONS",headers:{origin}}),{DB:mockDb()});
 assert.equal(pre.status,204);assert.equal(pre.headers.get("access-control-allow-origin"),origin);
 const denied=await worker.fetch(new Request(api+"/v1/users",{method:"OPTIONS",headers:{origin}}),{DB:mockDb()});
 assert.equal(denied.status,403);
 const external=await worker.fetch(new Request(api+"/v1/me",{headers:{origin:"https://other.example",...bearer}}),{DB:mockDb()});
 assert.equal(external.status,403);assert.equal(external.headers.get("access-control-allow-origin"),null);
});

test("field Workers deployment has the same restricted CORS policy",async()=>{
 const origin="https://roundup-field.moriarty-soa.workers.dev";
 const pre=await worker.fetch(new Request(api+"/v1/import-visit",{method:"OPTIONS",headers:{origin}}),{DB:mockDb()});
 assert.equal(pre.status,204);assert.equal(pre.headers.get("access-control-allow-origin"),origin);
 const denied=await worker.fetch(new Request(api+"/v1/users",{method:"OPTIONS",headers:{origin}}),{DB:mockDb()});
 assert.equal(denied.status,403);
 const forbidden=await worker.fetch(new Request(api+"/v1/setup",{method:"POST",headers:{origin}}),{DB:mockDb()});
 assert.equal(forbidden.status,403);
});

test("R2 budget reserves once, rejects overflow and preserves old photos",async()=>{
 const {DatabaseSync}=await import("node:sqlite");
 const {readFileSync}=await import("node:fs");
 const db=new DatabaseSync(":memory:");
 db.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
 db.prepare("INSERT INTO photo_budget(id,ready,init_token,started_at,used_bytes) VALUES(1,1,'test','2026-11-30',7999999000)").run();
 const reserve=db.prepare("INSERT INTO photo_reservations(storage_key,size_bytes,created_at) VALUES(?,?,'2026-11-30') ON CONFLICT(storage_key) DO NOTHING");
 reserve.run("first",600);reserve.run("first",600);
 assert.equal(db.prepare("SELECT used_bytes FROM photo_budget").get().used_bytes,7999999600);
 assert.throws(()=>reserve.run("second",500),/ROUNDUP_PHOTO_BUDGET/);
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM photo_reservations").get().n,1);
 reserve.run("third",400);
 assert.equal(db.prepare("SELECT used_bytes FROM photo_budget").get().used_bytes,8000000000);
 db.close();
});

test("notification reminders are scoped to the manager and visible objects",async()=>{
  const db=mockDb();
  const r=await jsonResponse(makeRequest("/v1/notifications?reminders=1&day=2026-11-30","GET",undefined,bearer),db);
  assert.equal(r.status,200);
  assert.deepEqual(r.body.reminders,[]);
  const q=db.calls.find(x=>x.sql?.includes("FROM planned_visits p"));
  assert.ok(q.sql.includes("p.manager_id=?"));
  assert.ok(q.sql.includes("object_access"));
  assert.deepEqual(q.args,["2026-12-01","manager",managerId,"manager",managerId,managerId]);
});
test("field notification and object chat CORS remain authenticated",async()=>{
  const origin="https://roundup-field.moriarty-soa.workers.dev";
  for(const path of ["/v1/notifications","/v1/objects/"+validId+"/messages"]){
    const pre=await worker.fetch(new Request(api+path,{method:"OPTIONS",headers:{origin}}),{DB:mockDb()});
    assert.equal(pre.status,204);
    const denied=await worker.fetch(new Request(api+path,{headers:{origin}}),{DB:mockDb()});
    assert.equal(denied.status,401);
  }
});

test("backup is admin-only and cannot export credentials or tokens",async()=>{
 const manager=mockDb();const admin=mockDb({id:managerId,role:"admin",display_name:"Admin"});
 assert.equal((await jsonResponse(makeRequest("/v1/backup?table=objects","GET",undefined,bearer),manager)).status,403);
 for(const table of ["api_tokens","user_credentials","password_sessions","objects;DROP TABLE users"])
  assert.equal((await jsonResponse(makeRequest("/v1/backup?table="+encodeURIComponent(table),"GET",undefined,bearer),admin)).status,400);
 assert.equal((await jsonResponse(makeRequest("/v1/backup?table=users","GET",undefined,bearer),admin)).status,200);
 assert.ok(admin.calls.some(x=>x.sql?.startsWith("SELECT rowid AS backup_cursor,id,display_name,role,active,created_by,created_at FROM users")));
});
test("period report validates dates and scopes visits, plans and overdue to actor",async()=>{
 const db=mockDb();
 assert.equal((await jsonResponse(makeRequest("/v1/report?from=2026-01-01&to=2028-01-01&today=2026-11-30","GET",undefined,bearer),db)).status,400);
 const result=await jsonResponse(makeRequest("/v1/report?from=2026-11-01&to=2026-11-30&today=2026-11-30","GET",undefined,bearer),db);
 assert.equal(result.status,200);
 const statements=db.calls.filter(x=>x.sql?.includes("JOIN objects o"));
 assert.equal(statements.length,3);
 for(const q of statements){assert.ok(q.sql.includes("object_access"));assert.ok(q.args.includes(managerId));}
});


test("push endpoints are authenticated and reject untrusted destinations",async()=>{
 const db=mockDb();
 const result=await jsonResponse(makeRequest("/v1/push/subscribe","POST",{endpoint:"https://127.0.0.1/private"},bearer),db);
 assert.equal(result.status,400);
 assert.equal((await jsonResponse(makeRequest("/v1/push/key"),db)).status,401);
 assert.equal((await jsonResponse(makeRequest("/v1/push/unsubscribe","POST",{endpoint:"https://fcm.googleapis.com/fcm/send/example"},bearer),db)).status,200);
});
test("Web Push encrypts a minimal notification and produces verifiable VAPID",async()=>{
 const {encryptPush,newVapid,vapidAuthorization,decode64,b64url,validEndpoint}=await import("../src/push.mjs");
 assert.equal(validEndpoint("https://fcm.googleapis.com/fcm/send/test"),true);
 assert.equal(validEndpoint("https://fcm.googleapis.com.attacker.invalid/test"),false);
 assert.equal(validEndpoint("https://web.push.apple.com:8443/test"),false);
 const enc=s=>new TextEncoder().encode(s);
 const concat=(...parts)=>new Uint8Array(parts.flatMap(x=>Array.from(x)));
 const hkdf=async(secret,salt,info,len)=>new Uint8Array(await crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",salt,info},await crypto.subtle.importKey("raw",secret,"HKDF",false,["deriveBits"]),len*8));
 const pair=await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},true,["deriveBits"]);
 const pub=new Uint8Array(await crypto.subtle.exportKey("raw",pair.publicKey)),auth=crypto.getRandomValues(new Uint8Array(16));
 const encrypted=await encryptPush({p256dh:b64url(pub),auth_secret:b64url(auth)},"reminder");
 const salt=encrypted.slice(0,16),idlen=encrypted[20],sender=encrypted.slice(21,21+idlen);
 assert.equal(idlen,65);assert.equal(new DataView(encrypted.buffer).getUint32(16),4096);
 const peer=await crypto.subtle.importKey("raw",sender,{name:"ECDH",namedCurve:"P-256"},false,[]);
 const shared=new Uint8Array(await crypto.subtle.deriveBits({name:"ECDH",public:peer},pair.privateKey,256));
 const ikm=await hkdf(shared,auth,concat(enc("WebPush: info\0"),pub,sender),32);
 const key=await crypto.subtle.importKey("raw",await hkdf(ikm,salt,enc("Content-Encoding: aes128gcm\0"),16),{name:"AES-GCM"},false,["decrypt"]);
 const plaintext=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:await hkdf(ikm,salt,enc("Content-Encoding: nonce\0"),12)},key,encrypted.slice(21+idlen)));
 assert.equal(plaintext.at(-1),2);assert.deepEqual(JSON.parse(new TextDecoder().decode(plaintext.slice(0,-1))),{kind:"reminder"});
 const config=await newVapid(),header=await vapidAuthorization(config,"https://fcm.googleapis.com/fcm/send/test",1000000);
 const token=header.split("t=")[1].split(",")[0],parts=token.split(".");
 const claims=JSON.parse(new TextDecoder().decode(decode64(parts[1])));assert.equal(claims.aud,"https://fcm.googleapis.com");assert.equal(claims.exp,1043200);
 const publicKey=await crypto.subtle.importKey("raw",decode64(config.public_key),{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
 assert.equal(await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},publicKey,decode64(parts[2]),enc(parts[0]+"."+parts[1])),true);
});
