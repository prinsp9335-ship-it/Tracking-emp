/* ==========================================
   OUTLET ROUTE
   ROAD ROUTE + MULTI DRIVER + WHATSAPP
   FIXED START: 28.432970, 77.079961
========================================== */

const SHEET_ID = "1u7RN-0d34sy01gXlJjc16C-ZTOdsQPj94X9NXSWabqo";
const SHEET_TAB = "location";

const START_LOCATION = {
    lat: 28.432970,
    lng: 77.079961
};

const CACHE_KEY = "outlet_route_cache_v3";
const CACHE_TIME = 60 * 1000;

// Road route server (free OSRM demo server, live traffic nahi hota).
const OSRM_URL = "https://router.project-osrm.org";
const OSRM_GAP_MS = 1100;       // server ka rule: 1 second mein 1 request
const OSRM_TIMEOUT_MS = 20000;
const TABLE_LIMIT = 100;        // server limit: ek baar mein itne points
const ROUTE_CHUNK = 80;         // ek request mein itne points

// Settings page par badal sakte hain; ye sirf shuruaati values hain.
const SETTINGS_KEY = "outlet_route_settings_v1";
const MAX_DRIVERS = 10;

const settings = {
    drivers: 6,      // kitne driver
    stopMin: 15,     // ek dukan par kitne minute
    speed: 40,       // gaadi ki speed km/h
    extra: 2,        // area na toote isliye barabar hisse se kitne order zyada chalenge
    people: []       // [{ name, phone }] sirf isi browser mein save
};

const DRIVER_COLORS = [
    "#1769e0", "#d93025", "#8430ce", "#00838f", "#795548",
    "#d01884", "#5f6b00", "#3949ab", "#ad4e00", "#37474f"
];

let outlets = [];
let outletLookup = new Map();
let allOutletData = [];

let map;
let markerLayer;
let routeLayer;
let summaryBox;

let currentLocation = null;
let sheetPromise = null;
let searchTimer = null;
let searchToken = 0;
let lastSearch = "";

let routeToken = 0;
let routeLoading = false;
let optimizePending = false;

let activeDriver = null;   // null = sabhi drivers
let returnLegs = [];       // har driver ka godown wapsi ka rasta
let lastOsrmCall = 0;

let outletMarkers = [];
let labelFrame = null;

// ==========================================
// MAP INITIALIZATION
// ==========================================

map = L.map("map", {
    preferCanvas: true,
    zoomControl: true
}).setView([START_LOCATION.lat, START_LOCATION.lng], 12);

L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap | Routes: OSRM",
    updateWhenIdle: true,
    keepBuffer: 3
}).addTo(map);

routeLayer = L.layerGroup().addTo(map);
markerLayer = L.layerGroup().addTo(map);

// Map ke upar total time / distance ka box
const summaryControl = L.control({ position: "topright" });

summaryControl.onAdd = () => {
    summaryBox = L.DomUtil.create("div");
    summaryBox.id = "routeSummary";
    summaryBox.style.cssText =
        "display:none;background:#fff;color:#182230;padding:9px 12px;" +
        "border-radius:10px;box-shadow:0 2px 8px rgba(0,0,0,.3);" +
        "font:12px/1.5 Arial,sans-serif;width:215px;max-height:60vh;overflow:auto;";
    L.DomEvent.disableClickPropagation(summaryBox);
    L.DomEvent.disableScrollPropagation(summaryBox);
    return summaryBox;
};

summaryControl.addTo(map);

// ==========================================
// COMMON FUNCTIONS
// ==========================================

