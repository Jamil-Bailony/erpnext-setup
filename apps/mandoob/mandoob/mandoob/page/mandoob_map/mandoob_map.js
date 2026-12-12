// Rep Map: where each operation of a rep's day happened, compared with the shop's location,
// his actual path and the route he planned for that weekday.

const CHECK_COLOR = {
	"At Shop": "#2e7d32",
	"Far From Shop": "#d92d20",
	"Weak Signal": "#f79009",
	"Shop Has No Location": "#7a5af8",
	Remote: "#667085",
	"No Location": "#98a2b3",
	"": "#1a73e8",
};
const OP_LABEL = { Invoice: "Sale", Order: "Rep Order", Payment: "Collection" };
const opLabel = (t) => __(OP_LABEL[t] || t);
const SHOW_DISTANCE = ["Far From Shop", "Weak Signal", "At Shop"];

const CHECK_INDICATOR = {
	"At Shop": "green",
	"Far From Shop": "red",
	"Weak Signal": "orange",
	"Shop Has No Location": "purple",
	Remote: "gray",
	"No Location": "gray",
};

frappe.pages["mandoob-map"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({ parent: wrapper, title: __("Rep Map"), single_column: true });
	wrapper.rep_map = new RepMap(page);
};

frappe.pages["mandoob-map"].on_page_show = function (wrapper) {
	const opts = frappe.route_options;
	if (opts && wrapper.rep_map) {
		frappe.route_options = null;
		wrapper.rep_map.set(opts.user, opts.date);
	}
};

class RepMap {
	constructor(page) {
		this.page = page;
		this.user = page.add_field({
			fieldname: "user",
			label: __("Sales Rep"),
			fieldtype: "Link",
			options: "Mandoob Profile",
			change: () => this.load(),
		});
		this.date = page.add_field({
			fieldname: "date",
			label: __("Date"),
			fieldtype: "Date",
			default: frappe.datetime.get_today(),
			change: () => this.load(),
		});
		page.set_secondary_action(__("Refresh"), () => this.load(), "refresh");
		this.$body = $(`<div class="mandoob-map">
			<div class="mm-summary"></div>
			<div class="mm-legend text-muted small"></div>
			<div class="mm-map" dir="ltr" style="height: 520px; border-radius: 8px; border: 1px solid var(--border-color); margin: 12px 0;"></div>
			<div class="mm-table"></div>
		</div>`).appendTo(page.body);
		this.$body.find(".mm-legend").html(
			Object.entries(CHECK_INDICATOR)
				.map(([k]) => `<span style="margin-inline-end: 14px;"><span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${CHECK_COLOR[k]}"></span> ${__(k)}</span>`)
				.join("") +
				`<span style="margin-inline-end: 14px;">▭ ${__("Shop")}</span>
				<span style="margin-inline-end: 14px;">— ${__("Actual path")}</span>
				<span>┄ ${__("Planned route")}</span>`
		);
		const q = new URLSearchParams(location.search);
		const opts = frappe.route_options || (q.get("user") ? { user: q.get("user"), date: q.get("date") } : null);
		frappe.route_options = null;
		Promise.all([frappe.require("leaflet.bundle.js"), frappe.require("leaflet.bundle.css")]).then(() => {
			if (opts?.user) this.set(opts.user, opts.date);
			else this.load();
		});
	}

	set(user, date) {
		this.user.set_value(user || "");
		this.date.set_value(date || frappe.datetime.get_today());
		this.load();
	}

	async load() {
		const user = this.user.get_value();
		const date = this.date.get_value();
		if (!user || !date) {
			this.$body.find(".mm-summary").html(`<p class="text-muted">${__("Choose a rep and a date")}</p>`);
			return;
		}
		const r = await frappe.call("mandoob.api.desk.rep_day", { user, date });
		this.data = r.message;
		this.render();
	}

