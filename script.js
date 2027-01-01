/* ==========================================
   DELIVERY CONTROL (ADMIN)
   Plan → Save → Live → Report
========================================== */

const START_LOCATION = { lat: 28.432970, lng: 77.079961 };
const NEAR_GODOWN_KM = 0.2;
const POLL_MS = 60 * 1000;
const LOST_MIN = 10;            // itne minute location na aaye to alert

// Road route server (free OSRM demo server, live traffic nahi hota).
const OSRM_URL = "https://router.project-osrm.org";
const OSRM_GAP_MS = 1100;       // server ka rule: 1 second mein 1 request
const OSRM_TIMEOUT_MS = 20000;
const TABLE_LIMIT = 100;        // server limit: ek baar mein itne points
const ROUTE_CHUNK = 80;         // ek request mein itne points

const KEY_NAME = "outlet_route_admin_key";
const SETTINGS_KEY = "outlet_route_settings_v2";
const MAX_DRIVERS = 10;

// Shuruaati values; Settings mein badal sakte hain
const settings = {
    drivers: 6,      // kitne driver
    stopMin: 15,     // ek dukan par kitne minute
    speed: 40,       // gaadi ki speed km/h
    extra: 2,        // barabar hisse se kitne order zyada chalenge
    alertMin: 20     // itni der ek hi jagah ruke to alert
};

const SETTING_FIELDS = [
    ["drivers", "Kitne driver", 1, MAX_DRIVERS],
    ["stopMin", "Dukan par minute", 0, 240],
    ["speed", "Speed km/h", 5, 120],
    ["extra", "Order zyada chalenge", 0, 100],
    ["alertMin", "Kitne min rukne par alert", 5, 240]
];

const STATUS_TEXT = {
    pending: "Baaki",
    done: "Delivered",
    skipped: "Skip",
    cancelled: "Cancel"
};

const DRIVER_COLORS = [
    "#1769e0", "#d93025", "#8430ce", "#00838f", "#795548",
    "#d01884", "#5f6b00", "#3949ab", "#ad4e00", "#37474f"
];

let outlets = [];
let directory = new Map();   // Sheet ke saare outlets
let people = [];             // [{ name, phone, pin }]
let locations = [];          // har driver ki aakhri location
let clockGap = 0;            // server aur is computer ki ghadi ka farak

let map, markerLayer, routeLayer, truckLayer;
let outletMarkers = [];
let labelFrame = null;

let activeDriver = null;     // null = sabhi
let returnLegs = [];
let keepDrivers = false;     // outlet ka driver haath se badla gaya
let routeToken = 0;
let routeLoading = false;
let optimizePending = false;
let lastOsrmCall = 0;

// Server wale plan ka haal
const cloud = { id: null, rev: 0, savedAt: "", dirty: false, busy: false, change: 0, error: "" };

const $ = id => document.getElementById(id);

// ==========================================
// COMMON
// ==========================================

let toastTimer = null;

function setStatus(message) {
    $("toast").textContent = message;
    $("toast").hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5000);
}

