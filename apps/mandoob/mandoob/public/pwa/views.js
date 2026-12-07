// Screens. Each view renders into #app through shell() and wires its own handlers.

import {
	APP_VERSION, P, S, call, cartTotals, customerDocs, customerList, customerRef, deviceId, dropDraft, getCustomer,
	isCustomerOf, itemByCode, lineRate, loadDraft, methodOf, methods, money, moneyHtml, offlineTooLong, opLines,
	openDeliveries, pendingCount, problemCount, record, refreshData, returnableInvoices, saveDraft, sellable,
	sessionInfo, syncNow, todayDocs, vanQty, variantsOf, findByBarcode,
} from "./core.js";
import { db } from "./db.js";
import {
	DAY_AR, WEEKDAYS, addDays, esc, getLocation, go, intlPhone, mapLink, num, receiptPng, round2, shareImage, sheet,
	toast, today, todayName, viewImage, whatsapp,
} from "./util.js";

const $app = document.getElementById("app");
const TYPE_AR = {
	invoice: "فاتورة", order: "طلبية", delivery: "تسليم", return: "مرتجع", payment: "سند قبض",
	customer: "عميل جديد", customer_update: "تعديل عميل", visit: "زيارة",
};
const STATUS_AR = { pending: "بانتظار الإرسال", synced: "تم الإرسال", conflict: "يحتاج مراجعة", failed: "خطأ" };
const REP_AR = { "Van Sales": "مندوب سيارة", "Order Taking": "مندوب طلبيات", Delivery: "مندوب توصيل" };
const RETURN_REASONS = ["تالف", "منتهي الصلاحية أو قريب الانتهاء", "خطأ في الطلب", "لم يُبع عند العميل", "أخرى"];

const canInvoice = () => P().rep_type === "Van Sales";
const canOrder = () => !!P().allow_orders && P().rep_type !== "Delivery";
const isDelivery = () => P().rep_type === "Delivery";
const enc = encodeURIComponent;

// --- frame ------------------------------------------------------------------------------------

export function shell(title, body, { back = "#/" } = {}) {
	$app.innerHTML = `
	<header class="bar">
		${back ? `<a class="back" href="${back}" aria-label="رجوع">‹</a>` : `<span class="logo">مندوب</span>`}
		<h1>${esc(title)}</h1>
		<a href="#/outbox" class="status" id="status">${statusHtml()}</a>
	</header>
	<main>${body}</main>`;
	window.scrollTo(0, 0);
}

export function statusHtml() {
	const pending = pendingCount();
	const dot = S.syncing ? "sync" : S.online ? "on" : "off";
	const label = S.syncing ? "مزامنة…" : S.online ? "متصل" : "غير متصل";
	return `<span class="dot ${dot}"></span><span>${label}</span>${pending ? `<span class="badge ${problemCount() ? "red" : ""}">${pending}</span>` : ""}`;
}

export function renderStatus() {
	const el = document.getElementById("status");
	if (el) el.innerHTML = statusHtml();
}

const balanceClass = (b) => (b > 0 ? "debt" : "muted");
const thumb = (i, cls = "thumb") =>
	i.image ? `<img class="${cls}" loading="lazy" src="${esc(i.image)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'${cls} ph',textContent:'${esc((i.item_name || "?").trim()[0])}'}))">`
		: `<span class="${cls} ph">${esc((i.item_name || "?").trim()[0])}</span>`;

function stockBadges(i, van) {
	if (!i.is_stock_item) return "";
	const low = Number(P().low_stock_qty ?? 5);
	const cls = (q) => (q <= 0 ? "out" : q <= low ? "low" : "");
	let h = "";
	if (!P().hide_van_stock) h += `<span class="qb ${cls(van)}" title="في السيارة">🚚 ${num(van, 3)}</span>`;
	if (i.wh_qty != null) h += `<span class="qb wh ${cls(i.wh_qty)}" title="في المستودع">🏬 ${num(i.wh_qty, 3)}</span>`;
	return h;
}

function itemRow(i, stock, { add = false } = {}) {
	if (i.is_template) {
		const vs = variantsOf(i.item_code);
		const prices = vs.map((v) => v.rate).filter(Boolean);
		return `<li class="item"><button class="item-main" data-open="${esc(i.item_code)}">${thumb(i)}
			<div><b>${esc(i.item_name)}</b><small>${vs.length} متغيرات${prices.length ? ` · من ${moneyHtml(Math.min(...prices))}` : ""}</small></div></button>
			<div class="item-side"><span class="muted small">اختر ›</span></div></li>`;
	}
	return `<li class="item"><button class="item-main" data-open="${esc(i.item_code)}">${thumb(i)}
		<div><b>${esc(i.item_name)}</b>${i.attributes?.length ? `<small>${esc(i.attributes.join(" · "))}</small>` : ""}
		<span class="badges">${stockBadges(i, stock[i.item_code] || 0)}</span></div></button>
		<div class="item-side"><b>${moneyHtml(i.rate)}</b>${add ? `<button class="add" data-add="${esc(i.item_code)}" aria-label="أضف">+</button>` : ""}</div></li>`;
}

// Items shown in lists: variants are grouped under their template.
function browseList(term) {
	term = (term || "").trim().toLowerCase();
	const match = (i) =>
		!term || i.item_name.toLowerCase().includes(term) || i.item_code.toLowerCase().includes(term) ||
		(i.barcodes || []).includes(term) || (i.attributes || []).some((a) => a.toLowerCase().includes(term));
	if (term) return S.items.filter((i) => !i.is_template && match(i)).slice(0, 60);
	return S.items.filter((i) => !i.variant_of).slice(0, 150);
}

// Product details sheet: image (tap to zoom), stock, variants; optional add to cart.
export function openProduct(code, { onAdd } = {}) {
	const i = itemByCode(code);
	if (!i) return;
	const stock = vanQty();
	const template = i.is_template ? i : i.variant_of ? itemByCode(i.variant_of) : null;
	const variants = template ? variantsOf(template.item_code) : [];
	const img = i.image || template?.image;
	const body = i.is_template
		? `<h2>${esc(i.item_name)}</h2>${img ? `<img class="hero" src="${esc(img)}" data-zoom alt="">` : ""}
			${i.description ? `<p class="muted">${esc(i.description)}</p>` : ""}
			<h3>المتغيرات</h3><ul class="list">${variants.map((v) => itemRow(v, stock, { add: !!onAdd })).join("") || '<li class="muted">لا توجد</li>'}</ul>`
		: `<h2>${esc(i.item_name)}</h2>
			${img ? `<img class="hero" src="${esc(img)}" data-zoom alt="">` : ""}
			<div class="card">
				<div class="row"><span>السعر</span><b>${moneyHtml(i.rate)}</b></div>
				${!P().hide_van_stock && i.is_stock_item ? `<div class="row"><span>في السيارة</span><b>${num(stock[i.item_code] || 0, 3)} ${esc(i.uom)}</b></div>` : ""}
				${i.wh_qty != null ? `<div class="row"><span>في المستودع</span><b>${num(i.wh_qty, 3)} ${esc(i.uom)}</b></div>` : ""}
				${i.attributes?.length ? `<div class="row"><span>المواصفات</span><span>${esc(i.attributes.join(" · "))}</span></div>` : ""}
				<div class="row"><span>الرمز</span><span class="small">${esc(i.item_code)}</span></div>
				${i.barcodes?.length ? `<div class="row"><span>الباركود</span><span class="small">${esc(i.barcodes.join("، "))}</span></div>` : ""}
				${i.brand ? `<div class="row"><span>العلامة</span><span>${esc(i.brand)}</span></div>` : ""}
			</div>
			${i.description ? `<p class="muted">${esc(i.description)}</p>` : ""}
			${variants.length > 1 ? `<h3>متغيرات أخرى</h3><ul class="list">${variants.filter((v) => v.item_code !== i.item_code).map((v) => itemRow(v, stock, { add: !!onAdd })).join("")}</ul>` : ""}
			${onAdd ? `<div class="qtybar"><div class="qty"><button data-s="-1">−</button><input id="pq" type="number" inputmode="decimal" min="0" step="any" value="1"><button data-s="1">+</button></div>
				<button class="btn primary" id="padd">أضف إلى السلة</button></div>` : ""}`;
	const { el, close } = sheet(body);
	el.querySelectorAll("[data-zoom]").forEach((im) => (im.onclick = () => viewImage(im.src, i.item_name)));
	el.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => (close(), openProduct(b.dataset.open, { onAdd }))));
	el.querySelectorAll("[data-add]").forEach((b) => (b.onclick = () => (onAdd(b.dataset.add, 1), toast("أُضيف إلى السلة", "ok"))));
	const q = el.querySelector("#pq");
	el.querySelectorAll("[data-s]").forEach((b) => (b.onclick = () => (q.value = Math.max(0, Number(q.value || 0) + Number(b.dataset.s)))));
	const add = el.querySelector("#padd");
	if (add) add.onclick = () => { if (Number(q.value) > 0) { onAdd(i.item_code, Number(q.value)); close(); } };
}

