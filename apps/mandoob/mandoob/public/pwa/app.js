// Mandoob: offline-first van sales app for ERPNext sales reps.
//
// How it works
// - Online once: the rep logs in, the device registers, and bootstrap downloads items (van
//   stock, prices) and customers (balances) into IndexedDB.
// - Offline: every sale, collection, new customer and visit is written locally as an
//   operation in the outbox, with a receipt number made on the device (PREFIX-000123).
//   Van stock and customer balances shown are the server snapshot plus every operation not
//   yet confirmed, so they stay right between syncs.
// - Online again: the outbox is sent in order (sync_ops). The server is idempotent on each
//   operation's client_id, so a resend after a dropped connection never duplicates.
//   Conflicts (e.g. van stock missing on the server) stay in the outbox, are retried at each
//   sync, and show to the rep and the manager.

import { db, persist } from "./db.js";

const API = "/api/method/mandoob.api.v1.";
const APP_VERSION = document.documentElement.dataset.version || "dev";
const $app = document.getElementById("app");

const S = {
	csrf: null,
	user: null,
	boot: null, // bootstrap payload without items/customers
	items: [], // server snapshot
	customers: [],
	outbox: [],
	docs: [],
	online: navigator.onLine,
	syncing: false,
	lastSyncOk: null,
	lastError: null,
	needLogin: false,
	noProfile: false,
	cart: [],
	toastTimer: null,
};

// ---------------------------------------------------------------------------------------------
// helpers

const esc = (s) =>
	String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function money(n) {
	const p = S.boot?.currency?.precision ?? 2;
	const v = Number(n || 0);
	const s = v.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: p });
	return `${s} ${esc(S.boot?.currency?.symbol || "")}`;
}
const qtyFmt = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 3 });
const round = (n) => Math.round(Number(n || 0) * 100) / 100;