function safe(value) {
    return String(value ?? "").replace(/[&<>"']/g, c => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    }[c]));
}

function parseIds() {
    return [...new Set(
        document.getElementById("ids").value
            .split(/[\s,;]+/)
            .map(x => x.trim())
            .filter(Boolean)
    )];
}

function distance(a, b) {
    const R = 6371;
    const rad = x => x * Math.PI / 180;

    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);

    const x =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(rad(a.lat)) *
        Math.cos(rad(b.lat)) *
        Math.sin(dLng / 2) ** 2;

    return 2 * R * Math.atan2(
        Math.sqrt(x),
        Math.sqrt(1 - x)
    );
}

function formatTime(minutes) {
    const total = Math.max(1, Math.round(minutes));
    const h = Math.floor(total / 60);
    const m = total % 60;

    if (!h) return `${m} min`;
    return m ? `${h} hr ${m} min` : `${h} hr`;
}

// Fixed speed ke hisaab se driving time
function legMin(leg) {
    return leg.km / settings.speed * 60;
}

function legText(o) {
    return o.leg
        ? `${formatTime(legMin(o.leg))} · ${o.leg.km.toFixed(1)} km` +
            (o.leg.approx ? " (andaaza)" : "")
        : "";
}

// ==========================================
// DRIVERS
// ==========================================

function driverName(d) {
    return people[d]?.name || `Driver ${d + 1}`;
}

function driverColor(d) {
    return DRIVER_COLORS[d % DRIVER_COLORS.length];
}

function driverStops(d) {
    return outlets.filter(o => o.driver === d);
}

function pendingStops(d) {
    return driverStops(d).filter(o => !o.done && !o.skipped);
}

// Bacha hua kaam: driving + dukan ka time + godown wapsi
function driverStats(d) {
    const stops = pendingStops(d);
    const legs = [...stops.map(o => o.leg), returnLegs[d]].filter(Boolean);

    const km = stops.length
        ? legs.reduce((sum, leg) => sum + leg.km, 0)
        : 0;
    const driveMin = km / settings.speed * 60;
    const shopMin = stops.length * settings.stopMin;

    return { stops, km, driveMin, shopMin, total: driveMin + shopMin };
}

// Outlets ko driver-wise lagao aur number do
function renumber() {
    const lists = Array.from(
        { length: settings.drivers },
        (_, d) => driverStops(d)
    );

    lists.forEach(list => list.forEach((o, i) => { o.no = i + 1; }));
    outlets = lists.flat();
}

// ==========================================
// ROAD ROUTE SERVER
// ==========================================

async function osrm(service, points, params, token) {
    // Requests ke beech gap rakho
    const wait = lastOsrmCall + OSRM_GAP_MS - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));

    // Is beech naya route maanga gaya to ye request mat bhejo
    if (token !== routeToken) return null;

    lastOsrmCall = Date.now();

    const coords = points
        .map(p => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`)
        .join(";");

    const controller = new AbortController();
    const timer = setTimeout(
        () => controller.abort(),
        OSRM_TIMEOUT_MS
    );

    try {
        const response = await fetch(
            `${OSRM_URL}/${service}/v1/driving/${coords}?${params}`,
            { signal: controller.signal }
        );

        if (!response.ok) throw new Error("Route server error.");

        const json = await response.json();

        if (json.code !== "Ok") {
            throw new Error("Road route unavailable.");
        }

        return json;

    } finally {
        clearTimeout(timer);
    }
}

// Server na chale to andaaza: sadak seedhi doori se lagbhag 1.4 guna
function estimateKm(a, b) {
    return distance(a, b) * 1.4;
}

// Har point se har point tak ka driving time (minute)
async function timeMatrix(points, token) {
    let meters = null;

    if (points.length <= TABLE_LIMIT) {
        try {
            const json = await osrm(
                "table", points, "annotations=distance", token
            );
            meters = json?.distances;
        } catch (error) {
            console.warn("Table:", error);
        }
    }

    return points.map((a, i) => points.map((b, j) => {
        const m = meters?.[i]?.[j];
        const km = m == null ? estimateKm(a, b) : m / 1000;
        return km / settings.speed * 60;
    }));
}

// ==========================================
// BATWARA: STOPS KO DRIVERS MEIN BAANTO
// ==========================================

// Pehle area baanto. Har area ke outlets aapas mein jitne paas ho sakein,
// utne paas; do drivers ke area ek doosre mein nahi ghuste.
// Kisi ko barabar hisse se settings.extra se zyada order nahi milte.
// Same outlets par hamesha same batwara aata hai.
function divideAreas(stops, count) {
    const n = stops.length;
    const k = Math.min(count, n);
    const home = START_LOCATION;

    // Lat/lng ko km mein badlo
    const pts = stops.map(p => ({
        x: (p.lng - home.lng) * 111.32 * Math.cos(home.lat * Math.PI / 180),
        y: (p.lat - home.lat) * 110.57
    }));
    const gap = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;

    const most = Math.ceil(n / k) + settings.extra;
    const least = Math.max(1, Math.floor(n / k) - 2 * settings.extra);

    let best = null;
    const tries = Math.min(n, 40);

    for (let t = 0; t < tries; t++) {
        // Shuruaati centre: ek doosre se door-door
        const seeds = [pts[Math.floor(t * n / tries)]];
        while (seeds.length < k) {
            const far = pts.map(p => Math.min(...seeds.map(c => gap(p, c))));
            seeds.push(pts[far.indexOf(Math.max(...far))]);
        }

        const area = Array(n).fill(-1);
        const sum = seeds.map(() => ({ x: 0, y: 0, n: 0 }));
        const add = (g, p, sign) => {
            sum[g].x += sign * p.x;
            sum[g].y += sign * p.y;
            sum[g].n += sign;
        };

        pts.forEach((p, i) => {
            let g = -1;
            for (let c = 0; c < k; c++) {
                if (sum[c].n >= most) continue;
                if (g < 0 || gap(p, seeds[c]) < gap(p, seeds[g])) g = c;
            }
            area[i] = g;
            add(g, p, 1);
        });

        // Khali area ko sabse bade area se ek outlet do
        for (let c = 0; c < k; c++) {
            while (sum[c].n < least) {
                const big = sum.reduce(
                    (m, x, g) => x.n > sum[m].n ? g : m, 0
                );
                let pick = -1;
                area.forEach((g, i) => {
                    if (g === big && (pick < 0 ||
                        gap(pts[i], seeds[c]) < gap(pts[pick], seeds[c]))) {
                        pick = i;
                    }
                });
                add(big, pts[pick], -1);
                add(c, pts[pick], 1);
                area[pick] = c;
            }
        }

        // Jitna bada, utna area simta hua
        const tight = g => sum[g].n
            ? (sum[g].x ** 2 + sum[g].y ** 2) / sum[g].n
            : 0;

        let improved = true;
        for (let round = 0; improved && round < 100; round++) {
            improved = false;

            for (let i = 0; i < n; i++) {
                // Outlet ko doosre area mein bhejo
                for (let b = 0; b < k; b++) {
                    const a = area[i];
                    if (a === b || sum[a].n <= least || sum[b].n >= most) {
                        continue;
                    }
                    const old = tight(a) + tight(b);
                    add(a, pts[i], -1);
                    add(b, pts[i], 1);
                    if (tight(a) + tight(b) > old + 1e-9) {
                        area[i] = b;
                        improved = true;
                    } else {
                        add(a, pts[i], 1);
                        add(b, pts[i], -1);
                    }
                }

                // Do outlets ki adla-badli
                for (let j = i + 1; j < n; j++) {
                    const a = area[i];
                    const b = area[j];
                    if (a === b) continue;
                    const old = tight(a) + tight(b);
                    add(a, pts[i], -1);
                    add(b, pts[j], -1);
                    add(a, pts[j], 1);
                    add(b, pts[i], 1);
                    if (tight(a) + tight(b) > old + 1e-9) {
                        area[i] = b;
                        area[j] = a;
                        improved = true;
                    } else {
                        add(a, pts[j], -1);
                        add(b, pts[i], -1);
                        add(a, pts[i], 1);
                        add(b, pts[j], 1);
                    }
                }
            }
        }

        const score = sum.reduce((total, _, g) => total + tight(g), 0);
        if (!best || score > best.score + 1e-9) best = { score, area };
    }

    // Stop number 1 se shuru (0 = godown)
    return Array.from({ length: count }, (_, g) =>
        best.area.flatMap((x, i) => x === g ? [i + 1] : [])
    );
}

// Ek driver ke stops ka sabse chhota order, godown wapsi ke saath.
// time[i][j] = driving minute, 0 = godown, start = driver abhi kahan hai.
function orderStops(stops, time, start) {
    const cost = r => {
        let sum = 0;
        let prev = start;
        for (const p of r) {
            sum += time[prev][p];
            prev = p;
        }
        return sum + time[prev][0];
    };

    // Shuruaat: sabse nazdeek wala pehle
    const left = [...stops];
    let route = [];
    let current = start;

    while (left.length) {
        let m = 0;
        left.forEach((p, i) => {
            if (time[current][p] < time[current][left[m]]) m = i;
        });
        current = left.splice(m, 1)[0];
        route.push(current);
    }

    let best = cost(route);
    let improved = true;

    const attempt = r => {
        const c = cost(r);
        if (c < best - 0.01) {
            route = r;
            best = c;
            improved = true;
        }
    };

    for (let round = 0; improved && round < 60; round++) {
        improved = false;

        // Route ka ek hissa ulta karke dekho
        for (let i = 0; i < route.length; i++) {
            for (let j = i + 1; j < route.length; j++) {
                attempt([
                    ...route.slice(0, i),
                    ...route.slice(i, j + 1).reverse(),
                    ...route.slice(j + 1)
                ]);
            }
        }

        // 1-3 stops ko doosri jagah rakh kar dekho
        for (let len = 1; len <= 3; len++) {
            for (let i = 0; i + len <= route.length; i++) {
                for (let k = 0; k <= route.length - len; k++) {
                    if (k === i) continue;
                    const r = [...route];
                    const part = r.splice(i, len);
                    r.splice(k, 0, ...part);
                    attempt(r);
                }
            }
        }
    }

    return route;
}

async function optimizeOrder(token) {
    const pending = outlets.filter(o => !o.done && !o.skipped);
    const rest = outlets.filter(o => o.done || o.skipped);

    if (!pending.length) return;

    const points = [START_LOCATION, ...pending];
    let routes;

    if (keepDrivers || outlets.some(o => o.done)) {
        // Maal gaadi mein ja chuka hai ya driver haath se chuna hai:
        // driver mat badlo, sirf order sudharo
        const starts = Array.from({ length: settings.drivers }, (_, d) => {
            const last = driverStops(d).filter(o => o.done).pop();
            return last ? points.push(last) - 1 : 0;
        });

        const time = await timeMatrix(points, token);
        if (token !== routeToken) return;

        const current = starts.map((_, d) =>
            pendingStops(d).map(o => pending.indexOf(o) + 1)
                .filter(i => i > 0)
        );

        routes = current.map((r, d) => orderStops(r, time, starts[d]));

    } else {
        const time = await timeMatrix(points, token);
        if (token !== routeToken) return;

        routes = divideAreas(pending, settings.drivers)
            .map(r => orderStops(r, time, 0));
    }

    const ordered = [];
    routes.forEach((route, d) => route.forEach(i => {
        pending[i - 1].driver = d;
        ordered.push(pending[i - 1]);
    }));

    rest.forEach(o => {
        o.driver = Math.min(o.driver, settings.drivers - 1);
    });

    outlets = [
        ...rest.filter(o => o.done),
        ...ordered,
        ...rest.filter(o => !o.done)
    ];
}

// ==========================================
// SADAK KA RASTA
// ==========================================

async function fetchLegs(points, token) {
    const legs = [];

    for (let i = 0; i < points.length - 1; i += ROUTE_CHUNK - 1) {
        const json = await osrm(
            "route",
            points.slice(i, i + ROUTE_CHUNK),
            "overview=false&steps=true&geometries=geojson",
            token
        );

        if (token !== routeToken) return null;

        json.routes[0].legs.forEach(leg => legs.push({
            km: leg.distance / 1000,
            approx: false,
            path: leg.steps.flatMap(step =>
                step.geometry.coordinates.map(([lng, lat]) => [lat, lng])
            )
        }));
    }

    return legs;
}

async function buildRoute(optimize, note = "") {
    const token = ++routeToken;

    optimizePending = optimizePending || optimize;
    if (optimize) cloud.dirty = true;
    routeLoading = true;
    render();

    if (optimizePending) {
        await optimizeOrder(token);
        if (token !== routeToken) return;
    }

    renumber();

    // Sab drivers ek line mein: godown → stops → godown → stops → godown
    const points = [START_LOCATION];
    const targets = [];
    const newReturns = [];

    for (let d = 0; d < settings.drivers; d++) {
        const stops = driverStops(d).filter(o => !o.skipped);
        if (!stops.length) continue;

        stops.forEach(o => {
            points.push(o);
            targets.push(leg => { o.leg = leg; });
        });

        points.push(START_LOCATION);
        targets.push(leg => { newReturns[d] = leg; });
    }

    let legs;
    let failed = false;

    try {
        legs = targets.length ? await fetchLegs(points, token) : [];
        if (token !== routeToken) return;
    } catch (error) {
        if (token !== routeToken) return;

        console.warn("Route:", error);
        failed = true;
        legs = targets.map((_, i) => ({
            km: estimateKm(points[i], points[i + 1]),
            approx: true,
            path: [points[i], points[i + 1]].map(p => [p.lat, p.lng])
        }));
    }

    outlets.forEach(o => { o.leg = null; });
    targets.forEach((set, i) => set(legs[i]));
    returnLegs = newReturns;

    routeLoading = false;
    optimizePending = false;

    if (failed) {
        setStatus("Sadak ka rasta nahi mila, abhi andaaza dikh raha hai. Thodi der mein dobara baantein.");
    } else if (note) {
        setStatus(note);
    }

    render();
    drawMap();
}

// ==========================================
// SERVER
// ==========================================

async function api(action, data = {}) {
    if (!window.API_URL) throw new Error("config.js mein API_URL khali hai.");

    let json;
    try {
        // text/plain: Apps Script ke saath browser ko yahi chalta hai
        const response = await fetch(window.API_URL, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
                action, key: localStorage.getItem(KEY_NAME) || "", ...data
            })
        });
        json = await response.json();
    } catch (e) {
        throw new Error("Server nahi mila. Internet check karein.");
    }

    if (!json.ok) {
        const error = new Error(json.message);
        error.code = json.code;
        throw error;
    }

    return json;
}

// ==========================================
// LOGIN
// ==========================================

async function openApp() {
    $("loginError").textContent = "";
    $("loginBtn").disabled = true;
    $("loginBtn").textContent = "Khul raha hai...";

    try {
        const [list, state] = await Promise.all([api("outlets"), api("get")]);

        directory = new Map(list.outlets.map(o => [o.id, o]));
        $("login").hidden = true;
        $("app").hidden = false;
        if (!map) createMap();
        map.invalidateSize(false);

        usePeople(state.people);
        if (state.plan) usePlan(state.plan, state.now);
        render();
        drawMap(true);

    } catch (error) {
        if (error.code === "auth") localStorage.removeItem(KEY_NAME);
        $("loginError").textContent = error.message;
    }

    $("loginBtn").disabled = false;
    $("loginBtn").textContent = "Kholo";
}

$("login").addEventListener("submit", event => {
    event.preventDefault();
    const key = $("password").value.trim();
    if (!key) return;

    localStorage.setItem(KEY_NAME, key);
    $("password").value = "";

    // Alert ke liye browser ki permission
    if (window.Notification?.permission === "default") Notification.requestPermission();
    openApp();
});

$("logoutBtn").addEventListener("click", () => {
    if (cloud.dirty && outlets.length &&
        !confirm("Badlav save nahi hue. Phir bhi logout karna hai?")) return;
    localStorage.removeItem(KEY_NAME);
    location.reload();
});

window.addEventListener("beforeunload", event => {
    if (localStorage.getItem(KEY_NAME) && cloud.dirty && outlets.length) {
        event.preventDefault();
    }
});

// ==========================================
// PLAN BANAO
// ==========================================

function applyStatus(o, s) {
    o.status = s.status;
    o.done = s.status === "done";
    o.skipped = s.status === "skipped" || s.status === "cancelled";
    o.reason = s.reason || "";
    o.cash = s.cash || 0;
    o.upi = s.upi || 0;
    o.udhaar = s.udhaar || 0;
    o.time = s.time || "";
}

function makeOutlet(row, driver = 0) {
    // Khali cell ko 0 na maana jaye
    const lat = parseFloat(row.lat);
    const lng = parseFloat(row.lng);

    if (
        !Number.isFinite(lat) || !Number.isFinite(lng) ||
        (lat === 0 && lng === 0) ||
        Math.abs(lat) > 90 || Math.abs(lng) > 180
    ) return null;

    const o = {
        id: row.id,
        name: row.name || "Unnamed Outlet",
        address: row.address || "",
        phone: row.phone || "",
        lat, lng, driver, no: 0, leg: null
    };
    applyStatus(o, { status: "pending", ...row });
    return o;
}

function loadOutlets() {
    const ids = parseIds();
    if (!ids.length) return setStatus("Pehle Outlet IDs dalein.");

    if (outlets.some(o => o.status !== "pending") && !confirm(
        "Abhi wale plan par delivery chal rahi hai. Naya plan banana hai?"
    )) return;

    const found = [];
    const missing = [];

    ids.forEach(id => {
        const row = directory.get(id);
        const o = row && makeOutlet(row);
        if (o) found.push(o);
        else missing.push(id);
    });

    if (!found.length) {
        return setStatus("Ye IDs Sheet mein nahi mili, ya unki location khali hai.");
    }

    outlets = found;
    returnLegs = [];
    locations = [];
    activeDriver = null;
    keepDrivers = false;
    Object.assign(cloud, { id: null, rev: 0, dirty: true });
    cloud.change++;

    buildRoute(true, missing.length
        ? `Ye IDs nahi mili ya inki location khali hai: ${missing.join(", ")}`
        : `${found.length} outlets baant diye. Dekh kar Save karein.`);
    drawMap(true);
}

$("findBtn").addEventListener("click", loadOutlets);

function moveStop(id, d) {
    const o = outlets.find(x => x.id === id);
    if (!o) return;
    o.driver = d;
    keepDrivers = true;
    buildRoute(true, `${o.name} ab ${driverName(d)} ke paas hai. Save karna na bhoolein.`);
}

// ==========================================
// SETTINGS
// ==========================================

function loadSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
        Object.keys(settings).forEach(key => {
            if (Number.isFinite(saved[key])) settings[key] = saved[key];
        });
    } catch (e) { /* shuruaati values chalengi */ }
}

function renderSettings() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    $("settingsBox").innerHTML = SETTING_FIELDS.map(([key, text, min, max]) => `
        <div>
            <small>${text}</small>
            <input type="number" data-key="${key}" min="${min}" max="${max}"
                value="${settings[key]}" aria-label="${text}">
        </div>
    `).join("");
}

$("settingsBox").addEventListener("change", event => {
    const key = event.target.dataset.key;
    const [, , min, max] = SETTING_FIELDS.find(f => f[0] === key);
    const value = Math.round(Number(event.target.value));
    let problem = "";

    if (!event.target.value || !(value >= min && value <= max)) {
        problem = `${min} se ${max} ke beech number dalein.`;
    } else if (key === "drivers" && outlets.some(o => o.status !== "pending")) {
        problem = "Delivery shuru ho chuki hai, ab drivers ki ginti nahi badal sakte.";
    }

    if (problem) {
        event.target.value = settings[key];
        return setStatus(problem);
    }

    settings[key] = value;
    renderSettings();

    if (key === "alertMin") return render();

    if (key === "drivers") {
        activeDriver = null;
        fillPeople();
    }
    if (key === "drivers" || key === "extra") keepDrivers = false;
    if (outlets.length) buildRoute(true);
    else render();
});

// ==========================================
// DRIVERS KE NAAM, NUMBER, PIN
// ==========================================

function newPin() {
    let pin;
    do {
        const n = crypto.getRandomValues(new Uint32Array(1))[0];
        pin = String(100000 + n % 900000);
    } while (people.some(p => p?.pin === pin));
    return pin;
}

function usePeople(list) {
    people = list || [];
    fillPeople();
}

// Har driver ke paas PIN ho
function fillPeople() {
    let added = false;
    while (people.length < settings.drivers) {
        people.push({ name: "", phone: "", pin: newPin() });
        added = true;
    }
    if (added) savePeople();
}

async function savePeople(message = "") {
    try {
        people = (await api("people", { people })).people;
        if (message) setStatus(message);
    } catch (error) {
        setStatus("Driver ki jaankari save nahi hui: " + error.message);
    }
    render();
}

$("tab-people").addEventListener("change", event => {
    const { driver, field } = event.target.dataset;
    if (!field) return;

    const value = event.target.value.trim();

    if (field === "pin" && (!/^\d{6}$/.test(value) ||
        people.some((p, i) => p.pin === value && i !== Number(driver)))) {
        event.target.value = people[driver].pin;
        return setStatus("PIN 6 number ka ho aur kisi doosre driver jaisa na ho.");
    }

    people[driver][field] = value;
    savePeople("Save ho gaya.");
});

function driverLink() {
    return new URL("driver.html", location.href).href;
}

function sendLink(d) {
    let phone = (people[d].phone || "").replace(/\D/g, "").replace(/^0+/, "");
    if (phone.length === 10) phone = "91" + phone;
    if (phone && phone.length < 11) return setStatus("WhatsApp number galat hai.");

    const text =
        `🚚 ${driverName(d)}, aaj ki delivery:\n${driverLink()}\n` +
        `PIN: ${people[d].pin}\n\n` +
        "Link Chrome mein kholein, PIN dalein aur Location Allow karein.";

    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(text)}`, "_blank");
}