function wireItemList(root, { onAdd } = {}) {
	root.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => openProduct(b.dataset.open, { onAdd })));
	root.querySelectorAll("[data-add]").forEach((b) => (b.onclick = () => onAdd(b.dataset.add, 1)));
}

// --- home -------------------------------------------------------------------------------------

export function viewHome() {
	const p = P();
	const docs = todayDocs();
	const sum = (type, f) => docs.filter((d) => d.type === type).reduce((s, d) => s + Number(f(d.data) || 0), 0);
	const sales = sum("invoice", (d) => d.total) + sum("delivery", (d) => d.total);
	const received = sum("invoice", (d) => d.paid) + sum("delivery", (d) => d.paid) + sum("payment", (d) => d.amount);
	const orders = docs.filter((d) => d.type === "order");
	const route = routeToday();
	const visited = route.filter((r) => r.done).length;
	const warn = offlineTooLong()
		? `<div class="alert red">مرّت أكثر من ${p.max_offline_days} أيام بدون مزامنة. اتصل بالإنترنت وزامن قبل البيع.</div>` : "";
	const install = S.installEvt
		? `<div class="alert install"><span>📲 ثبّت «مندوب» على هاتفك ليعمل كتطبيق، حتى بدون إنترنت.</span><button class="btn primary" data-action="install">تثبيت</button></div>`
		: /iphone|ipad/i.test(navigator.userAgent) && !navigator.standalone
			? `<div class="alert install"><span>📲 للتثبيت على آيفون: زر المشاركة ← «إضافة إلى الشاشة الرئيسية».</span></div>` : "";
	const tiles = [
		route.length && `<a class="tile" href="#/route"><i>🗺️</i>خط اليوم<small>${visited}/${route.length}</small></a>`,
		canInvoice() && `<a class="tile primary" href="#/customers?for=invoice"><i>🧾</i>بيع</a>`,
		canOrder() && `<a class="tile ${canInvoice() ? "" : "primary"}" href="#/customers?for=order"><i>🛒</i>طلبية</a>`,
		isDelivery() && `<a class="tile primary" href="#/deliveries"><i>📦</i>التوصيلات<small>${openDeliveries().length}</small></a>`,
		`<a class="tile" href="#/customers?for=collect"><i>💵</i>تحصيل</a>`,
		p.allow_returns && `<a class="tile" href="#/customers?for=return"><i>↩️</i>إرجاع</a>`,
		`<a class="tile" href="#/customers?for=visit"><i>📍</i>زيارة</a>`,
		`<a class="tile" href="#/customers"><i>👥</i>العملاء</a>`,
		`<a class="tile" href="#/catalog"><i>📚</i>الأصناف</a>`,
		`<a class="tile" href="#/day"><i>📊</i>ملخص اليوم</a>`,
		`<a class="tile" href="#/settings"><i>⚙️</i>الإعدادات</a>`,
	].filter(Boolean);
	shell(
		p.full_name,
		`${warn}${install}
		<section class="cards">
			<div class="card stat"><span>مبيعات اليوم</span><b>${moneyHtml(sales)}</b><small>${docs.filter((d) => d.type === "invoice" || d.type === "delivery").length} فاتورة</small></div>
			<div class="card stat"><span>المقبوضات</span><b>${moneyHtml(received)}</b><small>نقد وحوالات</small></div>
			<div class="card stat"><span>الطلبيات</span><b>${orders.length}</b><small>${moneyHtml(orders.reduce((s, d) => s + Number(d.data.total), 0))}</small></div>
		</section>
		<nav class="grid">${tiles.join("")}</nav>
		<p class="muted small center-text">${esc(REP_AR[p.rep_type] || "")} · آخر مزامنة: ${S.lastSyncOk ? new Date(S.lastSyncOk).toLocaleString("ar-SY") : "—"}${p.warehouse ? ` · ${esc(p.warehouse)}` : ""}</p>
		<button class="btn wide" data-action="sync">مزامنة الآن</button>`,
		{ back: null }
	);
}

// --- route ------------------------------------------------------------------------------------

function routeFor(day) {
	const list = customerList();
	const today_ = todayDocs();
	return (P().route || [])
		.filter((r) => r.day === day)
		.map((r) => {
			const c = list.find((x) => x.name === r.customer);
			const docs = c ? today_.filter((d) => isCustomerOf(c, d.data)) : [];
			return { ...r, c, done: docs.length > 0, types: [...new Set(docs.map((d) => d.type))] };
		})
		.filter((r) => r.c);
}
const routeToday = () => routeFor(todayName());

