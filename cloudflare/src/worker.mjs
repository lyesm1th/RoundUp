import {loadVapid,validEndpoint,decode64,messagePush,reminderPush} from "./push.mjs";
// RoundUp shared workspace API. Independent of the original GeoZamir process.
const MAX_BODY = 64 * 1024;
const DAY_MS = 86400000;
const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (status, message) => { throw new ApiError(status, message); };
const now = () => new Date().toISOString();
const respond = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }
});
const fail = error => respond({ error: error instanceof ApiError ? error.message : "Внутрішня помилка сервера" }, error instanceof ApiError ? error.status : 500);
const isId = value => typeof value === "string" && RE_UUID.test(value);
const requiredId = value => isId(value) ? value : bad(400, "Некоректний ідентифікатор");
const str = (value, max = 200) => typeof value === "string" ? value.trim().slice(0, max) : "";
const randomId = () => crypto.randomUUID();
function hex(array) { return [...array].map(x => x.toString(16).padStart(2, "0")).join(""); }
function randomToken() { const bytes = crypto.getRandomValues(new Uint8Array(32)); return "ru_" + hex(bytes); }
async function tokenHash(token) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}
function constantTimeEqual(a, b) {
  const x = new TextEncoder().encode(String(a || ""));
  const y = new TextEncoder().encode(String(b || ""));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}
async function inputJSON(request) {
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY) bad(413, "Завеликий запит");
  const body = await request.text();
  if (new TextEncoder().encode(body).length > MAX_BODY) bad(413, "Завеликий запит");
  try {
    const parsed = JSON.parse(body);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") bad(400, "Очікується JSON-об'єкт");
    return parsed;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    bad(400, "Некоректний JSON");
  }
}
function coordinates(data) {
  const lat = data.lat == null ? null : Number(data.lat);
  const lon = data.lon == null ? null : Number(data.lon);
  if ((lat == null) !== (lon == null)) bad(400, "Координати мають містити широту й довготу");
  if (lat != null && (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)) {
    bad(400, "Некоректні координати");
  }
  return { lat, lon };
}
async function auth(request, db) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer (ru_[a-f0-9]{64})$/.exec(header);
  if (!match) bad(401, "Потрібна авторизація");
  const digest = await tokenHash(match[1]);
  const user = await db.prepare("SELECT u.id,u.display_name,u.role,(SELECT login FROM user_credentials WHERE user_id=u.id) AS login FROM api_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.revoked_at IS NULL AND u.active=1 AND NOT EXISTS (SELECT 1 FROM password_sessions p WHERE p.token_id=t.id AND p.expires_at<=?)").bind(digest,now()).first();
  if (!user) bad(401, "Недійсний або відкликаний ключ доступу");
  return user;
}
function adminOnly(user) { if (user.role !== "admin") bad(403, "Потрібні права керівника"); }
function objectVisibilitySql() {
  return "(? = 'admin' OR (o.status='pending' AND o.created_by=?) OR EXISTS (SELECT 1 FROM object_access a WHERE a.object_id=o.id AND a.user_id=?))";
}
async function visibleObject(db, user, id) {
  const query = "SELECT o.* FROM objects o WHERE o.id=? AND " + objectVisibilitySql();
  const item = await db.prepare(query).bind(id, user.role, user.id, user.id).first();
  if (!item) bad(404, "Об'єкт не знайдено або доступ заборонено");
  return item;
}
async function editingObject(db, user, id) {
  const item = await visibleObject(db, user, id);
  if (user.role !== "admin" && !(item.status === "pending" && item.created_by === user.id)) {
    const access = await db.prepare("SELECT can_edit FROM object_access WHERE object_id=? AND user_id=?").bind(id, user.id).first();
    if (!access?.can_edit) bad(403, "Немає прав на редагування об'єкта");
  }
  return item;
}
async function audit(db, objectId, actorId, kind) {
  await db.prepare("INSERT INTO activity(id,object_id,actor_id,kind,created_at) VALUES(?,?,?,?,?)").bind(randomId(), objectId, actorId, kind, now()).run();
}

const PASSWORD_ITERATIONS = 100000;
const SESSION_MS = 30 * DAY_MS;
function loginName(value) {
  const name = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!/^[a-z0-9][a-z0-9._@-]{2,79}$/.test(name)) bad(400, "Логін: 3–80 латинських літер, цифр або . _ @ -");
  return name;
}
function newPassword(value) {
  if (typeof value !== "string" || value.length < 12 || value.length > 128)
    bad(400, "Пароль має містити від 12 до 128 символів");
  return value;
}
async function derivePassword(password, salt, iterations = PASSWORD_ITERATIONS) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bytes = Uint8Array.from(salt.match(/../g), x => parseInt(x, 16));
  const result = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: bytes, iterations }, key, 256);
  return hex(new Uint8Array(result));
}
async function makeCredential(data) {
  const login = loginName(data.login), password = newPassword(data.password);
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { login, salt, hash: await derivePassword(password, salt) };
}
function credentialInsert(db, userId, c, date) {
  return db.prepare("INSERT INTO user_credentials(user_id,login,salt,password_hash,iterations,updated_at) VALUES(?,?,?,?,?,?)")
    .bind(userId,c.login,c.salt,c.hash,PASSWORD_ITERATIONS,date);
}
async function limitLogin(db, key, max) {
  const bucket = Math.floor(Date.now() / 900000);
  const row = await db.prepare("INSERT INTO login_limits(key,bucket,attempts) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN bucket=excluded.bucket THEN attempts+1 ELSE 1 END,bucket=excluded.bucket RETURNING attempts")
    .bind(key,bucket).first();
  if (!row || row.attempts > max) bad(429, "Забагато спроб входу. Повторіть пізніше.");
}
async function passwordLogin(request, db) {
  const data = await inputJSON(request);
  const login = loginName(data.login);
  if (typeof data.password !== "string" || data.password.length > 128 || !data.password) bad(401, "Невірний логін або пароль");
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  await limitLogin(db, "ip:" + await tokenHash(ip), 100);
  await limitLogin(db, "login:" + await tokenHash(login), 10);
  const row = await db.prepare("SELECT c.*,u.display_name,u.role,u.active FROM user_credentials c JOIN users u ON u.id=c.user_id WHERE c.login=?").bind(login).first();
  const digest = await derivePassword(data.password, row?.salt || "00000000000000000000000000000000", row?.iterations || PASSWORD_ITERATIONS);
  if (!row || !constantTimeEqual(digest,row.password_hash) || !row.active) bad(401, "Невірний логін або пароль");
  const token = randomToken(), id = randomId(), date = now();
  await db.batch([
    db.prepare("INSERT INTO api_tokens(id,user_id,token_hash,created_at) VALUES(?,?,?,?)").bind(id,row.user_id,await tokenHash(token),date),
    db.prepare("INSERT INTO password_sessions(token_id,expires_at) VALUES(?,?)").bind(id,new Date(Date.now()+SESSION_MS).toISOString())
  ]);
  return respond({ apiToken: token, user: {id:row.user_id,display_name:row.display_name,role:row.role,login:row.login} });
}
async function changeCredential(db, request, actor, targetId) {
  const data = await inputJSON(request);
  const self = actor.id === targetId;
  if (!self) adminOnly(actor);
  const target = await db.prepare("SELECT id,role,active FROM users WHERE id=?").bind(targetId).first();
  if (!target || (!self && target.role !== "manager")) bad(404, "Користувача не знайдено");
  const old = await db.prepare("SELECT * FROM user_credentials WHERE user_id=?").bind(targetId).first();
  if (self && old) {
    await limitLogin(db, "change:" + actor.id, 10);
    if (typeof data.currentPassword !== "string" || data.currentPassword.length > 128 ||
      !constantTimeEqual(await derivePassword(data.currentPassword,old.salt,old.iterations),old.password_hash))
      bad(403, "Невірний поточний пароль");
  }
  const c = await makeCredential({login: old?.login || data.login, password:data.password});
  const other = await db.prepare("SELECT user_id FROM user_credentials WHERE login=?").bind(c.login).first();
  if (other && other.user_id !== targetId) bad(409, "Логін уже зайнято");
  const date = now();
  const statements = [
    db.prepare("INSERT INTO user_credentials(user_id,login,salt,password_hash,iterations,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET salt=excluded.salt,password_hash=excluded.password_hash,iterations=excluded.iterations,updated_at=excluded.updated_at")
      .bind(targetId,c.login,c.salt,c.hash,PASSWORD_ITERATIONS,date),
    db.prepare("UPDATE api_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").bind(date,targetId)
  ];
  // Re-authentication required after a password change. Old keys are revoked.
  await db.batch(statements);
  return respond({ok:true,login:c.login});
}