function setStatus(message) {
    document.getElementById("status").textContent = message;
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

// Ek stop tak pahunchne ka time aur distance
function legText(o) {
    if (!o.leg) return "Route ban raha hai...";

    return `🚗 ${formatTime(legMin(o.leg))} · ${o.leg.km.toFixed(1)} km` +
        (o.leg.approx ? " (andaaza)" : "");
}

// ==========================================
// GOOGLE SHEET CACHE
// ==========================================

function buildLookup(data) {
    allOutletData = data || [];
    outletLookup = new Map();

    allOutletData.forEach(row => {
        const id = String(row["Outlet Id"] ?? "").trim();
        if (id) outletLookup.set(id, row);
    });
}

function loadCache() {
    try {
        const cached = JSON.parse(
            localStorage.getItem(CACHE_KEY) || "null"
        );

        if (!cached || !Array.isArray(cached.data)) return false;

        buildLookup(cached.data);
        return Date.now() - cached.savedAt < CACHE_TIME;

    } catch (e) {
        return false;
    }
}

async function fetchSheet() {
    const url =
        `https://opensheet.elk.sh/${SHEET_ID}/${encodeURIComponent(SHEET_TAB)}`;

    const response = await fetch(url);

    if (!response.ok) {
        throw new Error("Google Sheet data load nahi hua.");
    }

    const data = await response.json();

    if (!Array.isArray(data)) {
        throw new Error("Google Sheet data format galat hai.");
    }

    buildLookup(data);

    try {
        localStorage.setItem(
            CACHE_KEY,
            JSON.stringify({
                savedAt: Date.now(),
                data
            })
        );
    } catch (e) {
        console.warn("Browser cache save nahi hua.");
    }

    return data;
}

function refreshSheetInBackground() {
    if (sheetPromise) return sheetPromise;

    sheetPromise = fetchSheet()
        .catch(error => {
            console.warn("Background refresh:", error);
        })
        .finally(() => {
            sheetPromise = null;
        });

    return sheetPromise;
}

async function ensureSheet() {
    if (allOutletData.length) return allOutletData;

    const fresh = loadCache();

    if (allOutletData.length) {
        if (!fresh) refreshSheetInBackground();
        return allOutletData;
    }

    return refreshSheetInBackground();
}

// ==========================================
// SECTION SWITCHING
// ==========================================

function showSection(sectionId, button) {
    document.querySelectorAll(".content-section")
        .forEach(section => section.classList.remove("active"));

    document.getElementById(sectionId).classList.add("active");

    document.querySelectorAll(".section-tab")
        .forEach(tab => tab.classList.remove("active"));

    button.classList.add("active");

    if (sectionId === "mapSection") {
        requestAnimationFrame(() => {
            map.invalidateSize(false);
            scheduleLabelPlacement();
        });
    }
}

// ==========================================
// FULL SCREEN MAP
// ==========================================

function toggleFullMap() {
    const section = document.getElementById("mapSection");
    const button = section.querySelector(".fullscreen-btn");

    const isFull = section.classList.toggle("map-fullscreen");

    document.body.classList.toggle("map-is-fullscreen", isFull);

    button.textContent = isFull
        ? "✕ Close Full Screen"
        : "⛶ Full Screen";

    requestAnimationFrame(() => {
        map.invalidateSize(false);
        scheduleLabelPlacement();
    });
}

// ==========================================
// OPTIONAL GPS
// ==========================================

function getPosition() {
    return new Promise((resolve, reject) => {
        if (!navigator.geolocation) {
            reject(new Error("GPS available nahi hai."));
            return;
        }

        navigator.geolocation.getCurrentPosition(
            position => resolve({
                lat: position.coords.latitude,
                lng: position.coords.longitude
            }),
            error => reject(new Error(
                error.code === 1
                    ? "Location permission allow karein."
                    : "Current location nahi mil paayi."
            )),
            {
                enableHighAccuracy: false,
                timeout: 7000,
                maximumAge: 60000
            }
        );
    });
}

async function locateMe() {
    setStatus("GPS location search ho rahi hai...");

    try {
        currentLocation = await getPosition();

        document.getElementById("gpsLabel").textContent =
            "GPS connected";

        drawMap();

        map.setView(
            [currentLocation.lat, currentLocation.lng],
            15
        );

        setStatus(
            "GPS connected. Delivery starting point fixed rahega."
        );

    } catch (e) {
        setStatus(e.message);
    }
}

// ==========================================
// OUTLET DATA CONVERSION
// ==========================================

function makeOutlet(row, id) {
    // Khali cell ko 0 na maana jaye
    const lat = parseFloat(row.Latitude);
    const lng = parseFloat(row.Longitude);

    if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        (lat === 0 && lng === 0) ||
        Math.abs(lat) > 90 ||
        Math.abs(lng) > 180
    ) {
        return null;
    }

    return {
        id,
        name: String(row["Outlet Name"] || "Unnamed Outlet"),
        address: String(row.Address || ""),
        lat,
        lng,
        link: String(row.Location || ""),
        done: false,
        skipped: false,
        driver: 0,
        no: 0,      // driver ki list mein number
        leg: null   // { km, path, approx }
    };
}

// ==========================================
// FAST OUTLET SEARCH
// ==========================================

async function loadOutlets() {
    const ids = parseIds();
    const btn = document.getElementById("findBtn");

    if (!ids.length) {
        setStatus("Pehle Outlet IDs enter karein.");
        return;
    }

    const myToken = ++searchToken;
    const signature = ids.join(",");

    lastSearch = signature;

    btn.disabled = true;
    btn.textContent = "Searching...";
    setStatus("Outlet search ho raha hai...");

    try {
        await ensureSheet();

        if (myToken !== searchToken) return;
        if (signature !== parseIds().join(",")) return;

        const found = [];
        const missing = [];

        for (const id of ids) {
            const row = outletLookup.get(id);
            const outlet = row ? makeOutlet(row, id) : null;

            if (outlet) found.push(outlet);
            else missing.push(id);
        }

        if (!found.length) {
            throw new Error(
                "Valid outlets nahi mile. Sheet mein Latitude aur Longitude check karein."
            );
        }

        // Pehle turant pins dikhao, phir batwara aur road route
        outlets = found;
        returnLegs = [];
        activeDriver = null;
        routeLoading = true;

        render();
        drawMap(true);

        buildRoute(
            true,
            missing.length
                ? ` Not found/invalid: ${missing.join(", ")}`
                : ""
        );

    } catch (error) {
        if (myToken === searchToken) {
            setStatus(error.message || "Search error.");
        }

    } finally {
        if (myToken === searchToken) {
            btn.disabled = false;
            btn.textContent = "Find Outlets & Show Map";
        }
    }
}

// ==========================================
// AUTO SEARCH ON TYPING
// ==========================================

