// State, server calls, sync, and everything derived from "server snapshot + operations not
// yet confirmed" (van stock, balances, open deliveries, returnable lines).
//
// The outbox keeps every operation until the server has it AND a later bootstrap snapshot
// includes it (status "synced" is dropped at the next refresh), so derived numbers never
// count an operation twice or miss it.

import { db, persist } from "./db.js";
import { esc, localTime, round2, stampLocation, today, toast, uuid } from "./util.js";

const API = "/api/method/mandoob.api.v1.";
export const APP_VERSION = document.documentElement.dataset.version || "dev";

export const S = {
	csrf: null,
	user: null,
	boot: null, // bootstrap payload without items/customers/deliveries
	items: [],
	customers: [],
	deliveries: [],
	outbox: [],
	docs: [],
	online: navigator.onLine,
	syncing: false,
	lastSyncOk: null,
	lastError: null,
	needLogin: false,
	noProfile: false,
	installEvt: null,
	hooks: { status() {}, refreshed() {} },
};

export const P = () => S.boot.profile;

export function money(n) {
	const p = S.boot?.currency?.precision ?? 2;
	const s = Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: p });
	return `${s} ${S.boot?.currency?.symbol || ""}`;
}
export const moneyHtml = (n) => esc(money(n));

// --- server ------------------------------------------------------------------------------------

export class ApiError extends Error {
	constructor(message, status, network = false) {
		super(message);
		this.status = status;
		this.network = network;
	}
}

function serverMessage(data) {
	try {
		if (data._server_messages) {
			return JSON.parse(data._server_messages)
				.map((m) => JSON.parse(m).message)
				.join("\n")
				.replace(/<[^>]+>/g, "");
		}
	} catch (e) {
		/* fall through */
	}
	return (data.exception || data.message || "").toString().split(":").slice(-1)[0].trim();
}

export async function call(method, args = {}, { httpMethod = "POST", retried = false } = {}) {
	let url = API + method;
	const opts = { method: httpMethod, credentials: "same-origin", headers: { Accept: "application/json" } };
	if (httpMethod === "GET") {
		const q = new URLSearchParams(args).toString();
		if (q) url += `?${q}`;
	} else {
		opts.headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
		if (S.csrf) opts.headers["X-Frappe-CSRF-Token"] = S.csrf;
		opts.body = new URLSearchParams(args).toString();
	}
	let res;
	try {
		res = await fetch(url, opts);
	} catch (e) {
		setOnline(false);
		throw new ApiError("لا يوجد اتصال بالخادم", 0, true);
	}
	setOnline(true);
	let data = {};
	try {
		data = await res.json();
	} catch (e) {
		/* not JSON */
	}
	if (res.ok) return data.message;
	const msg = serverMessage(data);
	if (res.status === 400 && /CSRF/i.test(JSON.stringify(data)) && !retried) {
		await sessionInfo();
		return call(method, args, { httpMethod, retried: true });
	}
	if (res.status === 401 || (res.status === 403 && /login|Guest/i.test(msg + (data.exc_type || "")))) S.needLogin = true;
	throw new ApiError(msg || `خطأ ${res.status}`, res.status);
}

export async function sessionInfo() {
	const info = await call("session_info", {}, { httpMethod: "GET" });
	if (!info || info.user === "Guest") {
		S.needLogin = true;
		throw new ApiError("يجب تسجيل الدخول", 403);
	}
	S.needLogin = false;
	S.csrf = info.csrf_token;
	S.user = info.user;
	S.noProfile = !info.has_profile;
	await db.kv("csrf", info.csrf_token);
	return info;
}

function setOnline(v) {
	if (S.online !== v) {
		S.online = v;
		S.hooks.status();
	}
}

// --- local data --------------------------------------------------------------------------------

export async function load() {
	const [boot, items, customers, deliveries, outbox, docs, lastSyncOk, csrf, seenDeliveries] = await Promise.all([
		db.kv("boot"), db.all("items"), db.all("customers"), db.kv("deliveries"),
		db.all("outbox"), db.all("docs"), db.kv("lastSyncOk"), db.kv("csrf"), db.kv("seenDeliveries"),
	]);
	Object.assign(S, { boot, items, customers, deliveries: deliveries || [], outbox, docs, lastSyncOk, csrf, seenDeliveries: seenDeliveries || [] });
	S.outbox.sort((a, b) => a.seq - b.seq);
	S.docs.sort((a, b) => (a.time < b.time ? 1 : -1));
}

