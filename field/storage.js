/* Дані не надсилаються на сервер: об'єкти, чернетка та фото зберігаються в IndexedDB. */
(() => {
  const DB_NAME = 'obizd-field-v1';
  let dbPromise;
  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('IndexedDB недоступна в цьому браузері'));
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('objects')) db.createObjectStore('objects', {keyPath:'id'});
        if (!db.objectStoreNames.contains('archives')) db.createObjectStore('archives', {keyPath:'id'});
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', {keyPath:'key'});
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Не вдалося відкрити базу даних'));
      req.onblocked = () => reject(new Error('Закрий інші вкладки цього додатка'));
    }).catch(err => {dbPromise = null; throw err;});
    return dbPromise;
  }
  async function reqStore(storeName, mode, fn) {
    const db = await open();
    return new Promise((resolve,reject) => {
      const tx = db.transaction(storeName, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error('Помилка запису в пам’ять'));
      tx.onabort = () => reject(tx.error || new Error('Запис скасовано'));
      try {const request=fn(tx.objectStore(storeName));request.onsuccess=()=>{result=request.result;};}
      catch(err){tx.abort(); reject(err);}
    });
  }
  window.ObizdStorage = {
    list:()=>reqStore('objects','readonly',s=>s.getAll()),
    put:obj=>reqStore('objects','readwrite',s=>s.put(obj)),
    remove:id=>reqStore('objects','readwrite',s=>s.delete(id)),
    archive:obj=>reqStore('archives','readwrite',s=>s.put(obj)),
    archives:()=>reqStore('archives','readonly',s=>s.getAll()),
    clearObjects:()=>reqStore('objects','readwrite',s=>s.clear()),
    getSetting:key=>reqStore('settings','readonly',s=>s.get(key)).then(row=>row?.value),
    setSetting:(key,value)=>reqStore('settings','readwrite',s=>s.put({key,value})),
  };
})();