async function bootstrap(request, env) {
  if (!env.ROUNDUP_SETUP_SECRET || env.ROUNDUP_SETUP_SECRET.length < 32) bad(503, "Налаштуйте ROUNDUP_SETUP_SECRET (мінімум 32 символи)");
  if (!constantTimeEqual(request.headers.get("x-roundup-setup-secret"), env.ROUNDUP_SETUP_SECRET)) bad(403, "Недійсний секрет ініціалізації");
  const data = await inputJSON(request);
  const credential = data.login !== undefined || data.password !== undefined ? await makeCredential(data) : null;
  const userId = randomId(), secret = randomToken(), date = now(), tokenId = randomId();
  // setup_guard has one row at most; D1 batch rolls back everything if already bootstrapped.
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO setup_guard (id) VALUES (1)"),
      env.DB.prepare("INSERT INTO users(id,display_name,role,created_at) VALUES(?,?,'admin',?)").bind(userId, str(data.displayName, 100) || "Керівник", date),
      env.DB.prepare("INSERT INTO api_tokens(id,user_id,token_hash,created_at) VALUES(?,?,?,?)").bind(tokenId, userId, await tokenHash(secret), date),
      ...(credential ? [credentialInsert(env.DB,userId,credential,date),env.DB.prepare("INSERT INTO password_sessions(token_id,expires_at) VALUES(?,?)").bind(tokenId,new Date(Date.now()+SESSION_MS).toISOString())] : [])
    ]);
  } catch (_) { bad(409, "Систему вже ініціалізовано"); }
  return respond({ userId, apiToken: secret, warning: "Збережіть ключ зараз: сервер більше його не покаже" }, 201);
}
async function listUsers(db) {
  const { results } = await db.prepare("SELECT u.id,u.display_name,u.role,u.active,u.created_at,c.login FROM users u LEFT JOIN user_credentials c ON c.user_id=u.id ORDER BY u.created_at").all();
  return respond({ users: results || [] });
}
async function createUser(db, request, actor) {
  const data = await inputJSON(request);
  const name = str(data.displayName, 100);
  if (name.length < 2) bad(400, "Вкажіть ім'я менеджера");
  if (data.role && data.role !== "manager") bad(400, "Керівник створює лише профілі менеджерів");
  const credential = data.login !== undefined || data.password !== undefined ? await makeCredential(data) : null;
  if (credential && await db.prepare("SELECT user_id FROM user_credentials WHERE login=?").bind(credential.login).first()) bad(409, "Логін уже зайнято");
  const id = randomId(), secret = randomToken(), date = now();
  await db.batch([
    db.prepare("INSERT INTO users(id,display_name,role,created_by,created_at) VALUES(?,?,'manager',?,?)").bind(id, name, actor.id, date),
    ...(credential ? [credentialInsert(db,id,credential,date)] : [db.prepare("INSERT INTO api_tokens(id,user_id,token_hash,created_at) VALUES(?,?,?,?)").bind(randomId(), id, await tokenHash(secret), date)])
  ]);
  if (credential) return respond({user:{id,displayName:name,role:"manager",login:credential.login}},201);
  return respond({ user: { id, displayName: name, role: "manager" }, apiToken: secret, warning: "Ключ показується лише один раз" }, 201);
}
async function editProfile(db, request, actor, targetId) {
  const self = actor.id === targetId;
  if (!self) adminOnly(actor);
  const data = await inputJSON(request);
  const target = self ? actor : await db.prepare("SELECT id,display_name,role FROM users WHERE id=? AND role='manager'").bind(targetId).first();
  if (!target) bad(404, "Менеджера не знайдено");
  const name = typeof data.displayName === "string" ? data.displayName.trim() : "";
  if (name.length < 2 || name.length > 100) bad(400, "Ім'я має містити від 2 до 100 символів");
  const statements = [db.prepare("UPDATE users SET display_name=? WHERE id=?").bind(name,targetId)];
  const old = await db.prepare("SELECT * FROM user_credentials WHERE user_id=?").bind(targetId).first();
  let login = old?.login || null;
  if (data.login !== undefined && data.login !== null && data.login !== "") {
    const next = loginName(data.login);
    if (!old) bad(400, "Спочатку налаштуйте пароль для цього профілю");
    if (next !== login) {
      if (self) {
        await limitLogin(db, "profile:"+actor.id, 10);
        if (typeof data.currentPassword !== "string" || !data.currentPassword || data.currentPassword.length > 128 ||
          !constantTimeEqual(await derivePassword(data.currentPassword,old.salt,old.iterations),old.password_hash))
          bad(403, "Для зміни логіна введіть поточний пароль");
      }
      const other = await db.prepare("SELECT user_id FROM user_credentials WHERE login=?").bind(next).first();
      if (other && other.user_id !== targetId) bad(409, "Логін уже зайнято");
      statements.push(db.prepare("UPDATE user_credentials SET login=?,updated_at=? WHERE user_id=?").bind(next,now(),targetId));
      login = next;
    }
  }
  try { await db.batch(statements); }
  catch (error) {
    if (/UNIQUE constraint failed: user_credentials.login/i.test(String(error))) bad(409, "Логін уже зайнято");
    throw error;
  }
  return respond({user:{id:targetId,display_name:name,role:target.role,login}});
}
async function setUserActive(db, request, id) {
  const data = await inputJSON(request);
  if (typeof data.active !== "boolean") bad(400, "Вкажіть active: true або false");
  const result = await db.prepare("UPDATE users SET active=? WHERE id=? AND role='manager'").bind(data.active ? 1 : 0, id).run();
  if (!result.meta.changes) bad(404, "Менеджера не знайдено");
  return respond({ ok: true });
}
async function rotateUserToken(db, id) {
  const target = await db.prepare("SELECT role FROM users WHERE id=? AND active=1").bind(id).first();
  if (!target || target.role !== "manager") bad(404, "Активного менеджера не знайдено");
  if (await db.prepare("SELECT user_id FROM user_credentials WHERE user_id=?").bind(id).first()) bad(400, "Для цього користувача змініть пароль замість ключа");
  const token = randomToken(), date = now();
  await db.batch([
    db.prepare("UPDATE api_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").bind(date, id),
    db.prepare("INSERT INTO api_tokens(id,user_id,token_hash,created_at) VALUES(?,?,?,?)").bind(randomId(), id, await tokenHash(token), date)
  ]);
  return respond({ apiToken: token, warning: "Старі ключі відкликані; новий показується один раз" });
}
async function listObjects(db, user, url) {
  const after = url.searchParams.get("after") || "";
  if (after && !isId(after)) bad(400, "Некоректний курсор сторінки");
  const sql = "SELECT o.*,COALESCE(c.stage,'new') AS crm_stage,COALESCE(c.revision,0) AS crm_revision,(SELECT COUNT(*) FROM visits v WHERE v.object_id=o.id) AS visit_count,(SELECT MAX(v.visit_date) FROM visits v WHERE v.object_id=o.id) AS last_visit,r.user_id AS responsible_id,ru.display_name AS responsible_name,ru.active AS responsible_active,CASE WHEN ?='admin' THEN (SELECT group_concat(a.user_id) FROM object_access a WHERE a.object_id=o.id) ELSE NULL END AS assigned_ids FROM objects o LEFT JOIN object_crm c ON c.object_id=o.id LEFT JOIN object_responsible r ON r.object_id=o.id LEFT JOIN users ru ON ru.id=r.user_id WHERE o.id>? AND " + objectVisibilitySql() + " ORDER BY o.id LIMIT 201";
  const { results = [] } = await db.prepare(sql).bind(user.role,after, user.role, user.id, user.id).all();
  const items = results.slice(0, 200);
  return respond({ objects: items, nextAfter: results.length > 200 ? items[items.length - 1].id : null });
}
async function createObject(db, request, user) {
  const data = await inputJSON(request);
  const id = data.id ? requiredId(data.id) : randomId();
  const title = str(data.title, 160);
  if (title.length < 2) bad(400, "Вкажіть назву об'єкта");
  const projectId = str(data.projectId || "default", 100);
  if (!/^[\w.:/-]{1,100}$/.test(projectId)) bad(400, "Некоректний ідентифікатор проєкту");
  const { lat, lon } = coordinates(data);
  const existing = await db.prepare("SELECT id,created_by FROM objects WHERE id=?").bind(id).first();
  if (existing) {
    if (existing.created_by === user.id) return respond({ objectId: id, alreadyExists: true }, 200);
    bad(409, "Ідентифікатор об'єкта вже існує");
  }
  const date = now();
  await db.batch([
    db.prepare("INSERT INTO objects(id,project_id,title,lat,lon,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,'pending',?,?,?)").bind(id, projectId, title, lat, lon, user.id, date, date),
    db.prepare("INSERT INTO activity(id,object_id,actor_id,kind,created_at) VALUES(?,?,?,'created',?)").bind(randomId(), id, user.id, date)
  ]);
  return respond({ objectId: id, status: "pending", revision: 1 }, 201);
}
async function patchObject(db, request, user, id) {
  const item = await editingObject(db, user, id);
  const data = await inputJSON(request);
  if (!Number.isInteger(data.expectedRevision) || data.expectedRevision < 1) bad(400, "Потрібна expectedRevision");
  const title = data.title === undefined ? item.title : str(data.title, 160);
  if (title.length < 2) bad(400, "Некоректна назва");
  const coords = data.lat === undefined && data.lon === undefined
    ? { lat: item.lat, lon: item.lon } : coordinates(data);
  const date = now();
  const result = await db.prepare("UPDATE objects SET title=?,lat=?,lon=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?").bind(
    title, coords.lat, coords.lon, date, id, data.expectedRevision).run();
  if (!result.meta.changes) bad(409, "Об'єкт змінено на іншому пристрої. Оновіть дані перед повторним редагуванням.");
  await audit(db, id, user.id, "updated");
  return respond({ objectId: id, revision: data.expectedRevision + 1 });
}
async function setAssignments(db, request, actor, id) {
  const obj = await db.prepare("SELECT id FROM objects WHERE id=?").bind(id).first();
  if (!obj) bad(404, "Об'єкт не знайдено");
  const data = await inputJSON(request);
  if (!Array.isArray(data.userIds) || data.userIds.length > 50 ||
      data.userIds.some(x => !isId(x)) || new Set(data.userIds).size !== data.userIds.length) bad(400, "Некоректний список менеджерів");
  if (data.userIds.length) {
    const placeholders = data.userIds.map(() => "?").join(",");
    const { results = [] } = await db.prepare("SELECT id FROM users WHERE id IN (" + placeholders + ") AND role='manager' AND active=1").bind(...data.userIds).all();
    if (results.length !== data.userIds.length) bad(400, "Деякі менеджери не існують або заблоковані");
  }
  const date = now();
  const statements = [
    db.prepare("DELETE FROM object_access WHERE object_id=?").bind(id),
    db.prepare("UPDATE objects SET status='assigned',revision=revision+1,updated_at=? WHERE id=?").bind(date, id)
  ];
  for (const uid of data.userIds) statements.push(db.prepare("INSERT INTO object_access(object_id,user_id,can_edit,assigned_by,assigned_at) VALUES(?,?,1,?,?)").bind(id, uid, actor.id, date));
  statements.push(db.prepare("UPDATE object_responsible SET user_id=NULL,assigned_by=?,updated_at=? WHERE object_id=? AND user_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM object_access a WHERE a.object_id=object_responsible.object_id AND a.user_id=object_responsible.user_id)").bind(actor.id,date,id));
  statements.push(db.prepare("INSERT INTO activity(id,object_id,actor_id,kind,created_at) VALUES(?,?,?,'assignments_changed',?)").bind(randomId(), id, actor.id, date));
  await db.batch(statements);
  return respond({ objectId: id, userIds: data.userIds });
}
async function setResponsible(db, request, actor, id) {
  const obj=await db.prepare("SELECT id FROM objects WHERE id=?").bind(id).first();
  if(!obj) bad(404,"Об'єкт не знайдено");
  const data=await inputJSON(request);
  if(data.userId!==null && !isId(data.userId)) bad(400,"Оберіть менеджера або зніміть відповідальність");
  const userId=data.userId;
  if(userId!==null) {
    const manager=await db.prepare("SELECT id FROM users WHERE id=? AND role='manager' AND active=1").bind(userId).first();
    if(!manager) bad(400,"Менеджера не знайдено або заблоковано");
  }
  const date=now(),statements=[];
  if(userId!==null) {
    statements.push(db.prepare("INSERT INTO object_access(object_id,user_id,can_edit,assigned_by,assigned_at) VALUES(?,?,1,?,?) ON CONFLICT(object_id,user_id) DO UPDATE SET can_edit=1").bind(id,userId,actor.id,date));
    statements.push(db.prepare("UPDATE objects SET status='assigned',revision=revision+1,updated_at=? WHERE id=?").bind(date,id));
  } else {
    statements.push(db.prepare("UPDATE objects SET revision=revision+1,updated_at=? WHERE id=?").bind(date,id));
  }
  statements.push(db.prepare("INSERT INTO object_responsible(object_id,user_id,assigned_by,updated_at) VALUES(?,?,?,?) ON CONFLICT(object_id) DO UPDATE SET user_id=excluded.user_id,assigned_by=excluded.assigned_by,updated_at=excluded.updated_at").bind(id,userId,actor.id,date));
  statements.push(db.prepare("INSERT INTO activity(id,object_id,actor_id,kind,created_at) VALUES(?,?,?,'responsible_changed',?)").bind(randomId(),id,actor.id,date));
  await db.batch(statements);
  return respond({objectId:id,responsibleId:userId});
}
async function getAssignments(db, id) {
  const { results = [] } = await db.prepare("SELECT u.id,u.display_name,u.active,a.can_edit,a.assigned_at FROM object_access a JOIN users u ON a.user_id=u.id WHERE a.object_id=? ORDER BY u.display_name").bind(id).all();
  const responsible=await db.prepare("SELECT user_id FROM object_responsible WHERE object_id=?").bind(id).first();
  return respond({ assignments: results,responsibleId:responsible?.user_id??null });
}
async function listVisits(db, id) {
  const { results = [] } = await db.prepare("SELECT v.*,u.display_name AS manager_name FROM visits v JOIN users u ON u.id=v.manager_id WHERE v.object_id=? ORDER BY v.visit_date DESC, v.created_at DESC LIMIT 200").bind(id).all();
  return respond({ visits: results });
}
async function addVisit(db, request, user, id) {
  const data = await inputJSON(request);
  const day = String(data.visitDate || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day + "T00:00:00Z")) || new Date(day + "T00:00:00Z").toISOString().slice(0, 10) !== day) bad(400, "Некоректна дата виїзду");
  const idempotentId = data.id ? requiredId(data.id) : randomId();
  const note = str(data.note, 4000);
  const present = await db.prepare("SELECT manager_id FROM visits WHERE id=?").bind(idempotentId).first();
  if (present) {
    if (present.manager_id === user.id) return respond({ visitId: idempotentId, alreadyExists: true });
    bad(409, "Ідентифікатор виїзду вже використовується");
  }
  const date = now();
  await db.batch([
    db.prepare("INSERT INTO visits(id,object_id,manager_id,visit_date,note,created_at) VALUES(?,?,?,?,?,?)").bind(idempotentId, id, user.id, day, note, date),
    db.prepare("INSERT INTO activity(id,object_id,actor_id,kind,created_at) VALUES(?,?,?,'visit_added',?)").bind(randomId(), id, user.id, date)
  ]);
  return respond({ visitId: idempotentId }, 201);
}
async function listMessages(db, id) {
  const { results = [] } = await db.prepare("SELECT m.id,m.body,m.created_at,m.sender_id,u.display_name AS sender_name FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.object_id=? ORDER BY m.created_at DESC,m.id DESC LIMIT 100").bind(id).all();
  return respond({ messages: results.reverse() });
}
async function addMessage(db, request, user, id) {
  const data = await inputJSON(request), body = str(data.body, 2500);
  if (!body) bad(400, "Порожнє повідомлення");
  const messageId = data.id ? requiredId(data.id) : randomId();
  const seen = await db.prepare("SELECT sender_id FROM messages WHERE id=?").bind(messageId).first();
  if (seen) {
    if (seen.sender_id === user.id) return respond({ messageId, alreadyExists: true });
    bad(409, "Ідентифікатор повідомлення вже існує");
  }
  const date = now();
  await db.batch([
    db.prepare("INSERT INTO messages(id,object_id,sender_id,body,created_at) VALUES(?,?,?,?,?)").bind(messageId, id, user.id, body, date),
    db.prepare("INSERT INTO activity(id,object_id,actor_id,kind,created_at) VALUES(?,?,?,'message_sent',?)").bind(randomId(), id, user.id, date)
  ]);
  return respond({ messageId }, 201);
}
async function listNotifications(db, user, url) {
  const after = url.searchParams.get("after") || new Date(Date.now() - 7 * DAY_MS).toISOString();
  if (Number.isNaN(Date.parse(after))) bad(400, "Некоректна дата");
  const afterId = url.searchParams.get("afterId") || "";
  if (afterId && !isId(afterId)) bad(400, "Некоректний курсор сповіщень");
  const sql = "SELECT m.id,m.object_id,m.sender_id,m.body,m.created_at,o.title,u.display_name AS sender_name FROM messages m JOIN objects o ON o.id=m.object_id JOIN users u ON u.id=m.sender_id WHERE (m.created_at>? OR (m.created_at=? AND m.id>?)) AND m.sender_id<>? AND " + objectVisibilitySql() + " ORDER BY m.created_at,m.id LIMIT 100";
  const { results = [] } = await db.prepare(sql).bind(after, after, afterId, user.id, user.role, user.id, user.id).all();
  let reminders;
  if(url.searchParams.get("reminders")==="1"){
    const day=url.searchParams.get("day")||new Date().toISOString().slice(0,10);
    if(!validDay(day))bad(400,"Некоректна дата нагадувань");
    const tomorrow=new Date(Date.parse(day+"T00:00:00Z")+DAY_MS).toISOString().slice(0,10);
    const query="SELECT p.id,p.object_id,p.planned_date,p.note,p.revision,u.display_name AS manager_name,o.title FROM planned_visits p JOIN objects o ON o.id=p.object_id JOIN users u ON u.id=p.manager_id WHERE p.status='planned' AND p.planned_date<=? AND (?='admin' OR p.manager_id=?) AND "+objectVisibilitySql()+" ORDER BY p.planned_date,p.id LIMIT 100";
    reminders=(await db.prepare(query).bind(tomorrow,user.role,user.id,user.role,user.id,user.id).all()).results||[];
  }
  return respond({ notifications: results, reminders, nextAfter: results.length ? results[results.length - 1].created_at : after, nextAfterId: results.length ? results[results.length - 1].id : afterId });
}
async function listActivity(db, id) {
  const { results = [] } = await db.prepare("SELECT a.id,a.kind,a.actor_id,a.created_at,u.display_name AS actor_name FROM activity a JOIN users u ON u.id=a.actor_id WHERE a.object_id=? ORDER BY a.created_at DESC LIMIT 200").bind(id).all();
  return respond({ history: results });
}