// ==========================================
// SAVE + LIVE
// ==========================================

async function savePlan() {
    if (cloud.busy || routeLoading || !outlets.length) return;
    cloud.busy = true;
    render();

    const token = routeToken;
    const data = {
        baseId: cloud.id,
        plan: {
            start: START_LOCATION,
            stopMin: settings.stopMin,
            speed: settings.speed,
            drivers: Array.from({ length: settings.drivers }, (_, d) => ({
                name: driverName(d),
                stops: driverStops(d).map(({ id, name, address, phone, lat, lng }) =>
                    ({ id, name, address, phone, lat, lng }))
            }))
        }
    };

    try {
        let state;
        try {
            state = await api("save", data);
        } catch (error) {
            if (error.code !== "started") throw error;
            if (!confirm(
                "Pichle plan par delivery shuru ho chuki hai. Naya plan save karne par " +
                "drivers ko naya route dikhega (purana hisaab History mein rahega). Save karein?"
            )) throw new Error("Save nahi kiya.");
            state = await api("save", { ...data, force: true });
        }

        cloud.id = state.plan.id;
        cloud.rev = state.plan.rev;
        cloud.savedAt = state.plan.savedAt;
        cloud.error = "";
        cloud.dirty = token !== routeToken;
        setStatus("✅ Save ho gaya. Drivers ko ab ye route dikhega.");
    } catch (error) {
        setStatus("❌ " + error.message);
    }

    cloud.busy = false;
    render();
}

