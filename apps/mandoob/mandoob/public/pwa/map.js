// Route map: Leaflet (shipped with Frappe) and the map tiles set in Mandoob Settings.
// The tiles need internet; the route list and its order work without it.

import { P } from "./core.js";
import { metres } from "./util.js";

const LEAFLET = "/assets/frappe/js/lib/leaflet/leaflet";
let loading = null;

export function loadLeaflet() {
	if (window.L) return Promise.resolve(window.L);
	loading =
		loading ||
		new Promise((resolve, reject) => {
			const css = document.createElement("link");
			css.rel = "stylesheet";
			css.href = `${LEAFLET}.css`;
			document.head.appendChild(css);
			const js = document.createElement("script");
			js.src = `${LEAFLET}.js`;
			js.onload = () => resolve(window.L);
			js.onerror = () => {
				loading = null;
				reject(new Error("تعذر تحميل الخريطة"));
			};
			document.head.appendChild(js);
		});
	return loading;
}

// Draw stops [{lat, lng, n, name, done, href}] in order, with the rep's position (me) and an
// optional line back to the start. Returns {draw(stops, me, back)} to redraw after changes.
export async function routeMap(el, { stops = [], me = null, back = false } = {}) {
	el.dir = "ltr";
	let L;
	try {
		L = await loadLeaflet();
	} catch (e) {
		el.innerHTML = `<p class="muted center-text">${e.message}</p>`;
		return { draw() {} };
	}
	const maps = P().maps || {};
	const map = L.map(el, { zoomControl: true, attributionControl: true });
	L.tileLayer(maps.tiles || "https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: maps.attribution || "© OpenStreetMap" }).addTo(map);
	map.attributionControl.setPrefix(false);
	const layer = L.layerGroup().addTo(map);
	const pin = (html, cls) => {
		const w = Math.max(28, 12 + String(html).length * 8);
		return L.divIcon({ className: "", html: `<span class="pin ${cls}" style="width:${w}px">${html}</span>`, iconSize: [w, 28], iconAnchor: [w / 2, 14] });
	};
	let bounds = null;

	function draw(list = stops, pos = me, toStart = back) {
		layer.clearLayers();
		const pts = list.filter((s) => s.lat && s.lng);
		const line = [...(pos ? [[pos.lat, pos.lng]] : []), ...pts.map((s) => [s.lat, s.lng])];
		if (toStart && line.length > 1) line.push(line[0]);
		if (line.length > 1) L.polyline(line, { color: "#0b6e4f", weight: 4, opacity: 0.75, dashArray: "8 6" }).addTo(layer);
		// Shops in the same building share one pin: "2،3".
		const groups = [];
		for (const s of pts) {
			const g = groups.find((x) => metres(x[0], s) < 15);
			if (g) g.push(s);
			else groups.push([s]);
		}
		for (const g of groups) {
			const label = g.map((s) => s.n).join("،");
			const m = L.marker([g[0].lat, g[0].lng], { icon: pin(label, `${g.every((s) => s.done) ? "done" : ""} ${g.length > 1 ? "multi" : ""}`) }).addTo(layer);
			m.bindPopup(g.map((s) => `<b>${s.n}. ${escapeHtml(s.name)}</b>${s.href ? ` · <a href="${s.href}">فتح</a>` : ""}`).join("<br>"));
		}
		if (pos) L.marker([pos.lat, pos.lng], { icon: pin("", "me"), zIndexOffset: 1000 }).addTo(layer).bindPopup("موقعك الآن");
		bounds = line.length ? L.latLngBounds(line) : null;
		fit();
	}
	function fit() {
		if (bounds) map.fitBounds(bounds, { padding: [24, 24], maxZoom: 16 });
		else map.setView([33.513, 36.292], 12); // Damascus
	}
	draw();
	// The map may be drawn before its box has a size (e.g. inside a panel that just opened).
	setTimeout(() => {
		map.invalidateSize();
		fit();
	}, 150);
	return { draw, map };
}

const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