const CRM_STAGES = new Set(["new","in_progress","follow_up","completed"]);
function validDay(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value+"T00:00:00Z")) &&
    new Date(value+"T00:00:00Z").toISOString().slice(0,10) === value;
}
async function changeStage(db, request, user, id) {
  await editingObject(db,user,id);
  const data=await inputJSON(request);
  if (!CRM_STAGES.has(data.stage)) bad(400,"Невідомий статус об'єкта");
  if (!Number.isInteger(data.expectedRevision) || data.expectedRevision<0) bad(400,"Потрібна версія статусу");
  const date=now();
  let result;
  if (data.expectedRevision===0) {
    result=await db.prepare("INSERT INTO object_crm(object_id,stage,updated_by,updated_at) VALUES(?,?,?,?) ON CONFLICT(object_id) DO NOTHING").bind(id,data.stage,user.id,date).run();
  } else {
    result=await db.prepare("UPDATE object_crm SET stage=?,revision=revision+1,updated_by=?,updated_at=? WHERE object_id=? AND revision=?").bind(data.stage,user.id,date,id,data.expectedRevision).run();
  }
  if (!result.meta.changes) bad(409,"Статус змінився. Оновіть об'єкт перед повторною спробою.");
  await audit(db,id,user.id,"crm_stage_changed");
  return respond({objectId:id,stage:data.stage,revision:data.expectedRevision+1});
}
async function dashboard(db,user) {
  const visible=objectVisibilitySql();
  const params=[user.role,user.id,user.id];
  const totals=await db.prepare("SELECT COUNT(*) AS objects,COALESCE(SUM(CASE WHEN o.lat IS NOT NULL AND o.lon IS NOT NULL THEN 1 ELSE 0 END),0) AS gps_points,COALESCE(SUM(CASE WHEN EXISTS(SELECT 1 FROM visits v WHERE v.object_id=o.id) THEN 1 ELSE 0 END),0) AS visited_objects,COALESCE(SUM((SELECT COUNT(*) FROM visits v WHERE v.object_id=o.id)),0) AS visits,COALESCE(SUM(CASE WHEN o.status='pending' THEN 1 ELSE 0 END),0) AS pending FROM objects o WHERE "+visible).bind(...params).first();
  const stages=await db.prepare("SELECT COALESCE(c.stage,'new') AS stage,COUNT(*) AS count FROM objects o LEFT JOIN object_crm c ON c.object_id=o.id WHERE "+visible+" GROUP BY COALESCE(c.stage,'new')").bind(...params).all();
  const managers=await db.prepare("SELECT u.id,u.display_name,u.active,COUNT(DISTINCT CASE WHEN o.lat IS NOT NULL AND o.lon IS NOT NULL THEN o.id END) AS points,COUNT(DISTINCT o.id) AS objects FROM users u LEFT JOIN object_access a ON a.user_id=u.id LEFT JOIN objects o ON o.id=a.object_id WHERE u.role='manager' AND (?='admin' OR u.id=?) GROUP BY u.id,u.display_name,u.active ORDER BY u.display_name").bind(user.role,user.id).all();
  const photoBudget=user.role==="admin"?await db.prepare("SELECT ready,used_bytes FROM photo_budget WHERE id=1").first():null;
  return respond({totals:totals||{},stages:stages.results||[],managers:managers.results||[],photoBudget:photoBudget?.ready?{usedBytes:photoBudget.used_bytes,limitBytes:PHOTO_BUDGET}:null});
}
async function listPlans(db,user,url) {
  const month=url.searchParams.get("month")||"";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) bad(400,"Вкажіть місяць у форматі YYYY-MM");
  const after=url.searchParams.get("after")||"";
  if (after && !isId(after)) bad(400,"Некоректний курсор");
  const sql="SELECT p.*,o.title AS object_title,u.display_name AS manager_name FROM planned_visits p JOIN objects o ON o.id=p.object_id JOIN users u ON u.id=p.manager_id WHERE p.planned_date LIKE ? AND p.id>? AND (?='admin' OR p.manager_id=?) AND "+objectVisibilitySql()+" ORDER BY p.id LIMIT 201";
  const {results=[]}=await db.prepare(sql).bind(month+"-%",after,user.role,user.id,user.role,user.id,user.id).all();
  const items=results.slice(0,200);
  return respond({plans:items,nextAfter:results.length>200?items[items.length-1].id:null});
}
async function validatePlanManager(db,user,objectId,managerId) {
  if (user.role!=="admin" && managerId!==user.id) bad(403,"Можна планувати лише власні виїзди");
  if (managerId===user.id) return;
  const allowed=await db.prepare("SELECT u.id FROM users u JOIN object_access a ON a.user_id=u.id WHERE u.id=? AND u.active=1 AND u.role='manager' AND a.object_id=?").bind(managerId,objectId).first();
  if(!allowed) bad(400,"Спочатку призначте цього менеджера на об'єкт");
}
async function createPlan(db,request,user,id) {
  await editingObject(db,user,id);
  const data=await inputJSON(request);
  const day=data.plannedDate;
  if(!validDay(day)) bad(400,"Некоректна дата запланованого виїзду");
  const managerId=data.managerId?requiredId(data.managerId):user.id;
  await validatePlanManager(db,user,id,managerId);
  const planId=randomId(),date=now();
  await db.batch([
    db.prepare("INSERT INTO planned_visits(id,object_id,manager_id,planned_date,note,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").bind(planId,id,managerId,day,str(data.note,2000),user.id,date,date),
    db.prepare("INSERT INTO activity(id,object_id,actor_id,kind,created_at) VALUES(?,?,?,'visit_planned',?)").bind(randomId(),id,user.id,date)
  ]);
  return respond({planId,revision:1},201);
}
async function editPlan(db,request,user,id) {
  const plan=await db.prepare("SELECT * FROM planned_visits WHERE id=?").bind(id).first();
  if(!plan) bad(404,"Запланований виїзд не знайдено");
  if(user.role!=="admin" && plan.manager_id!==user.id) bad(404,"Запланований виїзд не знайдено");
  await editingObject(db,user,plan.object_id);
  const data=await inputJSON(request);
  if(!Number.isInteger(data.expectedRevision) || data.expectedRevision<1) bad(400,"Потрібна версія плану");
  const day=data.plannedDate===undefined?plan.planned_date:data.plannedDate;
  if(!validDay(day)) bad(400,"Некоректна дата виїзду");
  const status=data.status===undefined?plan.status:data.status;
  if(!["planned","done","cancelled"].includes(status)) bad(400,"Невідомий стан виїзду");
  const managerId=data.managerId===undefined?plan.manager_id:requiredId(data.managerId);
  if(managerId!==plan.manager_id) await validatePlanManager(db,user,plan.object_id,managerId);
  const result=await db.prepare("UPDATE planned_visits SET manager_id=?,planned_date=?,note=?,status=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?").bind(managerId,day,data.note===undefined?plan.note:str(data.note,2000),status,now(),id,data.expectedRevision).run();
  if(!result.meta.changes) bad(409,"План уже змінено. Оновіть календар.");
  await audit(db,plan.object_id,user.id,"visit_plan_updated");
  return respond({planId:id,revision:data.expectedRevision+1,status});
}