export async function deviceId() {
	let id = await db.kv("deviceId");
	if (!id) {
		id = uuid();
		await db.kv("deviceId", id);
	}
	return id;
}

export async function setupDevice() {
	await sessionInfo();
	if (S.noProfile) return false;
	await call("register_device", { device_id: await deviceId(), label: navigator.userAgent.slice(0, 140), app_version: APP_VERSION });
	await refreshData();
	S.lastSyncOk = new Date().toISOString();
	await db.kv("lastSyncOk", S.lastSyncOk);
	persist();
	return true;
}

async function nextReceipt() {
	const prefix = S.boot.device.receipt_prefix;
	const local = Number((await db.kv("receiptSeq")) || 0);
	const seq = Math.max(local, Number(S.boot.device.last_receipt_seq || 0)) + 1;
	await db.kv("receiptSeq", seq);
	return `${prefix}-${String(seq).padStart(6, "0")}`;
}

export function offlineTooLong() {
	const max = Number(P()?.max_offline_days || 7);
	return S.lastSyncOk ? Date.now() - new Date(S.lastSyncOk).getTime() > max * 86400000 : false;
}

// Record an operation and its receipt atomically, then try to sync right away.
// Operations done at the customer: their location is checked against the shop's.
export const AT_CUSTOMER = ["invoice", "order", "delivery", "return", "payment", "visit"];
const LOCATION_OFF = {
	denied: "الموقع مقفل لهذا التطبيق. اسمح به من إعدادات المتصفح (🔒 بجانب العنوان ← الموقع).",
	unavailable: "شغّل الموقع (GPS) في الهاتف ثم حاول مرة أخرى.",
	timeout: "لم يُحدد موقعك بعد. انتظر قليلًا أو اخرج لمكان مفتوح ثم حاول مرة أخرى.",
	insecure: "تحديد الموقع يحتاج اتصالًا آمنًا (HTTPS).",
};

export async function record(type, data, docExtra = {}) {
	const geo = await stampLocation();
	if (geo.error && P()?.maps?.require_location && AT_CUSTOMER.includes(type) && !data.by_phone)
		throw new Error(LOCATION_OFF[geo.error] || LOCATION_OFF.unavailable);
	const client_id = uuid();
	const receipt_no = await nextReceipt();
	const time = localTime();
	const op = { client_id, type, receipt_no, client_time: time, data, geo };
	const seq = Date.now() * 1000 + Math.floor(Math.random() * 1000);
	const entry = { client_id, seq, op, status: "pending", error: null };
	const doc = { client_id, type, receipt_no, time, data, status: "pending", ...docExtra };
	await db.write([
		{ store: "outbox", value: entry },
		{ store: "docs", value: doc },
	]);
	S.outbox.push(entry);
	S.docs.unshift(doc);
	setTimeout(() => syncNow({ quiet: true }), 50);
	return doc;
}

// --- sync --------------------------------------------------------------------------------------

export async function refreshData() {
	const boot = await call("bootstrap", { device_id: await deviceId() });
	const { items, customers, deliveries, ...rest } = boot;
	const synced = S.outbox.filter((o) => o.status === "synced").map((o) => o.client_id);
	await db.replace("items", items);
	await db.replace("customers", customers);
	await db.write([
		{ store: "kv", key: "boot", value: rest },
		{ store: "kv", key: "deliveries", value: deliveries || [] },
		...synced.map((k) => ({ store: "outbox", delete: true, key: k })),
	]);
	Object.assign(S, { boot: rest, items, customers, deliveries: deliveries || [] });
	S.outbox = S.outbox.filter((o) => !synced.includes(o.client_id));
	const local = Number((await db.kv("receiptSeq")) || 0);
	if (rest.device.last_receipt_seq > local) await db.kv("receiptSeq", rest.device.last_receipt_seq);
	S.hooks.refreshed();
}

