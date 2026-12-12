// Small helpers without app state: formatting, ids, dates, toast, sheets, image viewer,
// location, phone numbers, sharing.

export const esc = (s) =>
	String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const round2 = (n) => Math.round((Number(n) || 0) * 100 + Number.EPSILON * 100) / 100;
export const num = (n, max = 2) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: max });

export function uuid() {
	if (crypto.randomUUID) return crypto.randomUUID();
	const b = crypto.getRandomValues(new Uint8Array(16));
	b[6] = (b[6] & 0x0f) | 0x40;
	b[8] = (b[8] & 0x3f) | 0x80;
	const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function localTime(d = new Date()) {
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
export const today = () => localTime().slice(0, 10);
export const addDays = (n) => localTime(new Date(Date.now() + n * 86400000)).slice(0, 10);

// ERPNext weekday names (Mandoob Route Stop.day) by JS getDay(), and their Arabic labels.
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const DAY_AR = {
	Saturday: "السبت", Sunday: "الأحد", Monday: "الاثنين", Tuesday: "الثلاثاء",
	Wednesday: "الأربعاء", Thursday: "الخميس", Friday: "الجمعة",
};
export const todayName = () => WEEKDAYS[new Date().getDay()];

let toastTimer;
export function toast(msg, kind = "") {
	let t = document.getElementById("toast");
	if (!t) {
		t = document.createElement("div");
		t.id = "toast";
		document.body.appendChild(t);
	}
	t.className = `toast show ${kind}`;
	t.textContent = msg;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => (t.className = "toast"), 3800);
}

export const go = (hash) => (location.hash = hash);

// Bottom sheet (product details, choices). Returns { el, close }.
export function sheet(html, { onClose } = {}) {
	const wrap = document.createElement("div");
	wrap.className = "sheet-wrap";
	wrap.innerHTML = `<div class="sheet" role="dialog"><button class="sheet-x" aria-label="إغلاق">✕</button>${html}</div>`;
	const close = () => {
		wrap.remove();
		onClose?.();
	};
	wrap.addEventListener("click", (e) => {
		if (e.target === wrap || e.target.closest(".sheet-x")) close();
	});
	document.body.appendChild(wrap);
	return { el: wrap.querySelector(".sheet"), close };
}

// Full-screen image with pinch / wheel / button zoom and drag to pan.
export function viewImage(src, title = "") {
	const o = document.createElement("div");
	o.className = "viewer";
	o.innerHTML = `<div class="viewer-bar"><span>${esc(title)}</span>
		<button data-z="-1">−</button><button data-z="1">+</button><button data-x>✕</button></div>
		<div class="viewer-stage"><img src="${esc(src)}" alt=""></div>`;
	document.body.appendChild(o);
	const img = o.querySelector("img");
	let scale = 1, x = 0, y = 0;
	const apply = () => (img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`);
	const zoom = (f) => {
		scale = Math.min(6, Math.max(1, scale * f));
		if (scale === 1) x = y = 0;
		apply();
	};
	o.querySelector("[data-x]").onclick = () => o.remove();
	o.querySelectorAll("[data-z]").forEach((b) => (b.onclick = () => zoom(b.dataset.z === "1" ? 1.5 : 1 / 1.5)));
	img.ondblclick = () => zoom(scale > 1 ? 1 / scale : 2.5);
	o.addEventListener("wheel", (e) => (e.preventDefault(), zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15)), { passive: false });
	const pts = new Map();
	let start = null;
	const stage = o.querySelector(".viewer-stage");
	stage.addEventListener("pointerdown", (e) => {
		stage.setPointerCapture(e.pointerId);
		pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
		start = { scale, x, y, pts: new Map(pts) };
	});
	stage.addEventListener("pointermove", (e) => {
		if (!pts.has(e.pointerId) || !start) return;
		pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
		const now = [...pts.values()], was = [...start.pts.values()];
		if (now.length >= 2 && was.length >= 2) {
			const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
			scale = Math.min(6, Math.max(1, start.scale * (d(now[0], now[1]) / d(was[0], was[1]))));
		} else if (scale > 1) {
			x = start.x + (now[0].x - was[0].x);
			y = start.y + (now[0].y - was[0].y);
		}
		apply();
	});
	const up = (e) => {
		pts.delete(e.pointerId);
		start = { scale, x, y, pts: new Map(pts) };
	};
	stage.addEventListener("pointerup", up);
	stage.addEventListener("pointercancel", up);
}

// Current position, with errors the rep understands. Needs HTTPS (or localhost).
const GEO_ERR = { 1: "denied", 2: "unavailable", 3: "timeout" };
export function getLocation({ timeout = 15000, maximumAge = 60000 } = {}) {
	const fail = (code, msg) => Object.assign(new Error(msg), { code });
	return new Promise((resolve, reject) => {
		if (!window.isSecureContext) return reject(fail("insecure", "تحديد الموقع يحتاج اتصالًا آمنًا (HTTPS)"));
		if (!navigator.geolocation) return reject(fail("unavailable", "هذا الجهاز لا يدعم تحديد الموقع"));
		navigator.geolocation.getCurrentPosition(
			(p) => resolve({ lat: round6(p.coords.latitude), lng: round6(p.coords.longitude), accuracy: Math.round(p.coords.accuracy) }),
			(e) =>
				reject(
					fail(
						GEO_ERR[e.code] || "unavailable",
						{
							1: "رُفض إذن الموقع. اسمح للتطبيق بالوصول إلى الموقع من إعدادات المتصفح.",
							2: "تعذر تحديد الموقع. شغّل GPS أو جرّب في مكان مفتوح.",
							3: "انتهت مهلة تحديد الموقع. حاول مرة أخرى.",
						}[e.code] || "تعذر تحديد الموقع"
					)
				),
			{ enableHighAccuracy: true, timeout, maximumAge }
		);
	});
}

// The phone's position while the app is open, so every operation is stamped with where it
// happened without making the rep wait. GPS works without internet.
const GEO = { fix: null, error: null, errorAt: 0, watch: null };
export function startLocation() {
	if (!window.isSecureContext) return (GEO.error = "insecure");
	if (!navigator.geolocation) return (GEO.error = "unavailable");
	if (GEO.watch != null) return;
	GEO.watch = navigator.geolocation.watchPosition(
		(p) => {
			GEO.fix = { lat: round6(p.coords.latitude), lng: round6(p.coords.longitude), accuracy: Math.round(p.coords.accuracy), at: Date.now() };
			GEO.error = null;
		},
		(e) => {
			GEO.error = GEO_ERR[e.code] || "unavailable";
			GEO.errorAt = Date.now();
		},
		{ enableHighAccuracy: true, maximumAge: 30000, timeout: 60000 }
	);
}
export function stopLocation() {
	if (GEO.watch != null) navigator.geolocation.clearWatch(GEO.watch);
	GEO.watch = null;
}
export const locationProblem = () => (GEO.fix && Date.now() - GEO.fix.at < 300000 ? null : GEO.error);
export const lastFix = () => (GEO.fix && Date.now() - GEO.fix.at < 300000 ? GEO.fix : null);

// Where an operation happened: the last fix if under 2 minutes old, else one quick try (at most
// 3 seconds, and none for a minute after a failed try, so the rep never waits long).
export async function stampLocation() {
	const out = (f) => ({ lat: f.lat, lng: f.lng, accuracy: f.accuracy, time: localTime(new Date(f.at)) });
	if (GEO.fix && Date.now() - GEO.fix.at < 120000) return out(GEO.fix);
	if (GEO.error && (GEO.error === "insecure" || Date.now() - GEO.errorAt < 60000)) return { error: GEO.error };
	try {
		const l = await getLocation({ timeout: 3000, maximumAge: 120000 });
		GEO.fix = { ...l, at: Date.now() };
		GEO.error = null;
		return out(GEO.fix);
	} catch (e) {
		GEO.error = e.code || GEO.error || "unavailable";
		GEO.errorAt = Date.now();
		return { error: GEO.error };
	}
}

// --- distances and route order (straight lines; no internet needed) ----------------------------

export function metres(a, b) {
	const r = Math.PI / 180;
	const s = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
	return 2 * 6371000 * Math.asin(Math.sqrt(s));
}

// Visiting order for points [{lat, lng, ...}] from `start` (a point, or null: the first point
// stays first). Nearest shop first, then untangle crossings (2-opt). back: return to the start.
export function shortestOrder(points, start = null, { back = false } = {}) {
	if (points.length < 2) return points.slice();
	const nodes = start ? [start, ...points] : points.slice();
	const n = nodes.length;
	const d = nodes.map((a) => nodes.map((b) => metres(a, b)));
	const tour = [0];
	const left = new Set(nodes.map((_, i) => i).slice(1));
	while (left.size) {
		const last = tour[tour.length - 1];
		let best = null;
		for (const j of left) if (best === null || d[last][j] < d[last][best]) best = j;
		tour.push(best);
		left.delete(best);
	}
	const edge = (i, j) => (j === undefined ? (back ? d[i][tour[0]] : 0) : d[i][j]);
	for (let improved = true, rounds = 0; improved && rounds < 50; rounds++) {
		improved = false;
		for (let i = 1; i < n - 1; i++)
			for (let j = i + 1; j < n; j++) {
				const a = tour[i - 1], b = tour[i], c = tour[j], e = tour[j + 1];
				const delta = d[a][c] + edge(b, e) - d[a][b] - edge(c, e);
				if (delta < -0.5) {
					tour.splice(i, j - i + 1, ...tour.slice(i, j + 1).reverse());
					improved = true;
				}
			}
	}
	return (start ? tour.slice(1).map((i) => i - 1) : tour).map((i) => points[i]);
}

// Length and time of a route through points (in order), straight lines times a road factor.
export function routeEstimate(points, { start = null, back = false, speed = 25, stopMinutes = 10 } = {}) {
	const path = [...(start ? [start] : []), ...points];
	let m = 0;
	for (let i = 1; i < path.length; i++) m += metres(path[i - 1], path[i]);
	if (back && path.length > 1) m += metres(path[path.length - 1], path[0]);
	const km = (m / 1000) * 1.3;
	return { km, minutes: Math.round((km / speed) * 60 + points.length * stopMinutes) };
}
export const kmText = (km) => (km < 1 ? `${Math.round(km * 1000)} م` : `${km.toFixed(km < 10 ? 1 : 0)} كم`);
export const minutesText = (m) => (m < 60 ? `${m} د` : `${Math.floor(m / 60)} س${m % 60 ? ` ${m % 60} د` : ""}`);
export const navLink = (lat, lng) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
export const mapLink = (lat, lng) => `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

// Local mobile number -> international digits for wa.me (09xxxxxxxx -> 9639xxxxxxxx).
export function intlPhone(mobile, cc = "963") {
	let d = String(mobile || "").replace(/[^\d+]/g, "");
	if (!d) return "";
	if (d.startsWith("+")) return d.slice(1);
	if (d.startsWith("00")) return d.slice(2);
	if (d.startsWith(cc)) return d;
	if (d.startsWith("0")) return cc + d.slice(1);
	return cc + d;
}

// Open a WhatsApp chat with this number (or the share picker without one) and the text.
export function whatsapp(phone, text) {
	const url = `https://wa.me/${phone || ""}?text=${encodeURIComponent(text)}`;
	window.open(url, "_blank", "noopener");
}

// Draw a receipt (list of [label, value] rows and free lines) as a PNG, right to left.
export function receiptPng({ title, subtitle = [], rows = [], table = null, footer = "" }) {
	const W = 640, pad = 28, lh = 34;
	const lines = 4 + subtitle.length + rows.length + (table ? table.rows.length + 2 : 0) + 3;
	const c = document.createElement("canvas");
	c.width = W;
	c.height = pad * 2 + lines * lh;
	const g = c.getContext("2d");
	g.fillStyle = "#fff";
	g.fillRect(0, 0, W, c.height);
	g.fillStyle = "#111";
	g.direction = "rtl";
	const font = (s, b = false) => (g.font = `${b ? "bold " : ""}${s}px "Noto Kufi Arabic", "Noto Sans Arabic", Tahoma, sans-serif`);
	let yy = pad + lh;
	g.textAlign = "center";
	font(28, true);
	g.fillText(title, W / 2, yy);
	font(20);
	for (const s of subtitle) g.fillText(s, W / 2, (yy += lh));
	const rule = () => {
		yy += lh / 2;
		g.strokeStyle = "#999";
		g.setLineDash([6, 6]);
		g.beginPath();
		g.moveTo(pad, yy);
		g.lineTo(W - pad, yy);
		g.stroke();
		g.setLineDash([]);
	};
	rule();
	if (table) {
		const cols = table.cols; // [{label, x (from right, 0..1), align}]
		font(19, true);
		yy += lh;
		for (const col of cols) {
			g.textAlign = col.align || "right";
			g.fillText(col.label, W - pad - col.x * (W - 2 * pad), yy);
		}
		font(19);
		for (const r of table.rows) {
			yy += lh;
			r.forEach((v, i) => {
				g.textAlign = cols[i].align || "right";
				g.fillText(String(v), W - pad - cols[i].x * (W - 2 * pad), yy);
			});
		}
		rule();
	}
	for (const [label, value, bold] of rows) {
		yy += lh;
		font(21, !!bold);
		g.textAlign = "right";
		g.fillText(label, W - pad, yy);
		g.textAlign = "left";
		g.fillText(String(value), pad, yy);
	}
	if (footer) {
		rule();
		font(20);
		g.textAlign = "center";
		g.fillText(footer, W / 2, (yy += lh));
	}
	return new Promise((res) => c.toBlob(res, "image/png"));
}

// Share a PNG (WhatsApp, Telegram... through the phone's share sheet); else download it.
export async function shareImage(blob, name, text = "") {
	const file = new File([blob], name, { type: "image/png" });
	if (navigator.canShare && navigator.canShare({ files: [file] })) {
		try {
			await navigator.share({ files: [file], text });
			return true;
		} catch (e) {
			if (e.name === "AbortError") return false;
		}
	}
	const a = document.createElement("a");
	a.href = URL.createObjectURL(blob);
	a.download = name;
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 5000);
	return true;
}