// Server ka poora plan screen par lao
function usePlan(plan, now) {
    clockGap = now - Date.now();
    settings.drivers = plan.drivers.length;
    settings.stopMin = plan.stopMin;
    settings.speed = plan.speed;
    renderSettings();
    fillPeople();

    outlets = plan.drivers.flatMap((driver, d) =>
        driver.stops.map(s => makeOutlet(s, d)).filter(Boolean));
    locations = plan.drivers.map(d => d.loc);
    returnLegs = [];
    activeDriver = null;
    keepDrivers = true;
    optimizePending = false;

    Object.assign(cloud, {
        id: plan.id, rev: plan.rev, savedAt: plan.savedAt, dirty: false, error: ""
    });
    $("ids").value = outlets.map(o => o.id).join(", ");

    showTab("live");
    buildRoute(false);
}

async function poll() {
    if ($("app").hidden || !cloud.id || cloud.busy) return;

    const { id, change } = cloud;

    try {
        const { plan, now } = await api("get");
        if (change !== cloud.change || id !== cloud.id || cloud.busy) return;

        cloud.error = "";

        if (!plan || plan.id !== id || (plan.rev !== cloud.rev && !cloud.dirty)) {
            if (plan && !cloud.dirty) {
                usePlan(plan, now);
                drawMap(true);
                setStatus("Plan doosri jagah se badla gaya, naya dikha diya.");
            } else {
                cloud.error = "Server par plan badal chuka hai. Page refresh karein.";
            }
            return render();
        }

        clockGap = now - Date.now();
        locations = plan.drivers.map(d => d.loc);

        const fresh = new Map(
            plan.drivers.flatMap(d => d.stops.map(s => [s.id, s]))
        );
        let reroute = false;

        outlets.forEach(o => {
            const s = fresh.get(o.id);
            if (!s) return;
            const was = o.skipped;
            applyStatus(o, s);
            if (was !== o.skipped) reroute = true;
        });

        checkAlerts(true);
        if (reroute) buildRoute(false);
        else {
            render();
            drawMap();
        }
    } catch (error) {
        cloud.error = "Live haal nahi aa raha: " + error.message;
        render();
    }
}