function importIds(value) {
  if (!Array.isArray(value)||value.length>20||value.some(x=>!isId(x))) bad(400,"Некоректні ідентифікатори імпорту");
  return [...new Set(value)];
}
function meters(a,b,c,d) {
  const rad=Math.PI/180, p=(c-a)*rad, q=(d-b)*rad;
  const x=Math.sin(p/2)**2+Math.cos(a*rad)*Math.cos(c*rad)*Math.sin(q/2)**2;
  return 12742000*Math.asin(Math.min(1,Math.sqrt(Math.max(0,x))));
}
const normalizedTitle=value=>String(value||"").trim().replace(/\s+/g," ").toLowerCase();
async function importVisit(db,request,user) {
  const data=await inputJSON(request), id=requiredId(data.id), proposed=requiredId(data.objectId);
  const title=str(data.title,160), projectId=str(data.projectId||"default",100), day=data.visitDate;
  if(title.length<2||!/^[\w.:/-]{1,100}$/.test(projectId)||!validDay(day)) bad(400,"Некоректні дані виїзду");
  const {lat,lon}=coordinates(data);
  if(lat===null)bad(400,"Потрібні GPS-координати");
  const objectIds=importIds(data.objectAliases||[]),visitIds=[...new Set([id,...importIds(data.visitAliases||[])])];
  const receipt=await db.prepare("SELECT object_id,visit_id FROM import_receipts WHERE id=?").bind(id).first();
  if(receipt){
    await visibleObject(db,user,receipt.object_id);
    return respond({objectId:receipt.object_id,visitId:receipt.visit_id,alreadyExists:true});
  }
  const oldVisits=await db.prepare("SELECT id,object_id FROM visits WHERE id IN ("+visitIds.map(()=>"?").join(",")+")").bind(...visitIds).all();
  const existingVisits=oldVisits.results||[];
  if(existingVisits.length){
    const ids=new Set(existingVisits.map(v=>v.object_id));
    if(ids.size!==1)bad(409,"Потрібно вручну перевірити повторний виїзд");
    const old=existingVisits[0];
    await visibleObject(db,user,old.object_id);
    await db.prepare("INSERT OR IGNORE INTO import_receipts(id,object_id,visit_id,created_at) VALUES(?,?,?,?)").bind(id,old.object_id,old.id,now()).run();
    return respond({objectId:old.object_id,visitId:old.id,alreadyExists:true});
  }
  const candidates=[...new Set([proposed,...objectIds])];
  const exact=await db.prepare("SELECT o.id FROM objects o WHERE o.id IN ("+candidates.map(()=>"?").join(",")+") AND "+objectVisibilitySql()).bind(...candidates,user.role,user.id,user.id).all();
  let objectId=null;
  if((exact.results||[]).length>1)bad(409,"Кілька відповідних об’єктів; потрібна ручна перевірка");
  if(exact.results?.length===1)objectId=exact.results[0].id;
  if(!objectId&&!/^(?:об[’\x27]єкт\s*\d+|gps-об[’\x27]єкт)$/i.test(title)){
    // Generic placeholder names are not reliable identities. Match only a unique named visible site.
    const pad=12/111000, lonPad=Math.min(180,pad/Math.max(.001,Math.cos(lat*Math.PI/180)));
    const nearby=await db.prepare("SELECT o.id,o.title,o.lat,o.lon FROM objects o WHERE o.lat BETWEEN ? AND ? AND o.lon BETWEEN ? AND ? AND "+objectVisibilitySql()+" LIMIT 201").bind(lat-pad,lat+pad,lon-lonPad,lon+lonPad,user.role,user.id,user.id).all();
    if((nearby.results||[]).length>200)bad(409,"Забагато сусідніх точок для автоматичного зіставлення");
    const matches=(nearby.results||[]).filter(o=>normalizedTitle(o.title)===normalizedTitle(title)&&meters(lat,lon,o.lat,o.lon)<=12);
    if(matches.length>1)bad(409,"Кілька однакових об’єктів поруч; потрібна ручна перевірка");
    if(matches.length===1)objectId=matches[0].id;
  }
  const date=now(),statements=[],created=!objectId;
  if(created){
    objectId=proposed;
    statements.push(db.prepare("INSERT INTO objects(id,project_id,title,lat,lon,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").bind(objectId,projectId,title,lat,lon,user.role==="manager"?"assigned":"pending",user.id,date,date));
    if(user.role==="manager"){
      statements.push(db.prepare("INSERT INTO object_access(object_id,user_id,can_edit,assigned_by,assigned_at) VALUES(?,?,1,?,?)").bind(objectId,user.id,user.id,date));
      statements.push(db.prepare("INSERT INTO object_responsible(object_id,user_id,assigned_by,updated_at) VALUES(?,?,?,?)").bind(objectId,user.id,user.id,date));
    }
    statements.push(db.prepare("INSERT INTO activity(id,object_id,actor_id,kind,created_at) VALUES(?,?,?,'created',?)").bind(randomId(),objectId,user.id,date));
  }else await editingObject(db,user,objectId);
  statements.push(db.prepare("INSERT INTO visits(id,object_id,manager_id,visit_date,note,created_at) VALUES(?,?,?,?,?,?)").bind(id,objectId,user.id,day,str(data.note,4000),date));
  statements.push(db.prepare("INSERT INTO import_receipts(id,object_id,visit_id,created_at) VALUES(?,?,?,?)").bind(id,objectId,id,date));
  statements.push(db.prepare("INSERT INTO activity(id,object_id,actor_id,kind,created_at) VALUES(?,?,?,'visit_added',?)").bind(randomId(),objectId,user.id,date));
  try{await db.batch(statements);}
  catch(error){
    // A concurrent retry can win. A receipt is safe to return only with current ACL.
    const prior=await db.prepare("SELECT object_id,visit_id FROM import_receipts WHERE id=?").bind(id).first();
    if(prior){await visibleObject(db,user,prior.object_id);return respond({objectId:prior.object_id,visitId:prior.visit_id,alreadyExists:true});}
    throw error;
  }
  return respond({objectId,visitId:id,created},201);
}