document.getElementById("ids").addEventListener("input", () => {
    clearTimeout(searchTimer);

    const ids = parseIds();
    if (!ids.length) return;

    searchTimer = setTimeout(() => {
        const signature = parseIds().join(",");

        if (signature && signature !== lastSearch) {
            loadOutlets();
        }
    }, 450);
});

// ==========================================
// DRIVERS
// ==========================================

function driverName(d) {
    return settings.people[d]?.name?.trim() || `Driver ${d + 1}`;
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

function selectDriver(d) {
    activeDriver = activeDriver === d ? null : d;
    render();
    drawMap(true);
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

    if (outlets.some(o => o.done)) {
        // Maal gaadi mein ja chuka hai: driver mat badlo, sirf order sudharo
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

    // Adhoora batwara naye request mein bhi pura ho
    optimizePending = optimizePending || optimize;

    // Batwara badla: jab tak dobara save na karein, drivers ko purana dikhega
    if (optimize) cloud.planId = null;
    routeLoading = true;

    setStatus("Drivers mein batwara aur road route ban raha hai..." + note);
    updateSummary();
    renderDrivers();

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

    setStatus(
        (failed
            ? "Road route nahi mil paaya, abhi andaaze se batwara dikh raha hai. " +
              "Dobara try karne ke liye Optimize Route dabayein."
            : `${outlets.length} outlets ${settings.drivers} driver mein baant diye. ` +
              "Neeche se har driver ko WhatsApp karein.") + note
    );

    render();
    drawMap();
}

// "Optimize Route" button
function reorderRoute() {
    if (!outlets.length) {
        setStatus("Pehle outlets load karein.");
        return;
    }

    buildRoute(true);
}

// ==========================================
// MAP PAR DRIVERS KA BOX
// ==========================================

function updateSummary() {
    if (!outlets.length) {
        summaryBox.style.display = "none";
        return;
    }

    summaryBox.style.display = "block";

    if (routeLoading) {
        summaryBox.innerHTML = "<b>⏳ Route ban raha hai...</b>";
        return;
    }

    let html = `
        <div onclick="selectDriver(null)" style="cursor:pointer;padding:3px 0;">
            <b>${activeDriver === null ? "👥 Sabhi drivers" : "← Sabhi drivers dikhao"}</b>
        </div>
    `;

    for (let d = 0; d < settings.drivers; d++) {
        const s = driverStats(d);
        const on = activeDriver === null || activeDriver === d;

        html += `
            <div onclick="selectDriver(${d})" style="
                cursor:pointer;padding:4px 0 4px 8px;margin-top:3px;
                border-left:5px solid ${driverColor(d)};
                opacity:${on ? 1 : .45};">
                <b>${safe(driverName(d))}</b> ·
                ${s.stops.length
                    ? `${formatTime(s.total)}<br>${s.stops.length} stops · ${s.km.toFixed(1)} km`
                    : "koi stop baaki nahi"}
            </div>
        `;
    }

    summaryBox.innerHTML = html;
}

// ==========================================
// DRIVER PANEL (SETTINGS + WHATSAPP)
// ==========================================

function saveSettings() {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (e) {
        console.warn("Settings save nahi hui.");
    }
}

function loadSettings() {
    try {
        const saved = JSON.parse(
            localStorage.getItem(SETTINGS_KEY) || "null"
        );
        if (!saved) return;

        ["drivers", "stopMin", "speed", "extra"].forEach(key => {
            if (Number.isFinite(saved[key])) settings[key] = saved[key];
        });
        if (Array.isArray(saved.people)) settings.people = saved.people;
    } catch (e) {
        console.warn("Settings load nahi hui.");
    }
}

function changeSetting(key, input, min, max) {
    const value = Math.round(Number(input.value));

    if (!input.value || !(value >= min && value <= max)) {
        input.value = settings[key];
        setStatus(`${min} se ${max} ke beech number dalein.`);
        return;
    }

    if (key === "drivers" && outlets.some(o => o.done)) {
        input.value = settings[key];
        setStatus(
            "Delivery shuru ho chuki hai, ab drivers ki ginti nahi badal sakte."
        );
        return;
    }

    settings[key] = value;
    input.value = value;
    saveSettings();

    activeDriver = null;
    if (outlets.length) buildRoute(true);
}

function changePerson(d, field, value) {
    settings.people[d] = { ...settings.people[d], [field]: value.trim() };
    saveSettings();
    updateSummary();
}

function createDriverPanel() {
    const panel = document.createElement("section");
    panel.className = "panel";

    const field = (key, text, min, max) => `
        <div>
            <small>${text}</small>
            <input type="number" min="${min}" max="${max}"
                value="${settings[key]}" class="drv-input" data-key="${key}"
                onchange="changeSetting('${key}', this, ${min}, ${max})">
        </div>
    `;

    panel.innerHTML = `
        <style>
            .drv-grid { display:grid; grid-template-columns:repeat(2,1fr); gap:8px; }
            .drv-input { width:100%; padding:9px; border:1px solid #d7deea;
                border-radius:8px; font:14px Arial; }
            .drv-card { border:1px solid #e7ebf2; border-left-width:6px;
                border-radius:10px; padding:10px; margin-top:9px; }
            .drv-card .drv-people { display:grid; grid-template-columns:1fr 1fr;
                gap:6px; margin:8px 0; }
            .drv-card .drv-buttons { display:grid;
                grid-template-columns:2fr 1fr 1fr; gap:6px; }
            .drv-card button { padding:9px 6px; font-size:12px; }
        </style>
        <label>👥 Drivers</label>
        <div class="drv-grid">
            ${field("drivers", "Kitne driver", 1, MAX_DRIVERS)}
            ${field("stopMin", "Dukan par min", 0, 240)}
            ${field("speed", "Speed km/h", 5, 120)}
            ${field("extra", "Order zyada chalenge", 0, 100)}
        </div>
        <small>"Order zyada chalenge" badhane par ek area ek hi driver ke paas
        rehta hai, par kisi ko zyada order mil sakte hain.</small>
        <div id="cloudBox"></div>
        <div id="driverCards"></div>
    `;

    document.querySelector(".section-tabs").before(panel);
}

function renderDrivers() {
    renderCloud();

    const box = document.getElementById("driverCards");

    if (!outlets.length) {
        box.innerHTML = "";
        return;
    }

    if (routeLoading) {
        box.innerHTML =
            `<div class="status">⏳ Batwara ho raha hai...</div>`;
        return;
    }

    box.innerHTML = Array.from({ length: settings.drivers }, (_, d) => {
        const s = driverStats(d);
        const person = settings.people[d] || {};
        const off = s.stops.length ? "" : "disabled";

        return `
            <div class="drv-card" style="border-left-color:${driverColor(d)};">
                ${s.stops.length
                    ? `<b>${formatTime(s.total)}</b> ·
                       ${s.stops.length} stops · ${s.km.toFixed(1)} km
                       <br><small>Driving ${formatTime(s.driveMin)} +
                       dukan ${formatTime(s.shopMin)}, godown wapsi ke saath</small>`
                    : "<b>Koi stop baaki nahi</b>"}
                <div class="drv-people">
                    <input class="drv-input" placeholder="Driver ${d + 1} ka naam"
                        value="${safe(person.name)}"
                        onchange="changePerson(${d}, 'name', this.value)">
                    <input class="drv-input" type="tel" placeholder="WhatsApp number"
                        value="${safe(person.phone)}"
                        onchange="changePerson(${d}, 'phone', this.value)">
                </div>
                <div class="drv-buttons">
                    <button class="success" ${off}
                        onclick="sendWhatsApp(${d})">📲 WhatsApp bhejo</button>
                    <button class="secondary" ${off}
                        onclick="copyText(driverMessage(${d}))">Copy</button>
                    <button class="secondary" ${off}
                        onclick="selectDriver(${d})">Map</button>
                </div>
            </div>
        `;
    }).join("");
}

// ==========================================
// DRIVER WEB KE LIYE PLAN SAVE + LIVE STATUS
// ==========================================

const cloud = {
    planId: null,    // server par jo plan hai, wahi screen par hai
    savedAt: "",
    marks: 0,        // purana jawab naye mark ko na mitaye
    busy: false,
    message: ""
};

const CLOUD_KEY = "outlet_route_admin_key";

async function cloudApi(action, data = {}) {
    let json;

    try {
        // text/plain: Apps Script ke saath browser ko yahi chalta hai
        const response = await fetch(window.API_URL, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
                action,
                key: localStorage.getItem(CLOUD_KEY) || "",
                ...data
            })
        });
        json = await response.json();
    } catch (e) {
        throw new Error("Server nahi mila. Internet aur API_URL check karein.");
    }

    if (!json.ok) {
        const error = new Error(json.message);
        error.code = json.code;
        throw error;
    }

    return json.plan;
}