setInterval(poll, POLL_MS);

// Driver ki galti admin theek kare
async function setStop(id, status) {
    const o = outlets.find(x => x.id === id);
    if (!o) return;

    if (o.done && !confirm(
        "Undo karne par is dukan ka payment hisaab bhi mit jayega. Pakka?"
    )) return;

    const was = { ...o };
    applyStatus(o, { status, reason: status === "pending" ? "" : "Admin ne kiya" });

    if (was.skipped !== o.skipped) buildRoute(false);
    else { render(); drawMap(); }

    if (!cloud.id) return;
    cloud.change++;

    try {
        await api("mark", {
            planId: cloud.id,
            marks: [{ id, status, reason: o.reason, at: Date.now() }]
        });
    } catch (error) {
        applyStatus(o, was);
        buildRoute(false);
        setStatus("❌ Server par nahi gaya: " + error.message);
    }
    cloud.change++;
}

// ==========================================
// ALERTS
// ==========================================

const alerted = new Set();

function serverNow() {
    return Date.now() + clockGap;
}

function driverAlert(d) {
    const loc = locations[d];
    if (!loc || !pendingStops(d).length) return null;

    const quiet = Math.floor((serverNow() - loc.at) / 60000);
    if (quiet >= LOST_MIN) {
        return {
            key: `${d}-lost-${loc.at}`,
            text: `${driverName(d)} ki location ${quiet} min se nahi aa rahi (phone ya page band, ya net nahi)`
        };
    }

    const still = Math.floor((serverNow() - loc.since) / 60000);
    if (still < settings.alertMin || distance(loc, START_LOCATION) < NEAR_GODOWN_KM) {
        return null;
    }

    const near = driverStops(d)
        .map(o => ({ o, km: distance(loc, o) }))
        .sort((a, b) => a.km - b.km)[0];

    return {
        key: `${d}-still-${loc.since}`,
        text: `${driverName(d)} ${still} min se ek hi jagah hai: ` +
            (near.km < 0.15 ? `${near.o.name} par` : "raste mein")
    };
}

function checkAlerts(sound) {
    const list = Array.from({ length: settings.drivers }, (_, d) => driverAlert(d))
        .filter(Boolean);

    $("alerts").innerHTML = list
        .map(a => `<div class="alert">⚠️ ${safe(a.text)}</div>`).join("");
    $("alertDot").hidden = !list.length;
    document.title = (list.length ? `(${list.length}) ` : "") + "Delivery Control";

    list.filter(a => sound && !alerted.has(a.key)).forEach(a => {
        alerted.add(a.key);
        beep();
        if (window.Notification?.permission === "granted") {
            try { new Notification("Delivery alert", { body: a.text }); } catch (e) { /* mobile */ }
        }
    });
}

function beep() {
    try {
        const audio = new AudioContext();
        const tone = audio.createOscillator();
        tone.connect(audio.destination);
        tone.frequency.value = 880;
        tone.start();
        tone.stop(audio.currentTime + 0.5);
    } catch (e) { /* awaaz band ho to bhi alert dikhega */ }
}

// ==========================================
// SCREEN
// ==========================================

let currentTab = "plan";

function showTab(name) {
    currentTab = name;
    document.querySelectorAll("#tabs button").forEach(b =>
        b.classList.toggle("on", b.dataset.tab === name));
    ["plan", "live", "report", "people"].forEach(t => {
        $("tab-" + t).hidden = t !== name;
    });
    render();
}

$("tabs").addEventListener("click", event => {
    const button = event.target.closest("[data-tab]");
    if (!button) return;
    showTab(button.dataset.tab);

    // Live aur Report hamesha taaza khule
    if (["live", "report"].includes(currentTab)) poll();
});

function selectDriver(d) {
    activeDriver = activeDriver === d ? null : d;
    render();
    drawMap(true);
}

function counts(d) {
    const c = { all: 0, pending: 0, done: 0, skipped: 0, cancelled: 0, cash: 0, upi: 0, udhaar: 0 };
    driverStops(d).forEach(o => {
        c.all++;
        c[o.status]++;
        c.cash += o.cash;
        c.upi += o.upi;
        c.udhaar += o.udhaar;
    });
    return c;
}