export function viewRoute(params) {
	const day = params.get("day") || todayName();
	const stops = routeFor(day);
	const order = ["Saturday", "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
	const icons = { invoice: "🧾", order: "🛒", payment: "💵", visit: "📍", delivery: "📦", return: "↩️" };
	shell(
		"خط السير",
		`<div class="tabs">${order.map((d) => `<a class="tab ${d === day ? "on" : ""}" href="#/route?day=${d}">${DAY_AR[d]}${d === todayName() ? " •" : ""}</a>`).join("")}</div>
		${day === todayName() && stops.length ? `<p class="muted">زرت ${stops.filter((s) => s.done).length} من ${stops.length}</p>` : ""}
		<ol class="list route">${stops.map((s) => `<li><div class="li">
			<a href="#/customer/${enc(s.c.key)}"><b>${s.done ? "✅" : "⬜"} ${esc(s.c.customer_name)}</b>
			<small>${s.types.map((t) => icons[t] || "").join(" ")} ${esc(s.notes || s.c.address || "")}</small></a>
			<div class="end"><span class="${balanceClass(s.c.balance)}">${moneyHtml(s.c.balance)}</span>
			<span class="mini">${s.c.lat ? `<a href="${mapLink(s.c.lat, s.c.lng)}" target="_blank" rel="noopener">🧭</a>` : ""}${s.c.mobile ? `<a href="tel:${esc(s.c.mobile)}">📞</a>` : ""}</span></div></div></li>`).join("") ||
			`<li class="muted center-text">لا يوجد خط لهذا اليوم. يضيفه المدير في ملف المندوب (Route Stops).</li>`}</ol>`
	);
}

// --- customers --------------------------------------------------------------------------------

const PURPOSE = {
	invoice: ["اختر العميل للبيع", (k) => `#/cart/invoice/${k}`],
	order: ["اختر العميل للطلبية", (k) => `#/cart/order/${k}`],
	collect: ["اختر العميل للتحصيل", (k) => `#/collect/${k}`],
	return: ["اختر العميل للإرجاع", (k) => `#/return/${k}`],
	visit: ["اختر العميل للزيارة", (k) => `#/visit/${k}`],
};

export function viewCustomers(params) {
	const purpose = params.get("for") || "";
	const [title, target] = PURPOSE[purpose] || ["العملاء", (k) => `#/customer/${k}`];
	shell(
		title,
		`<div class="search"><input id="q" type="search" placeholder="ابحث بالاسم أو الهاتف" autocomplete="off"></div>
		<a class="btn wide ghost" href="#/new-customer?for=${esc(purpose)}">➕ عميل جديد</a>
		<ul class="list" id="list"></ul>`
	);
	const list = customerList();
	const draw = (q = "") => {
		q = q.trim().toLowerCase();
		document.getElementById("list").innerHTML =
			list.filter((c) => !q || c.customer_name.toLowerCase().includes(q) || (c.mobile || "").includes(q)).slice(0, 200)
				.map((c) => `<li><a href="${target(enc(c.key))}"><div><b>${esc(c.customer_name)}</b>${c.isNew ? ' <span class="tag">جديد</span>' : ""}
				<small>${esc(c.mobile || "")} ${c.lat ? "📍" : ""}</small></div><span class="${balanceClass(c.balance)}">${moneyHtml(c.balance)}</span></a></li>`)
				.join("") || `<li class="muted center-text">لا توجد نتائج</li>`;
	};
	draw();
	document.getElementById("q").addEventListener("input", (e) => draw(e.target.value));
}

function contactRow(c) {
	const phone = intlPhone(c.mobile, P().country_code);
	return `<div class="contact">
		${c.mobile ? `<a class="btn small" href="tel:${esc(c.mobile)}">📞 اتصال</a><button class="btn small" data-wa>💬 واتساب</button>` : ""}
		${c.lat ? `<a class="btn small" href="${mapLink(c.lat, c.lng)}" target="_blank" rel="noopener">🧭 الطريق</a>` : ""}
		<a class="btn small" href="#/edit-customer/${enc(c.key)}">✏️ تعديل</a></div>`
		+ (phone ? "" : "");
}

export function viewCustomer(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers");
	const k = enc(c.key);
	const docs = customerDocs(c).slice(0, 15);
	const lp = c.last_payment;
	const orders = isDelivery() ? openDeliveries().filter((o) => o.customer === c.name) : [];
	const actions = [
		canInvoice() && `<a class="tile primary" href="#/cart/invoice/${k}"><i>🧾</i>بيع</a>`,
		canOrder() && `<a class="tile ${canInvoice() ? "" : "primary"}" href="#/cart/order/${k}"><i>🛒</i>طلبية</a>`,
		orders.length && `<a class="tile primary" href="#/delivery/${enc(orders[0].name)}"><i>📦</i>تسليم (${orders.length})</a>`,
		`<a class="tile" href="#/collect/${k}"><i>💵</i>تحصيل</a>`,
		P().allow_returns && `<a class="tile" href="#/return/${k}"><i>↩️</i>إرجاع</a>`,
		`<a class="tile" href="#/visit/${k}"><i>📍</i>زيارة</a>`,
		`<a class="tile" href="#/statement/${k}"><i>📄</i>كشف حساب</a>`,
	].filter(Boolean);
	shell(
		c.customer_name,
		`<div class="card"><div class="row"><span>الرصيد المستحق</span><b class="${balanceClass(c.balance)}">${moneyHtml(c.balance)}</b></div>
		${c.credit_limit ? `<div class="row"><span>حد الائتمان</span><span>${moneyHtml(c.credit_limit)}</span></div>` : ""}
		${lp ? `<div class="row"><span>آخر دفعة</span><span>${moneyHtml(lp.amount)} · ${esc(lp.date)}</span></div>` : ""}
		${c.address ? `<div class="row"><span>العنوان</span><span>${esc(c.address)}</span></div>` : ""}
		${contactRow(c)}</div>
		<nav class="grid three">${actions.join("")}</nav>
		<h3>آخر العمليات على هذا الجهاز</h3>
		<ul class="list">${docs.map(docRow).join("") || `<li class="muted center-text">لا توجد عمليات</li>`}</ul>`,
		{ back: "#/customers" }
	);
	const wa = $app.querySelector("[data-wa]");
	if (wa) wa.onclick = () => whatsapp(intlPhone(c.mobile, P().country_code), `مرحبًا ${c.customer_name}،`);
}

function docAmount(d) {
	return { invoice: d.data.total, delivery: d.data.total, order: d.data.total, return: d.data.total, payment: d.data.amount }[d.type];
}

export function docRow(d) {
	const amount = docAmount(d);
	return `<li><a href="#/receipt/${d.client_id}"><div><b>${TYPE_AR[d.type]} <bdi>${esc(d.receipt_no)}</bdi></b>
		<small>${esc(d.customer_name || "")} · ${esc(d.time.slice(5, 16))}</small></div>
		<div class="end">${amount != null ? `<b>${moneyHtml(amount)}</b>` : ""}<span class="st ${d.status}">${STATUS_AR[d.status] || d.status}</span></div></a></li>`;
}

// --- customer edit / new ------------------------------------------------------------------------

function locationBlock(c) {
	return `<div class="card" id="locbox">
		<div class="row"><span>موقع المحل</span><span id="loctext">${c?.lat ? `📍 ${c.lat}, ${c.lng}` : "غير مسجل"}</span></div>
		<div class="contact">${c?.lat ? `<a class="btn small" href="${mapLink(c.lat, c.lng)}" target="_blank" rel="noopener">🧭 عرض على الخريطة</a>` : ""}
		<button class="btn small" id="locnow">${c?.lat ? "📍 تغيير إلى موقعي الحالي" : "📍 تسجيل موقعي الحالي"}</button></div>
		<p class="muted small">قف داخل المحل أو أمامه ثم اضغط الزر.</p></div>`;
}

function wireLocation(onFix) {
	const btn = document.getElementById("locnow");
	btn.onclick = async () => {
		btn.disabled = true;
		btn.textContent = "جارٍ تحديد الموقع…";
		try {
			const loc = await getLocation();
			onFix(loc);
			document.getElementById("loctext").textContent = `📍 ${loc.lat}, ${loc.lng} (±${loc.accuracy} م)`;
			btn.textContent = "📍 أعد التحديد";
		} catch (e) {
			toast(e.message, "warn");
			btn.textContent = "📍 حاول مجددًا";
		} finally {
			btn.disabled = false;
		}
	};
}

export function viewEditCustomer(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers");
	let loc = null;
	shell(
		`تعديل: ${c.customer_name}`,
		`<label class="field"><span>رقم الهاتف</span><input id="mobile" type="tel" inputmode="tel" maxlength="20" value="${esc(c.mobile || "")}"></label>
		<label class="field"><span>العنوان / وصف الطريق</span><input id="address" type="text" maxlength="200" value="${esc(c.address || "")}"></label>
		${locationBlock(c)}
		<button class="btn primary wide big" id="save">حفظ</button>`,
		{ back: `#/customer/${enc(key)}` }
	);
	wireLocation((l) => (loc = l));
	document.getElementById("save").onclick = async () => {
		const mobile = document.getElementById("mobile").value.trim();
		const address = document.getElementById("address").value.trim();
		const data = { ...customerRef(c) };
		if (mobile !== (c.mobile || "")) data.mobile = mobile;
		if (address !== (c.address || "")) data.address = address;
		if (loc) Object.assign(data, { lat: loc.lat, lng: loc.lng });
		if (Object.keys(data).length === Object.keys(customerRef(c)).length) return go(`#/customer/${enc(key)}`);
		await record("customer_update", data, { customer_name: c.customer_name });
		toast("تم حفظ التعديل", "ok");
		go(`#/customer/${enc(key)}`);
	};
}

export function viewNewCustomer(params) {
	const purpose = params.get("for") || "";
	let loc = null;
	shell(
		"عميل جديد",
		`<label class="field"><span>اسم العميل / المحل</span><input id="cname" type="text" maxlength="140" required></label>
		<label class="field"><span>رقم الهاتف</span><input id="mobile" type="tel" inputmode="tel" maxlength="20" placeholder="09xxxxxxxx"></label>
		<label class="field"><span>العنوان / وصف الطريق</span><input id="address" type="text" maxlength="200"></label>
		${locationBlock(null)}
		<button class="btn primary wide big" id="save">حفظ العميل</button>`,
		{ back: "#/customers" }
	);
	wireLocation((l) => (loc = l));
	document.getElementById("save").onclick = async () => {
		const name = document.getElementById("cname").value.trim();
		if (!name) return toast("أدخل اسم العميل", "warn");
		if (customerList().some((c) => c.customer_name.trim() === name) && !confirm("يوجد عميل بنفس الاسم. متابعة؟")) return;
		const doc = await record(
			"customer",
			{ customer_name: name, mobile: document.getElementById("mobile").value.trim(), address: document.getElementById("address").value.trim(), lat: loc?.lat, lng: loc?.lng },
			{ customer_name: name }
		);
		const k = enc(`new:${doc.client_id}`);
		go(PURPOSE[purpose] ? PURPOSE[purpose][1](k) : `#/customer/${k}`);
	};
}

// --- cart: invoice (from the van) and order (for the warehouse) ----------------------------------

export async function viewCart(mode, key) {
	const c = getCustomer(key);
	if (!c) return go(`#/customers?for=${mode}`);
	if (offlineTooLong()) return toast("زامن أولًا قبل البيع", "warn"), go("#/");
	const p = P();
	const isInv = mode === "invoice";
	const draft = await loadDraft(mode, key);
	const stock = vanQty();
	const beyond = isInv && p.allow_sell_without_stock && canOrder();
	const scan = "BarcodeDetector" in window ? `<button class="icon" data-scan aria-label="مسح باركود">📷</button>` : "";
	shell(
		`${isInv ? "بيع" : "طلبية"}: ${c.customer_name}`,
		`<div class="cust-strip"><span>الرصيد: <b class="${balanceClass(c.balance)}">${moneyHtml(c.balance)}</b></span>
			${c.credit_limit ? `<span>الحد: ${moneyHtml(c.credit_limit)}</span>` : ""}
			<a href="#/statement/${enc(key)}">كشف ›</a></div>
		<div class="search">${scan}<input id="q" type="search" inputmode="search" placeholder="اسم الصنف أو الباركود" autocomplete="off"></div>
		<details id="browse"><summary>📚 تصفح الأصناف</summary><ul class="list items" id="all"></ul></details>
		<ul class="list items" id="results"></ul>
		<section class="cart" id="cart"></section>`,
		{ back: `#/customer/${enc(key)}` }
	);
	const q = document.getElementById("q");
	const save = () => saveDraft(mode, key, draft);
	const limitFor = (code) => {
		const i = itemByCode(code);
		if (!i?.is_stock_item) return Infinity;
		if (isInv && !beyond) return Math.max(0, stock[code] || 0);
		return Infinity;
	};
	const add = (code, n = 1) => {
		const i = itemByCode(code);
		if (!i || i.is_template) return openProduct(code, { onAdd: add });
		const line = draft.lines.find((l) => l.item_code === code);
		const want = (line ? line.qty : 0) + n;
		if (want > limitFor(code)) return toast(`المتوفر في السيارة ${num(stock[code] || 0, 3)} فقط`, "warn");
		if (line) line.qty = want;
		else draft.lines.push({ item_code: code, item_name: i.item_name, qty: n, price: i.rate, discount: 0 });
		q.value = "";
		drawResults();
		drawCart();
		save();
	};
	const drawResults = () => {
		const term = q.value.trim();
		const el = document.getElementById("results");
		el.innerHTML = term ? browseList(term).map((i) => itemRow(i, stock, { add: true })).join("") || `<li class="muted center-text">لا توجد نتائج</li>` : "";
		wireItemList(el, { onAdd: add });
	};
	const browse = document.getElementById("browse");
	browse.addEventListener("toggle", () => {
		if (!browse.open) return;
		const el = document.getElementById("all");
		el.innerHTML = browseList("").map((i) => itemRow(i, stock, { add: true })).join("");
		wireItemList(el, { onAdd: add });
	});
	const drawCart = () => {
		const el = document.getElementById("cart");
		const t = cartTotals(draft.lines, draft.discountPct);
		if (!draft.lines.length) {
			el.innerHTML = `<p class="muted center-text">ابحث عن صنف، امسح الباركود، أو تصفح الأصناف.</p>`;
			return;
		}
		const maxD = Number(p.max_discount_percent || 0);
		const splitNote = (l) => {
			if (!beyond) return "";
			const have = Math.max(0, stock[l.item_code] || 0);
			return l.qty > have ? `<small class="warn-text">${num(have, 3)} من السيارة + ${num(l.qty - have, 3)} طلبية من المستودع</small>` : "";
		};
		const whWarn = (l) => {
			const i = itemByCode(l.item_code);
			return !isInv && i?.wh_qty != null && l.qty > i.wh_qty ? `<small class="warn-text">أكثر من مخزون المستودع (${num(i.wh_qty, 3)})</small>` : "";
		};
		const methodsHtml = methods().map((m) => `<option value="${esc(m.mode_of_payment)}" ${m.mode_of_payment === (draft.method || methods()[0].mode_of_payment) ? "selected" : ""}>${esc(m.label)}</option>`).join("");
		const method = methodOf(draft.method);
		const paid = draft.paid ?? t.total;
		el.innerHTML = `<h3>السلة (${draft.lines.length})</h3><ul class="list">${draft.lines.map((l, i) => `<li class="line">
			<div class="ln-name"><b>${esc(l.item_name)}</b>
				<span class="ln-price">${p.allow_rate_change ? `<input class="rate" type="number" inputmode="decimal" min="0" step="any" data-i="${i}" data-f="price" value="${l.price}">` : moneyHtml(l.price)}
				${maxD ? `<label class="disc">حسم % <input type="number" inputmode="decimal" min="0" max="${maxD}" step="any" data-i="${i}" data-f="discount" value="${l.discount || 0}"></label>` : ""}</span>
				${splitNote(l)}${whWarn(l)}</div>
			<div class="qty"><button data-step="-1" data-i="${i}">−</button><input type="number" inputmode="decimal" min="0" step="any" data-i="${i}" data-f="qty" value="${l.qty}"><button data-step="1" data-i="${i}">+</button></div>
			<b class="amt">${moneyHtml(round2(l.qty * lineRate(l)))}</b></li>`).join("")}</ul>
			<div class="card totals">
				<div class="row"><span>المجموع</span><b>${moneyHtml(t.subtotal)}</b></div>
				${maxD ? `<label class="row"><span>حسم على الفاتورة %</span><input id="dpct" type="number" inputmode="decimal" min="0" max="${maxD}" step="any" value="${draft.discountPct || 0}"></label>
				<div class="row muted"><span>قيمة الحسم</span><span>${moneyHtml(t.discount)}</span></div>` : ""}
				<div class="row big"><span>الإجمالي</span><b>${moneyHtml(t.total)}</b></div>
				${isInv ? `<label class="row"><span>طريقة الدفع</span><select id="method">${methodsHtml}</select></label>
				<label class="row"><span>المدفوع</span><input id="paid" type="number" inputmode="decimal" min="0" step="any" value="${round2(paid)}" ${p.allow_credit ? "" : "readonly"}></label>
				${method.needs_reference ? `<label class="row"><span>رقم الحوالة</span><input id="ref" type="text" maxlength="60" value="${esc(draft.reference || "")}"></label>` : ""}
				<div class="row"><span>المتبقي على العميل (آجل)</span><b>${moneyHtml(t.total - paid)}</b></div>
				<div class="row muted"><span>رصيد العميل بعد الفاتورة</span><span>${moneyHtml(c.balance + t.total - paid)}</span></div>`
				: `<label class="row"><span>تاريخ التسليم</span><input id="ddate" type="date" value="${esc(draft.delivery_date || addDays(1))}" min="${today()}"></label>`}
				<label class="field"><span>ملاحظات</span><input id="notes" type="text" maxlength="200" value="${esc(draft.notes || "")}"></label>
			</div>
			${c.credit_limit && isInv && c.balance + t.total - paid > c.credit_limit ? `<div class="alert red">سيتجاوز العميل حد الائتمان.</div>` : ""}
			<button class="btn primary wide big" id="save">${isInv ? "حفظ الفاتورة" : "إرسال الطلبية للمستودع"}</button>
			<button class="btn wide ghost" id="clear">تفريغ السلة</button>`;
		wireCart(t);
	};
	const wireCart = (t) => {
		const el = document.getElementById("cart");
		el.querySelectorAll("[data-step]").forEach((b) => (b.onclick = () => {
			const l = draft.lines[b.dataset.i];
			const v = l.qty + Number(b.dataset.step);
			if (v > limitFor(l.item_code)) return toast(`المتوفر في السيارة ${num(stock[l.item_code] || 0, 3)} فقط`, "warn");
			l.qty = v;
			if (l.qty <= 0) draft.lines.splice(b.dataset.i, 1);
			draft.paid = null;
			drawCart();
			save();
		}));
		el.querySelectorAll("input[data-f]").forEach((inp) => (inp.onchange = () => {
			const l = draft.lines[inp.dataset.i];
			let v = Math.max(0, Number(inp.value || 0));
			if (inp.dataset.f === "qty" && v > limitFor(l.item_code)) {
				toast(`المتوفر في السيارة ${num(stock[l.item_code] || 0, 3)} فقط`, "warn");
				v = limitFor(l.item_code);
			}
			if (inp.dataset.f === "discount" && v > Number(p.max_discount_percent)) {
				toast(`أقصى حسم مسموح ${p.max_discount_percent}%`, "warn");
				v = Number(p.max_discount_percent);
			}
			l[inp.dataset.f] = v;
			if (!l.qty) draft.lines.splice(inp.dataset.i, 1);
			draft.paid = null;
			drawCart();
			save();
		}));
		const on = (id, f) => { const x = document.getElementById(id); if (x) x.onchange = () => { f(x); drawCart(); save(); }; };
		on("dpct", (x) => (draft.discountPct = Math.min(Number(p.max_discount_percent), Math.max(0, Number(x.value || 0))), draft.paid = null));
		on("method", (x) => (draft.method = x.value));
		on("paid", (x) => (draft.paid = Math.max(0, Number(x.value || 0))));
		on("ref", (x) => (draft.reference = x.value.trim()));
		on("ddate", (x) => (draft.delivery_date = x.value));
		on("notes", (x) => (draft.notes = x.value.trim()));
		document.getElementById("clear").onclick = async () => {
			if (!confirm("تفريغ السلة؟")) return;
			draft.lines = [];
			draft.discountPct = 0;
			await dropDraft(mode, key);
			drawCart();
		};
		document.getElementById("save").onclick = () => (isInv ? saveInvoice() : saveOrder());
	};
	const saveOrder = async (lines = draft.lines, quiet = false) => {
		const t = cartTotals(lines, draft.discountPct);
		if (!quiet && !confirm(`إرسال طلبية بقيمة ${num(t.total)} إلى المستودع؟`)) return null;
		const doc = await record(
			"order",
			{ ...customerRef(c), items: opLines(lines), discount_amount: t.discount, total: t.total, delivery_date: draft.delivery_date || addDays(1), notes: draft.notes || "" },
			{ customer_name: c.customer_name }
		);
		if (!quiet) await finish(doc);
		return doc;
	};
	const saveInvoice = async () => {
		const vanLines = [], orderLines = [];
		for (const l of draft.lines.filter((x) => x.qty > 0)) {
			const i = itemByCode(l.item_code);
			const have = i?.is_stock_item ? Math.max(0, stock[l.item_code] || 0) : Infinity;
			if (l.qty <= have) vanLines.push(l);
			else {
				if (have > 0) vanLines.push({ ...l, qty: have });
				orderLines.push({ ...l, qty: round2(l.qty - have) });
			}
		}
		const t = cartTotals(vanLines, draft.discountPct);
		const method = methodOf(draft.method);
		const paid = round2(Math.min(t.total, Math.max(0, Number(document.getElementById("paid")?.value ?? t.total))));
		if (!p.allow_credit && paid < t.total) return toast("البيع الآجل غير مسموح، يجب دفع كامل المبلغ", "warn");
		if (method.needs_reference && paid > 0 && !draft.reference) return toast("أدخل رقم الحوالة", "warn");
		const msg = vanLines.length
			? `حفظ فاتورة بقيمة ${num(t.total)}، المدفوع ${num(paid)} (${method.label})؟${orderLines.length ? `\nوطلبية من المستودع لـ ${orderLines.length} صنف.` : ""}`
			: `لا يوجد شيء في السيارة. إرسال طلبية من المستودع؟`;
		if (!confirm(msg)) return;
		let doc = null;
		if (vanLines.length)
			doc = await record(
				"invoice",
				{ ...customerRef(c), items: opLines(vanLines), discount_amount: t.discount, total: t.total, paid, method: method.mode_of_payment, reference: draft.reference || "", notes: draft.notes || "" },
				{ customer_name: c.customer_name, balance_after: round2(c.balance + t.total - paid), method_label: method.label }
			);
		if (orderLines.length) {
			const od = await saveOrder(orderLines, true);
			toast("سُجلت طلبية من المستودع للكميات غير المتوفرة", "ok");
			doc = doc || od;
		}
		await finish(doc);
	};
	const finish = async (doc) => {
		await dropDraft(mode, key);
		go(`#/receipt/${doc.client_id}`);
	};
	q.addEventListener("input", drawResults);
	q.addEventListener("keydown", (e) => {
		if (e.key !== "Enter") return;
		const hit = findByBarcode(q.value.trim());
		if (hit) add(hit.item_code);
	});
	const sc = $app.querySelector("[data-scan]");
	if (sc) sc.onclick = () => scanBarcode((code) => {
		const hit = findByBarcode(code);
		hit ? add(hit.item_code) : toast(`الباركود ${code} غير معروف`, "warn");
	});
	drawCart();
}

// --- catalog and stock ------------------------------------------------------------------------

export function viewCatalog() {
	const stock = vanQty();
	shell("الأصناف", `<div class="search"><input id="q" type="search" placeholder="ابحث بالاسم أو الرمز أو المواصفات" autocomplete="off"></div><ul class="list items" id="list"></ul>`);
	const draw = (t) => {
		const el = document.getElementById("list");
		el.innerHTML = browseList(t).map((i) => itemRow(i, stock)).join("") || `<li class="muted center-text">لا توجد نتائج</li>`;
		wireItemList(el);
	};
	draw("");
	document.getElementById("q").addEventListener("input", (e) => draw(e.target.value));
}

export function viewStock(params) {
	const p = P();
	const tab = params.get("tab") || (p.warehouse && !p.hide_van_stock ? "van" : "wh");
	const stock = vanQty();
	const low = Number(p.low_stock_qty ?? 5);
	const rows = sellable().filter((i) => i.is_stock_item).map((i) => ({ i, q: tab === "van" ? stock[i.item_code] || 0 : i.wh_qty || 0 }))
		.filter((r) => tab === "wh" || r.q !== 0).sort((a, b) => a.q - b.q);
	shell(
		"المخزون",
		`<div class="tabs">${p.warehouse && !p.hide_van_stock ? `<a class="tab ${tab === "van" ? "on" : ""}" href="#/stock?tab=van">🚚 السيارة</a>` : ""}
			${sellable().some((i) => i.wh_qty != null) ? `<a class="tab ${tab === "wh" ? "on" : ""}" href="#/stock?tab=wh">🏬 المستودع</a>` : ""}</div>
		<ul class="list">${rows.map(({ i, q }) => `<li><div class="li"><div><b>${esc(i.item_name)}</b><small>${moneyHtml(i.rate)}</small></div>
			<b class="${q <= 0 ? "debt" : q <= low ? "warn-text" : ""}">${num(q, 3)} ${esc(i.uom)}</b></div></li>`).join("") || `<li class="muted center-text">لا يوجد مخزون</li>`}</ul>`
	);
}

// --- collect, statement ----------------------------------------------------------------------------

export function viewCollect(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers?for=collect");
	if (offlineTooLong()) return toast("زامن أولًا", "warn"), go("#/");
	let method = methods()[0];
	shell(
		`تحصيل: ${c.customer_name}`,
		`<div class="card"><div class="row"><span>الرصيد المستحق</span><b class="debt">${moneyHtml(c.balance)}</b></div>
			${c.last_payment ? `<div class="row muted"><span>آخر دفعة</span><span>${moneyHtml(c.last_payment.amount)} · ${esc(c.last_payment.date)}</span></div>` : ""}</div>
		<div class="choices" id="methods">${methods().map((m, i) => `<button class="choice ${i ? "" : "selected"}" data-m="${esc(m.mode_of_payment)}">${m.type === "cash" ? "💵" : "🏦"} ${esc(m.label)}</button>`).join("")}</div>
		<label class="field"><span>المبلغ المستلم</span><input id="amount" type="number" inputmode="decimal" min="0" step="any" value="${c.balance > 0 ? round2(c.balance) : ""}"></label>
		<label class="field" id="refbox" hidden><span>رقم الحوالة / العملية</span><input id="ref" type="text" maxlength="60"></label>
		<label class="field"><span>ملاحظة</span><input id="notes" type="text" maxlength="140"></label>
		<button class="btn primary wide big" id="save">حفظ سند القبض</button>
		<a class="btn wide ghost" href="#/statement/${enc(key)}">📄 كشف حساب العميل</a>`,
		{ back: `#/customer/${enc(key)}` }
	);
	const refbox = document.getElementById("refbox");
	const setMethod = (m) => {
		method = m;
		refbox.hidden = !m.needs_reference;
		document.querySelectorAll("#methods .choice").forEach((b) => b.classList.toggle("selected", b.dataset.m === m.mode_of_payment));
	};
	document.getElementById("methods").onclick = (e) => { const b = e.target.closest(".choice"); if (b) setMethod(methodOf(b.dataset.m)); };
	setMethod(method);
	document.getElementById("save").onclick = async () => {
		const amount = round2(Number(document.getElementById("amount").value || 0));
		const ref = document.getElementById("ref").value.trim();
		if (amount <= 0) return toast("أدخل المبلغ", "warn");
		if (method.needs_reference && !ref) return toast("أدخل رقم الحوالة", "warn");
		if (!confirm(`استلام ${num(amount)} (${method.label}) من ${c.customer_name}؟`)) return;
		const doc = await record(
			"payment",
			{ ...customerRef(c), amount, method: method.mode_of_payment, reference: ref, notes: document.getElementById("notes").value.trim() },
			{ customer_name: c.customer_name, balance_after: round2(c.balance - amount), method_label: method.label }
		);
		go(`#/receipt/${doc.client_id}`);
	};
}

function statementLines(c) {
	const lines = [];
	for (const inv of c.invoices || []) lines.push({ date: inv.date, label: `فاتورة ${inv.receipt_no || inv.name}`, debit: inv.total, credit: 0, note: inv.outstanding ? `متبقٍ ${money(inv.outstanding)}` : "مسددة" });
	for (const d of customerDocs(c)) {
		if (d.status === "synced" && d.type === "invoice") continue;
		const a = docAmount(d);
		if (d.type === "invoice" || d.type === "delivery") lines.push({ date: d.time.slice(0, 10), label: `${TYPE_AR[d.type]} ${d.receipt_no}`, debit: a, credit: d.data.paid || 0, note: STATUS_AR[d.status] });
		if (d.type === "payment") lines.push({ date: d.time.slice(0, 10), label: `دفعة ${d.receipt_no}`, debit: 0, credit: a, note: d.method_label || "" });
		if (d.type === "return") lines.push({ date: d.time.slice(0, 10), label: `مرتجع ${d.receipt_no}`, debit: 0, credit: a, note: "" });
	}
	return lines.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 20);
}