function renderCloud() {
    const box = document.getElementById("cloudBox");

    // Password likhte waqt box dobara na bane
    if (box.contains(document.activeElement) &&
        document.activeElement.tagName === "INPUT") return;

    if (!window.API_URL) {
        box.innerHTML =
            `<div class="status">Driver web chalu karne ke liye config.js mein API_URL dalein.</div>`;
        return;
    }

    const off = cloud.busy || routeLoading ? "disabled" : "";
    const link = new URL("driver.html", location.href).href;
    const local = ["localhost", "127.0.0.1", ""].includes(location.hostname);

    box.innerHTML = `
        <input class="drv-input" type="password" autocomplete="off"
            style="margin-top:10px" placeholder="Admin password (Code.gs wala)"
            value="${safe(localStorage.getItem(CLOUD_KEY) || "")}"
            onchange="localStorage.setItem(CLOUD_KEY, this.value.trim())">
        <div class="actions">
            <button class="success" ${off || (outlets.length ? "" : "disabled")}
                onclick="savePlan()">💾 Drivers ke liye save karo</button>
            <button class="secondary" ${off}
                onclick="openPlan()">📂 Saved plan kholo</button>
        </div>
        <div class="status">
            ${safe(cloud.message || (
                cloud.planId
                    ? `🟢 Live: plan ${cloud.savedAt} ko save hua. Drivers ka status har minute aata hai.`
                    : outlets.length
                        ? "⚠️ Ye batwara abhi drivers ke liye save nahi hua."
                        : "Subah ka save kiya plan yahan se khol sakte hain."
            ))}
            <br>Driver link: <b>${safe(link)}</b>
            ${local ? "<br>Ye link sirf isi computer par chalega. Drivers ke liye website ko online dalein." : ""}
        </div>
    `;
}