function uuid() {
	if (crypto.randomUUID) return crypto.randomUUID();
	const b = crypto.getRandomValues(new Uint8Array(16));
	b[6] = (b[6] & 0x0f) | 0x40;
	b[8] = (b[8] & 0x3f) | 0x80;
	const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function localTime(d = new Date()) {
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const today = () => localTime().slice(0, 10);

function toast(msg, kind = "") {
	let t = document.getElementById("toast");
	if (!t) {
		t = document.createElement("div");
		t.id = "toast";
		document.body.appendChild(t);
	}
	t.className = `toast show ${kind}`;
	t.textContent = msg;
	clearTimeout(S.toastTimer);
	S.toastTimer = setTimeout(() => (t.className = "toast"), 3500);
}

const go = (hash) => (location.hash = hash);

// ---------------------------------------------------------------------------------------------
// server

class ApiError extends Error {
	constructor(message, status, network = false) {
		super(message);
		this.status = status;
		this.network = network;
	}
}

function serverMessage(data) {
	try {
		if (data._server_messages) {
			const msgs = JSON.parse(data._server_messages).map((m) => JSON.parse(m).message);
			return msgs.join("\n").replace(/<[^>]+>/g, "");
		}
	} catch (e) {
		/* fall through */
	}
	return (data.exception || data.message || "").toString().split(":").slice(-1)[0].trim();
}

async function call(method, args = {}, { httpMethod = "POST", retried = false } = {}) {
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
	// Stale CSRF token (new session): fetch a fresh one once and retry.
	if (res.status === 400 && /CSRF/i.test(JSON.stringify(data)) && !retried) {
		await sessionInfo();
		return call(method, args, { httpMethod, retried: true });
	}
	if (res.status === 401 || (res.status === 403 && /login|Guest/i.test(msg + (data.exc_type || "")))) {
		S.needLogin = true;
	}
	throw new ApiError(msg || `خطأ ${res.status}`, res.status);
}

async function sessionInfo() {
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
		renderStatus();
	}
}

// ---------------------------------------------------------------------------------------------
// local data

async function load() {
	const [boot, items, customers, outbox, docs, lastSyncOk, csrf] = await Promise.all([
		db.kv("boot"),
		db.all("items"),
		db.all("customers"),
		db.all("outbox"),
		db.all("docs"),
		db.kv("lastSyncOk"),
		db.kv("csrf"),
	]);
	Object.assign(S, { boot, items, customers, outbox, docs, lastSyncOk, csrf });
	S.outbox.sort((a, b) => a.seq - b.seq);
	S.docs.sort((a, b) => (a.time < b.time ? 1 : -1));
}

async function deviceId() {
	let id = await db.kv("deviceId");
	if (!id) {
		id = uuid();
		await db.kv("deviceId", id);
	}
	return id;
}

// Operations still counted on top of the server snapshot: everything in the outbox
// (pending, conflict, failed, and synced-but-not-yet-refreshed).
function pendingOps() {
	return S.outbox;
}

function vanQty() {
	const q = {};
	for (const it of S.items) q[it.item_code] = Number(it.qty || 0);
	for (const o of pendingOps()) {
		if (o.op.type !== "invoice") continue;
		for (const l of o.op.data.items) q[l.item_code] = (q[l.item_code] || 0) - Number(l.qty);
	}
	return q;
}

// Customers: server snapshot plus customers created on this device, with balances adjusted
// by pending invoices (unpaid part) and collections. Key: server name, or "new:<client_id>".
function customerList() {
	const list = new Map();
	const byClient = {};
	for (const c of S.customers) {
		const row = { ...c, key: c.name };
		list.set(row.key, row);
		if (c.client_id) byClient[c.client_id] = row;
	}
	for (const o of pendingOps()) {
		if (o.op.type !== "customer" || byClient[o.client_id]) continue;
		const row = {
			key: `new:${o.client_id}`,
			name: null,
			client_id: o.client_id,
			customer_name: o.op.data.customer_name,
			mobile: o.op.data.mobile,
			balance: 0,
			credit_limit: 0,
			isNew: true,
		};
		list.set(row.key, row);
		byClient[o.client_id] = row;
	}
	const find = (d) => (d.customer ? list.get(d.customer) : byClient[d.customer_client_id]);
	for (const o of pendingOps()) {
		const d = o.op.data;
		if (o.op.type === "invoice") {
			const c = find(d);
			if (c) c.balance = round(c.balance + Number(d.total) - Number(d.paid));
		} else if (o.op.type === "payment") {
			const c = find(d);
			if (c) c.balance = round(c.balance - Number(d.amount));
		}
	}
	return [...list.values()].sort((a, b) => a.customer_name.localeCompare(b.customer_name, "ar"));
}

function getCustomer(key) {
	return customerList().find((c) => c.key === key);
}

// Reference to a customer inside an operation.
function customerRef(c) {
	return c.name ? { customer: c.name } : { customer_client_id: c.client_id };
}

async function nextReceipt() {
	const prefix = S.boot.device.receipt_prefix;
	const local = Number((await db.kv("receiptSeq")) || 0);
	const seq = Math.max(local, Number(S.boot.device.last_receipt_seq || 0)) + 1;
	await db.kv("receiptSeq", seq);
	return `${prefix}-${String(seq).padStart(6, "0")}`;
}

function offlineTooLong() {
	const max = Number(S.boot?.profile?.max_offline_days || 7);
	if (!S.lastSyncOk) return false;
	return Date.now() - new Date(S.lastSyncOk).getTime() > max * 86400000;
}

// Record an operation (and its receipt) atomically, then try to sync right away.
async function record(type, data, docExtra = {}) {
	const client_id = uuid();
	const receipt_no = await nextReceipt();
	const time = localTime();
	const op = { client_id, type, receipt_no, client_time: time, data };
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

// ---------------------------------------------------------------------------------------------
// sync

async function refreshData() {
	const boot = await call("bootstrap", { device_id: await deviceId() });
	const { items, customers, ...rest } = boot;
	// Synced operations are now inside the snapshot: drop them in the same step.
	const synced = S.outbox.filter((o) => o.status === "synced").map((o) => o.client_id);
	await db.replace("items", items);
	await db.replace("customers", customers);
	await db.write([
		{ store: "kv", key: "boot", value: rest },
		...synced.map((k) => ({ store: "outbox", delete: true, key: k })),
	]);
	S.boot = rest;
	S.items = items;
	S.customers = customers;
	S.outbox = S.outbox.filter((o) => !synced.includes(o.client_id));
	const local = Number((await db.kv("receiptSeq")) || 0);
	if (rest.device.last_receipt_seq > local) await db.kv("receiptSeq", rest.device.last_receipt_seq);
}

async function syncNow({ quiet = false } = {}) {
	if (S.syncing || !S.boot) return;
	S.syncing = true;
	S.lastError = null;
	renderStatus();
	try {
		await sessionInfo();
		const device_id = await deviceId();
		const todo = S.outbox.filter((o) => o.status !== "synced");
		for (let i = 0; i < todo.length; i += 25) {
			const chunk = todo.slice(i, i + 25);
			const res = await call("sync_ops", {
				device_id,
				ops: JSON.stringify(chunk.map((o) => o.op)),
				app_version: APP_VERSION,
			});
			const writes = [];
			for (const r of res.results) {
				const o = S.outbox.find((x) => x.client_id === r.client_id);
				if (!o) continue;
				o.status = r.status === "Synced" ? "synced" : r.status.toLowerCase();
				o.error = r.error || null;
				writes.push({ store: "outbox", value: o });
				const d = S.docs.find((x) => x.client_id === r.client_id);
				if (d) {
					d.status = o.status;
					d.server_name = r.name || d.server_name;
					d.error = o.error;
					writes.push({ store: "docs", value: d });
				}
			}
			await db.write(writes);
		}
		await refreshData();
		S.lastSyncOk = new Date().toISOString();
		await db.kv("lastSyncOk", S.lastSyncOk);
		const problems = S.outbox.filter((o) => o.status === "conflict" || o.status === "failed").length;
		if (problems) toast(`تمت المزامنة، ${problems} عملية تحتاج مراجعة`, "warn");
		else if (!quiet) toast("تمت المزامنة", "ok");
	} catch (e) {
		S.lastError = e.message;
		if (!quiet || !e.network) toast(e.network ? "لا يوجد اتصال، سيتم الإرسال لاحقًا" : e.message, "warn");
		if (S.needLogin) route();
	} finally {
		S.syncing = false;
		renderStatus();
		if (["#/", "", "#/outbox", "#/settings"].includes(location.hash)) route();
	}
}

// ---------------------------------------------------------------------------------------------
// first run

async function setup() {
	$app.innerHTML = `<div class="center"><div class="spinner"></div><p>جارٍ التحضير…</p></div>`;
	try {
		await sessionInfo();
		if (S.noProfile) return renderNoProfile();
		await call("register_device", {
			device_id: await deviceId(),
			label: navigator.userAgent.slice(0, 140),
			app_version: APP_VERSION,
		});
		await refreshData();
		S.lastSyncOk = new Date().toISOString();
		await db.kv("lastSyncOk", S.lastSyncOk);
		await db.kv("user", S.user);
		persist();
		go("#/");
		route();
	} catch (e) {
		if (S.needLogin) return renderLogin();
		$app.innerHTML = `<div class="center"><p class="error">${esc(e.message)}</p>
			<p>يحتاج التشغيل الأول إلى اتصال بالإنترنت.</p>
			<button class="btn" data-action="retry-setup">إعادة المحاولة</button></div>`;
	}
}

function renderLogin() {
	$app.innerHTML = `<div class="center">
		<h2>مندوب</h2><p>سجّل الدخول بحسابك للمتابعة.</p>
		<a class="btn primary" href="/login?redirect-to=/mandoob">تسجيل الدخول</a>
		${S.outbox.length ? `<p class="muted">لديك ${S.outbox.length} عملية محفوظة على الجهاز، سترسل بعد تسجيل الدخول.</p>` : ""}
	</div>`;
}

function renderNoProfile() {
	$app.innerHTML = `<div class="center"><h2>مندوب</h2>
		<p>لا يوجد ملف مندوب مفعّل للمستخدم ${esc(S.user)}.</p>
		<p class="muted">اطلب من المدير إنشاء "Mandoob Profile" لحسابك ثم أعد المحاولة.</p>
		<button class="btn" data-action="retry-setup">إعادة المحاولة</button></div>`;
}

// ---------------------------------------------------------------------------------------------
// views

function shell(title, body, { back = "#/" } = {}) {
	const problems = S.outbox.filter((o) => o.status === "conflict" || o.status === "failed").length;
	const pending = S.outbox.filter((o) => o.status !== "synced").length;
	$app.innerHTML = `
	<header class="bar">
		${back ? `<a class="back" href="${back}" aria-label="رجوع">‹</a>` : `<span class="logo">مندوب</span>`}
		<h1>${esc(title)}</h1>
		<a href="#/outbox" class="status" id="status">${statusHtml(pending, problems)}</a>
	</header>
	<main>${body}</main>`;
}

function statusHtml(pending = S.outbox.filter((o) => o.status !== "synced").length, problems = 0) {
	const dot = S.syncing ? "sync" : S.online ? "on" : "off";
	const label = S.syncing ? "مزامنة…" : S.online ? "متصل" : "غير متصل";
	return `<span class="dot ${dot}"></span><span>${label}</span>${
		pending ? `<span class="badge ${problems ? "red" : ""}">${pending}</span>` : ""
	}`;
}

function renderStatus() {
	const el = document.getElementById("status");
	if (el) {
		const problems = S.outbox.filter((o) => o.status === "conflict" || o.status === "failed").length;
		el.innerHTML = statusHtml(undefined, problems);
	}
}

function viewHome() {
	const t = today();
	const mine = S.docs.filter((d) => d.time.startsWith(t));
	const sales = mine.filter((d) => d.type === "invoice");
	const salesTotal = sales.reduce((s, d) => s + Number(d.data.total), 0);
	const cashSales = sales.reduce((s, d) => s + Number(d.data.paid), 0);
	const collections = mine.filter((d) => d.type === "payment").reduce((s, d) => s + Number(d.data.amount), 0);
	const visits = mine.filter((d) => d.type === "visit").length;
	const last = S.lastSyncOk ? new Date(S.lastSyncOk).toLocaleString("ar-SY") : "—";
	const warn = offlineTooLong()
		? `<div class="alert red">مرّت أكثر من ${S.boot.profile.max_offline_days} أيام بدون مزامنة. اتصل بالإنترنت وزامن قبل البيع.</div>`
		: "";
	shell(
		S.boot.profile.full_name,
		`${warn}
		<section class="cards">
			<div class="card stat"><span>مبيعات اليوم</span><b>${money(salesTotal)}</b><small>${sales.length} فاتورة</small></div>
			<div class="card stat"><span>النقد مع المندوب</span><b>${money(cashSales + collections)}</b><small>تحصيل ${money(collections)}</small></div>
			<div class="card stat"><span>آجل اليوم</span><b>${money(salesTotal - cashSales)}</b><small>${visits} زيارة</small></div>
		</section>
		<nav class="grid">
			<a class="tile primary" href="#/customers?for=sale"><i>🧾</i>بيع جديد</a>
			<a class="tile" href="#/customers?for=collect"><i>💵</i>تحصيل</a>
			<a class="tile" href="#/customers?for=visit"><i>📍</i>زيارة</a>
			<a class="tile" href="#/new-customer"><i>➕</i>عميل جديد</a>
			<a class="tile" href="#/stock"><i>🚚</i>مخزون السيارة</a>
			<a class="tile" href="#/customers"><i>👥</i>العملاء</a>
			<a class="tile" href="#/history"><i>📋</i>عمليات اليوم</a>
			<a class="tile" href="#/settings"><i>⚙️</i>الإعدادات</a>
		</nav>
		<p class="muted small center-text">آخر مزامنة: ${last} · ${esc(S.boot.profile.warehouse)}</p>
		<button class="btn wide" data-action="sync">مزامنة الآن</button>`,
		{ back: null }
	);
}

function viewCustomers(params) {
	const purpose = params.get("for") || "";
	const titles = { sale: "اختر العميل للبيع", collect: "اختر العميل للتحصيل", visit: "اختر العميل للزيارة" };
	shell(
		titles[purpose] || "العملاء",
		`<div class="search"><input id="q" type="search" placeholder="ابحث بالاسم أو الهاتف" autocomplete="off"></div>
		<a class="btn wide ghost" href="#/new-customer?for=${esc(purpose)}">➕ عميل جديد</a>
		<ul class="list" id="list"></ul>`
	);
	const list = customerList();
	const draw = (q = "") => {
		q = q.trim().toLowerCase();
		const rows = list
			.filter((c) => !q || c.customer_name.toLowerCase().includes(q) || (c.mobile || "").includes(q))
			.slice(0, 200);
		document.getElementById("list").innerHTML =
			rows
				.map((c) => {
					const target = purpose ? `#/${purpose}/${encodeURIComponent(c.key)}` : `#/customer/${encodeURIComponent(c.key)}`;
					return `<li><a href="${target}"><div><b>${esc(c.customer_name)}</b>${c.isNew ? ' <span class="tag">جديد</span>' : ""}
					<small>${esc(c.mobile || "")}</small></div>
					<span class="${c.balance > 0 ? "debt" : "muted"}">${money(c.balance)}</span></a></li>`;
				})
				.join("") || `<li class="muted center-text">لا توجد نتائج</li>`;
	};
	draw();
	document.getElementById("q").addEventListener("input", (e) => draw(e.target.value));
}

function viewCustomer(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers");
	const docs = S.docs.filter((d) => (d.data.customer && d.data.customer === c.name) || (d.data.customer_client_id && d.data.customer_client_id === c.client_id)).slice(0, 20);
	const k = encodeURIComponent(c.key);
	const phone = (c.mobile || "").replace(/[^\d+]/g, "");
	shell(
		c.customer_name,
		`<div class="card"><div class="row"><span>الرصيد المستحق</span><b class="${c.balance > 0 ? "debt" : ""}">${money(c.balance)}</b></div>
		${c.credit_limit ? `<div class="row"><span>حد الائتمان</span><span>${money(c.credit_limit)}</span></div>` : ""}
		${phone ? `<div class="row"><a href="tel:${esc(phone)}">📞 ${esc(c.mobile)}</a><a href="https://wa.me/${esc(phone.replace(/^\+/, ""))}" target="_blank" rel="noopener">واتساب</a></div>` : ""}</div>
		<nav class="grid three">
			<a class="tile primary" href="#/sale/${k}"><i>🧾</i>بيع</a>
			<a class="tile" href="#/collect/${k}"><i>💵</i>تحصيل</a>
			<a class="tile" href="#/visit/${k}"><i>📍</i>زيارة</a>
		</nav>
		<h3>آخر العمليات على هذا الجهاز</h3>
		<ul class="list">${docs.map(docRow).join("") || `<li class="muted center-text">لا توجد عمليات</li>`}</ul>`,
		{ back: "#/customers" }
	);
}

const TYPE_AR = { invoice: "فاتورة", payment: "تحصيل", customer: "عميل جديد", visit: "زيارة" };
const STATUS_AR = { pending: "بانتظار الإرسال", synced: "تم الإرسال", conflict: "يحتاج مراجعة", failed: "خطأ" };

function docRow(d) {
	const amount = d.type === "invoice" ? d.data.total : d.type === "payment" ? d.data.amount : null;
	return `<li><a href="#/receipt/${d.client_id}"><div><b>${TYPE_AR[d.type]} ${esc(d.receipt_no)}</b>
		<small>${esc(d.customer_name || "")} · ${esc(d.time.slice(11, 16))}</small></div>
		<div class="end">${amount != null ? `<b>${money(amount)}</b>` : ""}<span class="st ${d.status}">${STATUS_AR[d.status] || d.status}</span></div></a></li>`;
}

function viewSale(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers?for=sale");
	if (offlineTooLong()) {
		toast("زامن أولًا قبل البيع", "warn");
		return go("#/");
	}
	if (S.cartFor !== key) {
		S.cart = [];
		S.cartFor = key;
	}
	const p = S.boot.profile;
	const scan = "BarcodeDetector" in window ? `<button class="icon" data-action="scan" aria-label="مسح باركود">📷</button>` : "";
	shell(
		`بيع: ${c.customer_name}`,
		`<div class="search">${scan}<input id="q" type="search" inputmode="search" placeholder="اسم الصنف أو الباركود" autocomplete="off"></div>
		<ul class="list items" id="results"></ul>
		<section class="cart" id="cart"></section>`,
		{ back: `#/customer/${encodeURIComponent(key)}` }
	);
	const stock = vanQty();
	const q = document.getElementById("q");
	const drawResults = () => {
		const term = q.value.trim().toLowerCase();
		const el = document.getElementById("results");
		if (!term) return (el.innerHTML = "");
		const rows = S.items
			.filter((i) => i.item_name.toLowerCase().includes(term) || i.item_code.toLowerCase().includes(term) || i.barcodes.includes(term))
			.slice(0, 30);
		el.innerHTML =
			rows
				.map(
					(i) => `<li><button data-action="add" data-item="${esc(i.item_code)}"><div><b>${esc(i.item_name)}</b>
					<small>متوفر ${qtyFmt(stock[i.item_code])} ${esc(i.uom)}</small></div><b>${money(i.rate)}</b></button></li>`
				)
				.join("") || `<li class="muted center-text">لا توجد نتائج</li>`;
	};
	const drawCart = () => {
		const total = round(S.cart.reduce((s, l) => s + l.qty * l.rate, 0));
		const paidDefault = S.cartPaid ?? total;
		document.getElementById("cart").innerHTML = S.cart.length
			? `<h3>الفاتورة</h3><ul class="list">${S.cart
					.map(
						(l, i) => `<li class="line"><div><b>${esc(l.item_name)}</b>
						${p.allow_rate_change ? `<input class="rate" type="number" inputmode="decimal" min="0" step="any" data-i="${i}" value="${l.rate}">` : `<small>${money(l.rate)}</small>`}</div>
						<div class="qty"><button data-action="dec" data-i="${i}">−</button>
						<input type="number" inputmode="decimal" min="0" step="any" data-i="${i}" class="q" value="${l.qty}">
						<button data-action="inc" data-i="${i}">+</button></div>
						<b class="amt">${money(l.qty * l.rate)}</b></li>`
					)
					.join("")}</ul>
				<div class="card totals">
					<div class="row"><span>الإجمالي</span><b>${money(total)}</b></div>
					<label class="row"><span>المدفوع نقدًا</span><input id="paid" type="number" inputmode="decimal" min="0" step="any" value="${round(paidDefault)}" ${p.allow_credit ? "" : "readonly"}></label>
					<div class="row"><span>المتبقي على العميل (آجل)</span><b id="rest">${money(total - paidDefault)}</b></div>
					<div class="row muted"><span>رصيد العميل بعد الفاتورة</span><span id="after">${money(c.balance + total - paidDefault)}</span></div>
				</div>
				<button class="btn primary wide big" data-action="save-sale">حفظ الفاتورة</button>`
			: `<p class="muted center-text">ابحث عن صنف أو امسح الباركود لإضافته.</p>`;
		const paid = document.getElementById("paid");
		if (paid)
			paid.addEventListener("input", () => {
				S.cartPaid = Number(paid.value || 0);
				document.getElementById("rest").textContent = money(total - S.cartPaid).replace(/&amp;/g, "&");
				document.getElementById("after").textContent = money(c.balance + total - S.cartPaid).replace(/&amp;/g, "&");
			});
	};
	S.cartPaid = null;
	const add = (code) => {
		const item = S.items.find((i) => i.item_code === code);
		if (!item) return;
		const line = S.cart.find((l) => l.item_code === code);
		const want = (line ? line.qty : 0) + 1;
		if (item.is_stock_item && want > stock[code]) return toast(`الكمية المتوفرة في السيارة ${qtyFmt(stock[code])} فقط`, "warn");
		if (line) line.qty = want;
		else S.cart.push({ item_code: code, item_name: item.item_name, qty: 1, rate: item.rate });
		S.cartPaid = null;
		q.value = "";
		drawResults();
		drawCart();
		q.focus();
	};
	S.saleAdd = add;
	q.addEventListener("input", drawResults);
	q.addEventListener("keydown", (e) => {
		if (e.key !== "Enter") return;
		const term = q.value.trim();
		const hit = S.items.find((i) => i.barcodes.includes(term) || i.item_code === term);
		if (hit) add(hit.item_code);
	});
	document.getElementById("cart").addEventListener("change", (e) => {
		const i = Number(e.target.dataset.i);
		if (Number.isNaN(i) || !S.cart[i]) return;
		const l = S.cart[i];
		if (e.target.classList.contains("q")) {
			const v = Math.max(0, Number(e.target.value || 0));
			const item = S.items.find((x) => x.item_code === l.item_code);
			if (item.is_stock_item && v > stock[l.item_code]) {
				toast(`الكمية المتوفرة في السيارة ${qtyFmt(stock[l.item_code])} فقط`, "warn");
				l.qty = stock[l.item_code];
			} else l.qty = v;
			if (!l.qty) S.cart.splice(i, 1);
		} else if (e.target.classList.contains("rate")) {
			l.rate = Math.max(0, Number(e.target.value || 0));
		}
		S.cartPaid = null;
		drawCart();
	});
	S.saleStep = (i, d) => {
		const l = S.cart[i];
		const item = S.items.find((x) => x.item_code === l.item_code);
		const v = l.qty + d;
		if (d > 0 && item.is_stock_item && v > stock[l.item_code]) return toast(`الكمية المتوفرة في السيارة ${qtyFmt(stock[l.item_code])} فقط`, "warn");
		l.qty = v;
		if (l.qty <= 0) S.cart.splice(i, 1);
		S.cartPaid = null;
		drawCart();
	};
	S.saleSave = async () => {
		const lines = S.cart.filter((l) => l.qty > 0);
		if (!lines.length) return;
		const total = round(lines.reduce((s, l) => s + l.qty * l.rate, 0));
		const paid = round(Math.min(total, Math.max(0, Number(document.getElementById("paid").value || 0))));
		if (!p.allow_credit && paid < total) return toast("البيع الآجل غير مسموح، يجب دفع كامل المبلغ", "warn");
		if (!confirm(`حفظ فاتورة بقيمة ${total.toLocaleString("en-US")}، المدفوع ${paid.toLocaleString("en-US")}؟`)) return;
		const doc = await record(
			"invoice",
			{
				...customerRef(c),
				items: lines.map((l) => ({ item_code: l.item_code, item_name: l.item_name, qty: l.qty, rate: l.rate })),
				total,
				paid,
			},
			{ customer_name: c.customer_name, balance_after: round(c.balance + total - paid) }
		);
		S.cart = [];
		S.cartFor = null;
		go(`#/receipt/${doc.client_id}`);
	};
	drawCart();
	q.focus();
}

function viewCollect(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers?for=collect");
	if (offlineTooLong()) {
		toast("زامن أولًا", "warn");
		return go("#/");
	}
	shell(
		`تحصيل: ${c.customer_name}`,
		`<div class="card"><div class="row"><span>الرصيد المستحق</span><b class="debt">${money(c.balance)}</b></div></div>
		<label class="field"><span>المبلغ المستلم</span><input id="amount" type="number" inputmode="decimal" min="0" step="any" value="${c.balance > 0 ? round(c.balance) : ""}"></label>
		<label class="field"><span>ملاحظة</span><input id="notes" type="text" maxlength="140"></label>
		<button class="btn primary wide big" data-action="save-collect">حفظ سند القبض</button>`,
		{ back: `#/customer/${encodeURIComponent(key)}` }
	);
	S.collectSave = async () => {
		const amount = round(Number(document.getElementById("amount").value || 0));
		if (amount <= 0) return toast("أدخل المبلغ", "warn");
		if (!confirm(`استلام ${amount.toLocaleString("en-US")} من ${c.customer_name}؟`)) return;
		const doc = await record(
			"payment",
			{ ...customerRef(c), amount, notes: document.getElementById("notes").value.trim() },
			{ customer_name: c.customer_name, balance_after: round(c.balance - amount) }
		);
		go(`#/receipt/${doc.client_id}`);
	};
}

function viewVisit(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers?for=visit");
	shell(
		`زيارة: ${c.customer_name}`,
		`<p>سجّل نتيجة الزيارة عندما لا يكون هناك بيع.</p>
		<div class="choices" id="outcome">
			<button class="choice selected" data-v="No Sale">لا يوجد طلب</button>
			<button class="choice" data-v="Closed">المحل مغلق</button>
		</div>
		<label class="field"><span>السبب / ملاحظة</span><input id="reason" type="text" maxlength="140" placeholder="مثال: البضاعة متوفرة، يعود الأسبوع القادم"></label>
		<label class="check"><input id="gps" type="checkbox" checked> تسجيل الموقع</label>
		<button class="btn primary wide big" data-action="save-visit">حفظ الزيارة</button>`,
		{ back: `#/customer/${encodeURIComponent(key)}` }
	);
	let outcome = "No Sale";
	document.getElementById("outcome").addEventListener("click", (e) => {
		const b = e.target.closest(".choice");
		if (!b) return;
		outcome = b.dataset.v;
		document.querySelectorAll(".choice").forEach((x) => x.classList.toggle("selected", x === b));
	});
	S.visitSave = async () => {
		let lat = null,
			lng = null;
		if (document.getElementById("gps").checked && navigator.geolocation) {
			try {
				const pos = await new Promise((res, rej) =>
					navigator.geolocation.getCurrentPosition(res, rej, { timeout: 8000, maximumAge: 300000 })
				);
				lat = pos.coords.latitude;
				lng = pos.coords.longitude;
			} catch (e) {
				/* saved without location */
			}
		}
		const doc = await record(
			"visit",
			{ ...customerRef(c), outcome, reason: document.getElementById("reason").value.trim(), lat, lng },
			{ customer_name: c.customer_name }
		);
		toast("تم حفظ الزيارة", "ok");
		go(`#/customer/${encodeURIComponent(key)}`);
		return doc;
	};
}

function viewNewCustomer(params) {
	const purpose = params.get("for") || "";
	shell(
		"عميل جديد",
		`<label class="field"><span>اسم العميل / المحل</span><input id="cname" type="text" maxlength="140" required></label>
		<label class="field"><span>رقم الهاتف</span><input id="mobile" type="tel" inputmode="tel" maxlength="20" placeholder="09xxxxxxxx"></label>
		<button class="btn primary wide big" data-action="save-customer">حفظ العميل</button>`,
		{ back: "#/customers" }
	);
	S.customerSave = async () => {
		const name = document.getElementById("cname").value.trim();
		if (!name) return toast("أدخل اسم العميل", "warn");
		if (customerList().some((c) => c.customer_name.trim() === name) && !confirm("يوجد عميل بنفس الاسم. متابعة؟")) return;
		const doc = await record("customer", { customer_name: name, mobile: document.getElementById("mobile").value.trim() }, { customer_name: name });
		const key = encodeURIComponent(`new:${doc.client_id}`);
		go(purpose ? `#/${purpose}/${key}` : `#/customer/${key}`);
	};
}

function viewStock() {
	const stock = vanQty();
	shell(
		"مخزون السيارة",
		`<div class="search"><input id="q" type="search" placeholder="ابحث" autocomplete="off"></div><ul class="list" id="list"></ul>`
	);
	const draw = (term = "") => {
		term = term.trim().toLowerCase();
		document.getElementById("list").innerHTML = S.items
			.filter((i) => i.is_stock_item && (!term || i.item_name.toLowerCase().includes(term)))
			.map(
				(i) => `<li><div class="li"><div><b>${esc(i.item_name)}</b><small>${money(i.rate)}</small></div>
				<b class="${stock[i.item_code] <= 0 ? "debt" : ""}">${qtyFmt(stock[i.item_code])} ${esc(i.uom)}</b></div></li>`
			)
			.join("");
	};
	draw();
	document.getElementById("q").addEventListener("input", (e) => draw(e.target.value));
}

function viewHistory() {
	const t = today();
	const docs = S.docs.filter((d) => d.time.startsWith(t));
	shell("عمليات اليوم", `<ul class="list">${docs.map(docRow).join("") || `<li class="muted center-text">لا توجد عمليات اليوم</li>`}</ul>`);
}

function viewOutbox() {
	const rows = S.outbox.filter((o) => o.status !== "synced");
	shell(
		"المزامنة",
		`<div class="card"><div class="row"><span>الحالة</span><b>${S.online ? "متصل" : "غير متصل"}</b></div>
		<div class="row"><span>عمليات بانتظار الإرسال</span><b>${rows.length}</b></div>
		<div class="row"><span>آخر مزامنة ناجحة</span><span>${S.lastSyncOk ? new Date(S.lastSyncOk).toLocaleString("ar-SY") : "—"}</span></div>
		${S.lastError ? `<div class="row error">${esc(S.lastError)}</div>` : ""}</div>
		<button class="btn primary wide" data-action="sync" ${S.syncing ? "disabled" : ""}>${S.syncing ? "جارٍ المزامنة…" : "مزامنة الآن"}</button>
		<ul class="list">${rows
			.map((o) => {
				const d = S.docs.find((x) => x.client_id === o.client_id) || { type: o.op.type, receipt_no: o.op.receipt_no, time: o.op.client_time, data: o.op.data, status: o.status, client_id: o.client_id };
				return docRow({ ...d, status: o.status }) + (o.error ? `<li class="error small">${esc(o.error)}</li>` : "");
			})
			.join("")}</ul>
		${rows.some((o) => o.status === "conflict") ? `<p class="muted small">العمليات التي تحتاج مراجعة يُعاد إرسالها تلقائيًا في كل مزامنة. أخبر المدير ليصحح السبب (مثل نقص مخزون السيارة في النظام).</p>` : ""}`
	);
}

function viewReceipt(cid) {
	const d = S.docs.find((x) => x.client_id === cid);
	if (!d) return go("#/");
	const p = S.boot.profile;
	const head = `<div class="r-head"><b>${esc(p.company)}</b><small>${TYPE_AR[d.type]} رقم ${esc(d.receipt_no)}</small>
		<small>${esc(d.time)}</small><small>المندوب: ${esc(p.full_name)}</small></div>
		<div class="r-row"><span>العميل</span><b>${esc(d.customer_name || "")}</b></div>`;
	let body = "";
	if (d.type === "invoice") {
		body = `<table class="r-items"><thead><tr><th>الصنف</th><th>الكمية</th><th>السعر</th><th>المبلغ</th></tr></thead><tbody>
			${d.data.items.map((l) => `<tr><td>${esc(l.item_name || l.item_code)}</td><td>${qtyFmt(l.qty)}</td><td>${qtyFmt(l.rate)}</td><td>${qtyFmt(l.qty * l.rate)}</td></tr>`).join("")}
			</tbody></table>
			<div class="r-row"><span>الإجمالي</span><b>${money(d.data.total)}</b></div>
			<div class="r-row"><span>المدفوع</span><span>${money(d.data.paid)}</span></div>
			<div class="r-row"><span>المتبقي</span><span>${money(d.data.total - d.data.paid)}</span></div>`;
	} else if (d.type === "payment") {
		body = `<div class="r-row"><span>المبلغ المستلم</span><b>${money(d.data.amount)}</b></div>${d.data.notes ? `<div class="r-row"><span>ملاحظة</span><span>${esc(d.data.notes)}</span></div>` : ""}`;
	} else if (d.type === "visit") {
		body = `<div class="r-row"><span>النتيجة</span><b>${d.data.outcome === "Closed" ? "المحل مغلق" : "لا يوجد طلب"}</b></div>`;
	}
	const bal = d.balance_after != null ? `<div class="r-row"><span>رصيد العميل</span><b>${money(d.balance_after)}</b></div>` : "";
	shell(
		"الإيصال",
		`<div class="receipt" id="receipt">${head}${body}${bal}<p class="r-foot">شكرًا لتعاملكم معنا</p></div>
		<p class="center-text"><span class="st ${d.status}">${STATUS_AR[d.status] || d.status}</span>${d.error ? `<br><small class="error">${esc(d.error)}</small>` : ""}</p>
		<div class="actions">
			<button class="btn" data-action="print">🖨️ طباعة</button>
			<button class="btn" data-action="share" data-id="${cid}">📤 مشاركة</button>
			<a class="btn primary" href="#/">تم</a>
		</div>`
	);
}

function receiptText(d) {
	const p = S.boot.profile;
	const lines = [`${p.company}`, `${TYPE_AR[d.type]} رقم ${d.receipt_no}`, d.time, `العميل: ${d.customer_name || ""}`];
	const plain = (n) => money(n).replace(/&amp;/g, "&");
	if (d.type === "invoice") {
		for (const l of d.data.items) lines.push(`${l.item_name || l.item_code}: ${qtyFmt(l.qty)} × ${qtyFmt(l.rate)} = ${qtyFmt(l.qty * l.rate)}`);
		lines.push(`الإجمالي: ${plain(d.data.total)}`, `المدفوع: ${plain(d.data.paid)}`);
	} else if (d.type === "payment") lines.push(`المبلغ المستلم: ${plain(d.data.amount)}`);
	if (d.balance_after != null) lines.push(`رصيدكم: ${plain(d.balance_after)}`);
	return lines.join("\n");
}

async function share(cid) {
	const d = S.docs.find((x) => x.client_id === cid);
	const text = receiptText(d);
	if (navigator.share) {
		try {
			return await navigator.share({ text });
		} catch (e) {
			/* cancelled */
		}
	}
	const c = customerList().find((x) => (d.data.customer && x.name === d.data.customer) || (d.data.customer_client_id && x.client_id === d.data.customer_client_id));
	const phone = (c?.mobile || "").replace(/[^\d]/g, "");
	window.open(`https://wa.me/${phone}?text=${encodeURIComponent(text)}`, "_blank", "noopener");
}

function viewSettings() {
	const b = S.boot;
	shell(
		"الإعدادات",
		`<div class="card">
			<div class="row"><span>المستخدم</span><span>${esc(b.profile.user)}</span></div>
			<div class="row"><span>الشركة</span><span>${esc(b.profile.company)}</span></div>
			<div class="row"><span>مستودع السيارة</span><span>${esc(b.profile.warehouse)}</span></div>
			<div class="row"><span>قائمة الأسعار</span><span>${esc(b.profile.price_list)}</span></div>
			<div class="row"><span>بادئة الإيصالات</span><span>${esc(b.device.receipt_prefix)}</span></div>
			<div class="row"><span>إصدار التطبيق</span><span>${esc(APP_VERSION)}</span></div>
		</div>
		<button class="btn wide" data-action="refresh">تحديث الأصناف والعملاء</button>
		<h3>ربط تيليجرام</h3>
		<p class="muted small">أرسل /start إلى بوت الشركة على تيليجرام، ثم أدخل الرمز الذي يرسله لك هنا.</p>
		<div class="search"><input id="tgcode" type="text" inputmode="numeric" maxlength="8" placeholder="رمز الربط"><button class="btn" data-action="tg-link">ربط</button></div>
		<h3>الجهاز</h3>
		<p class="muted small">تسجيل الخروج متاح فقط بعد إرسال كل العمليات.</p>
		<button class="btn wide danger" data-action="logout">تسجيل الخروج من هذا الجهاز</button>`
	);
}

// ---------------------------------------------------------------------------------------------
// barcode scanning with the camera (Chrome on Android)

async function scan() {
	let stream;
	const overlay = document.createElement("div");
	overlay.className = "scanner";
	overlay.innerHTML = `<video playsinline muted></video><button class="btn" id="scan-close">إغلاق</button>`;
	document.body.appendChild(overlay);
	const close = () => {
		stream?.getTracks().forEach((t) => t.stop());
		overlay.remove();
	};
	overlay.querySelector("#scan-close").onclick = close;
	try {
		stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
		const video = overlay.querySelector("video");
		video.srcObject = stream;
		await video.play();
		const detector = new BarcodeDetector();
		const tick = async () => {
			if (!overlay.isConnected) return;
			const codes = await detector.detect(video).catch(() => []);
			if (codes.length) {
				const code = codes[0].rawValue;
				close();
				const hit = S.items.find((i) => i.barcodes.includes(code) || i.item_code === code);
				if (hit && S.saleAdd) S.saleAdd(hit.item_code);
				else toast(`الباركود ${code} غير معروف`, "warn");
				return;
			}
			requestAnimationFrame(tick);
		};
		tick();
	} catch (e) {
		close();
		toast("تعذر فتح الكاميرا", "warn");
	}
}

// ---------------------------------------------------------------------------------------------
// actions and routing

document.addEventListener("click", async (e) => {
	const el = e.target.closest("[data-action]");
	if (!el) return;
	const a = el.dataset.action;
	if (a === "sync") return syncNow();
	if (a === "retry-setup") return setup();
	if (a === "add") return S.saleAdd?.(el.dataset.item);
	if (a === "inc") return S.saleStep?.(Number(el.dataset.i), 1);
	if (a === "dec") return S.saleStep?.(Number(el.dataset.i), -1);
	if (a === "save-sale") return S.saleSave?.();
	if (a === "save-collect") return S.collectSave?.();
	if (a === "save-visit") return S.visitSave?.();
	if (a === "save-customer") return S.customerSave?.();
	if (a === "scan") return scan();
	if (a === "print") return window.print();
	if (a === "share") return share(el.dataset.id);
	if (a === "refresh") {
		try {
			await sessionInfo();
			await refreshData();
			toast("تم التحديث", "ok");
			route();
		} catch (err) {
			toast(err.message, "warn");
		}
		return;
	}
	if (a === "tg-link") {
		const code = document.getElementById("tgcode").value.trim();
		if (!code) return;
		try {
			await sessionInfo();
			const r = await call("link_telegram", { code });
			toast(r?.message || "تم الربط", "ok");
		} catch (err) {
			toast(err.message, "warn");
		}
		return;
	}
	if (a === "logout") {
		if (S.outbox.some((o) => o.status !== "synced")) return toast("أرسل كل العمليات أولًا (مزامنة)", "warn");
		if (!confirm("تسجيل الخروج وحذف بيانات هذا الجهاز؟")) return;
		await db.wipe();
		location.href = "/?cmd=web_logout";
	}
});

async function route() {
	if (!S.boot) return setup();
	if (S.needLogin) return renderLogin();
	const [path, query] = (location.hash.slice(1) || "/").split("?");
	const params = new URLSearchParams(query || "");
	const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
	window.scrollTo(0, 0);
	switch (parts[0]) {
		case undefined:
			return viewHome();
		case "customers":
			return viewCustomers(params);
		case "customer":
			return viewCustomer(parts[1]);
		case "sale":
			return viewSale(parts[1]);
		case "collect":
			return viewCollect(parts[1]);
		case "visit":
			return viewVisit(parts[1]);
		case "new-customer":
			return viewNewCustomer(params);
		case "stock":
			return viewStock();
		case "history":
			return viewHistory();
		case "outbox":
			return viewOutbox();
		case "receipt":
			return viewReceipt(parts[1]);
		case "settings":
			return viewSettings();
		default:
			return viewHome();
	}
}

window.addEventListener("hashchange", route);
window.addEventListener("online", () => {
	setOnline(true);
	syncNow({ quiet: true });
});
window.addEventListener("offline", () => setOnline(false));
setInterval(() => {
	if (S.outbox.some((o) => o.status !== "synced") && navigator.onLine) syncNow({ quiet: true });
}, 60000);

if ("serviceWorker" in navigator && window.isSecureContext) {
	navigator.serviceWorker.register(`/mandoob-sw.js?v=${APP_VERSION}`, { scope: "/mandoob" }).catch((e) => console.warn("SW", e));
}

(async () => {
	await load();
	await route();
	if (S.boot) syncNow({ quiet: true });
})();