export async function syncNow({ quiet = false } = {}) {
	if (S.syncing || !S.boot) return;
	S.syncing = true;
	S.lastError = null;
	S.hooks.status();
	try {
		await sessionInfo();
		const device_id = await deviceId();
		const todo = S.outbox.filter((o) => o.status !== "synced");
		for (let i = 0; i < todo.length; i += 25) {
			const chunk = todo.slice(i, i + 25);
			const res = await call("sync_ops", { device_id, ops: JSON.stringify(chunk.map((o) => o.op)), app_version: APP_VERSION });
			const writes = [];
			for (const r of res.results) {
				const o = S.outbox.find((x) => x.client_id === r.client_id);
				if (!o) continue;
				o.status = r.status === "Synced" ? "synced" : r.status.toLowerCase();
				o.error = r.error || null;
				writes.push({ store: "outbox", value: o });
				const d = S.docs.find((x) => x.client_id === r.client_id);
				if (d) {
					Object.assign(d, { status: o.status, server_name: r.name || d.server_name, error: o.error });
					writes.push({ store: "docs", value: d });
				}
			}
			await db.write(writes);
		}
		await refreshData();
		S.lastSyncOk = new Date().toISOString();
		await db.kv("lastSyncOk", S.lastSyncOk);
		const problems = problemCount();
		if (problems) toast(`تمت المزامنة، ${problems} عملية تحتاج مراجعة`, "warn");
		else if (!quiet) toast("تمت المزامنة", "ok");
	} catch (e) {
		S.lastError = e.message;
		if (!quiet || !e.network) toast(e.network ? "لا يوجد اتصال، سيتم الإرسال لاحقًا" : e.message, "warn");
	} finally {
		S.syncing = false;
		S.hooks.status();
	}
}

export const pendingCount = () => S.outbox.filter((o) => o.status !== "synced").length;
export const problemCount = () => S.outbox.filter((o) => o.status === "conflict" || o.status === "failed").length;

// --- derived data ------------------------------------------------------------------------------

const ops = (type) => S.outbox.filter((o) => o.op.type === type).map((o) => o.op);

// Van stock: snapshot - invoices - deliveries + returns into the van - unloads not yet
// received by the warehouse (they left the van already).
export function vanQty() {
	const q = {};
	const add = (code, n) => (q[code] = (q[code] || 0) + n);
	for (const it of S.items) q[it.item_code] = Number(it.qty || 0);
	for (const op of [...ops("invoice"), ...ops("delivery"), ...ops("unload")]) for (const l of op.data.items) add(l.item_code, -Number(l.qty));
	if (P().returns_to_van) for (const op of ops("return")) for (const l of op.data.items) add(l.item_code, Number(l.qty));
	for (const r of S.boot.stock_requests || [])
		if (r.kind === "Unload" && !["Stopped", "Cancelled"].includes(r.status)) for (const l of r.items) add(l.item_code, -Math.max(0, l.qty - l.done));
	return q;
}

// Quantities sold today per item (invoices and deliveries), e.g. to refill the van.
export function soldToday() {
	const q = {};
	for (const d of todayDocs()) if (d.type === "invoice" || d.type === "delivery") for (const l of d.data.items) q[l.item_code] = (q[l.item_code] || 0) + Number(l.qty);
	return q;
}

// Route: the profile's route, with days the rep changed on this device (latest change wins).
export function routeStops() {
	const changed = {};
	for (const op of ops("route_day")) changed[op.data.day] = op.data.customers.map((c) => ({ ...c, day: op.data.day }));
	const base = (P().route || []).filter((r) => !changed[r.day]);
	return [...base, ...Object.values(changed).flat()];
}

// Money: cash the rep holds = his cash box on the server + cash in/out recorded here.
const isCash = (mode) => methodOf(mode).type === "cash";
export function cashSummary() {
	const m = S.boot.money || { held: 0, pending_handovers: [] };
	let cashIn = 0, out = 0, handed = 0;
	for (const o of S.outbox) {
		const d = o.op.data;
		const t = o.op.type;
		if (["invoice", "delivery", "order"].includes(t) && d.paid && isCash(d.method)) cashIn += Number(d.paid);
		else if (t === "payment" && isCash(d.method)) cashIn += Number(d.amount);
		else if (t === "expense") out += Number(d.amount);
		else if (t === "return" && d.refund) out += Number(d.refund);
		else if (t === "handover" && o.status !== "synced") handed += Number(d.amount);
	}
	const pending = round2(m.pending_handovers.reduce((s, h) => s + h.amount, 0) + handed);
	const held = round2(Number(m.held || 0) + cashIn - out);
	return { held, pending, inHand: round2(held - pending), own: !!m.own_cash_box, canHandOver: !!m.can_hand_over, list: m.pending_handovers };
}