async function cloudRun(message, work) {
    if (cloud.busy) return;
    cloud.busy = true;
    cloud.message = message;
    renderCloud();

    try {
        await work();
        cloud.message = "";
    } catch (error) {
        cloud.message = "❌ " + error.message;
    }

    cloud.busy = false;
    renderCloud();
}

function savePlan() {
    return cloudRun("Save ho raha hai...", async () => {
        const token = routeToken;
        const data = {
            plan: {
                start: START_LOCATION,
                stopMin: settings.stopMin,
                speed: settings.speed,
                drivers: Array.from({ length: settings.drivers }, (_, d) => ({
                    name: driverName(d),
                    stops: driverStops(d).map(o => ({
                        id: o.id,
                        name: o.name,
                        address: o.address,
                        lat: o.lat,
                        lng: o.lng,
                        status: o.done ? "done" : o.skipped ? "skipped" : "pending"
                    }))
                }))
            }
        };

        let plan;
        try {
            plan = await cloudApi("save", data);
        } catch (error) {
            if (error.code !== "started") throw error;

            if (!confirm(
                "Drivers purane plan par delivery shuru kar chuke hain. " +
                "Naya plan save karne par unka route badal jayega. Pakka save karna hai?"
            )) throw new Error("Save nahi kiya, purana plan chal raha hai.");

            plan = await cloudApi("save", { ...data, force: true });
        }

        // Save ke beech batwara badal gaya ho to live mat maano
        if (token !== routeToken) return;

        cloud.planId = plan.id;
        cloud.savedAt = plan.savedAt;
    });
}

function openPlan() {
    return cloudRun("Plan khul raha hai...", async () => {
        const plan = await cloudApi("get");
        if (!plan) throw new Error("Abhi koi plan save nahi hai.");

        clearTimeout(searchTimer);
        searchToken++;
        optimizePending = false;

        settings.drivers = plan.drivers.length;
        settings.stopMin = plan.stopMin;
        settings.speed = plan.speed;
        saveSettings();
        ["drivers", "stopMin", "speed"].forEach(key => {
            document.querySelector(`[data-key="${key}"]`).value = settings[key];
        });

        activeDriver = null;
        returnLegs = [];
        outlets = plan.drivers.flatMap((driver, d) => driver.stops.map(s => ({
            id: s.id,
            name: s.name,
            address: s.address,
            lat: s.lat,
            lng: s.lng,
            link: "",
            done: s.status === "done",
            skipped: s.status === "skipped",
            driver: d,
            no: 0,
            leg: null
        })));

        lastSearch = outlets.map(o => o.id).join(",");
        document.getElementById("ids").value = outlets.map(o => o.id).join(", ");
        const btn = document.getElementById("findBtn");
        btn.disabled = false;
        btn.textContent = "Find Outlets & Show Map";

        cloud.planId = plan.id;
        cloud.savedAt = plan.savedAt;

        buildRoute(false);
        render();
        drawMap(true);
    });
}

// Drivers ne jo delivered/skip kiya, use screen par lagao
function applyPlan(plan) {
    if (!plan || plan.id !== cloud.planId) {
        cloud.planId = null;
        cloud.message = "Server par doosra plan aa gaya hai. Saved plan kholo dabayein.";
        renderCloud();
        return;
    }

    const status = new Map(
        plan.drivers.flatMap(d => d.stops.map(s => [s.id, s.status]))
    );
    let changed = false;
    let reroute = false;

    outlets.forEach(o => {
        const s = status.get(o.id);
        if (!s) return;
        const done = s === "done";
        const skipped = s === "skipped";
        if (o.done === done && o.skipped === skipped) return;
        if (o.skipped !== skipped) reroute = true;
        o.done = done;
        o.skipped = skipped;
        changed = true;
    });

    if (reroute) buildRoute(false);
    if (changed) {
        render();
        drawMap();
    }
}

async function cloudMark(o) {
    if (!cloud.planId) return;
    cloud.marks++;

    try {
        await cloudApi("mark", {
            planId: cloud.planId,
            marks: [{
                id: o.id,
                status: o.done ? "done" : o.skipped ? "skipped" : "pending"
            }]
        });
    } catch (error) {
        cloud.message = "❌ Status drivers tak nahi gaya: " + error.message;
        renderCloud();
    }

    cloud.marks++;
}

async function pollCloud() {
    if (!cloud.planId || cloud.busy || document.hidden) return;

    const marks = cloud.marks;
    const planId = cloud.planId;

    try {
        const plan = await cloudApi("get");
        if (marks !== cloud.marks || planId !== cloud.planId) return;

        if (cloud.message) {
            cloud.message = "";
            renderCloud();
        }
        applyPlan(plan);
    } catch (error) {
        cloud.message = "⚠️ Live status nahi aa raha: " + error.message;
        renderCloud();
    }
}

setInterval(pollCloud, 60000);

// ==========================================
// DRIVER KO MESSAGE
// ==========================================