	render() {
		const d = this.data;
		const ops = d.ops;
		const located = ops.filter((o) => o.latitude || o.longitude);
		const count = (c) => ops.filter((o) => o.location_check === c).length;
		const visited = new Set(ops.filter((o) => o.customer).map((o) => o.customer));
		const plannedDone = d.planned.filter((c) => visited.has(c)).length;
		let km = 0;
		const path = located.filter((o) => !o.accuracy || o.accuracy <= 300);
		for (let i = 1; i < path.length; i++) km += distance(path[i - 1], path[i]) / 1000;
		const first = ops[0]?.client_time, last = ops[ops.length - 1]?.client_time;
		const chip = (label, value, color) =>
			`<div class="mm-chip" style="display:inline-block;padding:8px 14px;margin:0 0 8px 8px;border-radius:8px;background:var(--subtle-fg);">
				<div class="text-muted small">${label}</div><div style="font-size:18px;font-weight:600;${color ? `color:${color}` : ""}">${value}</div></div>`;
		this.$body.find(".mm-summary").html(
			chip(__("Operations"), ops.length) +
				chip(__("At Shop"), count("At Shop"), CHECK_COLOR["At Shop"]) +
				chip(__("Far From Shop"), count("Far From Shop"), CHECK_COLOR["Far From Shop"]) +
				chip(__("No Location"), count("No Location"), count("No Location") ? CHECK_COLOR["Far From Shop"] : "") +
				chip(__("Shop Has No Location"), count("Shop Has No Location")) +
				chip(__("Remote"), count("Remote")) +
				chip(__("Planned Shops Visited"), `${plannedDone} / ${d.planned.length}`) +
				chip(__("Distance (approx.)"), `${km.toFixed(1)} ${__("km")}`) +
				chip(__("Working Hours"), first ? `<span dir="ltr">${first.slice(11, 16)} – ${last.slice(11, 16)}</span>` : "—")
		);
		this.renderMap();
		this.renderTable();
	}

	renderMap() {
		const d = this.data;
		const el = this.$body.find(".mm-map").get(0);
		if (!this.map) {
			this.map = L.map(el);
			L.tileLayer(d.tiles, { maxZoom: 19, attribution: d.attribution }).addTo(this.map);
			this.layer = L.layerGroup().addTo(this.map);
		}
		this.layer.clearLayers();
		this.markers = {};
		const bounds = [];
		const icon = (html, style) =>
			L.divIcon({
				className: "",
				html: `<span style="display:flex;align-items:center;justify-content:center;font:600 11px/1 system-ui;color:#fff;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4);${style}">${html}</span>`,
				iconSize: [26, 26],
				iconAnchor: [13, 13],
			});

		// Shops (planned order number when on today's route).
		for (const s of Object.values(d.shops)) {
			if (!s.lat) continue;
			const n = d.planned.indexOf(s.name);
			L.marker([s.lat, s.lng], {
				icon: icon(n >= 0 ? n + 1 : "", "width:24px;height:24px;border-radius:4px;background:#344054;"),
				zIndexOffset: -100,
			})
				.bindTooltip(frappe.utils.escape_html(s.customer_name))
				.bindPopup(`<b>${frappe.utils.escape_html(s.customer_name)}</b><br>${__("Shop")}${n >= 0 ? ` · ${__("Planned stop")} ${n + 1}` : ""}`)
				.addTo(this.layer);
			bounds.push([s.lat, s.lng]);
			// Circle of the allowed radius
			L.circle([s.lat, s.lng], { radius: d.radius, color: "#344054", weight: 1, fillOpacity: 0.04 }).addTo(this.layer);
		}

		// Planned route (dashed) through the planned shops that have a location.
		const plan = d.planned.map((c) => d.shops[c]).filter((s) => s && s.lat).map((s) => [s.lat, s.lng]);
		if (plan.length > 1) L.polyline(plan, { color: "#667085", weight: 3, dashArray: "6 8", opacity: 0.8 }).addTo(this.layer);

		// Actual path through the operations, in time order.
		const located = d.ops.filter((o) => o.latitude || o.longitude);
		if (located.length > 1)
			L.polyline(located.map((o) => [o.latitude, o.longitude]), { color: "#1a73e8", weight: 3, opacity: 0.8 }).addTo(this.layer);

		located.forEach((o, i) => {
			const color = CHECK_COLOR[o.location_check || ""] || CHECK_COLOR[""];
			const m = L.marker([o.latitude, o.longitude], {
				icon: icon(i + 1, `width:26px;height:26px;border-radius:50%;background:${color};`),
			})
				.bindPopup(() => this.popup(o))
				.addTo(this.layer);
			this.markers[o.name] = m;
			bounds.push([o.latitude, o.longitude]);
			const shop = d.shops[o.customer];
			if (o.location_check === "Far From Shop" && shop?.lat)
				L.polyline([[o.latitude, o.longitude], [shop.lat, shop.lng]], { color: CHECK_COLOR["Far From Shop"], weight: 2, dashArray: "2 6" }).addTo(this.layer);
		});

		if (bounds.length) this.map.fitBounds(bounds, { padding: [30, 30], maxZoom: 17 });
		else this.map.setView([33.513, 36.292], 12);
		setTimeout(() => this.map.invalidateSize(), 100);
	}

