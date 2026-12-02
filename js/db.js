// IndexedDB storage. Card records hold text fields plus a small thumbnail;
// full-size photos are Blobs in a separate store keyed "<id>:front" / "<id>:back".
const DB_NAME = "cards-db";
const VERSION = 2;
let dbp;

export function dataURLtoBlob(url) {
  const [head, b64] = url.split(",");
  const type = (head.match(/data:([^;]+)/) || [])[1] || "image/jpeg";
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new Blob([buf], { type });
}

export function blobToDataURL(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

function open() {
  return (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, VERSION);
    r.onupgradeneeded = e => {
      const db = r.result, tx = r.transaction;
      if (!db.objectStoreNames.contains("cards")) db.createObjectStore("cards", { keyPath: "id" });
      if (!db.objectStoreNames.contains("photos")) db.createObjectStore("photos");
      if (e.oldVersion === 1) {
        // v1 kept the photo as a base64 data URL inside the card; move it out as a Blob.
        const cs = tx.objectStore("cards"), ps = tx.objectStore("photos");
        cs.openCursor().onsuccess = ev => {
          const cur = ev.target.result;
          if (!cur) return;
          const v = cur.value;
          if (typeof v.photo === "string" && v.photo.startsWith("data:image/")) {
            ps.put(dataURLtoBlob(v.photo), v.id + ":front");
            v.hasFront = true;
            v.needThumb = true;
          }
          delete v.photo;
          cur.update(v);
          cur.continue();
        };
      }
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}

async function run(stores, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(stores, mode);
    let out;
    const req = fn(...[].concat(stores).map(s => t.objectStore(s)));
    if (req && "onsuccess" in req) req.onsuccess = () => (out = req.result);
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}

export const allCards = () => run("cards", "readonly", s => s.getAll());
export const putCard = c => run("cards", "readwrite", s => { s.put(c); });
export const getPhoto = key => run("photos", "readonly", s => s.get(key));
export const putPhoto = (key, blob) => run("photos", "readwrite", s => { s.put(blob, key); });
export const delPhoto = key => run("photos", "readwrite", s => { s.delete(key); });
export const deleteCard = id => run(["cards", "photos"], "readwrite", (cs, ps) => {
  cs.delete(id); ps.delete(id + ":front"); ps.delete(id + ":back");
});
export const photoBytes = async () => {
  const all = await run("photos", "readonly", s => s.getAll());
  return { count: all.length, bytes: all.reduce((n, b) => n + (b?.size || 0), 0) };
};
export const clearAll = () => run(["cards", "photos"], "readwrite", (cs, ps) => { cs.clear(); ps.clear(); });