// Orders this rep took: from the server, plus those recorded here and not yet in the snapshot.
export function myOrders() {
	const list = [...(S.boot.my_orders || [])];
	const known = new Set(list.map((o) => o.client_id).filter(Boolean));
	for (const o of S.outbox)
		if (o.op.type === "order" && !known.has(o.client_id)) {
			const d = S.docs.find((x) => x.client_id === o.client_id);
			list.unshift({ name: null, client_id: o.client_id, receipt_no: o.op.receipt_no, customer_name: d?.customer_name || "", date: o.op.client_time.slice(0, 10),
				delivery_date: o.op.data.delivery_date, total: o.op.data.total, advance_left: Number(o.op.data.paid || 0), local: o.status });
		}
	return list;
}

// Van requests: from the server, plus those recorded here and not yet in the snapshot.
export function stockRequests() {
	const list = [...(S.boot.stock_requests || [])];
	const known = new Set(list.map((r) => r.client_id).filter(Boolean));
	for (const o of S.outbox)
		if ((o.op.type === "load_request" || o.op.type === "unload") && !known.has(o.client_id))
			list.unshift({ name: null, client_id: o.client_id, receipt_no: o.op.receipt_no, kind: o.op.type === "unload" ? "Unload" : "Load",
				date: o.op.client_time.slice(0, 10), for_date: o.op.data.date || o.op.client_time.slice(0, 10), status: "local", done_pct: 0,
				items: o.op.data.items.map((l) => ({ ...l, done: 0 })), local: o.status });
	return list;
}

export const sellable = () => S.items.filter((i) => !i.is_template);
export const itemByCode = (code) => S.items.find((i) => i.item_code === code);
export const variantsOf = (template) => S.items.filter((i) => i.variant_of === template);
export const findByBarcode = (code) => sellable().find((i) => (i.barcodes || []).includes(code) || i.item_code === code);

// Customers with balances, locations and contact changes made on this device.
// Key: server name, or "new:<client_id>" for one created here and not yet in the snapshot.
export function customerList() {
	const list = new Map();
	const byClient = {};
	for (const c of S.customers) {
		const row = { ...c, key: c.name };
		list.set(row.key, row);
		if (c.client_id) byClient[c.client_id] = row;
	}
	for (const op of ops("customer")) {
		if (byClient[op.client_id]) continue;
		const d = op.data;
		const row = {
			key: `new:${op.client_id}`, name: null, client_id: op.client_id, customer_name: d.customer_name, mobile: d.mobile,
			address: d.address, lat: d.lat || null, lng: d.lng || null, balance: 0, credit_limit: 0, invoices: [], isNew: true,
		};
		list.set(row.key, row);
		byClient[op.client_id] = row;
	}
	const find = (d) => (d.customer ? list.get(d.customer) : byClient[d.customer_client_id]);
	for (const o of S.outbox) {
		const d = o.op.data;
		const c = find(d);
		if (!c) continue;
		if (o.op.type === "invoice" || o.op.type === "delivery") c.balance = round2(c.balance + Number(d.total) - Number(d.paid || 0));
		else if (o.op.type === "payment") c.balance = round2(c.balance - Number(d.amount));
		else if (o.op.type === "order" && d.paid) c.balance = round2(c.balance - Number(d.paid));
		else if (o.op.type === "return") c.balance = round2(c.balance - Number(d.total) + Number(d.refund || 0));
		else if (o.op.type === "customer_update") {
			if (d.mobile) c.mobile = d.mobile;
			if (d.address != null) c.address = d.address;
			if (d.lat && d.lng) Object.assign(c, { lat: d.lat, lng: d.lng });
		} else if (o.op.type === "visit" && d.lat && d.lng && !c.lat) Object.assign(c, { lat: d.lat, lng: d.lng });
	}
	return [...list.values()].sort((a, b) => a.customer_name.localeCompare(b.customer_name, "ar"));
}

export const getCustomer = (key) => customerList().find((c) => c.key === key);
export const customerRef = (c) => (c.name ? { customer: c.name } : { customer_client_id: c.client_id });
export const isCustomerOf = (c, d) =>
	(d.customer && d.customer === c.name) || (d.customer_client_id && d.customer_client_id === c.client_id);
export const customerDocs = (c) => S.docs.filter((d) => isCustomerOf(c, d.data));