function statementText(c, lines) {
	const t = [`كشف حساب: ${c.customer_name}`, P().company, `التاريخ: ${today()}`, ""];
	if (c.last_payment) t.push(`آخر دفعة: ${money(c.last_payment.amount)} بتاريخ ${c.last_payment.date}`);
	for (const l of lines.slice(0, 12)) t.push(`${l.date} ${l.label}: ${l.debit ? `+${money(l.debit)}` : ""}${l.credit ? ` -${money(l.credit)}` : ""}`);
	t.push("", `الرصيد المستحق: ${money(c.balance)}`);
	return t.join("\n");
}

export function viewStatement(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers");
	const lines = statementLines(c);
	shell(
		`كشف حساب: ${c.customer_name}`,
		`<div class="card"><div class="row big"><span>الرصيد المستحق</span><b class="${balanceClass(c.balance)}">${moneyHtml(c.balance)}</b></div>
			${c.credit_limit ? `<div class="row"><span>حد الائتمان</span><span>${moneyHtml(c.credit_limit)}</span></div>` : ""}
			${c.last_payment ? `<div class="row"><span>آخر دفعة مستلمة</span><span>${moneyHtml(c.last_payment.amount)} · ${esc(c.last_payment.date)}</span></div>` : ""}</div>
		<div class="actions"><button class="btn" id="wa">💬 واتساب</button><button class="btn" id="img">🖼️ صورة</button><button class="btn" id="full">🔄 كشف كامل</button></div>
		<h3>آخر الحركات</h3>
		<table class="stmt" id="stmt"><thead><tr><th>التاريخ</th><th>البيان</th><th>له/عليه</th></tr></thead><tbody>
		${lines.map((l) => `<tr><td>${esc(l.date.slice(5))}</td><td>${esc(l.label)}<small>${esc(l.note || "")}</small></td><td>${l.debit ? `<span class="debt">+${num(l.debit)}</span>` : ""}${l.credit ? ` <span class="ok-text">−${num(l.credit)}</span>` : ""}</td></tr>`).join("") || `<tr><td colspan="3" class="muted center-text">لا توجد حركات حديثة</td></tr>`}
		</tbody></table>`,
		{ back: `#/customer/${enc(key)}` }
	);
	document.getElementById("wa").onclick = () => whatsapp(intlPhone(c.mobile, P().country_code), statementText(c, lines));
	document.getElementById("img").onclick = async () => {
		const blob = await receiptPng({
			title: P().company, subtitle: [`كشف حساب: ${c.customer_name}`, today()],
			table: { cols: [{ label: "التاريخ", x: 0 }, { label: "البيان", x: 0.22 }, { label: "المبلغ", x: 1, align: "left" }],
				rows: lines.slice(0, 15).map((l) => [l.date.slice(5), l.label.slice(0, 22), l.debit ? `+${num(l.debit)}` : `-${num(l.credit)}`]) },
			rows: [["الرصيد المستحق", money(c.balance), true], ...(c.last_payment ? [["آخر دفعة", `${money(c.last_payment.amount)} ${c.last_payment.date}`]] : [])],
		});
		shareImage(blob, `statement-${today()}.png`);
	};
	document.getElementById("full").onclick = async () => {
		if (!c.name) return toast("العميل الجديد لم يُرسل للنظام بعد", "warn");
		try {
			await sessionInfo();
			const r = await call("customer_statement", { device_id: await deviceId(), customer: c.name });
			const TY = { invoice: "فاتورة", payment: "دفعة", return: "مرتجع", other: "قيد" };
			document.querySelector("#stmt tbody").innerHTML = r.rows.slice().reverse().map((l) => `<tr><td>${esc(l.date.slice(5))}</td>
				<td>${TY[l.type]} ${esc(l.receipt_no || l.voucher)}<small>الرصيد ${num(l.balance)}</small></td>
				<td>${l.debit ? `<span class="debt">+${num(l.debit)}</span>` : ""}${l.credit ? ` <span class="ok-text">−${num(l.credit)}</span>` : ""}</td></tr>`).join("");
			toast(`الرصيد في النظام: ${money(r.balance)}`, "ok");
		} catch (e) {
			toast(e.network ? "يحتاج الكشف الكامل اتصالًا بالإنترنت" : e.message, "warn");
		}
	};
}