function rupees(n) {
    return "₹" + n.toLocaleString("en-IN");
}

function clock(ms) {
    return new Date(ms).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

// Driver abhi kya kar raha hai, aur kab tak wapas aayega
function driverState(d) {
    const c = counts(d);
    const loc = locations[d];

    if (!c.all) return "Koi order nahi";
    if (!c.pending) {
        if (!loc || distance(loc, START_LOCATION) < NEAR_GODOWN_KM) return "✅ Kaam poora";
        return `Godown wapas aa raha hai${loc.back ? `, ${clock(loc.back)} tak` : ""}`;
    }
    if (!loc) {
        return c.all === c.pending ? "Abhi shuru nahi kiya" : "Location nahi aa rahi";
    }

    const back = loc.back || serverNow() + driverStats(d).total * 60000;
    return `Wapsi lagbhag ${clock(back)} tak`;
}

function cardHtml(d, live) {
    const c = counts(d);
    const s = driverStats(d);
    const open = activeDriver === d;
    const width = n => `style="width:${n / c.all * 100}%"`;

    return `
        <div class="card ${open ? "open" : ""}">
            <button class="card-top" data-act="select" data-driver="${d}">
                <span class="dot" style="background:${driverColor(d)}"></span>
                <span>
                    <strong>${safe(driverName(d))}</strong>
                    <span class="muted">${live
                        ? safe(driverState(d))
                        : s.stops.length
                            ? `${s.stops.length} stops · ${s.km.toFixed(1)} km`
                            : "Koi order nahi"}</span>
                </span>
                <span class="big">${live
                    ? `${c.done}/${c.all}`
                    : s.stops.length ? formatTime(s.total) : ""}</span>
            </button>
            ${live && c.all ? `
                <div class="bar">
                    <i ${width(c.done)}></i>
                    <i class="skip" ${width(c.skipped)}></i>
                    <i class="cancel" ${width(c.cancelled)}></i>
                </div>
                <div class="tags">
                    <span class="tag">${c.pending} baaki</span>
                    <span class="tag done">${c.done} delivered</span>
                    <span class="tag skipped">${c.skipped} skip</span>
                    <span class="tag cancelled">${c.cancelled} cancel</span>
                </div>
            ` : ""}
            ${open ? driverStops(d).map(stopHtml).join("") : ""}
        </div>
    `;
}

function stopHtml(o) {
    const options = Array.from({ length: settings.drivers }, (_, d) =>
        `<option value="${d}" ${d === o.driver ? "selected" : ""}>${safe(driverName(d))}</option>`
    ).join("");

    const paid = [["Cash", o.cash], ["UPI", o.upi], ["Udhaar", o.udhaar]]
        .filter(x => x[1]).map(x => `${x[0]} ${rupees(x[1])}`).join(", ");

    return `
        <div class="stop">
            <span class="num" style="background:${
                o.done ? "#128a52" : o.skipped ? "#98a2b3" : driverColor(o.driver)
            }">${o.no}</span>
            <div>
                <b>${safe(o.name)}</b>
                <div class="muted">ID ${safe(o.id)}${o.leg ? ` · ${legText(o)}` : ""}</div>
                ${o.status === "pending" ? "" : `
                    <span class="tag ${o.status}">${STATUS_TEXT[o.status]}</span>
                    <span class="muted">${safe([o.time, o.reason, paid].filter(Boolean).join(" · "))}</span>
                `}
                <div class="stop-tools">
                    ${o.status === "pending" ? `
                        <select data-move="${safe(o.id)}" aria-label="Driver badlo">${options}</select>
                        ${cloud.id ? `
                            <button class="btn small" data-act="done" data-id="${safe(o.id)}">Delivered</button>
                            <button class="btn small" data-act="cancelled" data-id="${safe(o.id)}">Cancel</button>
                        ` : ""}
                    ` : `
                        <button class="btn small" data-act="pending" data-id="${safe(o.id)}">↩ Undo</button>
                    `}
                </div>
            </div>
        </div>
    `;
}

function reportText() {
    const lines = [`📋 *Delivery Report* (${cloud.savedAt})`];
    const sum = { all: 0, done: 0, skipped: 0, cancelled: 0, pending: 0, cash: 0, upi: 0, udhaar: 0 };

    for (let d = 0; d < settings.drivers; d++) {
        const c = counts(d);
        if (!c.all) continue;
        Object.keys(sum).forEach(k => { sum[k] += c[k]; });

        lines.push(
            `\n*${driverName(d)}*: ${c.done}/${c.all} delivered` +
            (c.skipped ? `, ${c.skipped} skip` : "") +
            (c.cancelled ? `, ${c.cancelled} cancel` : "") +
            (c.pending ? `, ${c.pending} baaki` : ""),
            `Cash ${rupees(c.cash)} | UPI ${rupees(c.upi)} | Udhaar ${rupees(c.udhaar)}`
        );

        driverStops(d).forEach(o => {
            if (o.skipped) {
                lines.push(`- ${STATUS_TEXT[o.status]}: ${o.name} (${o.id}) ${o.reason}`);
            }
            if (o.udhaar) lines.push(`- Udhaar: ${o.name} (${o.id}) ${rupees(o.udhaar)}`);
        });
    }

    lines.push(
        `\n*TOTAL*: ${sum.done}/${sum.all} delivered, ${sum.skipped} skip, ` +
        `${sum.cancelled} cancel, ${sum.pending} baaki`,
        `Cash ${rupees(sum.cash)} | UPI ${rupees(sum.upi)} | Udhaar ${rupees(sum.udhaar)}`
    );

    return { text: lines.join("\n"), sum };
}

async function copyReport() {
    try {
        await navigator.clipboard.writeText(reportText().text);
        setStatus("Report copy ho gayi.");
    } catch (e) {
        setStatus("Copy nahi hua, neeche se khud select karke copy karein.");
    }
}

function render() {
    const all = Array.from({ length: settings.drivers }, (_, d) => d);
    const wait = `<p class="muted">⏳ Batwara aur rasta ban raha hai...</p>`;

    $("findBtn").disabled = routeLoading || cloud.busy;

    $("chips").innerHTML = outlets.length && !routeLoading ? [
        `<button class="chip ${activeDriver === null ? "" : "off"}" data-chip="">Sabhi</button>`,
        ...all.filter(d => driverStops(d).length).map(d => `
            <button class="chip ${activeDriver === null || activeDriver === d ? "" : "off"}" data-chip="${d}">
                <span class="dot" style="background:${driverColor(d)}"></span>${safe(driverName(d))}
            </button>`)
    ].join("") : "";

    $("planBox").innerHTML = !outlets.length ? "" : routeLoading ? wait : `
        <h3>2. Batwara dekhein</h3>
        ${all.map(d => cardHtml(d, false)).join("")}
        <button class="btn" data-act="redo" ${
            outlets.some(o => o.status !== "pending") ? "disabled" : ""
        }>↻ Dobara baanto</button>
    `;

    $("tab-live").innerHTML = !cloud.id
        ? `<p class="muted">Plan save karne ke baad drivers ka live haal yahan dikhega.</p>`
        : all.map(d => cardHtml(d, true)).join("") +
          `<p class="muted">Har minute apne aap update hota hai. Alert ke liye page khula rakhein.</p>`;

    if (currentTab === "report") {
        const { text, sum } = reportText();
        $("tab-report").innerHTML = !cloud.id
            ? `<p class="muted">Plan save karne ke baad report yahan banegi.</p>`
            : `
                <div class="totals">
                    <div><b>${sum.done}</b><small>Delivered</small></div>
                    <div><b>${sum.skipped}</b><small>Skip</small></div>
                    <div><b>${sum.cancelled}</b><small>Cancel</small></div>
                    <div><b>${rupees(sum.cash)}</b><small>Cash</small></div>
                    <div><b>${rupees(sum.upi)}</b><small>UPI</small></div>
                    <div><b>${rupees(sum.udhaar)}</b><small>Udhaar</small></div>
                </div>
                <button class="btn blue" data-act="copy">📋 Report copy karo</button>
                <pre>${safe(text)}</pre>
            `;
    }

    // Likhte waqt box na badle
    if (!$("tab-people").contains(document.activeElement)) {
        $("tab-people").innerHTML = all.map(d => people[d] ? `
            <h3>${safe(driverName(d))}</h3>
            <div class="person">
                <input data-driver="${d}" data-field="name" placeholder="Naam" maxlength="40"
                    value="${safe(people[d].name)}">
                <input data-driver="${d}" data-field="phone" type="tel" placeholder="WhatsApp no."
                    maxlength="20" value="${safe(people[d].phone)}">
                <input data-driver="${d}" data-field="pin" inputmode="numeric" maxlength="6"
                    aria-label="PIN" value="${safe(people[d].pin)}">
            </div>
            <button class="btn small" style="margin-top:7px" data-act="send" data-driver="${d}">
                📲 Link aur PIN WhatsApp karo</button>
        ` : "").join("") +
        `<p class="muted">Aakhri box PIN hai. Har driver ko sirf uska apna PIN dein.</p>`;
    }

    $("saveBar").innerHTML = `
        <div class="muted">${
            cloud.error ? `⚠️ ${safe(cloud.error)}` :
            !outlets.length ? "Shuru karne ke liye Outlet IDs dalein." :
            cloud.dirty ? "🟠 Badlav abhi save nahi hue, drivers ko nahi dikhenge." :
            `🟢 Live · ${safe(cloud.savedAt)} ko save hua`
        }</div>
        <button class="btn green" data-act="save" ${
            cloud.dirty && outlets.length && !routeLoading && !cloud.busy ? "" : "disabled"
        }>${cloud.busy ? "Save ho raha hai..." : "💾 Drivers ke liye save karo"}</button>
    `;

    checkAlerts(false);
}

document.querySelector("aside").addEventListener("click", event => {
    const button = event.target.closest("[data-act]");
    if (!button) return;

    const { act, id, driver } = button.dataset;

    if (act === "select") selectDriver(Number(driver));
    else if (act === "save") savePlan();
    else if (act === "copy") copyReport();
    else if (act === "send") sendLink(Number(driver));
    else if (act === "redo") {
        keepDrivers = false;
        buildRoute(true);
    } else setStop(id, act);
});

document.querySelector("aside").addEventListener("change", event => {
    const id = event.target.dataset.move;
    if (id) moveStop(id, Number(event.target.value));
});

$("chips").addEventListener("click", event => {
    const chip = event.target.closest("[data-chip]");
    if (!chip) return;
    if (chip.dataset.chip === "") activeDriver = null;
    else return selectDriver(Number(chip.dataset.chip));
    render();
    drawMap(true);
});

// ==========================================
// MAP
// ==========================================

function createMap() {
    map = L.map("map", { preferCanvas: true })
        .setView([START_LOCATION.lat, START_LOCATION.lng], 12);

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap | Routes: OSRM",
        updateWhenIdle: true,
        keepBuffer: 3
    }).addTo(map);

    routeLayer = L.layerGroup().addTo(map);
    markerLayer = L.layerGroup().addTo(map);
    truckLayer = L.layerGroup().addTo(map);

    map.on("zoomend moveend", scheduleLabelPlacement);
}