const FIELD_ORIGINS=new Set(["https://roundup-field-lyesm1th.pages.dev","https://roundup-field.moriarty-soa.workers.dev"]);
const MAX_PHOTO=8*1024*1024;
function photoMime(bytes){
 if(bytes.length>=3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return "image/jpeg";
 if(bytes.length>=8&&bytes[0]===137&&bytes[1]===80&&bytes[2]===78&&bytes[3]===71&&bytes[4]===13&&bytes[5]===10&&bytes[6]===26&&bytes[7]===10)return "image/png";
 if(bytes.length>=12&&String.fromCharCode(...bytes.slice(0,4))==="RIFF"&&String.fromCharCode(...bytes.slice(8,12))==="WEBP")return "image/webp";
 return null;
}
function photoBase64(bytes){
 let text="";
 for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));
 return btoa(text);
}

const PHOTO_BUDGET=8000000000;
async function photoBudgetReady(db,bucket){
 const existing=await db.prepare("SELECT ready FROM photo_budget WHERE id=1").first();
 if(existing?.ready)return;
 const token=randomId(),date=now(),stale=new Date(Date.now()-5*60000).toISOString();
 const lock=await db.prepare("INSERT INTO photo_budget(id,ready,init_token,started_at,used_bytes) VALUES(1,0,?,?,0) ON CONFLICT(id) DO UPDATE SET init_token=excluded.init_token,started_at=excluded.started_at WHERE photo_budget.ready=0 AND photo_budget.started_at<?").bind(token,date,stale).run();
 if(!lock.meta.changes)bad(503,"Перевіряємо обсяг R2. Фото залишено в черзі.");
 try{
  let cursor,bytes=0,pages=0;
  for(;;){
   if(++pages>30)bad(503,"Потрібна ручна перевірка великого сховища; завантаження призупинено.");
   const result=await bucket.list({limit:1000,...(cursor?{cursor}:{})});
   for(const item of result.objects)bytes+=item.size;
   if(!result.truncated||bytes>=PHOTO_BUDGET)break;
   if(!result.cursor||result.cursor===cursor)bad(503,"Не вдалося перевірити обсяг R2.");
   cursor=result.cursor;
  }
  const ready=await db.prepare("UPDATE photo_budget SET ready=1,used_bytes=? WHERE id=1 AND init_token=? AND ready=0").bind(bytes,token).run();
  if(!ready.meta.changes)bad(503,"Перевірка обсягу ще триває.");
 }catch(error){
  await db.prepare("DELETE FROM photo_budget WHERE id=1 AND ready=0 AND init_token=?").bind(token).run().catch(()=>{});
  throw error;
 }
}
async function reservePhoto(db,bucket,key,size){
 await photoBudgetReady(db,bucket);
 try{
  await db.prepare("INSERT INTO photo_reservations(storage_key,size_bytes,created_at) VALUES(?,?,?) ON CONFLICT(storage_key) DO NOTHING").bind(key,size,now()).run();
 }catch(error){
  if(String(error).includes("ROUNDUP_PHOTO_BUDGET"))bad(507,"Досягнуто внутрішнього ліміту R2 8 ГБ. Фото збережено в локальній черзі.");
  throw error;
 }
 const reservation=await db.prepare("SELECT size_bytes FROM photo_reservations WHERE storage_key=?").bind(key).first();
 if(!reservation||reservation.size_bytes<size)bad(409,"Розмір фото змінився після резервування.");
}