// Orders still to deliver: snapshot minus deliveries recorded here.
export function openDeliveries() {
	const done = {};
	const used = {};
	for (const op of ops("delivery")) {
		for (const l of op.data.items) done[l.so_detail] = (done[l.so_detail] || 0) + Number(l.qty);
		used[op.data.sales_order] = (used[op.data.sales_order] || 0) + Number(op.data.advance_used || 0);
	}
	return S.deliveries
		.map((o) => ({
			...o,
			advance_left: Math.max(0, round2(Number(o.advance_left || 0) - (used[o.name] || 0))),
			items: o.items.map((l) => ({ ...l, pending: round2(l.pending - (done[l.so_detail] || 0)) })).filter((l) => l.pending > 0),
		}))
		.filter((o) => o.items.length);
}

// Invoices of a customer that can take returns: synced ones from the snapshot (with server
// line ids) plus invoices recorded here; quantities already returned are subtracted.
export function returnableInvoices(c) {
	const returned = {};
	for (const op of ops("return"))
		for (const l of op.data.items) {
			const k = `${op.data.against || op.data.against_client_id}|${l.si_detail || l.item_code}`;
			returned[k] = (returned[k] || 0) + Number(l.qty);
		}
	const out = [];
	const seen = new Set();
	for (const inv of c.invoices || []) {
		if (inv.client_id) seen.add(inv.client_id);
		out.push({
			against: inv.name, label: inv.receipt_no || inv.name, date: inv.date, total: inv.total,
			lines: inv.items.map((l) => ({
				...l, left: round2(l.qty - l.returned - (returned[`${inv.name}|${l.si_detail}`] || 0)),
			})),
		});
	}
	for (const o of S.outbox) {
		if (o.op.type !== "invoice" || !isCustomerOf(c, o.op.data) || seen.has(o.client_id)) continue;
		const d = o.op.data;
		const gross = d.items.reduce((s, l) => s + l.qty * l.rate, 0);
		const factor = gross ? 1 - Number(d.discount_amount || 0) / gross : 1;
		out.push({
			against_client_id: o.client_id, label: o.op.receipt_no, date: o.op.client_time.slice(0, 10), total: d.total,
			lines: d.items.map((l) => ({
				item_code: l.item_code, item_name: l.item_name, qty: l.qty, rate: l.rate, net_rate: round2(l.rate * factor),
				left: round2(l.qty - (returned[`${o.client_id}|${l.item_code}`] || 0)),
			})),
		});
	}
	return out.filter((inv) => inv.lines.some((l) => l.left > 0));
}

// --- cart math (must match the server: line rate rounded, then qty x rate, then discount) ---------

export function lineRate(l) {
	return round2(Number(l.price) * (1 - Number(l.discount || 0) / 100));
}

export function cartTotals(lines, discountPct = 0) {
	const subtotal = round2(lines.reduce((s, l) => s + round2(l.qty * lineRate(l)), 0));
	const discount = round2((subtotal * Number(discountPct || 0)) / 100);
	return { subtotal, discount, total: round2(subtotal - discount) };
}

export const opLines = (lines) =>
	lines.filter((l) => l.qty > 0).map((l) => ({
		item_code: l.item_code, item_name: l.item_name, qty: l.qty, price: Number(l.price), discount: Number(l.discount || 0), rate: lineRate(l),
	}));

// Methods the rep may record money with; the first is the default cash.
export const methods = () => P().payment_methods?.length ? P().payment_methods : [{ mode_of_payment: P().mode_of_payment, label: "نقدًا", type: "cash", needs_reference: 0 }];
export const methodOf = (mode) => methods().find((m) => m.mode_of_payment === mode) || methods()[0];
// A transfer has a number; cash never asks for one.
export const asksRef = (m) => m.type !== "cash";
export const needsRef = (m) => m.type !== "cash" && !!m.needs_reference;

// Drafts survive leaving the screen (and app restarts).
export const draftKey = (mode, key) => `draft:${mode}:${key}`;
export async function loadDraft(mode, key) {
	return (await db.kv(draftKey(mode, key))) || { lines: [], discountPct: 0, notes: "" };
}
export const saveDraft = (mode, key, d) => db.kv(draftKey(mode, key), d);
export const dropDraft = (mode, key) => db.del("kv", draftKey(mode, key));

export const todayDocs = () => S.docs.filter((d) => d.time.startsWith(today()));