// Google Maps ek link mein 9 beech ke stops + 1 aakhri leta hai,
// isliye lambe route ke kai link bante hain. Aakhri link godown par khatam.
function mapsLinks(d) {
    const points = [...pendingStops(d), START_LOCATION]
        .map(p => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`);
    const links = [];

    for (let i = 0; i < points.length; i += 10) {
        const part = points.slice(i, i + 10);
        const destination = part.pop();

        // Origin nahi diya: driver ki current location se shuru hoga
        links.push(
            "https://www.google.com/maps/dir/?api=1&travelmode=driving" +
            `&destination=${encodeURIComponent(destination)}` +
            (part.length
                ? `&waypoints=${encodeURIComponent(part.join("|"))}`
                : "")
        );
    }

    return links;
}

function driverMessage(d) {
    const s = driverStats(d);
    const links = mapsLinks(d);

    let text =
        `🚚 *${driverName(d)} - Delivery Route*\n` +
        `Stops: ${s.stops.length} | ${s.km.toFixed(1)} km\n` +
        `Total time: ${formatTime(s.total)} (godown wapsi ke saath)\n\n`;

    text += links.length === 1
        ? `🗺️ *Poora route:*\n${links[0]}\n\n`
        : links.map((link, i) =>
            `🗺️ *Route Part ${i + 1}*` +
            (i ? ` (Part ${i} khatam hone par kholein)` : "") +
            `:\n${link}\n\n`
        ).join("");

    s.stops.forEach(o => {
        text +=
            `*${o.no}. ${o.name}* (ID ${o.id})\n` +
            (o.address ? `${o.address.slice(0, 70)}\n` : "") +
            `https://maps.google.com/?q=${o.lat},${o.lng}\n\n`;
    });

    return text + "🏁 Aakhri stop ke baad godown wapas aayein.";
}

function sendWhatsApp(d) {
    let phone = String(settings.people[d]?.phone || "")
        .replace(/\D/g, "")
        .replace(/^0+/, "");

    if (phone.length === 10) phone = "91" + phone;

    if (phone && phone.length < 11) {
        setStatus(`${driverName(d)} ka WhatsApp number galat hai.`);
        return;
    }

    // Number khali ho to WhatsApp khud contact chunne dega
    window.open(
        `https://wa.me/${phone}?text=${encodeURIComponent(driverMessage(d))}`,
        "_blank"
    );
}

// ==========================================
// NEXT OUTLET
// ==========================================

function isNext(o) {
    return pendingStops(o.driver)[0] === o;
}

// Map aur list mein kaunse outlets dikhane hain
function visibleOutlets() {
    return activeDriver === null
        ? outlets
        : driverStops(activeDriver);
}

// ==========================================
// OUTLET MARKER
// ==========================================