// --- returns ------------------------------------------------------------------------------------

export function viewReturn(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers?for=return");
	const invs = returnableInvoices(c);
	const qty = {};
	shell(
		`إرجاع: ${c.customer_name}`,
		invs.length
			? `<p class="muted">اختر الكمية المرتجعة من كل صنف. السعر هو سعر البيع لهذا العميل بعد الحسم.</p>
			${invs.map((inv, ii) => `<div class="card"><div class="row"><b>فاتورة <bdi>${esc(inv.label)}</bdi></b><span class="muted">${esc(inv.date)} · ${moneyHtml(inv.total)}</span></div>
				${inv.lines.filter((l) => l.left > 0).map((l, li) => `<div class="ret-line"><div><b>${esc(l.item_name || l.item_code)}</b>
				<small>بيع ${num(l.qty, 3)} بسعر ${moneyHtml(l.net_rate)}${l.left < l.qty ? ` · متاح للإرجاع ${num(l.left, 3)}` : ""}</small></div>
				<input type="number" inputmode="decimal" min="0" max="${l.left}" step="any" placeholder="0" data-k="${ii}:${li}"></div>`).join("")}</div>`).join("")}
			<label class="field"><span>سبب الإرجاع</span><select id="reason">${RETURN_REASONS.map((r) => `<option>${r}</option>`).join("")}</select></label>
			<label class="field"><span>التفاصيل</span><input id="details" type="text" maxlength="200"></label>
			<div class="card totals"><div class="row big"><span>قيمة المرتجع</span><b id="rtotal">${moneyHtml(0)}</b></div>
			<div class="row muted"><span>رصيد العميل بعد الإرجاع</span><span id="rafter">${moneyHtml(c.balance)}</span></div></div>
			<button class="btn primary wide big" id="save">حفظ المرتجع</button>`
			: `<p class="muted center-text">لا توجد فواتير حديثة لهذا العميل يمكن الإرجاع منها.</p>`,
		{ back: `#/customer/${enc(key)}` }
	);
	if (!invs.length) return;
	const lineOf = (k) => { const [ii, li] = k.split(":").map(Number); const inv = invs[ii]; return [inv, inv.lines.filter((l) => l.left > 0)[li]]; };
	const totalOf = (inv) => round2(inv.lines.filter((l) => l.left > 0).reduce((s, l, li) => s + round2((qty[`${invs.indexOf(inv)}:${li}`] || 0) * l.net_rate), 0));
	const recalc = () => {
		const t = round2(invs.reduce((s, inv) => s + totalOf(inv), 0));
		document.getElementById("rtotal").textContent = money(t);
		document.getElementById("rafter").textContent = money(c.balance - t);
		return t;
	};
	$app.querySelectorAll("input[data-k]").forEach((inp) => (inp.oninput = () => {
		const [, l] = lineOf(inp.dataset.k);
		let v = Math.max(0, Number(inp.value || 0));
		if (v > l.left) { v = l.left; inp.value = v; toast(`أقصى كمية للإرجاع ${num(l.left, 3)}`, "warn"); }
		qty[inp.dataset.k] = v;
		recalc();
	}));
	document.getElementById("save").onclick = async () => {
		const total = recalc();
		if (total <= 0) return toast("اختر كمية للإرجاع", "warn");
		const reason = `${document.getElementById("reason").value}${document.getElementById("details").value.trim() ? `: ${document.getElementById("details").value.trim()}` : ""}`;
		if (!confirm(`حفظ مرتجع بقيمة ${num(total)}؟ سيُخصم من رصيد العميل.`)) return;
		let first = null, balance = c.balance;
		for (const [ii, inv] of invs.entries()) {
			const items = inv.lines.filter((l) => l.left > 0).map((l, li) => ({ l, q: qty[`${ii}:${li}`] || 0 })).filter((x) => x.q > 0)
				.map(({ l, q }) => ({ item_code: l.item_code, item_name: l.item_name, si_detail: l.si_detail, qty: q, net_rate: l.net_rate }));
			if (!items.length) continue;
			const t = totalOf(inv);
			balance = round2(balance - t);
			const doc = await record(
				"return",
				{ ...customerRef(c), against: inv.against, against_client_id: inv.against_client_id, items, total: t, reason },
				{ customer_name: c.customer_name, balance_after: balance, against_label: inv.label }
			);
			first = first || doc;
		}
		go(`#/receipt/${first.client_id}`);
	};
}