	popup(o) {
		const el = document.createElement("div");
		const doc = o.reference_name
			? `<a href="/app/${frappe.router.slug(o.reference_doctype)}/${encodeURIComponent(o.reference_name)}">${o.reference_name}</a>`
			: "";
		el.innerHTML = `<b>${opLabel(o.op_type)}</b> · ${o.client_time.slice(11, 16)}<br>
			${o.customer_name ? `${frappe.utils.escape_html(o.customer_name)}<br>` : ""}
			${o.location_check ? `<span style="color:${CHECK_COLOR[o.location_check]}">${__(o.location_check)}</span>` : ""}
			${SHOW_DISTANCE.includes(o.location_check) ? ` · ${o.distance_m} ${__("m")}` : ""}
			${o.accuracy ? `<br><span class="text-muted">${__("Accuracy")}: ±${o.accuracy} ${__("m")}</span>` : ""}
			${doc ? `<br>${doc}` : ""}`;
		if (o.customer && ["Far From Shop", "Shop Has No Location", "Weak Signal"].includes(o.location_check)) {
			const b = document.createElement("button");
			b.className = "btn btn-xs btn-default";
			b.style.marginTop = "6px";
			b.textContent = __("Use this place as the shop's location");
			b.onclick = () => this.setShopLocation(o);
			el.appendChild(document.createElement("br"));
			el.appendChild(b);
		}
		return el;
	}

	setShopLocation(o) {
		frappe.confirm(
			__("Save this place as the location of {0}? Its operations will be checked again.", [frappe.utils.escape_html(o.customer_name)]),
			async () => {
				await frappe.call("mandoob.api.desk.set_shop_location", { sync_log: o.name });
				frappe.show_alert({ message: __("Shop location saved"), indicator: "green" });
				this.load();
			}
		);
	}

	renderTable() {
		const rows = this.data.ops
			.map((o, i) => {
				const ind = CHECK_INDICATOR[o.location_check];
				const has = o.latitude || o.longitude;
				const n = has ? this.data.ops.filter((x) => x.latitude || x.longitude).indexOf(o) + 1 : "";
				return `<tr data-name="${o.name}" style="cursor:${has ? "pointer" : "default"}">
					<td>${n}</td>
					<td>${o.client_time.slice(11, 16)}</td>
					<td>${opLabel(o.op_type)}${o.status !== "Synced" ? ` <span class="indicator-pill red">${__(o.status)}</span>` : ""}</td>
					<td>${frappe.utils.escape_html(o.customer_name || "")}</td>
					<td>${ind ? `<span class="indicator-pill ${ind}">${__(o.location_check)}</span>` : ""}
						${!has && o.location_status ? `<span class="text-muted small">${__(LOCATION_PROBLEM[o.location_status] || o.location_status)}</span>` : ""}</td>
					<td>${SHOW_DISTANCE.includes(o.location_check) ? `${o.distance_m} ${__("m")}` : ""}</td>
					<td>${o.accuracy ? `±${o.accuracy}` : ""}</td>
					<td>${o.reference_name ? `<a href="/app/${frappe.router.slug(o.reference_doctype)}/${encodeURIComponent(o.reference_name)}">${o.reference_name}</a>` : ""}</td>
				</tr>`;
			})
			.join("");
		this.$body.find(".mm-table").html(
			this.data.ops.length
				? `<table class="table table-bordered table-hover">
					<thead><tr><th>#</th><th>${__("Time")}</th><th>${__("Operation")}</th><th>${__("Customer")}</th><th>${__("Location Check")}</th>
					<th>${__("Distance From Shop")}</th><th>${__("Accuracy (m)")}</th><th>${__("Document")}</th></tr></thead>
					<tbody>${rows}</tbody></table>`
				: `<p class="text-muted">${__("No operations on this day")}</p>`
		);
		this.$body.find("tbody tr").on("click", (e) => {
			if ($(e.target).is("a")) return;
			const m = this.markers[e.currentTarget.dataset.name];
			if (m) {
				this.map.setView(m.getLatLng(), 17);
				m.openPopup();
				this.$body.find(".mm-map").get(0).scrollIntoView({ behavior: "smooth", block: "center" });
			}
		});
	}
}

const LOCATION_PROBLEM = {
	denied: "Location permission refused",
	unavailable: "GPS off",
	timeout: "No GPS fix",
	insecure: "Not HTTPS",
	missing: "Old app version",
};

function distance(a, b) {
	const r = Math.PI / 180;
	const s =
		Math.sin(((b.latitude - a.latitude) * r) / 2) ** 2 +
		Math.cos(a.latitude * r) * Math.cos(b.latitude * r) * Math.sin(((b.longitude - a.longitude) * r) / 2) ** 2;
	return 2 * 6371000 * Math.asin(Math.sqrt(s));
}