async function visitPhotos(db,env,request,user,visitId,photoId,method){
 const visit=await db.prepare("SELECT id,object_id,manager_id FROM visits WHERE id=?").bind(visitId).first();
 if(!visit)bad(404,"Виїзд не знайдено");
 await visibleObject(db,user,visit.object_id);
 if(!env.PHOTOS)bad(503,"Хмарне сховище фотографій ще не підключено");
 const prefix="visits/"+visit.object_id+"/"+visit.id+"/";
 if(method==="GET"&&!photoId){
   const result=await env.PHOTOS.list({prefix,limit:100});
   return respond({photos:result.objects.map(o=>({id:o.key.slice(prefix.length),size:o.size}))});
 }
 const key=prefix+requiredId(photoId);
 if(method==="PUT"){
   if(user.role!=="admin"&&visit.manager_id!==user.id)bad(403,"Додавати фото може автор виїзду або керівник");
   await editingObject(db,user,visit.object_id);
   if(Number(request.headers.get("content-length")||0)>MAX_PHOTO)bad(413,"Фото більше 8 МБ");
   if(await env.PHOTOS.head(key))return respond({photoId,alreadyExists:true});
   const list=await env.PHOTOS.list({prefix,limit:101});
   if(list.objects.length>=12)bad(400,"До 12 фотографій на один виїзд");
   const reader=request.body?.getReader();if(!reader)bad(400,"Фото відсутнє");
   const chunks=[];let length=0;
   try{for(;;){const {value,done}=await reader.read();if(done)break;length+=value.byteLength;if(length>MAX_PHOTO){await reader.cancel();bad(413,"Фото більше 8 МБ");}chunks.push(value);}}finally{reader.releaseLock();}
   const bytes=new Uint8Array(length);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.byteLength;}
   const mime=photoMime(bytes);if(!mime)bad(415,"Підтримуються JPEG, PNG, WebP");
   await reservePhoto(db,env.PHOTOS,key,length);
   await env.PHOTOS.put(key,bytes,{httpMetadata:{contentType:mime},customMetadata:{owner:user.id}});
   return respond({photoId},201);
 }
 if(method==="GET"){
   const photo=await env.PHOTOS.get(key);if(!photo)bad(404,"Фото не знайдено");
   if(photo.size>MAX_PHOTO)bad(413,"Фото завелике");
   const bytes=new Uint8Array(await photo.arrayBuffer()),mime=photoMime(bytes);
   if(!mime)bad(415,"Непідтримуваний формат фото");
   return respond({id:photoId,mime,base64:photoBase64(bytes)});
 }
 bad(405,"Недозволений метод");
}