// --- visit ----------------------------------------------------------------------------------------

export function viewVisit(key) {
	const c = getCustomer(key);
	if (!c) return go("#/customers?for=visit");
	let loc = null;
	shell(
		`زيارة: ${c.customer_name}`,
		`<p>سجّل نتيجة الزيارة عندما لا يكون هناك بيع.</p>
		<div class="choices" id="outcome">
			<button class="choice selected" data-v="No Sale">لا يوجد طلب</button>
			<button class="choice" data-v="Closed">المحل مغلق</button>
		</div>
		<label class="field"><span>السبب / ملاحظة</span><input id="reason" type="text" maxlength="140" placeholder="مثال: البضاعة متوفرة، يعود الأسبوع القادم"></label>
		${c.lat
			? `<div class="card"><div class="row"><span>📍 موقع المحل مسجّل</span><a href="${mapLink(c.lat, c.lng)}" target="_blank" rel="noopener">عرض</a></div>
				<p class="muted small">انتقل المحل؟ <a href="#/edit-customer/${enc(key)}">غيّر موقع العميل</a></p></div>`
			: locationBlock(null)}
		<button class="btn primary wide big" id="save">حفظ الزيارة</button>`,
		{ back: `#/customer/${enc(key)}` }
	);
	if (!c.lat) wireLocation((l) => (loc = l));
	let outcome = "No Sale";
	document.getElementById("outcome").onclick = (e) => {
		const b = e.target.closest(".choice");
		if (!b) return;
		outcome = b.dataset.v;
		document.querySelectorAll(".choice").forEach((x) => x.classList.toggle("selected", x === b));
	};
	document.getElementById("save").onclick = async () => {
		await record("visit", { ...customerRef(c), outcome, reason: document.getElementById("reason").value.trim(), lat: loc?.lat, lng: loc?.lng }, { customer_name: c.customer_name });
		toast(loc ? "تم حفظ الزيارة وموقع المحل" : "تم حفظ الزيارة", "ok");
		go(`#/customer/${enc(key)}`);
	};
}