window.addEventListener("resize", () => {
    map?.invalidateSize(false);
    scheduleLabelPlacement();
});

function makePin(o) {
    const color = o.done ? "#128a52"
        : o.skipped ? "#98a2b3"
        : routeLoading ? "#172033" : driverColor(o.driver);

    return L.divIcon({
        className: "",
        html: `
            <div style="position:relative;width:1px;height:1px;">
                <span style="position:absolute;transform:translate(-50%,-50%);
                    width:22px;height:22px;border-radius:50%;background:${color};
                    color:#fff;border:2px solid #fff;box-shadow:0 1px 4px #0007;
                    display:grid;place-items:center;font:700 10px system-ui,sans-serif;">
                    ${routeLoading ? "" : o.done ? "✓" : o.no}</span>
                <span class="pin-name" style="position:absolute;max-width:140px;
                    overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
                    background:#fffffff2;color:#172033;border-radius:5px;padding:2px 6px;
                    font:600 11px/14px system-ui,sans-serif;box-shadow:0 1px 3px #0005;"
                >${safe(o.name)}</span>
            </div>
        `,
        iconSize: [1, 1],
        iconAnchor: [0, 0]
    });
}

// ==========================================
// SMART LABEL PLACEMENT
// 8 DIRECTIONS + COLLISION CHECK
// ==========================================

