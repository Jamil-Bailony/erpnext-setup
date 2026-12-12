// Service worker for /mandoob. Served at /mandoob-sw.js by mandoob.pwa.ServiceWorkerPage,
// which replaces __VERSION__ with a hash of the app's files, so every release installs a
// fresh cache and drops the old one.
//
// - The page /mandoob: network first (fresh session), cached copy when offline.
// - App files under /assets/mandoob/pwa/ and the map library: cache first (versioned URLs).
// - Map tiles: not cached here (the browser's own cache; tile servers forbid bulk caching).
// - Product images (/files/...): cache first, kept across versions.
// - API calls: never cached; the app keeps its data in IndexedDB.

const VERSION = "__VERSION__";
const CACHE = `mandoob-${VERSION}`;
const SHELL = "/mandoob";
const IMAGES = "mandoob-images"; // product images, kept across versions
const ASSETS = [
	`/assets/mandoob/pwa/app.js?v=${VERSION}`,
	`/assets/mandoob/pwa/db.js`,
	`/assets/mandoob/pwa/util.js`,
	`/assets/mandoob/pwa/core.js`,
	`/assets/mandoob/pwa/views.js`,
	`/assets/mandoob/pwa/map.js`,
	`/assets/frappe/js/lib/leaflet/leaflet.js`,
	`/assets/frappe/js/lib/leaflet/leaflet.css`,
	`/assets/mandoob/pwa/style.css?v=${VERSION}`,
	`/assets/mandoob/pwa/manifest.json`,
	`/assets/mandoob/pwa/icon-192.png`,
	`/assets/mandoob/pwa/icon-512.png`,
];

self.addEventListener("install", (event) => {
	event.waitUntil(
		(async () => {
			const cache = await caches.open(CACHE);
			await Promise.all(ASSETS.map((u) => cache.add(new Request(u, { cache: "reload" })).catch(() => null)));
			const page = await fetch(SHELL, { credentials: "same-origin" }).catch(() => null);
			if (page && page.ok && !page.redirected) await cache.put(SHELL, page);
			await self.skipWaiting();
		})()
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			for (const key of await caches.keys()) {
				if (key.startsWith("mandoob-") && key !== CACHE) await caches.delete(key);
			}
			await self.clients.claim();
		})()
	);
});

self.addEventListener("fetch", (event) => {
	const req = event.request;
	if (req.method !== "GET") return;
	const url = new URL(req.url);
	if (url.origin !== location.origin) return;

	if (req.mode === "navigate" && url.pathname.replace(/\/$/, "") === SHELL) {
		event.respondWith(
			(async () => {
				const cache = await caches.open(CACHE);
				try {
					const res = await fetch(req);
					if (res.ok && !res.redirected) cache.put(SHELL, res.clone());
					return res;
				} catch (e) {
					return (await cache.match(SHELL)) || Response.error();
				}
			})()
		);
		return;
	}

	// Product images: cache first, so the catalog shows them offline.
	if (url.pathname.startsWith("/files/") || url.pathname.startsWith("/private/files/")) {
		event.respondWith(
			(async () => {
				const cache = await caches.open(IMAGES);
				const hit = await cache.match(req);
				if (hit) return hit;
				try {
					const res = await fetch(req);
					if (res.ok) cache.put(req, res.clone());
					return res;
				} catch (e) {
					return Response.error();
				}
			})()
		);
		return;
	}

	if (url.pathname.startsWith("/assets/mandoob/pwa/") || url.pathname.startsWith("/assets/frappe/js/lib/leaflet/")) {
		event.respondWith(
			(async () => {
				const cache = await caches.open(CACHE);
				const hit = await cache.match(req);
				if (hit) return hit;
				try {
					const res = await fetch(req);
					if (res.ok) cache.put(req, res.clone());
					return res;
				} catch (e) {
					return (await cache.match(req, { ignoreSearch: true })) || Response.error();
				}
			})()
		);
	}
});