function makePin(o) {
    const next = !routeLoading && isNext(o);

    const numberColor = o.done
        ? "#16a36a"
        : o.skipped ? "#98a2b3"
        : routeLoading ? "#000000" : driverColor(o.driver);

    return L.divIcon({
        className: "outlet-marker-icon",

        html: `
            <div class="outlet-marker-wrap" style="
                position:relative;
                width:1px;
                height:1px;
                overflow:visible;
                pointer-events:none;
            ">
                <span class="pin-number" style="
                    position:absolute;
                    left:0;
                    top:0;
                    transform:translate(-50%,-50%);
                    display:flex;
                    align-items:center;
                    justify-content:center;
                    width:20px;
                    height:20px;
                    border-radius:50%;
                    background:${numberColor};
                    color:#ffffff;
                    border:${next ? "2px solid #ffc400" : "0.5px solid #ffffff"};
                    box-shadow:0 1px 5px rgba(0,0,0,.55);
                    font-size:9px;
                    font-weight:800;
                    line-height:1;
                    box-sizing:border-box;
                    z-index:3;
                    pointer-events:auto;
                ">${routeLoading ? "" : o.no}</span>

                <span class="pin-name"
                    title="${safe(o.name)}"
                    style="
                        position:absolute;
                        left:18px;
                        top:0;
                        transform:translateY(-50%);
                        display:inline-block;
                        background:rgba(255,255,255,.97);
                        color:#142338;
                        border:1px solid #183b65;
                        border-radius:4px;
                        padding:3px 5px;
                        font-size:10px;
                        font-weight:700;
                        line-height:13px;
                        white-space:nowrap;
                        box-shadow:0 1px 3px rgba(0,0,0,.3);
                        max-width:150px;
                        overflow:hidden;
                        text-overflow:ellipsis;
                        box-sizing:border-box;
                        z-index:4;
                        pointer-events:auto;
                    "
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

// Recalculate after map movement and zoom.
map.on("zoomend moveend", scheduleLabelPlacement);

window.addEventListener("resize", scheduleLabelPlacement);

// ==========================================
// DRAW ROUTE LINE
// ==========================================

function drawRoute() {
    routeLayer.clearLayers();

    if (routeLoading) return;

    const lines = [];

    for (let d = 0; d < settings.drivers; d++) {
        if (activeDriver !== null && activeDriver !== d) continue;

        const stops = driverStops(d).filter(o => !o.skipped);
        let from = "Godown";

        stops.forEach(o => {
            if (o.leg) lines.push({
                leg: o.leg, d, done: o.done, from, to: `${o.no}. ${o.name}`
            });
            from = o.name;
        });

        if (stops.length && returnLegs[d]) lines.push({
            leg: returnLegs[d], d, back: true, from, to: "Godown wapsi"
        });
    }

    // Delivered sabse neeche
    lines.sort((a, b) => (b.done ? 1 : 0) - (a.done ? 1 : 0));

    lines.forEach(x => {
        L.polyline(x.leg.path, {
            color: "#ffffff",
            weight: 7,
            opacity: x.back ? 0 : 0.9,
            interactive: false
        }).addTo(routeLayer);
    });

    lines.forEach(x => {
        L.polyline(x.leg.path, {
            color: x.done ? "#98a2b3" : driverColor(x.d),
            weight: x.back ? 3 : 5,
            opacity: x.back ? 0.6 : 0.9,
            dashArray: x.back || x.leg.approx ? "7 7" : null
        })
            .addTo(routeLayer)
            .bindPopup(`
                <b>${safe(driverName(x.d))}</b>
                <br>${legText(x)}
                <br>${safe(x.from)}
                <br>↓
                <br>${safe(x.to)}
            `);
    });
}

// ==========================================
// DRAW MAP
// ==========================================

// fit = true: poora route screen par laane ke liye zoom badlo
function drawMap(fit = false) {
    markerLayer.clearLayers();
    outletMarkers = [];

    // FIXED STARTING POINT

    L.marker(
        [START_LOCATION.lat, START_LOCATION.lng],
        {
            icon: L.divIcon({
                className: "",
                html: `
                    <div class="you-pin"
                         style="
                            background:#16a36a;
                            width:16px;
                            height:16px;
                            border:3px solid #ffffff;
                            border-radius:50%;
                            box-shadow:0 1px 5px rgba(0,0,0,.5);
                         ">
                    </div>
                `,
                iconSize: [22, 22],
                iconAnchor: [11, 11]
            })
        }
    )
        .addTo(markerLayer)
        .bindPopup("Fixed Delivery Starting Point");

    // OPTIONAL CURRENT GPS MARKER

    if (currentLocation) {
        L.marker(
            [currentLocation.lat, currentLocation.lng],
            {
                icon: L.divIcon({
                    className: "",
                    html: `
                        <div class="you-pin"
                             style="
                                background:#2478e8;
                                width:16px;
                                height:16px;
                                border:3px solid #ffffff;
                                border-radius:50%;
                                box-shadow:0 1px 5px rgba(0,0,0,.5);
                             ">
                        </div>
                    `,
                    iconSize: [22, 22],
                    iconAnchor: [11, 11]
                })
            }
        )
            .addTo(markerLayer)
            .bindPopup("Your Current Location");
    }

    const coords = [];

    visibleOutlets().forEach((o, i) => {
        const marker = L.marker(
            [o.lat, o.lng],
            {
                icon: makePin(o),
                keyboard: true,
                riseOnHover: true,
                zIndexOffset: 1000 - i
            }
        ).addTo(markerLayer);

        outletMarkers.push(marker);

        marker.bindPopup(`
            <b>${o.no}. ${safe(o.name)}</b>
            <br>${safe(driverName(o.driver))}
            <br>Outlet ID: ${safe(o.id)}
            <br>${safe(o.address)}
            ${o.skipped ? "" : `<br>${legText(o)}`}
            <br>
            <button onclick="navigateTo('${safe(o.id)}')">
                Navigate
            </button>
        `);

        coords.push([o.lat, o.lng]);
    });

    drawRoute();
    updateSummary();

    // MAP ZOOM

    if (fit && coords.length) {
        map.fitBounds(
            [[START_LOCATION.lat, START_LOCATION.lng], ...coords],
            {
                padding: [35, 35],
                maxZoom: 15
            }
        );
    }

    requestAnimationFrame(() => {
        map.invalidateSize(false);
        scheduleLabelPlacement();
    });
}

// ==========================================
// DELIVERY LIST
// ==========================================

function render() {
    const list = document.getElementById("stopList");

    list.innerHTML = "";

    visibleOutlets().forEach(o => {
        const div = document.createElement("div");

        div.className =
            "stop" +
            (o.done ? " done" : "") +
            (o.skipped ? " skipped" : "");

        div.innerHTML = `
            <div class="stop-no" ${
                o.done || routeLoading
                    ? ""
                    : `style="background:${driverColor(o.driver)}"`
            }>
                ${o.done ? "✓" : o.no || "•"}
            </div>

            <div class="stop-main">
                <div class="stop-name">
                    ${safe(o.name)}
                </div>

                <div class="stop-meta">
                    ${routeLoading ? "" : `<b>${safe(driverName(o.driver))}</b> · `}ID: ${safe(o.id)}
                    <br>
                    ${safe(o.address || "Address not available")}
                    ${o.skipped ? "" : `<br><b>${legText(o)}</b>`}
                </div>

                <span class="tag">
                    ${
                        o.done ? "DELIVERED" :
                        o.skipped ? "SKIPPED" :
                        !routeLoading && isNext(o) ? "NEXT STOP" :
                        "PENDING"
                    }
                </span>
            </div>

            <div class="stop-actions">
                <button class="secondary"
                    onclick="navigateTo('${safe(o.id)}')">
                    Go
                </button>

                <button class="${o.done ? "warning" : "success"}"
                    onclick="toggleDone('${safe(o.id)}')">
                    ${o.done ? "Undo" : "Delivered"}
                </button>

                <button class="danger"
                    onclick="skipStop('${safe(o.id)}')">
                    ${o.skipped ? "Undo Skip" : "Skip"}
                </button>
            </div>
        `;

        list.appendChild(div);
    });

    const done = outlets.filter(o => o.done).length;

    const pending = outlets.filter(
        o => !o.done && !o.skipped
    ).length;

    document.getElementById("totalCount").textContent =
        outlets.length;

    document.getElementById("doneCount").textContent =
        done;

    document.getElementById("pendingCount").textContent =
        pending;

    const next = activeDriver === null
        ? null
        : pendingStops(activeDriver)[0];

    document.getElementById("nextInfo").textContent =
        !outlets.length ? "No route loaded." :
        !pending ? "All outlets processed." :
        activeDriver === null
            ? "Kisi ek driver ka route dekhne ke liye uska Map button dabayein." :
        next
            ? `${driverName(activeDriver)} – Next: ${next.name} (ID ${next.id}) – ${legText(next)}`
            : `${driverName(activeDriver)} ka kaam complete.`;

    renderDrivers();
}

// ==========================================
// DELIVERED / UNDO
// ==========================================

function toggleDone(id) {
    const o = outlets.find(x => x.id === id);

    if (!o) return;

    const wasSkipped = o.skipped;

    o.done = !o.done;

    if (o.done) {
        o.skipped = false;
    }

    render();
    drawMap();

    cloudMark(o);

    // Skipped stop wapas route mein aaya: rasta dobara banao
    if (wasSkipped) buildRoute(false);
}

// ==========================================
// SKIP OUTLET
// ==========================================

function skipStop(id) {
    const o = outlets.find(x => x.id === id);

    if (!o) return;

    o.skipped = !o.skipped;

    if (o.skipped) {
        o.done = false;
    }

    render();
    drawMap();

    cloudMark(o);

    // Rasta badal gaya, isliye dobara banao
    buildRoute(false);
}

// ==========================================
// GOOGLE MAPS NAVIGATION
// ==========================================

function navigateTo(id) {
    const o = outlets.find(x => x.id === id);

    if (!o) return;

    const url =
        `https://www.google.com/maps/dir/?api=1` +
        `&origin=${START_LOCATION.lat},${START_LOCATION.lng}` +
        `&destination=${o.lat},${o.lng}` +
        `&travelmode=driving`;

    window.open(url, "_blank");
}

// ==========================================
// NAVIGATE NEXT / FULL ROUTE
// ==========================================

// Ye buttons ek driver ke liye hain
function chosenDriver() {
    const d = settings.drivers === 1 ? 0 : activeDriver;

    if (routeLoading || !outlets.length) {
        setStatus("Pehle route taiyar hone dein.");
        return null;
    }

    if (d === null) {
        setStatus("Pehle driver chunein: uske card mein Map button dabayein.");
        return null;
    }

    if (!pendingStops(d).length) {
        setStatus("Koi pending outlet nahi hai.");
        return null;
    }

    return d;
}

function openNext() {
    const d = chosenDriver();
    if (d !== null) navigateTo(pendingStops(d)[0].id);
}

function openFullRoute() {
    const d = chosenDriver();
    if (d === null) return;

    const links = mapsLinks(d);
    window.open(links[0], "_blank");

    if (links.length > 1) {
        setStatus(
            `Route ke ${links.length} parts hain, Part 1 khula hai. ` +
            "Saare links driver ke message mein hain."
        );
    }
}

// ==========================================
// COPY ROUTE
// ==========================================

// Driver chuna ho to uska, warna sabka
function copyRoute() {
    if (routeLoading || !outlets.length) {
        setStatus("Pehle route taiyar hone dein.");
        return;
    }

    const list = Array.from({ length: settings.drivers }, (_, d) => d)
        .filter(d => activeDriver === null || activeDriver === d)
        .filter(d => pendingStops(d).length);

    if (!list.length) {
        setStatus("Koi pending outlet nahi hai.");
        return;
    }

    copyText(list.map(driverMessage).join("\n\n====================\n\n"));
}

function copyAllDetails() {
    copyRoute();
}

async function copyText(text) {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);

        } else {
            const temp = document.createElement("textarea");

            temp.value = text;
            document.body.appendChild(temp);

            temp.select();
            document.execCommand("copy");

            temp.remove();
        }

        setStatus("Route details copied.");

    } catch (e) {
        setStatus("Copy nahi ho paya. HTTPS website use karein.");
    }
}

// ==========================================
// INITIAL STARTUP
// ==========================================

// GPS is NOT required for outlet search.

document.getElementById("gpsLabel").textContent =
    "GPS optional";

loadSettings();
createDriverPanel();

// config.js mein driver web ka server URL hota hai
const configFile = document.createElement("script");
configFile.src = "config.js";
configFile.onload = configFile.onerror = renderCloud;
document.head.appendChild(configFile);

// Show fixed starting point immediately.
drawMap();

// Start loading Sheet data in the background.
ensureSheet().catch(error => {
    console.warn(error);

    setStatus(
        "Google Sheet load nahi hui. Internet check karein."
    );
});
