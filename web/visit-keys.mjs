/*
 * Where a visitor's lasting keys are kept: one key for each world and signature method, filed under the address the world
 * states as its identity. web/wow-handshake.mjs (keyForVisit) makes the keys and asks for them here. A key is
 * { method, privateKey, did }.
 *
 *   get(world, method)  the key kept for that world with that method, or null
 *   all(world)          every key kept for that world
 *   keep(world, key)    keep this key, unless there is one with its method: a kept key is never replaced
 *   forget(world)       delete them; the next lasting visit there makes a new one
 *   worlds()            the worlds that have a key
 */

/** Keys for as long as the program runs. */
export function memoryKeys() {
  const kept = new Map();
  return {
    get: async (world, method) => (kept.get(world) || {})[method] || null,
    all: async (world) => Object.values(kept.get(world) || {}),
    async keep(world, key) { kept.set(world, { [key.method]: key, ...kept.get(world) }); },
    async forget(world) { kept.delete(world); },
    worlds: async () => [...kept.keys()],
  };
}

const done = (request) => new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });

/**
 * Keys in the browser's own database, for this site only. The private half is a CryptoKey that no code can copy out, but
 * code on this site can still sign with it. The browser may delete it: Safari can after seven days without a visit.
 */
export function browserKeys(name = "visit-keys") {
  let opened = null;
  const open = () => (opened = opened || (() => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    return done(request);
  })());
  const inStore = async (mode, act) => act((await open()).transaction("keys", mode).objectStore("keys"));
  const kept = (world) => inStore("readonly", (store) => done(store.get(world))).then((keys) => keys || {});
  return {
    get: async (world, method) => (await kept(world))[method] || null,
    all: async (world) => Object.values(await kept(world)),
    async keep(world, key) {
      navigator.storage?.persist?.().catch(() => {});
      // One transaction looks and stores, so two tabs cannot both be first.
      await inStore("readwrite", async (store) => done(store.put({ [key.method]: key, ...await done(store.get(world)) }, world)));
    },
    forget: (world) => inStore("readwrite", (store) => done(store.delete(world))),
    worlds: () => inStore("readonly", (store) => done(store.getAllKeys())),
  };
}