function placeOutletNames() {
    if (!map || !outletMarkers.length) return;

    const placed = [];
    const mapSize = map.getSize();

    const directions = [
        { name: "right", x: 1, y: 0 },
        { name: "left", x: -1, y: 0 },
        { name: "top", x: 0, y: -1 },
        { name: "bottom", x: 0, y: 1 },
        { name: "top-right", x: 1, y: -1 },
        { name: "top-left", x: -1, y: -1 },
        { name: "bottom-right", x: 1, y: 1 },
        { name: "bottom-left", x: -1, y: 1 }
    ];

    const gap = 1;
    const pointRadius = 11;

    const markerData = outletMarkers
        .map((marker, index) => {
            const element = marker.getElement();
            if (!element) return null;

            const label = element.querySelector(".pin-name");
            if (!label) return null;

            const point = map.latLngToContainerPoint(
                marker.getLatLng()
            );

            return {
                marker,
                label,
                point,
                index,
                width: label.offsetWidth,
                height: label.offsetHeight
            };
        })
        .filter(Boolean);

    // Put longer labels first to give them more placement space.
    markerData.sort((a, b) => {
        const areaA = a.width * a.height;
        const areaB = b.width * b.height;
        return areaB - areaA;
    });

    markerData.forEach(item => {
        const {
            label,
            point,
            width,
            height
        } = item;

        let best = null;

        directions.forEach(direction => {
            let left;
            let top;

            if (direction.x === 1) {
                left = point.x + pointRadius + gap;
            } else if (direction.x === -1) {
                left = point.x - pointRadius - gap - width;
            } else {
                left = point.x - width / 2;
            }

            if (direction.y === 1) {
                top = point.y + pointRadius + gap;
            } else if (direction.y === -1) {
                top = point.y - pointRadius - gap - height;
            } else {
                top = point.y - height / 2;
            }

            const rect = {
                left,
                top,
                right: left + width,
                bottom: top + height
            };

            let overlapArea = 0;

            placed.forEach(other => {
                const overlapX = Math.max(
                    0,
                    Math.min(rect.right, other.right) -
                    Math.max(rect.left, other.left)
                );

                const overlapY = Math.max(
                    0,
                    Math.min(rect.bottom, other.bottom) -
                    Math.max(rect.top, other.top)
                );

                overlapArea += overlapX * overlapY;
            });

            // Avoid placing labels outside the visible map.
            const outside =
                Math.max(0, -rect.left) +
                Math.max(0, rect.right - mapSize.x) +
                Math.max(0, -rect.top) +
                Math.max(0, rect.bottom - mapSize.y);

            // Prefer labels close to their own marker.
            const centerDistance = Math.hypot(
                rect.left + width / 2 - point.x,
                rect.top + height / 2 - point.y
            );

            const score =
                overlapArea * 10000 +
                outside * 1000 +
                centerDistance;

            if (!best || score < best.score) {
                best = {
                    rect,
                    score,
                    direction: direction.name
                };
            }
        });

        if (!best) return;

        placed.push(best.rect);

        // Position label relative to its own marker.
        label.style.left =
            `${best.rect.left - point.x}px`;

        label.style.top =
            `${best.rect.top - point.y}px`;

        label.style.transform = "none";
        label.dataset.position = best.direction;
    });
}

function scheduleLabelPlacement() {
    if (labelFrame) {
        cancelAnimationFrame(labelFrame);
    }

    labelFrame = requestAnimationFrame(() => {
        labelFrame = null;
        placeOutletNames();
    });
}

// ==========================================
// ROUTE AUR PINS
// ==========================================

function drawRoute() {
    routeLayer.clearLayers();
    if (routeLoading) return;

    const lines = [];

    for (let d = 0; d < settings.drivers; d++) {
        if (activeDriver !== null && activeDriver !== d) continue;

        const stops = driverStops(d).filter(o => !o.skipped);
        stops.forEach(o => {
            if (o.leg) lines.push({ leg: o.leg, d, done: o.done, to: `${o.no}. ${o.name}` });
        });
        if (stops.length && returnLegs[d]) {
            lines.push({ leg: returnLegs[d], d, back: true, to: "Godown wapsi" });
        }
    }

    // Delivered wala rasta sabse neeche
    lines.sort((a, b) => (b.done ? 1 : 0) - (a.done ? 1 : 0));

    lines.filter(x => !x.back).forEach(x => L.polyline(x.leg.path, {
        color: "#fff", weight: 7, opacity: 0.9, interactive: false
    }).addTo(routeLayer));

    lines.forEach(x => L.polyline(x.leg.path, {
        color: x.done ? "#a3acbd" : driverColor(x.d),
        weight: x.back ? 3 : 4.5,
        opacity: x.back ? 0.55 : 0.9,
        dashArray: x.back || x.leg.approx ? "7 7" : null
    }).addTo(routeLayer).bindPopup(
        `<b>${safe(driverName(x.d))}</b><br>${safe(x.to)}<br>${legText(x)}`
    ));
}

// fit = true: poora route screen par lao
function drawMap(fit = false) {
    if (!map) return;

    markerLayer.clearLayers();
    truckLayer.clearLayers();
    outletMarkers = [];

    L.marker([START_LOCATION.lat, START_LOCATION.lng], {
        icon: L.divIcon({
            className: "",
            html: `<div class="truck">🏠 Godown</div>`,
            iconSize: [0, 0]
        })
    }).addTo(markerLayer);

    const shown = outlets.filter(o => activeDriver === null || o.driver === activeDriver);

    shown.forEach(o => {
        const marker = L.marker([o.lat, o.lng], { icon: makePin(o), riseOnHover: true })
            .addTo(markerLayer)
            .bindPopup(
                `<b>${o.no}. ${safe(o.name)}</b><br>${safe(driverName(o.driver))}` +
                ` · ${STATUS_TEXT[o.status]}<br>ID ${safe(o.id)}<br>${safe(o.address)}`
            );
        outletMarkers.push(marker);
    });

    locations.forEach((loc, d) => {
        if (!loc || (activeDriver !== null && activeDriver !== d)) return;
        const old = serverNow() - loc.at > LOST_MIN * 60000;
        L.marker([loc.lat, loc.lng], {
            icon: L.divIcon({
                className: "",
                html: `<div class="truck" style="background:${driverColor(d)};${
                    old ? "opacity:.6" : ""}">🚚 ${safe(driverName(d))}</div>`,
                iconSize: [0, 0]
            }),
            zIndexOffset: 5000
        }).addTo(truckLayer).bindPopup(
            `<b>${safe(driverName(d))}</b><br>Location ${clock(loc.at - clockGap)} ki hai`
        );
    });

    drawRoute();

    if (fit && shown.length) {
        map.fitBounds(
            [START_LOCATION, ...shown].map(p => [p.lat, p.lng]),
            { paddingTopLeft: [40, 70], paddingBottomRight: [40, 30], maxZoom: 15 }
        );
    }

    scheduleLabelPlacement();
}

// ==========================================
// START
// ==========================================

loadSettings();
renderSettings();

if (localStorage.getItem(KEY_NAME)) openApp();