// --- deliveries ----------------------------------------------------------------------------------

export function viewDeliveries() {
	const list = openDeliveries();
	shell(
		"التوصيلات",
		`<ul class="list">${list.map((o) => `<li><a href="#/delivery/${enc(o.name)}"><div><b>${esc(o.customer_name)}</b>
			<small><bdi>${esc(o.name)}</bdi> · تسليم ${esc(o.delivery_date)} · ${o.items.length} صنف${o.taken_by ? ` · ${esc(o.taken_by)}` : ""}</small></div>
			<b>${moneyHtml(o.items.reduce((s, l) => s + l.pending * l.net_rate, 0))}</b></a></li>`).join("") || `<li class="muted center-text">لا توجد طلبيات للتسليم. يُسندها المدير أو تأتي من مندوب الطلبيات.</li>`}</ul>`
	);
}

export function viewDelivery(name) {
	const o = openDeliveries().find((x) => x.name === name);
	if (!o) return go("#/deliveries");
	const c = customerList().find((x) => x.name === o.customer) || { customer_name: o.customer_name, name: o.customer, key: o.customer, balance: 0 };
	const stock = vanQty();
	const qty = {};
	for (const l of o.items) qty[l.so_detail] = Math.min(l.pending, Math.max(0, stock[l.item_code] || 0));
	let method = methods()[0];
	shell(
		`تسليم: ${o.customer_name}`,
		`<p class="muted"><bdi>${esc(o.name)}</bdi> · ${o.taken_by ? `أخذها ${esc(o.taken_by)} · ` : ""}تسليم ${esc(o.delivery_date)}</p>
		<ul class="list">${o.items.map((l) => `<li class="line"><div class="ln-name"><b>${esc(l.item_name)}</b>
			<small>مطلوب ${num(l.pending, 3)} · في السيارة ${num(stock[l.item_code] || 0, 3)} · ${moneyHtml(l.net_rate)}</small></div>
			<input type="number" inputmode="decimal" min="0" max="${l.pending}" step="any" data-d="${esc(l.so_detail)}" value="${qty[l.so_detail]}"></li>`).join("")}</ul>
		<div class="card totals"><div class="row big"><span>إجمالي المسلَّم</span><b id="dtotal"></b></div>
			<label class="row"><span>طريقة الدفع</span><select id="method">${methods().map((m) => `<option value="${esc(m.mode_of_payment)}">${esc(m.label)}</option>`).join("")}</select></label>
			<label class="row"><span>المدفوع</span><input id="paid" type="number" inputmode="decimal" min="0" step="any"></label>
			<label class="row" id="refrow" hidden><span>رقم الحوالة</span><input id="ref" type="text" maxlength="60"></label></div>
		<button class="btn primary wide big" id="save">تأكيد التسليم</button>`,
		{ back: "#/deliveries" }
	);
	const total = () => round2(o.items.reduce((s, l) => s + round2((qty[l.so_detail] || 0) * l.net_rate), 0));
	const paidEl = document.getElementById("paid");
	const upd = () => { document.getElementById("dtotal").textContent = money(total()); paidEl.value = total(); };
	$app.querySelectorAll("input[data-d]").forEach((inp) => (inp.onchange = () => {
		const l = o.items.find((x) => x.so_detail === inp.dataset.d);
		let v = Math.max(0, Math.min(l.pending, Number(inp.value || 0)));
		if (v > (stock[l.item_code] || 0)) { toast(`في السيارة ${num(stock[l.item_code] || 0, 3)} فقط`, "warn"); v = Math.max(0, stock[l.item_code] || 0); }
		inp.value = qty[l.so_detail] = v;
		upd();
	}));
	document.getElementById("method").onchange = (e) => { method = methodOf(e.target.value); document.getElementById("refrow").hidden = !method.needs_reference; };
	upd();
	document.getElementById("save").onclick = async () => {
		const items = o.items.filter((l) => qty[l.so_detail] > 0).map((l) => ({ so_detail: l.so_detail, item_code: l.item_code, item_name: l.item_name, qty: qty[l.so_detail], rate: l.net_rate }));
		if (!items.length) return toast("لا توجد كميات للتسليم", "warn");
		const t = total();
		const paid = round2(Math.min(t, Math.max(0, Number(paidEl.value || 0))));
		const ref = document.getElementById("ref").value.trim();
		if (!P().allow_credit && paid < t) return toast("البيع الآجل غير مسموح", "warn");
		if (method.needs_reference && paid > 0 && !ref) return toast("أدخل رقم الحوالة", "warn");
		if (!confirm(`تأكيد تسليم بقيمة ${num(t)}، المدفوع ${num(paid)}؟`)) return;
		const doc = await record(
			"delivery",
			{ customer: o.customer, sales_order: o.name, items, total: t, paid, method: method.mode_of_payment, reference: ref },
			{ customer_name: o.customer_name, balance_after: round2((c.balance || 0) + t - paid), method_label: method.label }
		);
		go(`#/receipt/${doc.client_id}`);
	};
}

// --- day summary, history, outbox ---------------------------------------------------------------

export function viewDay() {
	const docs = todayDocs();
	const sum = (types, f) => docs.filter((d) => types.includes(d.type)).reduce((s, d) => s + Number(f(d) || 0), 0);
	const byMethod = {};
	for (const d of docs) {
		const amt = d.type === "payment" ? d.data.amount : (d.type === "invoice" || d.type === "delivery") ? d.data.paid : 0;
		if (!amt) continue;
		const m = methodOf(d.data.method);
		byMethod[m.mode_of_payment] = byMethod[m.mode_of_payment] || { m, amt: 0 };
		byMethod[m.mode_of_payment].amt += Number(amt);
	}
	const sales = sum(["invoice", "delivery"], (d) => d.data.total);
	const paidAtSale = sum(["invoice", "delivery"], (d) => d.data.paid);
	const cash = Object.values(byMethod).filter((x) => x.m.type === "cash").reduce((s, x) => s + x.amt, 0);
	const transfers = Object.values(byMethod).filter((x) => x.m.type !== "cash").reduce((s, x) => s + x.amt, 0);
	const visits = docs.filter((d) => d.type === "visit");
	shell(
		`ملخص اليوم ${today()}`,
		`<div class="card">
			<div class="row"><span>المبيعات (${docs.filter((d) => d.type === "invoice" || d.type === "delivery").length})</span><b>${moneyHtml(sales)}</b></div>
			<div class="row"><span>منها آجل</span><span>${moneyHtml(sales - paidAtSale)}</span></div>
			<div class="row"><span>المرتجعات</span><span>${moneyHtml(sum(["return"], (d) => d.data.total))}</span></div>
			<div class="row"><span>التحصيلات</span><span>${moneyHtml(sum(["payment"], (d) => d.data.amount))}</span></div>
			<div class="row"><span>الطلبيات (${docs.filter((d) => d.type === "order").length})</span><span>${moneyHtml(sum(["order"], (d) => d.data.total))}</span></div>
			<div class="row"><span>الزيارات</span><span>${visits.length} (بلا بيع ${visits.filter((d) => d.data.outcome !== "Sale").length})</span></div></div>
		<h3>المال معك</h3>
		<div class="card">${Object.values(byMethod).map((x) => `<div class="row"><span>${x.m.type === "cash" ? "💵" : "🏦"} ${esc(x.m.label)}</span><b>${moneyHtml(x.amt)}</b></div>`).join("") || `<div class="row muted">لا مقبوضات اليوم</div>`}
			<div class="row big"><span>نقد للتسليم</span><b>${moneyHtml(cash)}</b></div>
			${transfers ? `<div class="row"><span>حوالات (في الحسابات)</span><b>${moneyHtml(transfers)}</b></div>` : ""}</div>
		${pendingCount() ? `<div class="alert red">${pendingCount()} عملية لم تُرسل بعد. زامن قبل التسوية مع المدير.</div>` : ""}
		<a class="btn wide" href="#/history">📋 كل عمليات اليوم</a>
		${P().warehouse ? `<a class="btn wide ghost" href="#/stock">🚚 مخزون السيارة للجرد</a>` : ""}`
	);
}

export function viewHistory() {
	shell("عمليات اليوم", `<ul class="list">${todayDocs().map(docRow).join("") || `<li class="muted center-text">لا توجد عمليات اليوم</li>`}</ul>`, { back: "#/day" });
}