const BACKUP_TABLES=Object.freeze({
 users:"id,display_name,role,active,created_by,created_at",
 objects:"*",object_access:"*",visits:"*",messages:"*",activity:"*",object_crm:"*",planned_visits:"*",object_responsible:"*",import_receipts:"*"
});
async function backupPage(db,user,url){
 adminOnly(user);
 const table=url.searchParams.get("table")||"";
 if(!Object.hasOwn(BACKUP_TABLES,table))bad(400,"Неприпустима таблиця резервування");
 const cursor=url.searchParams.get("after")||"0";
 if(!/^\d{1,15}$/.test(cursor))bad(400,"Некоректний курсор");
 const {results=[]}=await db.prepare("SELECT rowid AS backup_cursor,"+BACKUP_TABLES[table]+" FROM "+table+" WHERE rowid>? ORDER BY rowid LIMIT 101").bind(Number(cursor)).all();
 const items=results.slice(0,100);
 return respond({table,rows:items.map(({backup_cursor,...row})=>row),nextAfter:results.length>100?String(items.at(-1).backup_cursor):null});
}
async function periodReport(db,user,url){
 const from=url.searchParams.get("from"),to=url.searchParams.get("to"),today=url.searchParams.get("today");
 if(!validDay(from)||!validDay(to)||!validDay(today)||from>to||Date.parse(to)-Date.parse(from)>366*DAY_MS)bad(400,"Вкажіть період до одного року");
 const visibility=objectVisibilitySql(),params=[user.role,user.id,user.id];
 const visits=await db.prepare("SELECT v.manager_id,u.display_name,COUNT(*) AS visits,COUNT(DISTINCT v.object_id) AS visited_objects FROM visits v JOIN objects o ON o.id=v.object_id JOIN users u ON u.id=v.manager_id WHERE v.visit_date BETWEEN ? AND ? AND (?='admin' OR v.manager_id=?) AND "+visibility+" GROUP BY v.manager_id,u.display_name ORDER BY u.display_name").bind(from,to,user.role,user.id,...params).all();
 const plans=await db.prepare("SELECT p.manager_id,u.display_name,COUNT(*) AS plans,SUM(CASE WHEN p.status='done' THEN 1 ELSE 0 END) AS done,SUM(CASE WHEN p.status='planned' AND p.planned_date<? THEN 1 ELSE 0 END) AS overdue FROM planned_visits p JOIN objects o ON o.id=p.object_id JOIN users u ON u.id=p.manager_id WHERE p.planned_date BETWEEN ? AND ? AND (?='admin' OR p.manager_id=?) AND "+visibility+" GROUP BY p.manager_id,u.display_name ORDER BY u.display_name").bind(today,from,to,user.role,user.id,...params).all();
 const late=await db.prepare("SELECT p.id,p.object_id,p.planned_date,p.note,p.manager_id,o.title AS object_title,u.display_name AS manager_name FROM planned_visits p JOIN objects o ON o.id=p.object_id JOIN users u ON u.id=p.manager_id WHERE p.status='planned' AND p.planned_date<? AND (?='admin' OR p.manager_id=?) AND "+visibility+" ORDER BY p.planned_date,p.id LIMIT 201").bind(today,user.role,user.id,...params).all();
 return respond({from,to,visits:visits.results||[],plans:plans.results||[],overdue:(late.results||[]).slice(0,200),overdueTruncated:(late.results||[]).length>200});
}


