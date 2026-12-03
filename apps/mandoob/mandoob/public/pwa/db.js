// Small promise wrapper over IndexedDB. All app data lives here, so the app works offline
// and survives restarts. Stores:
//   kv         settings: device id, csrf, profile, last sync, receipt counter ...
//   items      server snapshot of items (van stock, prices), key item_code
//   customers  server snapshot of customers (balances), key name
//   outbox     operations not yet confirmed by the server, key client_id
//   docs       local history of what this device recorded (receipts), key client_id

const DB_NAME = "mandoob";
const DB_VERSION = 1;
let dbp = null;

function open() {
	if (dbp) return dbp;
	dbp = new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, DB_VERSION);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
			if (!db.objectStoreNames.contains("items")) db.createObjectStore("items", { keyPath: "item_code" });
			if (!db.objectStoreNames.contains("customers")) db.createObjectStore("customers", { keyPath: "name" });
			if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "client_id" });
			if (!db.objectStoreNames.contains("docs")) db.createObjectStore("docs", { keyPath: "client_id" });
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
	return dbp;
}

function done(tx) {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
		tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
	});
}

function result(req) {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

export const db = {
	async get(store, key) {
		const d = await open();
		return result(d.transaction(store).objectStore(store).get(key));
	},
	async all(store) {
		const d = await open();
		return result(d.transaction(store).objectStore(store).getAll());
	},
	async put(store, value, key) {
		const d = await open();
		const tx = d.transaction(store, "readwrite");
		key === undefined ? tx.objectStore(store).put(value) : tx.objectStore(store).put(value, key);
		return done(tx);
	},
	async del(store, key) {
		const d = await open();
		const tx = d.transaction(store, "readwrite");
		tx.objectStore(store).delete(key);
		return done(tx);
	},
	// Several writes in one transaction: all or nothing (a sale writes outbox + docs together).
	async write(ops) {
		const d = await open();
		const stores = [...new Set(ops.map((o) => o.store))];
		const tx = d.transaction(stores, "readwrite");
		for (const o of ops) {
			const s = tx.objectStore(o.store);
			if (o.delete) s.delete(o.key);
			else if (o.key !== undefined) s.put(o.value, o.key);
			else s.put(o.value);
		}
		return done(tx);
	},
	// Replace a whole store (server snapshot) in one transaction.
	async replace(store, values) {
		const d = await open();
		const tx = d.transaction(store, "readwrite");
		const s = tx.objectStore(store);
		s.clear();
		for (const v of values) s.put(v);
		return done(tx);
	},
	async kv(key, value) {
		if (value === undefined) return this.get("kv", key);
		return this.put("kv", value, key);
	},
	async wipe() {
		const d = await open();
		const names = [...d.objectStoreNames];
		const tx = d.transaction(names, "readwrite");
		for (const n of names) tx.objectStore(n).clear();
		return done(tx);
	},
};

// Ask the browser not to evict our data under storage pressure (Chrome grants it to
// installed apps). Best effort.
export async function persist() {
	try {
		if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist();
	} catch (e) {
		/* not supported */
	}
	return false;
}