export function viewOutbox() {
	const rows = S.outbox.filter((o) => o.status !== "synced");
	shell(
		"المزامنة",
		`<div class="card"><div class="row"><span>الحالة</span><b>${S.online ? "متصل" : "غير متصل"}</b></div>
		<div class="row"><span>عمليات بانتظار الإرسال</span><b>${rows.length}</b></div>
		<div class="row"><span>آخر مزامنة ناجحة</span><span>${S.lastSyncOk ? new Date(S.lastSyncOk).toLocaleString("ar-SY") : "—"}</span></div>
		${S.lastError ? `<div class="row error">${esc(S.lastError)}</div>` : ""}</div>
		<button class="btn primary wide" data-action="sync" ${S.syncing ? "disabled" : ""}>${S.syncing ? "جارٍ المزامنة…" : "مزامنة الآن"}</button>
		<ul class="list">${rows.map((o) => {
			const d = S.docs.find((x) => x.client_id === o.client_id) || { type: o.op.type, receipt_no: o.op.receipt_no, time: o.op.client_time, data: o.op.data, client_id: o.client_id };
			return docRow({ ...d, status: o.status }) + (o.error ? `<li class="error small">${esc(o.error)}</li>` : "");
		}).join("")}</ul>
		${rows.some((o) => o.status === "conflict") ? `<p class="muted small">العمليات التي تحتاج مراجعة يُعاد إرسالها تلقائيًا في كل مزامنة. أخبر المدير ليصحح السبب.</p>` : ""}`
	);
}

// --- receipt + sharing -----------------------------------------------------------------------------

function receiptModel(d) {
	const p = P();
	const title = `${TYPE_AR[d.type]} رقم ${d.receipt_no}`;
	const rows = [];
	let table = null;
	const lines = d.data.items || [];
	if (["invoice", "order", "delivery"].includes(d.type)) {
		table = { cols: [{ label: "الصنف", x: 0 }, { label: "الكمية", x: 0.52 }, { label: "السعر", x: 0.7 }, { label: "المبلغ", x: 1, align: "left" }],
			rows: lines.map((l) => [String(l.item_name || l.item_code).slice(0, 20), num(l.qty, 3), num(l.rate), num(l.qty * l.rate)]) };
		if (d.data.discount_amount) rows.push(["الحسم", money(d.data.discount_amount)]);
		rows.push(["الإجمالي", money(d.data.total), true]);
		if (d.type !== "order") {
			rows.push([`المدفوع${d.method_label ? ` (${d.method_label})` : ""}`, money(d.data.paid)]);
			rows.push(["المتبقي", money(d.data.total - d.data.paid)]);
		} else rows.push(["تاريخ التسليم", d.data.delivery_date]);
	} else if (d.type === "return") {
		table = { cols: [{ label: "الصنف", x: 0 }, { label: "الكمية", x: 0.55 }, { label: "المبلغ", x: 1, align: "left" }],
			rows: lines.map((l) => [String(l.item_name || l.item_code).slice(0, 22), num(l.qty, 3), num(l.qty * l.net_rate)]) };
		rows.push(["قيمة المرتجع", money(d.data.total), true], ["من فاتورة", d.against_label || d.data.against || ""], ["السبب", d.data.reason || ""]);
	} else if (d.type === "payment") {
		rows.push(["المبلغ المستلم", money(d.data.amount), true], ["طريقة الدفع", d.method_label || ""]);
		if (d.data.reference) rows.push(["رقم الحوالة", d.data.reference]);
	} else if (d.type === "visit") rows.push(["النتيجة", d.data.outcome === "Closed" ? "المحل مغلق" : "لا يوجد طلب"]);
	if (d.balance_after != null) rows.push(["رصيدكم الحالي", money(d.balance_after), true]);
	return { title: p.company, subtitle: [title, d.time, `العميل: ${d.customer_name || ""}`, `المندوب: ${p.full_name}`], table, rows,
		footer: d.type === "order" ? "ستُجهَّز طلبيتكم من المستودع" : "شكرًا لتعاملكم معنا" };
}

function receiptText(d) {
	const m = receiptModel(d);
	const t = [m.title, ...m.subtitle, ""];
	if (m.table) for (const r of m.table.rows) t.push(r.join(" × ").replace(/ × ([^×]+)$/, " = $1"));
	for (const [l, v] of m.rows) t.push(`${l}: ${v}`);
	t.push("", m.footer);
	return t.join("\n");
}

export function viewReceipt(cid) {
	const d = S.docs.find((x) => x.client_id === cid);
	if (!d) return go("#/");
	const m = receiptModel(d);
	const c = customerList().find((x) => isCustomerOf(x, d.data)) || customerList().find((x) => x.name === d.data.customer);
	const phone = intlPhone(c?.mobile, P().country_code);
	shell(
		"الإيصال",
		`<div class="receipt" id="receipt"><div class="r-head"><b>${esc(m.title)}</b>${m.subtitle.map((s) => `<small><bdi>${esc(s)}</bdi></small>`).join("")}</div>
			${m.table ? `<table class="r-items"><thead><tr>${m.table.cols.map((c_) => `<th>${esc(c_.label)}</th>`).join("")}</tr></thead>
				<tbody>${m.table.rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table>` : ""}
			${m.rows.map(([l, v, b]) => `<div class="r-row"><span>${esc(l)}</span>${b ? `<b>${esc(v)}</b>` : `<span>${esc(v)}</span>`}</div>`).join("")}
			<p class="r-foot">${esc(m.footer)}</p></div>
		<p class="center-text"><span class="st ${d.status}">${STATUS_AR[d.status] || d.status}</span>${d.error ? `<br><small class="error">${esc(d.error)}</small>` : ""}</p>
		<div class="actions">
			<button class="btn" id="wa" ${phone ? "" : "disabled"}>💬 واتساب العميل</button>
			<button class="btn" id="img">🖼️ مشاركة صورة</button>
			<button class="btn" data-action="print">🖨️ طباعة</button>
		</div>
		${!phone ? `<p class="muted small center-text">لا يوجد رقم للعميل. أضفه من «تعديل» ليفتح واتساب مباشرة.</p>` : ""}
		<a class="btn primary wide" href="${c ? `#/customer/${enc(c.key)}` : "#/"}">تم</a>`
	);
	document.getElementById("wa").onclick = () => whatsapp(phone, receiptText(d));
	document.getElementById("img").onclick = async () => shareImage(await receiptPng(m), `${d.receipt_no}.png`, receiptText(d).split("\n")[1]);
}

// --- settings ---------------------------------------------------------------------------------------

export function viewSettings() {
	const b = S.boot;
	const p = b.profile;
	shell(
		"الإعدادات",
		`<div class="card">
			<div class="row"><span>المستخدم</span><span>${esc(p.user)}</span></div>
			<div class="row"><span>النوع</span><span>${esc(REP_AR[p.rep_type] || p.rep_type)}</span></div>
			<div class="row"><span>الشركة</span><span>${esc(p.company)}</span></div>
			${p.warehouse ? `<div class="row"><span>مستودع السيارة</span><span>${esc(p.warehouse)}</span></div>` : ""}
			${p.source_warehouse ? `<div class="row"><span>المستودع الرئيسي</span><span>${esc(p.source_warehouse)}</span></div>` : ""}
			<div class="row"><span>قائمة الأسعار</span><span>${esc(p.price_list)}</span></div>
			<div class="row"><span>طرق الدفع</span><span>${esc(methods().map((m) => m.label).join("، "))}</span></div>
			<div class="row"><span>أقصى حسم</span><span>${num(p.max_discount_percent)}%</span></div>
			<div class="row"><span>بادئة الإيصالات</span><span>${esc(b.device.receipt_prefix)}</span></div>
			<div class="row"><span>إصدار التطبيق</span><span>${esc(APP_VERSION)}</span></div>
			<div class="row"><span>اتصال آمن (HTTPS)</span><span>${window.isSecureContext ? "نعم ✅" : "لا ⚠️ (لا تثبيت ولا موقع ولا فتح بدون إنترنت)"}</span></div>
		</div>
		${S.installEvt ? `<button class="btn primary wide" data-action="install">📲 تثبيت التطبيق على الهاتف</button>` : ""}
		<button class="btn wide" data-action="refresh">تحديث الأصناف والعملاء</button>
		<h3>ربط تيليجرام</h3>
		<p class="muted small">أرسل /start إلى بوت الشركة على تيليجرام، ثم أدخل الرمز الذي يرسله لك هنا.</p>
		<div class="search"><input id="tgcode" type="text" inputmode="numeric" maxlength="8" placeholder="رمز الربط"><button class="btn" data-action="tg-link">ربط</button></div>
		<h3>الجهاز</h3>
		<p class="muted small">تسجيل الخروج متاح فقط بعد إرسال كل العمليات.</p>
		<button class="btn wide danger" data-action="logout">تسجيل الخروج من هذا الجهاز</button>`
	);
}

// --- camera barcode (Chrome on Android) ----------------------------------------------------------------

export async function scanBarcode(onCode) {
	let stream;
	const overlay = document.createElement("div");
	overlay.className = "scanner";
	overlay.innerHTML = `<video playsinline muted></video><button class="btn" id="scan-close">إغلاق</button>`;
	document.body.appendChild(overlay);
	const close = () => { stream?.getTracks().forEach((t) => t.stop()); overlay.remove(); };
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
			if (codes.length) { close(); onCode(codes[0].rawValue); return; }
			requestAnimationFrame(tick);
		};
		tick();
	} catch (e) {
		close();
		toast("تعذر فتح الكاميرا", "warn");
	}
}

export { db, refreshData, syncNow, sessionInfo, call, WEEKDAYS };
