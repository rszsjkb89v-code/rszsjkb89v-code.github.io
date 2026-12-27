/*
 * Offline worker. This file is meant never to change: the game's files are
 * listed in precache.json and kept in one cache per version. A small "meta"
 * cache says which version is in use. A new version is fetched only when the
 * page asks, checked complete, and only then put in use.
 */
const ROOT = new URL('./', self.location.href).href;
const SCOPE = 'game-cache:' + new URL(ROOT).pathname + ':';
const META = SCOPE + 'meta';
const name = (v) => SCOPE + 'v:' + v;
const url = (p) => new URL(p, ROOT).href;

async function current() {
  const r = await (await caches.open(META)).match(url('__current'));
  return r ? r.json() : null;
}
async function fetchList() {
  const r = await fetch(url('precache.json'), { cache: 'no-store' });
  if (!r.ok) throw new Error('list ' + r.status);
  return r.json();
}
async function complete(list) {
  const c = await caches.open(name(list.version));
  let missing = 0;
  for (const f of list.files) if (!(await c.match(url(f.path)))) missing++;
  return missing;
}
const hex = async (buf) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
async function install(list) {
  const c = await caches.open(name(list.version));
  for (const f of list.files) {
    if (await c.match(url(f.path))) continue;
    const r = await fetch(url(f.path), { cache: 'no-store' });
    if (!r.ok) throw new Error(f.path + ' ' + r.status);
    const body = await r.arrayBuffer();
    // The hash guards against a file from another version arriving mid-deploy.
    if ((await hex(body)) !== f.sha256) throw new Error(f.path + ' changed');
    // Store a clean copy: Safari refuses to serve a redirected response to a page load.
    await c.put(url(f.path), new Response(body, { status: 200, headers: { 'Content-Type': r.headers.get('Content-Type') || 'application/octet-stream' } }));
  }
  if (await complete(list)) throw new Error('incomplete');
  await (await caches.open(META)).put(url('__current'), new Response(JSON.stringify(list)));
  for (const k of await caches.keys()) if (k.startsWith(SCOPE) && k !== META && k !== name(list.version)) await caches.delete(k);
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => { if (!(await current())) await install(await fetchList()); await self.skipWaiting(); })());
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(ROOT)) return;
  e.respondWith((async () => {
    const list = await current();
    const u = new URL(e.request.url);
    u.search = ''; u.hash = '';
    if (list) {
      const c = await caches.open(name(list.version));
      const hit = await c.match(u.href === ROOT ? url('index.html') : u.href);
      if (hit) return hit;
      if (list.files.some((f) => url(f.path) === u.href) || u.href === ROOT) return fetch(e.request);
      if (e.request.mode === 'navigate') return (await c.match(url('index.html'))) || Response.error();
      // Not part of the game: answered here, so nothing leaves the device.
      return new Response('', { status: 404 });
    }
    return fetch(e.request);
  })());
});

self.addEventListener('message', (e) => {
  const port = e.ports[0];
  const work = async () => {
    const list = await current();
    switch (e.data.type) {
      case 'status': {
        if (!list) return { ok: false, error: 'none' };
        const missing = await complete(list);
        return { ok: missing === 0, version: list.version, missing, total: list.files.length };
      }
      case 'repair': {
        // Files went missing. The live version is the only complete source.
        const l = await fetchList(); await install(l); return { ok: true, version: l.version };
      }
      case 'check': return { ok: true, version: (await fetchList()).version };
      case 'install': { const l = await fetchList(); await install(l); return { ok: true, version: l.version }; }
    }
    return { ok: false };
  };
  e.waitUntil(work().catch((x) => ({ ok: false, error: String(x) })).then((r) => port.postMessage(r)));
});
