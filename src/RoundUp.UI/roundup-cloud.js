/* RoundUp shared workspace — optional native Cloudflare bridge UI.
   It never replaces the local GeoZamir ZIP/route/photo engine. */
(() => {
  "use strict";
  const tools = document.getElementById("toolsMenu");
  const bridge = window.RoundUpBridge;
  if (!tools || !bridge) return;

  const state = {
    user: null, objects: [], users: [], selected: null, visits: [], messages: [],
    assignments: [], opened: false, polling: false, notificationAfter: new Date().toISOString(),
    notificationAfterId: "", notifyCount: 0, objectTab:"overview", responsibleId:null, mapMode:"shared",managerFilter:"all",routeIds: [], calendarMonth: "", calendarDay: "", filterText: "", stageFilter: ""
  };
  const pending = new Map();
  let serial = 0;
  const native = window.chrome && window.chrome.webview;
  const el = (tag, cls, label) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (label !== undefined) node.textContent = label;
    return node;
  };
  const btn = (label, onClick, cls = "") => {
    const node = el("button", "ru-cloud-btn " + cls, label);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  };
  const field = (label, placeholder, type = "text") => {
    const wrapper = el("label", "ru-cloud-field");
    wrapper.append(el("span", "", label));
    const input = el("input");
    input.type = type;
    input.placeholder = placeholder;
    wrapper.append(input);
    return { wrapper, input };
  };
  const safeText = value => String(value ?? "");
  const stages = {new:"Новий",in_progress:"У роботі",follow_up:"Повторний виїзд",completed:"Завершений"};
  const planLabels = {planned:"Заплановано",done:"Виконано",cancelled:"Скасовано"};
  const stageName = obj => stages[obj.crm_stage || "new"] || "Новий";
  const formDate = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const alertLine = el("div", "ru-cloud-alert");
  function notice(text, error = false) {
    alertLine.textContent = text;
    alertLine.className = "ru-cloud-alert" + (error ? " is-error" : "");
  }
  function request(action, extra = {}) {
    if (!native) return Promise.reject(new Error("Спільний режим працює у Windows-програмі RoundUp, не у звичайному браузері."));
    const requestId = "ru-cloud-" + (++serial);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error("Час очікування сервера вичерпано."));
      }, 28000);
      pending.set(requestId, { resolve, reject, timer });
      native.postMessage(Object.assign({ channel: "roundup-workspace", action, requestId }, extra));
    });
  }
  native?.addEventListener("message", event => {
    const answer = event.data;
    if (!answer || answer.channel !== "roundup-workspace-result") return;
    const waiter = pending.get(answer.requestId);
    if (!waiter) return;
    pending.delete(answer.requestId);
    clearTimeout(waiter.timer);
    if (answer.ok) waiter.resolve(answer.data);
    else { const error = new Error(answer.error || "Сервер недоступний"); error.status=answer.status; waiter.reject(error); }
  });
  const api = (method, path, body, force=false) => request("api", { method, path, body, force });

  const trigger = btn("☁ Спільне середовище", () => {
    tools.hidden = true;
    state.selected=null; openPanel();
  });
  trigger.id = "roundupSharedWorkspaceBtn";
  trigger.className = "";
  const help = document.getElementById("helpBtn");
  (help || tools.lastElementChild).insertAdjacentElement("afterend", trigger);

  const bell=btn("🔔",()=>void showInbox());bell.className="ru-inbox-bell";bell.id="roundupInboxBtn";bell.hidden=true;bell.setAttribute("aria-label","Сповіщення");
  trigger.insertAdjacentElement("afterend",bell);
  let inboxActor=null,inboxSeen=new Set(),inboxItems=new Map(),inboxReminders=[],inboxReady=false,inboxAt=0,inboxFullAt=0,inboxPlanAt=0,inboxView=null;
  let inboxCursor="",inboxCursorId="",inboxBusy=false,inboxLastKeys=new Set();
  const inboxDay=()=>formDate();
  function inboxKey(p){return "plan:"+p.id+":"+p.planned_date+":"+p.revision+":"+(p.planned_date<inboxDay()?"overdue":p.planned_date===inboxDay()?"today":"tomorrow");}
  function inboxAll(){return [...inboxReminders.map(p=>({...p,key:inboxKey(p),kind:"plan"})),...Array.from(inboxItems.values()).sort((a,b)=>b.created_at.localeCompare(a.created_at)).map(m=>({...m,key:"msg:"+m.id,kind:"message"}))];}
  function resetInbox(){inboxActor=null;inboxSeen=new Set();inboxItems.clear();inboxReminders=[];inboxReady=false;inboxAt=inboxFullAt=inboxPlanAt=0;inboxCursor=inboxCursorId="";inboxView=null;inboxLastKeys.clear();bell.hidden=true;}
  function paintBell(){bell.hidden=!state.user;const n=inboxAll().filter(x=>!inboxSeen.has(x.key)).length;bell.textContent="🔔"+(n?" "+n:"");bell.setAttribute("aria-label","Сповіщення"+(n?", непрочитаних: "+n:""));bell.classList.toggle("has-unread",n>0);}
  async function markInbox(keys){for(const key of keys)inboxSeen.add(key);paintBell();paintInbox();try{await request("inboxWrite",{seen:Array.from(inboxSeen).slice(-2000)});}catch{}}
  function paintInbox(){
    if(!inboxView||!panel.contains(inboxView))return;
    inboxView.replaceChildren();
    const items=inboxAll();
    if(!items.length)inboxView.append(el("p","ru-cloud-muted","Нових повідомлень та найближчих виїздів немає."));
    for(const item of items){
      const unread=!inboxSeen.has(item.key),card=el("article","ru-inbox-card"+(unread?" unread":""));
      const when=item.kind==="plan"?(item.planned_date<inboxDay()?"Прострочено":item.planned_date===inboxDay()?"Сьогодні":"Завтра")+" · "+item.planned_date:new Date(item.created_at).toLocaleString("uk-UA");
      card.append(el("strong","",item.title),el("small","",(item.kind==="plan"?"📅 "+when+" · "+item.manager_name:"💬 "+(item.sender_name||"Колега")+" · "+when)),el("p","",item.kind==="plan"?item.note||"Запланований виїзд":item.body));
      card.append(btn("Відкрити "+(item.kind==="plan"?"планування":"чат"),async()=>{
        await markInbox([item.key]);if(!state.objects.some(o=>o.id===item.object_id))await loadObjects();
        state.objectTab=item.kind==="plan"?"plans":"chat";
        if(item.kind==="plan")state.calendarMonth=item.planned_date.slice(0,7);
        openObject(item.object_id,false);
      }));
      if(unread)card.append(btn("Прочитано",()=>void markInbox([item.key])));inboxView.append(card);
    }
  }
  async function showInbox(){
    if(!state.user){openPanel();return;}
    state.selected=null;if(!state.opened){state.opened=true;document.body.append(shade);}
    panel.replaceChildren();heading("Сповіщення");panel.append(btn("← До об'єктів",renderSignedIn),btn("Позначити всі прочитаними",()=>void markInbox(inboxAll().map(x=>x.key))),btn("Оновити",()=>void pollInbox(true)));
    inboxView=el("div","ru-inbox-list");panel.append(inboxView);paintInbox();await pollInbox(true);
  }
  async function pollInbox(force=false){
    if(!state.user){if(inboxActor)resetInbox();return;}
    if(inboxBusy||(!force&&Date.now()-inboxAt<(document.hidden?60000:20000)))return;
    const actor=state.user.id;inboxBusy=true;inboxAt=Date.now();
    try{
      if(inboxActor!==actor){const view=inboxView;resetInbox();inboxView=view;inboxActor=actor;const saved=await request("inboxRead").catch(()=>({seen:[]}));if(state.user?.id!==actor)return;inboxSeen=new Set(saved.seen||[]);}
      const first=!inboxReady,full=first||Date.now()-inboxFullAt>300000,plans=first||force||Date.now()-inboxPlanAt>180000;
      const old=new Set(inboxLastKeys);
      let after=full?new Date(Date.now()-7*86400000).toISOString():inboxCursor,afterId=full?"":inboxCursorId;
      const collected=[];
      for(let page=0;page<5;page++){
        let path="/v1/notifications?after="+encodeURIComponent(after)+(afterId?"&afterId="+encodeURIComponent(afterId):"");
        if(plans&&page===0)path+="&reminders=1&day="+inboxDay();
        const response=await api("GET",path);if(state.user?.id!==actor)return;
        if(Array.isArray(response.reminders)){inboxReminders=response.reminders;inboxPlanAt=Date.now();}
        collected.push(...(response.notifications||[]));after=response.nextAfter||after;afterId=response.nextAfterId||afterId;
        if((response.notifications||[]).length<100)break;
      }
      if(full){inboxItems.clear();inboxFullAt=Date.now();}
      for(const message of collected)inboxItems.set(message.id,message);
      for(const [id,message] of inboxItems)if(Date.parse(message.created_at)<Date.now()-7*86400000)inboxItems.delete(id);
      inboxCursor=after;inboxCursorId=afterId;inboxReady=true;paintBell();paintInbox();
      const fresh=inboxAll().filter(x=>!old.has(x.key)&&!inboxSeen.has(x.key));inboxLastKeys=new Set(inboxAll().map(x=>x.key));
      if(fresh.length){notice("Нові сповіщення: "+fresh.length);void request("inboxAlert").catch(()=>{});}
      const chat=panel.querySelector(".ru-cloud-messages");if(chat&&state.selected&&collected.some(x=>x.object_id===state.selected&&!old.has("msg:"+x.id)))await refreshChat(state.selected,chat);
    }catch(error){if(error.status===401||error.status===403)resetInbox();}
    finally{inboxBusy=false;}
  }
  const shade = el("div", "ru-cloud-backdrop");
  const panel = el("section", "ru-cloud-panel");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", "Спільне середовище RoundUp");
  shade.append(panel);
  shade.addEventListener("click", event => { if (event.target === shade) closePanel(); });
  const closePanel = () => { state.opened = false; state.selected=null; shade.remove(); };
  document.addEventListener("keydown", e => { if (e.key === "Escape" && state.opened) closePanel(); });

  function heading(subtitle = "") {
    const objectView=subtitle==="Картка об’єкта" || subtitle==="Картка об'єкта";
    shade.classList.toggle("ru-cloud-object-window",objectView);
    panel.classList.toggle("ru-cloud-wide",["Дашборд команди","Календар виїздів","Сповіщення"].includes(subtitle));
    const top = el("div", "ru-cloud-top");
    const title = el("div", "");
    title.append(el("span", "ru-cloud-eyebrow", "ROUNDUP · СПІЛЬНА РОБОТА"));
    title.append(el("h2", "", subtitle || "Карта команди"));
    top.append(title, btn("×", closePanel, "ru-cloud-close"));
    panel.append(top);
    panel.append(alertLine);
  }
  async function busy(button, task) {
    button.disabled = true;
    try { await task(); }
    catch (error) { notice(error.message || "Операція не вдалася", true); }
    finally { button.disabled = false; }
  }
  function renderSignedOut(expired = false) {
    panel.replaceChildren();
    heading("Вхід до робочої бази");
    panel.append(el("p", "ru-cloud-muted", "Локальні ZIP, фото й маршрути залишаються на комп'ютері. Підключення до спільної бази — окремий режим."));
    if (expired) notice("Сесія закінчилася. Увійдіть повторно.", true);
    const username = field("Логін", "manager01");
    const password = field("Пароль", "Ваш пароль", "password");
    username.input.autocomplete = "username"; password.input.autocomplete = "current-password";
    const remember = el("label","ru-cloud-check");
    const rememberCheck = el("input"); rememberCheck.type="checkbox";
    remember.append(rememberCheck,el("span","","Запам’ятати вхід на цьому ПК"));
    panel.append(username.wrapper, password.wrapper,remember);
    const login = btn("Увійти", () => busy(login, async () => {
      const result = await request("login", { login: username.input.value.trim(), password: password.input.value, remember:rememberCheck.checked });
      state.user = result.user;
      password.input.value = "";
      await loadObjects();void drainQueue();void pollInbox(true);
      renderSignedIn();
    }), "is-primary");
    panel.append(login);
    password.input.addEventListener("keydown", e => { if(e.key === "Enter" && !login.disabled) login.click(); });
    const migration = el("details", "ru-cloud-setup");
    migration.append(el("summary", "", "Перехід зі старого ключа доступу"));
    const key = field("Старий ключ", "ru_...", "password");
    const migrate = btn("Увійти зі старим ключем", () => busy(migrate, async () => {
      state.user = (await request("login", {token:key.input.value.trim()})).user;
      key.input.value = ""; await loadObjects(); showChangePassword();
    }));
    migration.append(key.wrapper,migrate); panel.append(migration);
    const details = el("details", "ru-cloud-setup");
    details.append(el("summary", "", "Перший запуск: створити керівника"));
    const name = field("Ім'я керівника", "Керівник");
    const setupSecret = field("Початковий секрет RoundUp", "Секрет із налаштувань GitHub", "password");
    const ownerLogin = field("Логін керівника", "director");
    const ownerPassword = field("Пароль керівника", "Мінімум 12 символів", "password");
    details.append(name.wrapper, ownerLogin.wrapper, ownerPassword.wrapper, setupSecret.wrapper);
    const create = btn("Створити профіль керівника", () => busy(create, async () => {
      const response = await request("setup", {
        displayName: name.input.value.trim() || "Керівник",
        login: ownerLogin.input.value.trim(), password: ownerPassword.input.value,
        setupSecret: setupSecret.input.value.trim()
      });
      setupSecret.input.value = ""; ownerPassword.input.value = "";
      state.user = response.user;
      await loadObjects();
      renderSignedIn();
      notice("Профіль керівника створений. Надалі використовуйте логін і пароль.");
    }));
    details.append(create);
    panel.append(details);
  }
  async function loadObjects() {
    const actorId=state.user?.id;
    if(!actorId) return;
    const current=(await api("GET","/v1/me")).user;
    if(state.user?.id!==actorId) return;
    state.user=current;paintBell();
    let after = "", combined = [];
    for (let page = 0; page < 10; page++) {
      const data = await api("GET", "/v1/objects" + (after ? "?after=" + encodeURIComponent(after) : ""));
      combined = combined.concat(data.objects || []);
      if (!data.nextAfter) break;
      after = data.nextAfter;
    }
    if(state.user?.id!==actorId) return;
    state.objects = combined;
    if (state.user?.role === "admin") {
      const result = await api("GET", "/v1/users");
      if(state.user?.id!==actorId) return;
      state.users = (result.users || []).filter(u => u.role === "manager");
    } else state.users = [];
    if(state.user?.role!=="admin")state.managerFilter="all";
    syncPins(); updateMapControls();autoBackup();
  }
  function renderSignedIn() {
    panel.replaceChildren();
    heading(state.selected ? "Картка об'єкта" : "Спільна карта команди");
    if (state.selected) { void renderObjectDetails(); return; }
    const row = el("div", "ru-cloud-user");
    row.append(el("span", "", (state.user?.display_name || "Користувач") +
      (state.user?.role === "admin" ? " · Керівник" : " · Менеджер")));
    row.append(btn("Вийти", () => busy(row.lastElementChild, async () => {
      await request("logout");
      state.user = null;resetInbox(); queuedCount=0; syncError="";
      state.objects = []; state.users=[]; state.routeIds=[];
      state.selected = null;
      syncPins();
      renderSignedOut();
    })));
    panel.append(row);
    const controls = el("div", "ru-cloud-actions");
    controls.append(btn("↻ Оновити", () => busy(controls.firstElementChild, async () => {
      await loadObjects(); renderSignedIn(); notice("Дані синхронізовано.");
    })));
    controls.append(btn("🔔 Сповіщення",showInbox),btn("Дашборд", showDashboard),btn("Календар", showCalendar),btn("Маршрут",showRoute));
    controls.append(btn("+ Об'єкт", () => showCreateObject(), "is-primary"));
    const upload = btn("↑ Локальні точки", () => busy(upload, publishLocalPoints));
    controls.append(upload);
    controls.append(btn("Синхронізація",showSyncCenter),btn("Дублікати",showDuplicates),btn("Звіти",showReports));
    if(state.user?.role==="admin")controls.append(btn("Резервні копії",showBackups));
    controls.append(btn("Мій профіль", () => showEditProfile(state.user,true)));
    controls.append(btn("Змінити пароль", showChangePassword));
    if (state.user?.role === "admin") controls.append(btn("Менеджери", showManagers));
    panel.append(controls);
    const stats = el("div", "ru-cloud-summary", state.objects.length + " об'єктів доступно" +
      (state.user?.role === "admin" ? " · " + state.objects.filter(o => o.status === "pending").length + " очікують призначення" : ""));
    panel.append(stats);
    const filters=el("div","ru-cloud-actions");
    const search=field("Пошук об'єкта","Назва"); search.input.value=state.filterText;
    const stageSelect=el("select"); stageSelect.setAttribute("aria-label","Фільтр за статусом");
    stageSelect.append(new Option("Усі статуси",""));
    for(const [value,label] of Object.entries(stages)) stageSelect.append(new Option(label,value));
    stageSelect.value=state.stageFilter; filters.append(search.wrapper,stageSelect);
    const visitFilter=el("select");visitFilter.setAttribute("aria-label","Наявність виїздів");visitFilter.append(new Option("Усі об’єкти",""),new Option("Без виїздів","none"),new Option("Є виїзди","yes"),new Option("Без GPS","nogps"));visitFilter.value=state.visitFilter||"";filters.append(visitFilter);
    if(state.user?.role==="admin"){const manager=managerDropdown();manager.addEventListener("change",()=>{setManagerFilter(manager.value);paintList();});filters.append(manager);}
    panel.append(filters);
    const list=el("div","ru-cloud-object-list"); panel.append(list);
    function paintList(){
      list.replaceChildren();
      const items=state.objects.filter(o=>managerMatches(o)&&(!state.visitFilter||(state.visitFilter==="none"?!Number(o.visit_count):state.visitFilter==="yes"?Number(o.visit_count)>0:o.lat==null||o.lon==null))&&(!state.stageFilter||(o.crm_stage||"new")===state.stageFilter)&&safeText(o.title).toLowerCase().includes(state.filterText.toLowerCase()));
      if(!items.length) list.append(el("p","ru-cloud-muted","Немає об'єктів за обраними умовами."));
      for(const obj of items){
        const card=btn("",()=>openObject(obj.id),"ru-cloud-item");
        const title=el("span","ru-cloud-item-name",obj.title);
        const meta=el("small","",stageName(obj)+" · "+Number(obj.visit_count||0)+" виїзд(ів)"+(obj.status==="pending"?" · без призначення":""));
        card.append(title,meta,el("small","","Відповідальний: "+(obj.responsible_name||"Не призначено")));list.append(card);
      }
    }
    search.input.addEventListener("input",()=>{state.filterText=search.input.value;paintList();});
    stageSelect.addEventListener("change",()=>{state.stageFilter=stageSelect.value;paintList();});visitFilter.addEventListener("change",()=>{state.visitFilter=visitFilter.value;paintList();});paintList();
    panel.append(el("p", "ru-cloud-footnote", "Нові архіви менеджера синхронізуються автоматично. Старі локальні точки — за кнопкою «Локальні точки». Оригінали фото та маршрути залишаються на ПК. Стиснені історичні фото можна передати через «Синхронізація»."));
  }

  // Explicit, idempotent copy of local GeoZamir points into the shared database.
  // The original ZIP, photos and desktop project remain entirely local.
  async function stableUuid(input) {
    if (!window.crypto?.subtle) throw new Error("Не вдалося сформувати стабільний ідентифікатор об'єкта.");
    const digest = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    const bytes = new Uint8Array(digest).slice(0, 16);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, x => x.toString(16).padStart(2, "0")).join("");
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) +
      "-" + hex.slice(16, 20) + "-" + hex.slice(20);
  }
  async function localCloudIds(record,projectId=String(bridge.state.currentProjectId||"default").slice(0,100)) {
    const keys=new Set([record.sourceKey]);
    const match=String(record.id||"").match(/^obj-([0-9a-f]+)-(\d+)-\d+$/i);
    if(match&&record.sourceName)keys.add(record.sourceName+":"+match[2]+":"+match[1]);
    const projects=[...new Set([projectId,"default"])];
    return Promise.all(projects.flatMap(project=>[...keys].map(key=>stableUuid("roundup-object-v1|"+project+"|"+key+"|"+record.id))));
  }
  async function findLocalRecords(id) {
    const records=bridge.state.records||[];
    const obj=state.objects.find(o=>o.id===id);
    const matches=await Promise.all(records.map(async record=>{const ids=await localCloudIds(record);const p=await payloadFor(record,String(bridge.state.currentProjectId||"default").slice(0,100)).catch(()=>null);return ids.includes(id)||p?.objectId===id||localLinks.get(p?.id)===id||(obj&&record.geo&&localTitle(record).trim().toLowerCase()===safeText(obj.title).trim().toLowerCase()&&distance(record.geo.lat,record.geo.lng,obj.lat,obj.lon)<=12)?record:null;}));
    return matches.filter(Boolean);
  }
  window.RoundUpCloud={async openForLocal(record){
    if(!state.user)return false;
    const ids=await localCloudIds(record);
    const p=await payloadFor(record,String(bridge.state.currentProjectId||"default").slice(0,100)).catch(()=>null);
    const candidates=state.objects.filter(o=>ids.includes(o.id)||p?.objectId===o.id||localLinks.get(p?.id)===o.id||(record.geo&&localTitle(record).trim().toLowerCase()===safeText(o.title).trim().toLowerCase()&&distance(record.geo.lat,record.geo.lng,o.lat,o.lon)<=12));
    const obj=candidates.length===1?candidates[0]:null;
    if(!obj)return false;
    openObject(obj.id);return true;
  }};
  function localDay(record) {
    const fromProfile = window.RoundUpProfiles?.visitDate?.(record);
    const value = String(fromProfile || record.geo?.at || record.exportedAt ||
      record.images?.[0]?.date || record.date || "").slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
  }
  function localTitle(record) {
    const title = String(record.edit?.title || record.object || record.measurements?.[0]?.title ||
      record.sourceName || "Об'єкт з архіву").trim();
    return title.slice(0, 160).padEnd(2, " ");
  }
  const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const gpsRecords=records=>records.filter(r=>r?.id&&r.geo?.lat!=null&&r.geo?.lng!=null&&Number.isFinite(Number(r.geo.lat))&&Number.isFinite(Number(r.geo.lng)));
  async function payloadFor(record,projectId){
    const objectAliases=await localCloudIds(record,projectId);
    const fieldId=uuidPattern.test(record.roundupFieldId||"")?record.roundupFieldId:null;
    const id=fieldId||await stableUuid("roundup-record-visit-v2|"+record.id);
    const objectId=await stableUuid((fieldId?"roundup-field-object-v1|":"roundup-record-object-v2|")+(fieldId||record.id));
    const visitAliases=await Promise.all(objectAliases.map(x=>stableUuid("roundup-visit-v1|"+x)));
    const date=localDay(record);
    const notes=["Імпортовано з локального RoundUp","Архів: "+safeText(record.sourceName),date?"":"Дата виїзду невідома; дата імпорту: "+formDate(),record.meta?.comment,record.meta?.note!==record.meta?.comment?record.meta?.note:"",record.edit?.notes,record.measurements?.[0]?.data?.note,record.images?.length?"Локальних фото: "+record.images.length:""].filter(Boolean).join("\n").slice(0,3900);
    return {id,objectId,objectAliases,visitAliases,title:localTitle(record).trim().length>=2?localTitle(record).trim():"GPS-об’єкт",projectId,lat:Number(record.geo.lat),lon:Number(record.geo.lng),visitDate:date||formDate(),note:notes};
  }
  let draining=false,queuedCount=0,syncError="";
  function syncStatus(){updateMapControls();}
  async function queueRecords(records,projectId){
    const actorId=state.user?.id;if(!actorId)return 0;
    const gps=gpsRecords(records);
    for(let i=0;i<gps.length;i+=50){
      const items=await Promise.all(gps.slice(i,i+50).map(r=>payloadFor(r,projectId)));
      if(state.user?.id!==actorId)throw Error("Змінився користувач. Імпорт зупинено.");
      const result=await request("queuePut",{actorId,items});queuedCount=result.count;
    }
    syncStatus();return gps.length;
  }
  async function drainQueue(){
    if(!state.user||draining)return;
    draining=true;const actorId=state.user.id;let changed=false;
    try{
      let after="",failed=0;syncError="";
      do{
        const batch=await request("queueRead",{actorId,after});queuedCount=batch.count;syncStatus();
        for(const item of batch.items||[]){
          if(state.user?.id!==actorId)return;
          try{
            const result=await api("POST","/v1/import-visit",item);
            if(state.user?.id!==actorId)return;
            const ack=await request("queueAck",{actorId,id:item.id});queuedCount=ack.count;changed=true;
            localLinks.set(item.id,result.objectId);
          }catch(error){
            failed++;syncError=error.message||"Синхронізація недоступна";
            if(!error.status||error.status===401||error.status===429||error.status>=500)return;
          }
          syncStatus();
        }
        after=batch.nextAfter||"";
      }while(after&&state.user?.id===actorId);
      if(failed)notice("Не синхронізовано "+failed+" записів: "+syncError,true);
    }catch(error){syncError=error.message;}
    finally{draining=false;syncStatus();if(changed&&state.user?.id===actorId){try{await loadObjects();}catch{}}}
  }
  async function publishLocalPoints(){
    const records=gpsRecords(bridge.state.records||[]);
    if(!records.length)throw Error("У поточному проєкті немає GPS-точок.");
    if(!confirm("Передати "+records.length+" локальних записів у спільну базу? Фото залишаються на ПК."))return;
    await queueRecords(records,String(bridge.state.currentProjectId||"default").slice(0,100));await drainQueue();
    notice(queuedCount?"У черзі: "+queuedCount+". "+syncError:"Локальні точки синхронізовано.",!!queuedCount);
    if(state.opened&&!state.selected)renderSignedIn();
  }
  async function onArchiveImported(records,projectId){
    // Existing archives are never silently uploaded on startup or by a different account.
    if(state.user?.role!=="manager")return;
    await queueRecords(records,String(projectId||"default").slice(0,100));void drainQueue();
  }
  const localLinks=new Map();
  window.RoundUpCloud.onArchiveImported=onArchiveImported;
  setInterval(()=>{if(queuedCount>0)void drainQueue();},120000);
  window.addEventListener("online",()=>{void drainQueue();});


  // Route ordering: preserve chosen departure, nearest neighbour followed by bounded 2-opt.
  function routeLength(items){let total=0;for(let i=1;i<items.length;i++)total+=distance(items[i-1].lat,items[i-1].lon,items[i].lat,items[i].lon);return total;}
  function optimizedRoute(items){
    if(items.length<3)return items.slice();
    const d=(a,b)=>distance(a.lat,a.lon,b.lat,b.lon);
    const remaining=items.slice(1),result=[items[0]];
    while(remaining.length){let best=0;for(let i=1;i<remaining.length;i++)if(d(result.at(-1),remaining[i])<d(result.at(-1),remaining[best]))best=i;result.push(remaining.splice(best,1)[0]);}
    if(result.length<=150)for(let pass=0;pass<8;pass++){let improved=false;for(let a=1;a<result.length-1;a++)for(let b=a+1;b<result.length;b++){
      const old=d(result[a-1],result[a])+(b+1<result.length?d(result[b],result[b+1]):0);
      const next=d(result[a-1],result[b])+(b+1<result.length?d(result[a],result[b+1]):0);
      if(next+0.1<old){result.splice(a,b-a+1,...result.slice(a,b+1).reverse());improved=true;}
    }if(!improved)break;}
    return routeLength(result)<=routeLength(items)?result:items.slice();
  }
  const auditNames={object_created:"Створено об’єкт",object_updated:"Змінено об’єкт",visit_added:"Додано виїзд",message_added:"Повідомлення",assignments_changed:"Змінено доступ",responsible_changed:"Змінено відповідального",crm_stage_changed:"Змінено статус",plan_created:"Заплановано виїзд",plan_updated:"Змінено план",archive_imported:"Імпорт архіву"};
  async function drawHistory(node,id){
    node.replaceChildren(el("p","ru-cloud-muted","Завантаження журналу…"));
    try{const data=await api("GET","/v1/objects/"+id+"/history");if(!panel.contains(node))return;node.replaceChildren();
      for(const entry of data.history||[]){const row=el("div","ru-cloud-visit");row.append(el("strong","",auditNames[entry.kind]||entry.kind),el("p","",entry.actor_name+" · "+new Date(entry.created_at).toLocaleString("uk-UA")));node.append(row);}
      if(!data.history?.length)node.append(el("p","ru-cloud-muted","Записів поки немає."));
    }catch(error){if(panel.contains(node))node.replaceChildren(el("p","ru-cloud-muted",error.message));}
  }
  function duplicatePairs(objects,meters=35){
    const valid=objects.filter(o=>o.lat!=null&&o.lon!=null),pairs=[];
    for(let i=0;i<valid.length;i++)for(let k=i+1;k<valid.length;k++){const a=valid[i],b=valid[k];if(Math.abs(a.lat-b.lat)>meters/110000)continue;const m=distance(a.lat,a.lon,b.lat,b.lon);if(m<=meters)pairs.push({a,b,m});}
    return pairs.sort((a,b)=>a.m-b.m);
  }
  function showDuplicates(){
    state.selected=null;panel.replaceChildren();heading("Можливі дублікати");panel.append(btn("← До об’єктів",renderSignedIn),el("p","ru-cloud-muted","Пари точок поблизу одна одної. Це кандидати на перевірку, не автоматичне об’єднання: сусідні забудови можуть бути різними."));
    const radius=el("select");for(const v of [12,25,35,50,100])radius.append(new Option(v+" м",String(v)));radius.value="35";const body=el("div");panel.append(radius,body);
    const paint=()=>{const pairs=duplicatePairs(state.objects,Number(radius.value));body.replaceChildren(el("p","","Знайдено пар: "+pairs.length));
      for(const {a,b,m} of pairs.slice(0,200)){const row=el("div","ru-cloud-visit");row.append(el("strong","",m.toFixed(1)+" м"),btn(a.title,()=>openObject(a.id)),btn(b.title,()=>openObject(b.id)));body.append(row);}
      if(pairs.length>200)body.append(el("p","ru-cloud-muted","Показано перші 200 пар."));};
    radius.onchange=paint;paint();
  }
  function showReports(){
    state.selected=null;panel.replaceChildren();heading("Звіти та контроль виконання");panel.append(btn("← До об’єктів",renderSignedIn));
    const from=field("Від","","date"),to=field("До","","date");from.input.value=formDate().slice(0,7)+"-01";to.input.value=formDate();panel.append(from.wrapper,to.wrapper);
    const body=el("div"),run=btn("Сформувати",()=>busy(run,draw),"is-primary");panel.append(run,body);
    async function draw(){
      body.replaceChildren(el("p","ru-cloud-muted","Завантаження…"));
      const data=await api("GET","/v1/report?"+new URLSearchParams({from:from.input.value,to:to.input.value,today:formDate()}).toString());if(!panel.contains(body))return;
      const by=new Map();for(const item of [...(data.visits||[]),...(data.plans||[])])by.set(item.manager_id,{...by.get(item.manager_id),...item});
      if(state.user?.role==="admin")for(const u of state.users)if(!by.has(u.id))by.set(u.id,{display_name:u.display_name});
      const rows=[["Період",data.from,data.to],["Менеджер","Виїзди","Унікальні об’єкти","Плани","Виконано","Прострочено"]];
      let visits=0,done=0,planned=0;for(const item of by.values()){visits+=Number(item.visits||0);done+=Number(item.done||0);planned+=Number(item.plans||0);rows.push([item.display_name,Number(item.visits||0),Number(item.visited_objects||0),Number(item.plans||0),Number(item.done||0),Number(item.overdue||0)]);}
      body.replaceChildren(el("div","ru-cloud-summary","Виїздів: "+visits+" · Виконано планів: "+done+" / "+planned));
      for(const r of rows.slice(2)){const card=el("div","ru-cloud-visit");card.append(el("strong","",r[0]),el("p","",r[1]+" виїздів · "+r[2]+" об’єктів · "+r[4]+"/"+r[3]+" планів · "+r[5]+" прострочено"));body.append(card);}
      body.append(el("h4","","Прострочені завдання (усі дати)"));
      rows.push([],["Дата","Об’єкт","Менеджер","Примітка"]);
      for(const item of data.overdue||[]){rows.push([item.planned_date,item.object_title,item.manager_name,item.note||""]);const card=el("div","ru-cloud-visit");card.append(el("strong","ru-cloud-overdue",item.planned_date+" · "+item.manager_name),btn(item.object_title,()=>openObject(item.object_id)),el("p","",item.note||""));body.append(card);}
      if(!data.overdue?.length)body.append(el("p","ru-cloud-muted","Прострочених завдань немає."));
      if(data.overdueTruncated)body.append(el("p","ru-cloud-muted","Показано перші 200 прострочених завдань."));
      const save=btn("Експорт Excel (.xlsx)",()=>busy(save,async()=>{const r=await request("exportReport",{rows});if(r.saved)notice("Звіт збережено.");}));body.append(save);
    }
    void busy(run,draw);
  }
  async function showBackups(){
    state.selected=null;panel.replaceChildren();heading("Резервні копії");panel.append(btn("← До об’єктів",renderSignedIn),el("p","ru-cloud-muted","Локальні архіви — щотижня (2 копії), CRM — щодня при активній сесії керівника (7 копій). Зберігаються лише на ПК. Хмарний експорт не містить паролів, токенів та байтів R2; це логічний експорт, не транзакційний знімок."));
    const body=el("div");const refresh=btn("Оновити стан",()=>busy(refresh,paint)),start=btn("Створити зараз",()=>busy(start,async()=>{await request("backupStart",{force:true});await paint();}),"is-primary");
    panel.append(start,refresh,btn("Відкрити папку копій",()=>void request("backupOpen")),body);
    async function paint(){const r=await request("backupStatus");if(!panel.contains(body))return;body.replaceChildren(el("p","","Локальна: "+(r.localBusy?"створюється":r.local?new Date(r.local).toLocaleString("uk-UA"):"відсутня")),el("p","","CRM: "+(r.cloudBusy?"створюється":r.cloud?new Date(r.cloud).toLocaleString("uk-UA"):"відсутня")));
      for(const e of [r.localError,r.cloudError].filter(Boolean))body.append(el("p","ru-cloud-overdue",e));if(r.localBusy||r.cloudBusy)setTimeout(()=>{if(panel.contains(body))void paint().catch(()=>{});},3000);}
    await paint();
  }
  let backupCheckAt=0;
  function autoBackup(){if(state.user?.role!=="admin"||Date.now()-backupCheckAt<3600000)return;backupCheckAt=Date.now();void request("backupStart",{force:false}).catch(()=>{});}
  let photoSyncBusy=false,lastPhotoSync="",lastImportSync="";
  async function compressedPhoto(src){
    const response=await fetch(src);if(!response.ok)throw Error("Локальне фото недоступне");const blob=await response.blob();
    if(blob.size>50*1024*1024)throw Error("Оригінал завеликий для стиснення");
    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",await blob.arrayBuffer()));
    const hash=Array.from(digest,x=>x.toString(16).padStart(2,"0")).join("");
    const bitmap=await createImageBitmap(blob);
    try{
      const canvas=document.createElement("canvas");
      for(const max of [1280,960,640]){
        const scale=Math.min(1,max/Math.max(bitmap.width,bitmap.height));canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));canvas.getContext("2d",{alpha:false}).drawImage(bitmap,0,0,canvas.width,canvas.height);
        for(const q of [.78,.65,.52,.42]){const copy=await new Promise(resolve=>canvas.toBlob(resolve,"image/jpeg",q));if(copy&&copy.size<=300*1024)return {hash,copy};}
      }throw Error("Не вдалося стиснути до 300 КБ");
    }finally{bitmap.close();}
  }
  async function base64Blob(blob){const bytes=new Uint8Array(await blob.arrayBuffer());let text="";for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(text);}
  async function syncHistoricalPhotos(progress){
    if(photoSyncBusy||!state.user)return;photoSyncBusy=true;
    const actor=state.user.id,project=bridge.state.currentProjectId;let uploaded=0,already=0,failed=0,unmatched=0,skipped=0;
    const current=()=>state.user?.id===actor&&bridge.state.currentProjectId===project;
    const records=gpsRecords(bridge.state.records||[]).filter(r=>r.images?.length);
    const byObject=new Map();
    try{
      for(const record of records){if(!current())throw Error("Змінено акаунт або проєкт.");const ids=await localCloudIds(record);const payload=await payloadFor(record,String(project||"default").slice(0,100)).catch(()=>null);
        const exact=state.objects.filter(o=>ids.includes(o.id)||payload?.objectId===o.id||localLinks.get(payload?.id)===o.id);
        const matches=exact.length?exact:state.objects.filter(o=>localTitle(record).trim().toLowerCase()===safeText(o.title).trim().toLowerCase()&&distance(record.geo.lat,record.geo.lng,o.lat,o.lon)<=12);
        if(matches.length!==1){unmatched++;continue;}const list=byObject.get(matches[0].id)||[];list.push(record);byObject.set(matches[0].id,list);}
      for(const [id,local] of byObject){
        if(!current())throw Error("Змінено акаунт або проєкт.");
        progress("Перевірка "+(state.objects.find(o=>o.id===id)?.title||id)+" · передано "+uploaded);
        let visits;
        try{visits=(await api("GET","/v1/objects/"+id+"/visits")).visits||[];}catch(error){if(!error.status||error.status===401||error.status===429||error.status>=500)throw error;failed++;continue;}
        for(const visit of visits){
          if(!current())throw Error("Змінено акаунт або проєкт.");
          if(state.user.role!=="admin"&&visit.manager_id!==actor){skipped++;continue;}
          if(!/(?:історичний виїзд|імпортовано з локального roundup|фото\s+(?:залишилися|залишились)\s+локально|локальних фото\s*:)/i.test(safeText(visit.note)))continue;
          const photos=await localPhotosForVisit(visit,Promise.resolve(local));
          if(!photos.length){unmatched++;continue;}
          let known;try{known=new Set(((await api("GET","/v1/visits/"+visit.id+"/photos",undefined,true)).photos||[]).map(p=>p.id));}catch(error){if(!error.status||error.status===401||error.status===429||error.status>=500)throw error;failed++;continue;}
          for(const photo of photos){
            if(!current())throw Error("Змінено акаунт або проєкт.");
            try{
              const {hash,copy}=await compressedPhoto(photo.src);const photoId=await stableUuid("roundup-historical-photo-v1|"+visit.id+"|"+hash);
              if(known.has(photoId)){already++;continue;}if(known.size>=12){skipped++;continue;}
              const base64=await base64Blob(copy);if(!current())throw Error("Змінено акаунт або проєкт.");
              const result=await request("photoUpload",{actorId:actor,visitId:visit.id,photoId,base64});known.add(photoId);if(result.alreadyExists)already++;else uploaded++;
            }catch(error){failed++;if(!current()||error.status===401||error.status===429||error.status===503||error.status===507)throw error;}
          }
        }
      }
    }finally{photoSyncBusy=false;lastPhotoSync="Передано: "+uploaded+" · вже є: "+already+" · помилки: "+failed+" · без однозначного зіставлення: "+unmatched+" · пропущено: "+skipped;progress(lastPhotoSync);}
  }
  function showSyncCenter(){
    state.selected=null;panel.replaceChildren();heading("Центр синхронізації");
    const info=el("p","", "Черга точок: "+queuedCount+(syncError?" · "+syncError:"")),photo=el("p","ru-cloud-muted",lastPhotoSync||"Історичні фото ще не перевірялися.");
    const retry=btn("Повторити синхронізацію точок",()=>busy(retry,async()=>{await drainQueue();info.textContent="Черга точок: "+queuedCount+(syncError?" · "+syncError:"");}));
    const upload=btn("Передати історичні фото поточного проєкту",()=>busy(upload,async()=>{if(!confirm("Передати стиснені копії історичних фотографій для доступних виїздів? Оригінали залишаються на ПК."))return;await syncHistoricalPhotos(text=>{photo.textContent=text;});}),"is-primary");
    panel.append(btn("← До об’єктів",renderSignedIn),info,retry,el("h4","","Історичні фото"),el("p","ru-cloud-muted","Передаються лише однозначно зіставлені історичні виїзди, до 12 фото/виїзд, до 300 КБ кожне. Доступ перевіряється сервером. Повторне виконання не створює копій з тим самим вмістом."),photo,upload);
  }

  async function showDashboard() {
    state.selected=null; panel.replaceChildren(); heading("Дашборд команди");
    panel.append(btn("← До об'єктів",renderSignedIn));
    const body=el("div"); panel.append(body); body.append(el("p","ru-cloud-muted","Завантаження..."));
    try {
      const d=await api("GET","/v1/dashboard");
      if(!panel.contains(body)) return;
      body.replaceChildren();
      const grid=el("div","ru-cloud-kpis");
      for(const [label,key] of [["Усі об'єкти","objects"],["GPS-точки","gps_points"],["Відвідані об'єкти","visited_objects"],["Фактичні виїзди","visits"],["Очікують призначення","pending"]]){
        const tile=el("div","ru-cloud-kpi");
        tile.append(el("small","",label),el("strong","",String(d.totals?.[key]||0)));grid.append(tile);
      }
      body.append(grid,el("h4","","Статуси об'єктів"));
      const total=Number(d.totals?.objects||0);
      for(const [key,label] of Object.entries(stages)){
        const count=Number((d.stages||[]).find(x=>x.stage===key)?.count||0);
        const row=el("div","ru-cloud-metric");
        row.append(el("span","",label),el("strong","",String(count)));
        const track=el("div","ru-cloud-track"),fill=el("div","ru-cloud-fill stage-"+key);
        fill.style.width=(total?100*count/total:0)+"%";track.append(fill);body.append(row,track);
      }
      body.append(el("h4","","Призначені точки менеджерів"));
      for(const m of d.managers||[]){
        const row=el("div","ru-cloud-metric");row.append(el("span","",m.display_name+(m.active?"":" · заблоковано")),el("strong","",m.points+" GPS / "+m.objects+" об'єктів"));body.append(row);
      }
      body.append(el("p","ru-cloud-muted","Показники спільної бази. Об'єкт з кількома відповідальними рахується один раз у загальній кількості та у кожного призначеного менеджера."));
      if(state.user?.role==="admin"){
        const usage=d.photoBudget;
        body.append(el("h4","","Хмарні фотографії · економний режим"));
        if(usage){const percent=Math.min(100,Math.round(100*usage.usedBytes/usage.limitBytes));body.append(el("p","", (usage.usedBytes/1e9).toFixed(3)+" / "+(usage.limitBytes/1e9)+" ГБ (використано або зарезервовано) · "+percent+"%"));const track=el("div","ru-cloud-track"),fill=el("div","ru-cloud-fill "+(percent>=85?"stage-follow_up":"stage-completed"));fill.style.width=percent+"%";track.append(fill);body.append(track);if(percent>=85)body.append(el("p","ru-cloud-overdue","Сховище наближається до внутрішнього ліміту."));}
        else body.append(el("p","ru-cloud-muted","Обсяг буде визначено при першому новому завантаженні фото."));
      }
      body.append(btn("Звіти та прострочені завдання",showReports),btn("Оновити",showDashboard));
    } catch(error){notice(error.message,true);body.replaceChildren();}
  }
  async function readPlans(month) {
    let after="",plans=[];
    for(;;){
      const r=await api("GET","/v1/plans?month="+encodeURIComponent(month)+(after?"&after="+encodeURIComponent(after):""));
      plans.push(...(r.plans||[]));
      if(!r.nextAfter||r.nextAfter===after) break;
      after=r.nextAfter;
    }
    return plans.sort((a,b)=>a.planned_date.localeCompare(b.planned_date)||a.object_title.localeCompare(b.object_title));
  }
  async function showCalendar() {
    state.selected=null; panel.replaceChildren(); heading("Календар виїздів");
    const month=field("Місяць","","month");
    month.input.value=state.calendarMonth||formDate().slice(0,7);
    const controls=el("div","ru-cloud-actions");
    controls.append(btn("← До об'єктів",renderSignedIn),btn("+ Запланувати",()=>showPlanEditor(null,state.calendarDay||formDate()),"is-primary"));
    panel.append(controls,month.wrapper);
    const body=el("div");panel.append(body);
    async function draw(){
      const chosen=month.input.value;if(!chosen)return;
      state.calendarMonth=chosen;
      body.replaceChildren(el("p","ru-cloud-muted","Завантаження календаря..."));
      try{
        const plans=await readPlans(chosen);
        if(!panel.contains(body)||month.input.value!==chosen)return;
        body.replaceChildren();
        const [year,m]=chosen.split("-").map(Number);
        const first=(new Date(year,m-1,1).getDay()+6)%7;
        const days=new Date(year,m,0).getDate();
        const calendar=el("div","ru-cloud-calendar");
        for(const weekday of ["Пн","Вт","Ср","Чт","Пт","Сб","Нд"])calendar.append(el("span","ru-cloud-weekday",weekday));
        for(let n=0;n<first;n++)calendar.append(el("span"));
        const details=el("div");
        function renderDay(){
          details.replaceChildren();
          const day=state.calendarDay;
          const subset=day?plans.filter(p=>p.planned_date===day):plans;
          details.append(el("h4","",day?day:"Виїзди за місяць"));
          if(day)details.append(btn("Усі дні",()=>{state.calendarDay="";renderDay();}));
          if(!subset.length)details.append(el("p","ru-cloud-muted","На цей період виїздів немає."));
          for(const p of subset){
            const item=el("div","ru-cloud-visit");
            const overdue=p.status==="planned"&&p.planned_date<formDate();
            item.append(el("strong","",p.planned_date+" · "+p.object_title),
              el("p",overdue?"ru-cloud-overdue":"",p.manager_name+" · "+(overdue?"Прострочено":planLabels[p.status]||p.status)+(p.note?"\n"+p.note:"")));
            const row=el("div","ru-cloud-actions");
            row.append(btn("Картка об'єкта",()=>openObject(p.object_id)));
            if(p.status==="planned"){
              row.append(btn("Редагувати",()=>showPlanEditor(p.object_id,p.planned_date,p)));
              for(const [status,label] of [["done","Виконано"],["cancelled","Скасувати"]]){
                const action=btn(label,()=>busy(action,async()=>{
                  if(status==="cancelled"&&!window.confirm("Скасувати запланований виїзд?"))return;
                  await api("PATCH","/v1/plans/"+p.id,{status,expectedRevision:p.revision});
                  await draw();
                }));
                row.append(action);
              }
            }
            item.append(row);details.append(item);
          }
        }
        if(!state.calendarDay.startsWith(chosen+"-"))state.calendarDay="";
        for(let d=1;d<=days;d++){
          const date=chosen+"-"+String(d).padStart(2,"0");
          const active=plans.filter(p=>p.planned_date===date&&p.status==="planned").length;
          const cell=btn("",()=>{state.calendarDay=date;for(const x of calendar.querySelectorAll(".is-selected"))x.classList.remove("is-selected");cell.classList.add("is-selected");renderDay();},"ru-cloud-day");
          cell.append(el("strong","",String(d)));if(active)cell.append(el("small","",active+" виїзд."));
          if(date===state.calendarDay)cell.classList.add("is-selected");calendar.append(cell);
        }
        body.append(calendar,details);renderDay();
      }catch(error){if(panel.contains(body)){notice(error.message,true);body.replaceChildren();}}
    }
    month.input.addEventListener("change",()=>{state.calendarDay="";void draw();});await draw();
  }
  async function showPlanEditor(objectId,date,plan=null,returnToObject=false) {
    panel.replaceChildren();heading(plan?"Редагувати виїзд":"Запланувати виїзд");
    if(returnToObject)shade.classList.add("ru-cloud-object-window");
    const object=el("select"); object.setAttribute("aria-label","Об'єкт");object.append(new Option("Оберіть об'єкт",""));
    for(const o of state.objects)object.append(new Option(o.title,o.id));
    object.value=objectId||""; if(plan||returnToObject)object.disabled=true;
    const day=field("Дата виїзду","","date");day.input.value=date||formDate();
    const manager=el("select");manager.setAttribute("aria-label","Відповідальний");
    const note=el("textarea");note.placeholder="Мета виїзду / коментар";note.value=plan?.note||"";
    panel.append(el("h4","","Об'єкт"),object,day.wrapper,el("h4","","Відповідальний"),manager,note);
    const save=btn(plan?"Зберегти":"Запланувати",()=>busy(save,async()=>{
      if(!object.value||!manager.value)throw new Error("Оберіть об'єкт і відповідального");
      const payload={plannedDate:day.input.value,managerId:manager.value,note:note.value};
      if(plan)await api("PATCH","/v1/plans/"+plan.id,{...payload,expectedRevision:plan.revision});
      else await api("POST","/v1/objects/"+object.value+"/plans",payload);
      state.calendarMonth=day.input.value.slice(0,7);state.calendarDay=day.input.value;
      if(returnToObject){state.objectTab="plans";openObject(objectId,false);}else await showCalendar();
      notice("План виїзду збережено.");
    }),"is-primary");
    panel.append(save,btn(returnToObject?"← До об’єкта":"← До календаря",returnToObject?()=>openObject(objectId,false):showCalendar));
    let generation=0;
    async function fillManagers(){
      const g=++generation;
      manager.replaceChildren(new Option(state.user?.display_name||"Я",state.user?.id||""));
      save.disabled=true;
      try{
        if(state.user?.role==="admin"&&object.value){
          const response=await api("GET","/v1/objects/"+object.value+"/assignments");
          if(g!==generation||!panel.contains(manager))return;
          for(const u of response.assignments||[])if(u.active!==0)manager.append(new Option(u.display_name,u.id));
          if(!plan&&response.responsibleId&&Array.from(manager.options).some(o=>o.value===response.responsibleId))manager.value=response.responsibleId;
        }
        if(plan&&Array.from(manager.options).some(o=>o.value===plan.manager_id))manager.value=plan.manager_id;
      }catch(error){notice(error.message,true);}
      finally{if(g===generation)save.disabled=false;}
    }
    object.addEventListener("change",fillManagers);await fillManagers();
  }
  function routeChunks(items){
    const chunks=[];for(let i=0;i<items.length;i+=9)chunks.push(items.slice(i,i+9));return chunks;
  }
  function routeGoogleUrl(chunk){
    const coords=o=>Number(o.lat).toFixed(6)+","+Number(o.lon).toFixed(6);
    const params=new URLSearchParams({api:"1",destination:coords(chunk.at(-1)),travelmode:"driving"});
    if(chunk.length>1)params.set("waypoints",chunk.slice(0,-1).map(coords).join("|"));
    return "https://www.google.com/maps/dir/?"+params.toString();
  }
  function showRoute() {
    state.selected=null;panel.replaceChildren();heading("Маршрут об'їзду");
    const items=state.routeIds.map(id=>state.objects.find(o=>o.id===id)).filter(o=>o&&o.lat!=null&&o.lon!=null);
    panel.append(btn("← До об'єктів",renderSignedIn),el("p","ru-cloud-muted","Shift + клік по фіолетових спільних мітках — додати або прибрати точку. Порядок маршруту відповідає порядку вибору."));
    items.forEach((o,i)=>{
      const row=el("div","ru-cloud-metric");row.append(el("span","",(i+1)+". "+o.title),btn("×",()=>{state.routeIds=state.routeIds.filter(id=>id!==o.id);syncPins();showRoute();}));panel.append(row);
    });
    if(!items.length)panel.append(el("p","ru-cloud-muted","Виберіть точки на карті."));
    const chunks=routeChunks(items);
    if(items.length)panel.append(el("p","ru-cloud-muted","Кожна частина: Моє місцезнаходження + до 9 об’єктів (максимум 10 точок)."));
    for(const [i,chunk] of chunks.entries()){
      const a=el("a","ru-cloud-btn is-primary",(chunks.length>1?"Google Maps · частина "+(i+1):"Прокласти маршрут у Google Maps")+" · "+(chunk.length+1)+" точок");
      a.href=routeGoogleUrl(chunk);a.target="_blank";a.rel="noopener noreferrer";panel.append(a);
      panel.append(el("small","ru-cloud-muted","Моє місцезнаходження → "+chunk.map(o=>o.title).join(" → ")));
    }
    if(items.length)panel.append(el("p","ru-cloud-muted","Google Maps визначає старт при відкритті посилання. На телефоні використовуйте додаток Google Maps; мобільний браузер може обмежувати кількість зупинок."));
    if(items.length>2)panel.append(btn("Оптимізувати порядок",()=>{state.routeIds=optimizedRoute(items).map(o=>o.id);syncPins();showRoute();},"is-primary"));
    if(items.length>1)panel.append(el("p","ru-cloud-muted","Відстань між об’єктами по прямій: "+(routeLength(items)/1000).toFixed(1)+" км (без поточного місцезнаходження). Дорожній маршрут розраховує Google Maps."));
    panel.append(btn("Очистити маршрут",()=>{state.routeIds=[];syncPins();showRoute();}),btn("Повернутися до карти",closePanel));
  }

  function showCreateObject() {
    panel.replaceChildren();
    heading("Новий спільний об'єкт");
    const title = field("Назва", "Наприклад, Гаражні ворота · Львів");
    const lat = field("Широта (необов'язково)", "49.8397", "number");
    const lon = field("Довгота (необов'язково)", "24.0297", "number");
    lat.input.step = "any"; lon.input.step = "any";
    panel.append(title.wrapper, lat.wrapper, lon.wrapper);
    const actions = el("div", "ru-cloud-actions");
    actions.append(btn("← Назад", renderSignedIn));
    const create = btn("Зберегти об'єкт", () => busy(create, async () => {
      const payload = { title: title.input.value.trim() };
      if (lat.input.value || lon.input.value) {
        payload.lat = lat.input.value ? Number(lat.input.value) : null;
        payload.lon = lon.input.value ? Number(lon.input.value) : null;
      }
      if(payload.lat!=null&&payload.lon!=null){const close=state.objects.filter(o=>distance(payload.lat,payload.lon,o.lat,o.lon)<=35);if(close.length&&!confirm("Поруч уже є "+close.length+" об’єкт(ів): "+close.slice(0,4).map(o=>o.title).join(", ")+". Створити окремий об’єкт?"))return;}
      await api("POST", "/v1/objects", payload);
      await loadObjects(); renderSignedIn(); notice("Об'єкт створено. Керівник призначить відповідальних.");
    }), "is-primary");
    actions.append(create); panel.append(actions);
  }
  function showEditProfile(u,self) {
    panel.replaceChildren(); heading(self ? "Мій профіль" : "Редагувати менеджера");
    const name = field("Ім'я", "Ім'я у спільній базі"); name.input.value = u.display_name || "";
    name.input.maxLength = 100;
    panel.append(name.wrapper);
    const login = field("Логін", "Логін для входу");
    login.input.value = u.login || ""; login.input.maxLength = 80;
    const current = field("Поточний пароль (тільки для зміни логіна)","","password");
    if (u.login) {
      panel.append(login.wrapper);
      if (self) panel.append(current.wrapper);
    } else panel.append(el("p","ru-cloud-muted","Щоб редагувати логін, спочатку налаштуйте пароль."));
    const save = btn("Зберегти зміни",()=>busy(save,async()=>{
      const payload = {displayName:name.input.value.trim()};
      if (u.login) {
        payload.login=login.input.value.trim();
        if (!payload.login) throw new Error("Вкажіть логін");
        if (self) payload.currentPassword=current.input.value;
      }
      const result = await api("PATCH",self ? "/v1/me" : "/v1/users/"+u.id+"/profile",payload);
      current.input.value="";
      if (self) state.user=result.user;
      await loadObjects();
      if (self) renderSignedIn(); else showManagers();
      notice("Профіль збережено.");
    }),"is-primary");
    panel.append(save,btn("← Назад",self ? renderSignedIn : showManagers));
  }
  function showChangePassword() {
    panel.replaceChildren(); heading("Змінити пароль");
    const login = field("Логін (для переходу зі старого ключа)", "director");
    const current = field("Поточний пароль (якщо вже є)", "", "password");
    const password = field("Новий пароль", "Мінімум 12 символів", "password");
    panel.append(login.wrapper,current.wrapper,password.wrapper);
    const save = btn("Зберегти пароль", () => busy(save, async () => {
      const result = await api("POST","/v1/me/password",{login:login.input.value.trim(),currentPassword:current.input.value,password:password.input.value});
      password.input.value = ""; current.input.value = "";
      await request("logout"); state.user=null; state.objects=[]; state.selected=null; syncPins();
      renderSignedOut(); notice("Пароль збережено. Увійдіть з логіном " + result.login);
    }),"is-primary");
    panel.append(save,btn("← Назад",renderSignedIn));
  }
  function showManagers() {
    panel.replaceChildren(); heading("Менеджери команди");
    panel.append(btn("← Назад",renderSignedIn),btn("+ Менеджер",showCreateManager,"is-primary"));
    for (const u of state.users) {
      const group = el("div","ru-cloud-detail");
      group.append(el("strong","",u.display_name + " · " + (u.login || "старий ключ") + (u.active ? "" : " · заблоковано")));
      const toggle = btn(u.active ? "Заблокувати" : "Розблокувати", () => busy(toggle,async () => {
        await api("PATCH","/v1/users/"+u.id,{active:!u.active}); await loadObjects(); showManagers();
      }));
      group.append(btn("Редагувати",()=>showEditProfile(u,false)),toggle,btn("Встановити новий пароль",()=>showManagerPassword(u))); panel.append(group);
    }
  }
  function showManagerPassword(u) {
    panel.replaceChildren(); heading("Пароль: " + u.display_name);
    const login = field("Логін", "manager01"); login.input.value = u.login || ""; login.input.readOnly=!!u.login;
    const password = field("Новий пароль", "Мінімум 12 символів","password");
    panel.append(login.wrapper,password.wrapper);
    const save=btn("Зберегти",()=>busy(save,async()=>{
      await api("POST","/v1/users/"+u.id+"/password",{login:login.input.value.trim(),password:password.input.value});
      password.input.value=""; await loadObjects(); showManagers(); notice("Пароль змінено. Попередні сесії відкликано.");
    }),"is-primary");
    panel.append(save,btn("← Назад",showManagers));
  }
  function showCreateManager() {
    panel.replaceChildren(); heading("Новий менеджер");
    const name = field("Ім'я менеджера","Наприклад, Олег Львів");
    const login = field("Логін","manager01");
    const password = field("Пароль","Мінімум 12 символів","password");
    panel.append(name.wrapper,login.wrapper,password.wrapper);
    const create = btn("Створити менеджера",()=>busy(create,async()=>{
      await api("POST","/v1/users",{displayName:name.input.value.trim(),role:"manager",login:login.input.value.trim(),password:password.input.value});
      password.input.value=""; await loadObjects(); showManagers(); notice("Менеджера створено. Передайте логін та пароль приватно.");
    }),"is-primary");
    panel.append(create,btn("← Назад",showManagers));
  }
  function openObject(id,resetTab=true) {
    if(resetTab)state.objectTab="overview";
    state.selected=id;
    if(!state.opened){state.opened=true;document.body.append(shade);}
    renderSignedIn();
  }
  async function renderObjectDetails() {
    const id = state.selected;
    const obj = state.objects.find(o => o.id === id);
    if (!obj) { state.selected = null; renderSignedIn(); return; }
    const nav=el("div","ru-cloud-actions");
    nav.append(btn("← Усі об'єкти",()=>{state.selected=null;renderSignedIn();}),btn("До карти",closePanel));
    if(obj.lat!=null&&obj.lon!=null){
      const link=el("a","ru-cloud-btn","Google Maps");
      link.href="https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(obj.lat+","+obj.lon);
      link.target="_blank";link.rel="noopener noreferrer";nav.append(link);
      const route=btn(state.routeIds.includes(id)?"✓ У маршруті":"+ До маршруту",()=>{
        if(state.routeIds.includes(id))state.routeIds=state.routeIds.filter(x=>x!==id);else state.routeIds.push(id);
        syncPins();route.textContent=state.routeIds.includes(id)?"✓ У маршруті":"+ До маршруту";
      });nav.append(route);
    }
    panel.append(nav,el("h3","ru-cloud-object-title",safeText(obj.title)));
    const meta=el("div","ru-cloud-object-meta");
    meta.append(el("span","","Відповідальний: "+(obj.responsible_name?(obj.responsible_name+(obj.responsible_active?"":" (заблоковано)")):"Не призначено")));
    meta.append(el("strong","",stageName(obj)),el("span","",Number(obj.visit_count||0)+" виїзд(ів)"),el("span","",obj.last_visit?"Останній: "+obj.last_visit:"Ще не відвідано"),el("span","",obj.status==="pending"?"Без призначення":"Призначено"));
    panel.append(meta);
    const localLink=btn("Локальні фото та заміри",()=>{}, "ru-cloud-local-link");
    localLink.hidden=true;panel.append(localLink);
    const localRecords=findLocalRecords(id).catch(()=>[]);
    void localRecords.then(records=>{
      if(records.length&&panel.contains(localLink)&&state.selected===id){
        localLink.hidden=false;
        localLink.addEventListener("click",()=>{closePanel();bridge.openLocalObject?.(records[0].id);});
      }
    }).catch(()=>{});
    const body=el("div","ru-cloud-detail");
    panel.append(body);body.append(el("p","ru-cloud-muted","Завантаження картки..."));
    try {
      const responses = await Promise.all([
        api("GET", "/v1/objects/" + id + "/assignments"),
        api("GET", "/v1/objects/" + id + "/visits"),
        api("GET", "/v1/objects/" + id + "/messages")
      ]);
      if (state.selected !== id || !panel.contains(body)) return;
      state.assignments = responses[0].assignments || [];
      state.responsibleId=responses[0].responsibleId??null;
      state.visits = responses[1].visits || [];
      state.messages = responses[2].messages || [];
      paintDetails(body, obj, localRecords);
    } catch (error) { if(panel.contains(body)){body.replaceChildren();body.append(btn("Повторити",()=>openObject(id,false)));notice(error.message,true);} }
  }

  // Match the visit, not just the location: several visits may have different photos.
  async function localPhotosForVisit(visit, records) {
    const candidates=await records;
    const project=String(bridge.state.currentProjectId||"default").slice(0,100);
    const matching=await Promise.all(candidates.map(async record=>{
      const payload=await payloadFor(record,project).catch(()=>null);
      return {record,payload};
    }));
    const exact=matching.filter(({payload})=>payload&&(payload.id===visit.id||payload.visitAliases.includes(visit.id)));
    const archive=safeText(visit.note).match(/(?:^|\n)Архів:\s*([^\r\n]+)/i)?.[1]?.trim();
    const normalize=value=>safeText(value).trim().normalize("NFC").toLowerCase();
    let selected=null;
    if(exact.length===1)selected=exact[0].record;
    else if(exact.length>1)return [];
    else if(archive){
      const fromArchive=matching.filter(({record})=>normalize(record.sourceName)===normalize(archive));
      const dated=fromArchive.filter(({record})=>localDay(record)===visit.visit_date);
      if(dated.length===1)selected=dated[0].record;
      else if(!dated.length&&fromArchive.length===1&&!localDay(fromArchive[0].record))selected=fromArchive[0].record;
    }else {
      const dated=matching.filter(({record})=>localDay(record)===visit.visit_date);
      if(dated.length===1)selected=dated[0].record;
    }
    if(!selected)return [];
    // Only existing local core media URLs, or images already held by the local UI.
    return (selected.images||[]).flatMap(photo=>{
      const src=safeText(photo.src);
      let allowed=/^data:image\/(?:jpeg|png|webp|gif|bmp);base64,/i.test(src);
      try{
        const url=new URL(src,location.href);
        allowed=allowed||(url.origin===location.origin&&(/^\/api\/(?:media|photos)\//.test(url.pathname)||url.protocol==="blob:"));
      }catch{}
      if(!allowed)return [];
      const edit=photo.asset?bridge.state.library?.photoEdits?.[selected.id+"|"+photo.asset]:null;
      return [{src,note:safeText(edit?.note??photo.note).trim(),name:safeText(photo.name)}];
    });
  }
  function visitPhotoCard(visit, body, cache, immediate=false, localRecords=Promise.resolve([])) {
    const card=el("article","ru-cloud-visit ru-cloud-photo-card");
    card.append(el("strong","ru-cloud-visit-heading",visit.visit_date+" · "+visit.manager_name));
    const photos=el("div","ru-cloud-photo-list ru-cloud-gallery");
    const status=el("p","ru-cloud-muted","Завантаження фотографій…");
    card.append(status,photos);
    const lines=safeText(visit.note).split(/\r?\n/);
    const route=/^Польовий об[’'ʼ]їзд:\s*/i.test(lines[0]||"")?lines.shift():null;
    if(route)card.append(el("p","ru-cloud-visit-route",route));
    const comment=lines.join("\n").trim();
    if(comment){
      const caption=el("div","ru-cloud-photo-caption");
      caption.append(el("span","ru-cloud-photo-label","Примітка до фото / виїзду"),el("p","",comment));card.append(caption);
    }
    const current=()=>panel.contains(body)&&panel.contains(card);
    const photoPath="/v1/visits/"+visit.id+"/photos";
    function cached(path,force=false){
      if(!cache.has(path)){
        const pending=api("GET",path,undefined,force).catch(error=>{cache.delete(path);throw error;});
        cache.set(path,pending);
      }
      return cache.get(path);
    }
    let loading=false,loaded=false;
    function imageTile(src,index,note=""){
      const wrapper=el("div","ru-cloud-gallery-item");
      const tile=el("button","ru-cloud-gallery-tile");tile.type="button";
      tile.setAttribute("aria-label","Збільшити фото "+(index+1));
      const img=el("img","ru-cloud-visit-photo");img.alt="Фото "+(index+1)+" · "+visit.visit_date;img.decoding="async";
      img.src=src;tile.append(img);wrapper.append(tile);
      if(note)wrapper.append(el("p","ru-cloud-local-photo-note",note));
      tile.addEventListener("click",()=>{const enlarged=wrapper.classList.toggle("is-enlarged");tile.classList.toggle("is-enlarged",enlarged);tile.setAttribute("aria-label",(enlarged?"Зменшити":"Збільшити")+" фото "+(index+1));});
      photos.append(wrapper);
      return {wrapper,img};
    }
    async function drawLocal(){
      const local=await localPhotosForVisit(visit,localRecords);
      if(!current()||!local.length)return false;
      const checks=local.map((photo,index)=>{
        const {wrapper,img}=imageTile(photo.src,index,photo.note);
        return new Promise(resolve=>{
          let done=false;
          const finish=ok=>{if(done)return;done=true;clearTimeout(timer);if(!ok)wrapper.remove();resolve(ok);};
          const timer=setTimeout(()=>finish(false),8000);
          img.addEventListener("load",()=>finish(img.naturalWidth>0),{once:true});
          img.addEventListener("error",()=>finish(false),{once:true});
          if(img.complete)finish(img.naturalWidth>0);
        });
      });
      const results=await Promise.all(checks);
      if(!current())return false;
      if(results.every(Boolean)){
        status.textContent="Фото з локального архіву · "+results.length;
        status.hidden=false;loaded=true;return true;
      }
      if(results.some(Boolean)){
        status.textContent="Частину локальних фото не вдалося відкрити.";
        return "partial";
      }
      return false;
    }
    async function draw(force=false){
      if(loading||(!force&&loaded)||!current())return;
      loading=true;status.hidden=false;status.textContent="Завантаження фотографій…";photos.replaceChildren();
      try{
        const local=await drawLocal();
        if(!current()||local===true)return;
        if(force)cache.delete(photoPath);
        const result=await cached(photoPath,force);
        if(!current())return;
        const list=result.photos||[];
        if(!list.length){status.textContent=local==="partial"?"Показано доступні локальні фото. Решта відсутні у спільному сховищі.":/фото\s+(?:залишилися|залишились)\s+локально|локальних фото\s*:/i.test(safeText(visit.note))?"Фото залишилися в оригінальному ZIP, але цей файл не вдалося знайти або зіставити на цьому ПК.":"Фото цього виїзду відсутні.";loaded=true;return;}
        if(local==="partial")photos.replaceChildren();
        let failed=0;
        const tiles=list.map((photo,i)=>{
          const tile=el("button","ru-cloud-gallery-tile");tile.type="button";tile.disabled=true;
          tile.setAttribute("aria-label","Збільшити фото "+(i+1));tile.append(el("span","ru-cloud-muted","Фото "+(i+1)+"…"));
          photos.append(tile);return {tile,photo,i};
        });
        for(const {tile,photo,i} of tiles){
          if(!current())return;
          try{
            const data=await cached(photoPath+"/"+photo.id);
            if(!current())return;
            if(!["image/jpeg","image/png","image/webp"].includes(data.mime)||typeof data.base64!=="string")throw Error("Непідтримуване фото");
            const img=el("img","ru-cloud-visit-photo");img.alt="Фото "+(i+1)+" · "+visit.visit_date;img.decoding="async";
            img.src="data:"+data.mime+";base64,"+data.base64;
            tile.replaceChildren(img);tile.disabled=false;
            tile.addEventListener("click",()=>{const enlarged=tile.classList.toggle("is-enlarged");tile.setAttribute("aria-label",(enlarged?"Зменшити":"Збільшити")+" фото "+(i+1));});
          }catch(error){failed++;tile.replaceChildren(el("span","ru-cloud-muted","Фото не завантажено"));}
        }
        if(!current())return;
        loaded=true;status.hidden=failed===0;
        if(failed)status.textContent="Не вдалося завантажити "+failed+" фото. Спробуйте оновити.";
      }catch(error){
        if(current())status.textContent=error.message||"Не вдалося завантажити фотографії.";
      }finally{loading=false;}
    }
    const refresh=btn("↻ Оновити фото",()=>busy(refresh,()=>draw(true)));card.append(refresh);
    if(immediate)queueMicrotask(()=>void draw());
    else if(typeof IntersectionObserver==="function"){
      const observer=new IntersectionObserver(entries=>{
        if(!panel.contains(card)){observer.disconnect();return;}
        if(entries.some(e=>e.isIntersecting)){observer.disconnect();void draw();}
      },{root:panel,rootMargin:"120px"});
      queueMicrotask(()=>{if(current())observer.observe(card);else observer.disconnect();});
    }else queueMicrotask(()=>void draw());
    return card;
  }

  function paintDetails(body, obj, localRecords) {
    body.replaceChildren();
    const tabs=el("div","ru-cloud-object-tabs");tabs.setAttribute("role","tablist");body.append(tabs);
    const sections={};
    function section(key,label){const node=el("section","ru-cloud-object-section");node.setAttribute("role","tabpanel");const tab=btn(label,()=>selectTab(key));tab.setAttribute("role","tab");tabs.append(tab);body.append(node);sections[key]={node,tab};return node;}
    let plansLoaded=false,historyLoaded=false;
    function selectTab(key){state.objectTab=key;for(const [k,{node,tab}] of Object.entries(sections)){node.hidden=k!==key;tab.classList.toggle("is-active",k===key);tab.setAttribute("aria-selected",String(k===key));}if(key==="plans"&&!plansLoaded){plansLoaded=true;void drawObjectPlans();}if(key==="history"&&!historyLoaded){historyLoaded=true;void drawHistory(history,obj.id);}}
    const overview=section("overview","Об’єкт"),visits=section("visits","Виїзди ("+Number(obj.visit_count||0)+")"),plans=section("plans","Планування"),chat=section("chat","Чат ("+state.messages.length+")"),history=section("history","Журнал змін");
    const photoCache=new Map();
    if(state.visits.length){
      overview.append(el("h4","","Фото та примітка останнього виїзду"),visitPhotoCard(state.visits[0],body,photoCache,true,localRecords));
      if(state.visits.length>1)overview.append(btn("Усі фото та виїзди",()=>selectTab("visits")));
    }
    overview.append(el("h4","","Статус роботи"));
    const stage=el("select");stage.setAttribute("aria-label","Статус об’єкта");
    for(const [value,label] of Object.entries(stages))stage.append(new Option(label,value));
    stage.value=obj.crm_stage||"new";
    const stageSave=btn("Зберегти статус",()=>busy(stageSave,async()=>{
      await api("PATCH","/v1/objects/"+obj.id+"/stage",{stage:stage.value,expectedRevision:Number(obj.crm_revision||0)});
      await loadObjects();if(state.opened&&state.selected===obj.id&&panel.contains(body)){renderSignedIn();notice("Статус збережено.");}
    }));overview.append(stage,stageSave);
    overview.append(el("h4","","Назва та координати"));
    const title=field("Назва об’єкта","");title.input.value=obj.title;title.input.maxLength=160;
    const lat=field("Широта","","number"),lon=field("Довгота","","number");lat.input.step=lon.input.step="any";lat.input.value=obj.lat??"";lon.input.value=obj.lon??"";
    const saveObject=btn("Зберегти дані",()=>busy(saveObject,async()=>{
      const payload={title:title.input.value.trim(),expectedRevision:obj.revision,lat:lat.input.value===""?null:Number(lat.input.value),lon:lon.input.value===""?null:Number(lon.input.value)};
      await api("PATCH","/v1/objects/"+obj.id,payload);await loadObjects();if(state.opened&&state.selected===obj.id&&panel.contains(body)){openObject(obj.id,false);notice("Дані об’єкта збережено.");}
    }));overview.append(title.wrapper,lat.wrapper,lon.wrapper,saveObject);
    overview.append(el("h4","","Відповідальний менеджер"));
    if(state.user?.role==="admin"){
      const responsible=el("select");responsible.setAttribute("aria-label","Відповідальний менеджер");
      responsible.append(new Option("Не призначено",""));
      for(const u of state.users.filter(u=>u.active||u.id===state.responsibleId)){
        const option=new Option(u.display_name+(u.active?"":" (заблоковано)"),u.id);option.disabled=!u.active;responsible.append(option);
      }
      responsible.value=state.responsibleId||"";
      const assign=btn("Призначити відповідального",()=>busy(assign,async()=>{
        await api("PUT","/v1/objects/"+obj.id+"/responsible",{userId:responsible.value||null});
        await loadObjects();if(state.opened&&state.selected===obj.id&&panel.contains(body)){openObject(obj.id,false);notice("Відповідального менеджера збережено.");}
      }),"is-primary");
      overview.append(responsible,assign,el("p","ru-cloud-muted","Призначений менеджер отримає доступ до об’єкта. Інші менеджери з доступом залишаться без змін."));
    }else{
      const u=state.assignments.find(x=>x.id===state.responsibleId);
      overview.append(el("p","",u?u.display_name+(u.active?"":" (заблоковано)"):"Не призначено"));
    }
    overview.append(el("h4","","Менеджери з доступом"));
    if (state.user?.role === "admin") {
      const assigned = new Set(state.assignments.map(a => a.id));
      const checkboxes = [];
      for (const manager of state.users.filter(u => !!u.active)) {
        const label = el("label", "ru-cloud-check");
        const check = el("input");
        check.type = "checkbox"; check.checked = assigned.has(manager.id);
        label.append(check, el("span", "", manager.display_name));
        checkboxes.push({ id: manager.id, check }); overview.append(label);
      }
      if (!checkboxes.length) overview.append(el("p", "ru-cloud-muted", "Створіть профіль менеджера, щоб призначити доступ."));
      const save = btn("Зберегти призначення", () => busy(save, async () => {
        await api("PUT", "/v1/objects/" + obj.id + "/assignments", {
          userIds: checkboxes.filter(x => x.check.checked).map(x => x.id)
        });
        await loadObjects(); if(state.opened&&state.selected===obj.id&&panel.contains(body)){renderSignedIn();notice("Доступ менеджерів оновлено.");}
      }), "is-primary");
      overview.append(save);
    } else {
      overview.append(el("p", "ru-cloud-muted",
        state.assignments.map(x => x.display_name).join(", ") || "Призначення очікується"));
    }
    visits.append(el("h4", "", "Історія виїздів"));
    if(!state.visits.length)visits.append(el("p","ru-cloud-muted","Ще немає виїздів."));
    for (const visit of state.visits.slice(0,30)) visits.append(visitPhotoCard(visit,body,photoCache,false,localRecords));
    const day = field("Дата виїзду", "", "date");
    day.input.value = formDate();
    const note = el("textarea");
    note.rows = 3; note.placeholder = "Коментар після виїзду або з офісу";
    const add = btn("+ Додати виїзд", () => busy(add, async () => {
      await api("POST", "/v1/objects/" + obj.id + "/visits", { visitDate: day.input.value, note: note.value });
      await loadObjects(); if(state.opened&&state.selected===obj.id&&panel.contains(body)){renderSignedIn();notice("Виїзд додано.");}
    }));
    visits.append(day.wrapper, note, add);
    plans.append(el("h4","","Наступні виїзди"),btn("+ Запланувати виїзд",()=>showPlanEditor(obj.id,formDate(),null,true),"is-primary"));
    const month=field("Місяць","","month");month.input.value=state.calendarMonth||formDate().slice(0,7);plans.append(month.wrapper);
    const planList=el("div");plans.append(planList);
    async function drawObjectPlans(){
      const value=month.input.value;if(!value)return;
      planList.replaceChildren(el("p","ru-cloud-muted","Завантаження..."));
      try{
        const items=(await readPlans(value)).filter(p=>p.object_id===obj.id);
        if(!panel.contains(planList)||month.input.value!==value)return;
        planList.replaceChildren();
        if(!items.length)planList.append(el("p","ru-cloud-muted","Запланованих виїздів на цей місяць немає."));
        for(const p of items){
          const card=el("div","ru-cloud-visit");
          card.append(el("strong","",p.planned_date+" · "+p.manager_name),el("p","",(planLabels[p.status]||p.status)+(p.note?"\n"+p.note:"")));
          if(p.status==="planned"){
            card.append(btn("Редагувати",()=>showPlanEditor(obj.id,p.planned_date,p,true)));
            for(const [status,label] of [["done","Виконано"],["cancelled","Скасувати"]]){
              const action=btn(label,()=>busy(action,async()=>{if(status==="cancelled"&&!confirm("Скасувати виїзд?"))return;await api("PATCH","/v1/plans/"+p.id,{status,expectedRevision:p.revision});await drawObjectPlans();}));card.append(action);
            }
          }
          planList.append(card);
        }
      }catch(error){if(panel.contains(planList))planList.replaceChildren(el("p","ru-cloud-muted",error.message));}
    }
    month.input.addEventListener("change",drawObjectPlans);
    chat.append(el("h4", "ru-cloud-chat-anchor", "Чат по об'єкту"));
    const refresh=btn("↻ Оновити повідомлення",()=>busy(refresh,()=>refreshChat(obj.id,messages)));chat.append(refresh);
    const messages = el("div", "ru-cloud-messages");
    messages.dataset.objectId=obj.id;
    renderMessages(messages,state.messages);
    chat.append(messages); messages.scrollTop=messages.scrollHeight;
    const reply = el("textarea");
    reply.rows = 3; reply.placeholder = "Написати відповідальному менеджеру...";
    chat.append(reply);
    const send = btn("Надіслати повідомлення", () => busy(send, async () => {
      await api("POST", "/v1/objects/" + obj.id + "/messages", { body: reply.value });
      reply.value = ""; await refreshChat(obj.id,messages); notice("Повідомлення надіслано.");
    }), "is-primary");
    chat.append(send);
    selectTab(sections[state.objectTab]?state.objectTab:"overview");
  }
  function renderMessages(messages,items) {
    messages.replaceChildren();
    for (const message of items) {
      const line = el("div", "ru-cloud-message");
      line.append(el("strong", "", message.sender_name + " · " + new Date(message.created_at).toLocaleString("uk-UA")));
      line.append(el("p", "", message.body));
      messages.append(line);
    }
    if (!items.length) messages.append(el("p", "ru-cloud-muted", "Поки немає повідомлень."));
    messages.scrollTop=messages.scrollHeight;
  }
  async function refreshChat(id,messages){
    const result=await api("GET","/v1/objects/"+id+"/messages");
    if(!panel.contains(messages)||state.selected!==id)return;
    state.messages=result.messages||[];renderMessages(messages,state.messages);
  }
  function openPanel() {
    if (!state.opened) {
      state.opened = true;
      document.body.append(shade);
    }
    panel.replaceChildren();
    heading("Підключення...");
    void request("status").then(async response => {
      state.user = response.signedIn ? response.user : null;
      if (!state.user) { renderSignedOut(response.expired); return; }
      await loadObjects();void drainQueue();void pollInbox(true); renderSignedIn();
    }).catch(error => { renderSignedOut(); notice(error.message, true); });
  }

  // Same geometry and colors as native GeoZamir pins, with separate shared/local map modes.
  const mapCanvas=document.getElementById("mapCanvas"),mapArea=document.getElementById("mapArea");
  const pins=el("div","ru-cloud-pins");mapCanvas?.append(pins);
  const routeBar=el("div","ru-cloud-routebar");mapCanvas?.append(routeBar);
  const mapTools=el("div","ru-cloud-map-controls");mapTools.hidden=true;
  const mode=el("select");mode.setAttribute("aria-label","Режим карти");mode.append(new Option("Спільна карта","shared"),new Option("Локальна карта","local"));
  const manager=el("select");manager.setAttribute("aria-label","Менеджер спільної карти");
  const status=el("span","ru-cloud-sync-status");
  const heat=btn("Щільність",()=>{state.heatmap=!state.heatmap;heat.classList.toggle("is-active",state.heatmap);syncPins();});heat.setAttribute("title","Щільність відвіданих об’єктів, не GPS-треків");
  const heatLayer=el("div","ru-cloud-heat");mapCanvas?.insertBefore(heatLayer,pins);
  mapTools.append(mode,manager,heat,status);document.querySelector(".map-tools")?.prepend(mapTools);
  mode.addEventListener("change",()=>{state.mapMode=mode.value;syncPins();bridge.refresh?.();});
  manager.addEventListener("change",()=>{setManagerFilter(manager.value);});
  routeBar.addEventListener("pointerdown",e=>e.stopPropagation());
  function distance(a,b,c,d){if([a,b,c,d].some(x=>x==null||!Number.isFinite(Number(x))))return Infinity;const r=Math.PI/180,p=(c-a)*r,q=(d-b)*r;return 12742000*Math.asin(Math.min(1,Math.sqrt(Math.max(0,Math.sin(p/2)**2+Math.cos(a*r)*Math.cos(c*r)*Math.sin(q/2)**2))));}
  function managerMatches(o){return state.managerFilter==="all"|| (state.managerFilter==="unassigned"?!o.responsible_id:o.responsible_id===state.managerFilter||String(o.assigned_ids||"").split(",").includes(state.managerFilter));}
  function visibleObjects(){return state.objects.filter(o=>managerMatches(o)&&o.lat!=null&&o.lon!=null);}
  function isSharedMap(){return !!state.user&&state.mapMode==="shared";}
  function setManagerFilter(value){state.managerFilter=value;syncPins();bridge.refresh?.();}
  function populateManagers(select){
    select.replaceChildren(new Option("Усі менеджери","all"),new Option("Без відповідального","unassigned"));
    for(const u of state.users)select.append(new Option(u.display_name+(u.active?"":" · заблоковано"),u.id));
    select.value=state.managerFilter;
    if(!select.value){state.managerFilter="all";select.value="all";}
  }
  function managerDropdown(){const select=el("select");select.setAttribute("aria-label","Фільтр за менеджером");populateManagers(select);return select;}
  const palette=["#10987d","#367ec5","#ce8a2d","#c35e70","#497e99","#7f704d","#28876b","#ad5940","#5366a2"];
  function managerColor(id){if(!id)return "#80929a";let hash=0;for(const c of id)hash=(Math.imul(hash,31)+c.charCodeAt(0))>>>0;return palette[hash%palette.length];}
  function updateMapControls(){
    mapTools.hidden=!state.user;
    mode.value=state.mapMode;
    manager.hidden=!isSharedMap()||state.user?.role!=="admin";heat.hidden=!isSharedMap();
    const signature=state.users.map(u=>u.id+u.display_name+u.active).join("|");
    if(manager.dataset.signature!==signature){populateManagers(manager);manager.dataset.signature=signature;}
    manager.value=state.managerFilter;
    status.textContent=queuedCount?"Черга: "+queuedCount:draining?"Синхронізація…":syncError?"Помилка синхронізації":"Синхронізовано";
    status.title=syncError||"Нові архіви синхронізуються автоматично";
    status.classList.toggle("is-error",!!syncError);
  }
  let pinZoom=null,shownClusters=[];
  function syncPins(){
    updateMapControls();
    const shared=isSharedMap();
    mapArea?.classList.toggle("ru-cloud-shared-mode",shared);
    pins.replaceChildren();routeBar.replaceChildren();heatLayer.replaceChildren();heatLayer.hidden=!shared||!state.heatmap;
    if(!shared){pins.hidden=true;routeBar.hidden=true;return;}
    document.getElementById("mapEmpty").hidden=true;
    state.routeIds=state.routeIds.filter(id=>state.objects.some(o=>o.id===id&&o.lat!=null&&o.lon!=null));
    if(state.routeIds.length)routeBar.append(el("span","","Обрано: "+state.routeIds.length),btn("Маршрут",()=>{if(!state.opened){state.opened=true;document.body.append(shade);}showRoute();}),btn("×",()=>{state.routeIds=[];syncPins();}));
    routeBar.hidden=!state.routeIds.length;
    const groups=visibleObjects().map(obj=>({lat:Number(obj.lat),lng:Number(obj.lon),obj,key:obj.id}));
    shownClusters=bridge.clusterGps?bridge.clusterGps(groups,bridge.state.zoom):groups.map(g=>({groups:[g],lat:g.lat,lng:g.lng,isCluster:false,count:1}));
    pinZoom=bridge.state.zoom;
    for(const cluster of shownClusters){
      const objects=cluster.groups.map(g=>g.obj),obj=objects[0],selected=objects.every(o=>state.routeIds.includes(o.id));
      const pin=el("button","marker geo-marker ru-cloud-native-pin"+(cluster.isCluster?" map-cluster":Number(obj.visit_count)>1?" multiple":"")+(selected?" routed":""));
      pin.type="button";pin.style.setProperty("--roundup-manager-color",managerColor(obj.responsible_id));
      const shape=el("span","pin-shape");shape.append(el("span","pin-content",cluster.isCluster?String(cluster.count):Number(obj.visit_count)>1?String(obj.visit_count):"•"));pin.append(shape,el("span","marker-foot"));
      pin.title=cluster.isCluster?cluster.count+" об’єктів поруч":obj.title+" · "+(obj.responsible_name||"Без відповідального")+" · "+Number(obj.visit_count||0)+" виїзд(ів)";
      pin.setAttribute("aria-label",pin.title);pin.dataset.lat=cluster.lat;pin.dataset.lon=cluster.lng;
      pin.addEventListener("pointerdown",e=>e.stopPropagation());
      pin.addEventListener("click",e=>{
        e.stopPropagation();
        if(e.shiftKey){const ids=objects.map(o=>o.id);state.routeIds=state.routeIds.filter(id=>!ids.includes(id));if(!selected)state.routeIds.push(...ids);syncPins();return;}
        if(objects.length===1){openObject(obj.id);return;}
        if(bridge.state.zoom<18){bridge.state.center={lat:cluster.lat,lng:cluster.lng};bridge.state.zoom=Math.min(18,bridge.state.zoom+2);bridge.refresh?.();return;}
        if(!state.opened){state.opened=true;document.body.append(shade);}
        panel.replaceChildren();heading("Об’єкти поруч");panel.append(btn("← До карти",closePanel));
        for(const o of objects)panel.append(btn(o.title+" · "+(o.responsible_name||"Без відповідального"),()=>openObject(o.id)));
      });
      pins.append(pin);
    }
    positionPins();
  }
  function positionPins(){
    if(!isSharedMap()){pins.hidden=true;routeBar.hidden=true;heatLayer.hidden=true;return;}
    pins.hidden=!!window.RoundUpProfiles?.isDrawing?.()||!!window.RoundUpCoverage?.isDrawing?.();
    routeBar.hidden=pins.hidden||!state.routeIds.length;
    const width=mapCanvas?.clientWidth||0,height=mapCanvas?.clientHeight||0;
    heatLayer.hidden=pins.hidden||!state.heatmap;
    if(!heatLayer.hidden){const cells=new Map();for(const o of visibleObjects()){if(!Number(o.visit_count))continue;const pos=bridge.toScreen(Number(o.lat),Number(o.lon));if(!pos||!Number.isFinite(pos.x)||!Number.isFinite(pos.y)||pos.x<0||pos.y<0||pos.x>width||pos.y>height)continue;const x=Math.floor(pos.x/55)*55+27,y=Math.floor(pos.y/55)*55+27,key=x+"|"+y;const cell=cells.get(key)||{x,y,count:0};cell.count+=Number(o.visit_count);cells.set(key,cell);}heatLayer.replaceChildren();const max=Math.max(1,...Array.from(cells.values(),v=>v.count));for(const cell of cells.values()){const dot=el("span","ru-cloud-heat-dot");dot.style.left=cell.x+"px";dot.style.top=cell.y+"px";dot.style.opacity=String(.18+.62*Math.sqrt(cell.count/max));heatLayer.append(dot);}}
    for(const pin of pins.children){const screen=bridge.toScreen(Number(pin.dataset.lat),Number(pin.dataset.lon));const visible=screen&&Number.isFinite(screen.x)&&Number.isFinite(screen.y)&&screen.x>=-35&&screen.y>=-35&&screen.x<=width+35&&screen.y<=height+45;pin.hidden=!visible;if(visible){pin.style.left=screen.x+"px";pin.style.top=screen.y+"px";}}
  }
  function mapChanged(){if(!isSharedMap())return;if(pinZoom!==bridge.state.zoom)syncPins();else positionPins();}
  Object.assign(window.RoundUpCloud,{isSharedMap,visibleGps:()=>visibleObjects().map(o=>({lat:Number(o.lat),lng:Number(o.lon)})),mapChanged});
  setInterval(mapChanged,550);

  // On native startup, automatically show all server-authorized cloud objects.
  // Signed-out local installations remain purely offline without prompts.
  if (native) {
    void request("status").then(async response => {
      if (response.signedIn) {
        state.user = response.user;
        await loadObjects();void drainQueue();void pollInbox(true);
      } else if(!response.localOnly) openPanel();
    }).catch(() => { /* an unavailable cloud never blocks original RoundUp startup */ });
  }

  // Refresh authorized cloud objects and revocations while the app stays open.
  // Local ZIP/route renderers are not affected by network outages.
  let refreshingObjects = false, lastObjectRefresh=0;
  setInterval(async () => {
    if (!state.user || refreshingObjects || Date.now()-lastObjectRefresh<(document.hidden?300000:120000)) return;
    lastObjectRefresh=Date.now();refreshingObjects = true;
    try { await loadObjects(); }
    catch (error) {
      if(error.status===401||error.status===403){state.user=null;state.objects=[];state.users=[];state.selected=null;state.routeIds=[];syncPins();if(state.opened)renderSignedOut(true);}
      /* retain the last known map during a network outage, not after explicit revocation */
    }
    finally { refreshingObjects = false; }
  }, 30000);

  setInterval(()=>void pollInbox(),10000);
  document.addEventListener("visibilitychange",()=>{if(!document.hidden)void pollInbox(true);});
  window.addEventListener("online",()=>void pollInbox(true));
})();