async function pushSubscription(db,request,user,path){
 if(request.method==="GET"&&path==="/v1/push/key"){
   const config=await loadVapid(db,true);
   if(!config)bad(503,"Push ще не налаштований");
   return respond({publicKey:config.public_key});
 }
 if(request.method!=="POST")bad(405,"Недозволений метод");
 const data=await inputJSON(request),endpoint=data.endpoint;
 if(!validEndpoint(endpoint))bad(400,"Непідтримуваний push endpoint");
 const hash=await tokenHash(endpoint);
 if(path==="/v1/push/unsubscribe"){
   await db.prepare("DELETE FROM push_subscriptions WHERE endpoint_hash=? AND user_id=?").bind(hash,user.id).run();
   return respond({ok:true});
 }
 if(path!=="/v1/push/subscribe")bad(404,"Невідомий запит");
 const p256dh=data.keys?.p256dh,authSecret=data.keys?.auth;
 try{const pub=decode64(p256dh),auth=decode64(authSecret);if(pub.length!==65||pub[0]!==4||auth.length!==16)throw Error();
   await crypto.subtle.importKey("raw",pub,{name:"ECDH",namedCurve:"P-256"},false,[]);
 }catch{bad(400,"Некоректні ключі підписки");}
 const token=await db.prepare("SELECT id FROM api_tokens WHERE token_hash=? AND user_id=? AND revoked_at IS NULL").bind(await tokenHash(request.headers.get("authorization").slice(7)),user.id).first();
 if(!token)bad(401,"Сесія недійсна");
 await db.prepare("DELETE FROM push_subscriptions WHERE user_id=? AND (token_id IN(SELECT id FROM api_tokens WHERE revoked_at IS NOT NULL) OR token_id IN(SELECT token_id FROM password_sessions WHERE expires_at<=?))").bind(user.id,now()).run();
 const count=await db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=? AND endpoint_hash<>?").bind(user.id,hash).first();
 if(Number(count?.n||0)>=5)bad(409,"До п’яти пристроїв на акаунт");
 const date=now();
 await db.prepare("INSERT INTO push_subscriptions(endpoint_hash,endpoint,p256dh,auth_secret,user_id,token_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(endpoint_hash) DO UPDATE SET endpoint=excluded.endpoint,p256dh=excluded.p256dh,auth_secret=excluded.auth_secret,user_id=excluded.user_id,token_id=excluded.token_id,updated_at=excluded.updated_at,last_reminder_day=NULL").bind(hash,endpoint,p256dh,authSecret,user.id,token.id,date,date).run();
 return respond({ok:true});
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.split("/").filter(Boolean);
  const method = request.method.toUpperCase();
  if (method === "GET" && url.pathname === "/v1/health") return respond({ status: "ok", service: "RoundUp Workspace API" });
  if (!env.DB) bad(503, "D1 DB не налаштована");
  // Native .NET clients send no Origin. Browser requests are denied unless explicitly configured.
  const origin = request.headers.get("origin");
  if (origin && origin !== env.ROUNDUP_UI_ORIGIN && !FIELD_ORIGINS.has(origin)) bad(403, "Недозволене джерело запиту");
  if (method === "POST" && url.pathname === "/v1/setup") return bootstrap(request, env);
  if (method === "POST" && url.pathname === "/v1/login") return passwordLogin(request,env.DB);
  const db = env.DB, user = await auth(request, db);
  if (method === "POST" && url.pathname === "/v1/me/password") return changeCredential(db,request,user,user.id);
  if (method === "POST" && url.pathname === "/v1/logout") {
    const token = request.headers.get("authorization").slice(7);
    await db.prepare("UPDATE api_tokens SET revoked_at=? WHERE token_hash=? AND id IN (SELECT token_id FROM password_sessions)").bind(now(),await tokenHash(token)).run();
    return respond({ok:true});
  }
  if (method === "POST" && url.pathname === "/v1/import-visit") return importVisit(db,request,user);
  if(path[0]==="v1"&&path[1]==="visits"&&path[3]==="photos"&&(path.length===4||path.length===5))return visitPhotos(db,env,request,user,requiredId(path[2]),path[4]||null,method);
  if (method === "GET" && url.pathname === "/v1/me") return respond({ user });
  if (method === "PATCH" && url.pathname === "/v1/me") return editProfile(db,request,user,user.id);
  if (path.join("/") === "v1/users") {
    adminOnly(user);
    if (method === "GET") return listUsers(db);
    if (method === "POST") return createUser(db, request, user);
  }
  if (path[0] === "v1" && path[1] === "users" && path.length >= 3) {
    adminOnly(user);
    const id = requiredId(path[2]);
    if (path.length === 3 && method === "PATCH") return setUserActive(db, request, id);
    if (path[3] === "profile" && path.length === 4 && method === "PATCH") return editProfile(db,request,user,id);
    if (path[3] === "password" && path.length === 4 && method === "POST") return changeCredential(db,request,user,id);
    if (path[3] === "rotate-token" && path.length === 4 && method === "POST") return rotateUserToken(db, id);
  }
  if (["/v1/push/key","/v1/push/subscribe","/v1/push/unsubscribe"].includes(url.pathname)) return pushSubscription(db,request,user,url.pathname);
  if (method === "GET" && url.pathname === "/v1/backup") return backupPage(db,user,url);
  if (method === "GET" && url.pathname === "/v1/report") return periodReport(db,user,url);
  if (method === "GET" && url.pathname === "/v1/dashboard") return dashboard(db,user);
  if (method === "GET" && url.pathname === "/v1/plans") return listPlans(db,user,url);
  if (method === "PATCH" && path.length === 3 && path[0] === "v1" && path[1] === "plans") return editPlan(db,request,user,requiredId(path[2]));
  if (path.join("/") === "v1/objects") {
    if (method === "GET") return listObjects(db, user, url);
    if (method === "POST") return createObject(db, request, user);
  }
  if (path[0] === "v1" && path[1] === "objects" && path.length >= 3) {
    const id = requiredId(path[2]);
    if (path.length === 3) {
      if (method === "GET") return respond({ object: await visibleObject(db, user, id) });
      if (method === "PATCH") return patchObject(db, request, user, id);
    }
    if (path.length === 4 && path[3] === "stage" && method === "PATCH") return changeStage(db,request,user,id);
    if (path.length === 4 && path[3] === "plans" && method === "POST") return createPlan(db,request,user,id);
    if (path.length === 4 && path[3] === "responsible" && method === "PUT") { adminOnly(user); return setResponsible(db,request,user,id); }
    if (path.length === 4 && path[3] === "assignments") {
      if (method === "PUT") { adminOnly(user); return setAssignments(db, request, user, id); }
      if (method === "GET") { await visibleObject(db, user, id); return getAssignments(db, id); }
    }
    if (path.length === 4 && path[3] === "visits") {
      if (method === "GET") { await visibleObject(db, user, id); return listVisits(db, id); }
      if (method === "POST") { await editingObject(db, user, id); return addVisit(db, request, user, id); }
    }
    if (path.length === 4 && path[3] === "messages") {
      if (method === "GET") { await visibleObject(db, user, id); return listMessages(db, id); }
      if (method === "POST") { await visibleObject(db, user, id); const result=await addMessage(db, request, user, id); if(result.status===201&&ctx?.waitUntil)ctx.waitUntil(messagePush(db,id,user.id).catch(()=>{}));return result; }
    }
    if (path.length === 4 && path[3] === "history" && method === "GET") {
      await visibleObject(db, user, id); return listActivity(db, id);
    }
  }
  if (method === "GET" && url.pathname === "/v1/notifications") return listNotifications(db, user, url);
  bad(404, "Невідомий запит");
}
export default {
  async scheduled(controller,env,ctx){if(env.DB)ctx.waitUntil(reminderPush(env.DB,controller.scheduledTime).catch(()=>{}));},
  async fetch(request, env, ctx) {
    const requestOrigin=request.headers.get("origin");
    const field=FIELD_ORIGINS.has(requestOrigin);
    const url=new URL(request.url);
    const fieldPath=/^\/v1\/(login|me|logout|import-visit|notifications|push\/(?:key|subscribe|unsubscribe))$/.test(url.pathname)||/^\/v1\/visits\/[0-9a-f-]+\/photos(?:\/[0-9a-f-]+)?$/i.test(url.pathname);
    const fieldChat=/^\/v1\/objects\/[0-9a-f-]+\/messages$/i.test(url.pathname);
    const cors={"access-control-allow-origin":requestOrigin || "null","access-control-allow-methods":"GET, POST, PUT, OPTIONS","access-control-allow-headers":"Authorization, Content-Type","access-control-max-age":"600","vary":"Origin"};
    if(field&&request.method==="OPTIONS")return new Response(null,{status:fieldPath||fieldChat?204:403,headers:cors});
    let response;
    try {
      if(field&&!fieldPath&&!fieldChat)bad(403,"Цей запит недоступний з польового журналу");
      response=await route(request,env,ctx);
    } catch(error){if(!(error instanceof ApiError))console.error("RoundUp workspace API error",error);response=fail(error);}
    if(!field)return response;
    const headers=new Headers(response.headers);for(const [k,v] of Object.entries(cors))headers.set(k,v);
    return new Response(response.body,{status:response.status,headers});
  }
};
