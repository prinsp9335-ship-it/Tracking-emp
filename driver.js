/* ==========================================
   DRIVER WEB
   PIN → Shuru → Navigation → Delivered
========================================== */

const OSRM_URL = "https://router.project-osrm.org";   // gaadi (car) wala rasta
const MAP_STYLE = "https://tiles.openfreemap.org/styles/liberty";

const LOC_MS = 60 * 1000;      // godown ko location kitni der mein
const OFF_ROUTE_KM = 0.05;     // raste se itna door = galat mod
const REROUTE_GAP_MS = 10 * 1000;
const ARRIVE_KM = 0.06;        // dukan se itna paas = pahunch gaye
const FAR_KM = 0.3;            // itna door se Delivered dabaya to chetavni
const HOME_KM = 0.15;

const SKIP_REASONS = ["Dukan band thi", "Paisa nahi tha", "Pata nahi mila", "Baad mein bulaya"];
const CANCEL_REASONS = ["Maal nahi chahiye", "Galat order", "Maal kharab tha"];
const STATUS_TEXT = { pending: "Baaki", done: "Delivered", skipped: "Skip", cancelled: "Cancel" };

const $ = id => document.getElementById(id);

// Android app ke andar chal raha ho to phone ke apne features
const app = window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins : null;

// ==========================================
// PHONE MEIN SAVE
// ==========================================

function load(key, fallback) {
    try {
        return JSON.parse(localStorage.getItem("drv2_" + key)) ?? fallback;
    } catch (e) {
        return fallback;
    }
}

function store(key, value) {
    try {
        localStorage.setItem("drv2_" + key, JSON.stringify(value));
    } catch (e) {
        console.warn("Phone mein save nahi hua.");
    }
}

let pin = load("pin", "");
let voiceOn = load("voice", true);
let outbox = load("outbox", {});   // { planId: { outletId: mark } } jo server tak nahi gaya
let device = load("device", "");

if (!device) {
    device = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    store("device", device);
}

let plan = null;
let started = false;
let tracking = false;
let offline = false;
let syncing = false;
let target = null;       // "Pehle yahan jao"

let me = null;           // { lat, lng, speed, heading, accuracy }
let gpsError = "";
let follow = true;
let bearing = 0;

let legs = [];           // [abhi → agla stop, ... , aakhri → godown]
let legIds = "";
let nav = null;          // agle stop tak ka rasta, mod ke saath
let routeToken = 0;
let lastRoute = 0;
let offCount = 0;

// ==========================================
// COMMON
// ==========================================

function safe(value) {
    return String(value ?? "").replace(/[&<>"']/g, c => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
}

function distance(a, b) {
    const rad = x => x * Math.PI / 180;
    const x =
        Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
        Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) *
        Math.sin(rad(b.lng - a.lng) / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(x));
}

function direction(a, b) {
    const k = Math.cos(a.lat * Math.PI / 180);
    return (Math.atan2((b.lng - a.lng) * k, b.lat - a.lat) * 180 / Math.PI + 360) % 360;
}

function formatTime(minutes) {
    const t = Math.max(1, Math.round(minutes));
    const h = Math.floor(t / 60);
    return [h && `${h} hr`, t % 60 && `${t % 60} min`].filter(Boolean).join(" ");
}

function formatKm(km) {
    return km < 1
        ? `${Math.max(10, Math.round(km * 100) * 10)} m`
        : `${km.toFixed(1)} km`;
}

function clock(ms) {
    return new Date(ms).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

function show(id) {
    ["login", "ready", "nav"].forEach(x => { $(x).hidden = x !== id; });
}

async function api(action, data = {}) {
    if (!window.API_URL) throw new Error("config.js mein API_URL khali hai.");

    let json;
    try {
        // text/plain: Apps Script ke saath browser ko yahi chalta hai
        const headers = { "Content-Type": "text/plain;charset=utf-8" };
        const body = JSON.stringify({ action, pin, device, ...data });

        if (app) {
            // Screen band ho to Android web wali request rok deta hai, ye nahi rukti
            const { data: answer } = await app.CapacitorHttp.request({
                url: window.API_URL, method: "POST", headers, data: body,
                connectTimeout: 20000, readTimeout: 40000
            });
            json = typeof answer === "string" ? JSON.parse(answer) : answer;
        } else {
            const response = await fetch(window.API_URL, { method: "POST", headers, body });
            json = await response.json();
        }
    } catch (e) {
        const error = new Error("Internet nahi mil raha.");
        error.code = "network";
        throw error;
    }

    if (!json.ok) {
        const error = new Error(json.message);
        error.code = json.code;
        throw error;
    }
    return json;
}

// ==========================================
// PLAN + LOGIN
// ==========================================

function usePlan(fresh) {
    const changed = plan && (fresh.id !== plan.id || fresh.rev !== plan.rev);
    plan = fresh;

    // Jo server tak nahi pahuncha wo phone wala hi sahi hai
    const waiting = outbox[plan.id] || {};
    plan.stops.forEach(s => Object.assign(s, waiting[s.id]));

    store("plan", plan);
    return changed;
}

function pending() {
    const list = plan.stops.filter(s => s.status === "pending");
    const chosen = list.find(s => s.id === target);
    return chosen ? [chosen, ...list.filter(s => s !== chosen)] : list;
}

function goal() {
    return pending()[0] || plan.start;
}

async function open() {
    if (!pin) return show("login");

    try {
        usePlan((await api("get")).plan);
        offline = false;
        store("planPin", pin);
    } catch (error) {
        const saved = load("plan", null);

        if (error.code === "network" && saved && load("planPin", "") === pin) {
            offline = true;
            usePlan(saved);
        } else {
            if (error.code === "auth") {
                pin = "";
                store("pin", "");
            }
            $("loginError").textContent = error.message;
            return show("login");
        }
    }

    showReady();
    sync();
}

function showReady() {
    show("ready");
    const list = pending();

    if (!plan.stops.length) {
        $("readyBox").innerHTML = `
            <div class="emoji">😊</div>
            <h1>${safe(plan.name)}</h1>
            <p class="muted">Abhi aapke liye koi delivery nahi hai.</p>
            <button class="btn blue" data-act="reload">↻ Dobara dekho</button>
            <button class="btn" style="margin-top:10px" data-act="logout">Logout</button>
        `;
        return;
    }

    $("readyBox").innerHTML = `
        <div class="emoji">🚚</div>
        <h1>Namaste ${safe(plan.name)}</h1>
        <div class="facts">
            <div><b>${list.length}</b><span class="muted">Delivery baaki</span></div>
            <div><b>${plan.stops.length - list.length}</b><span class="muted">Ho chuki</span></div>
        </div>
        <button class="btn green" data-act="start">▶ Shuru karo</button>
        <p class="muted">Delivery ke dauraan aapki location godown ko dikhegi.
            Kaam khatam hote hi band ho jayegi.</p>
        <button class="btn" data-act="logout">Logout</button>
    `;
}

async function begin() {
    started = true;
    tracking = true;
    follow = true;
    show("nav");
    speak("");          // phone ko awaaz ki permission
    startGps();
    keepAwake();
    await createMap();
    refresh();
    sendLocation();
}

async function logout() {
    if (Object.keys(outbox).length) {
        await sync();
        if (Object.keys(outbox).length) {
            return alert("Kuch delivery abhi godown tak nahi pahunchi. Internet aane par logout karein.");
        }
    }
    if (!confirm("Logout karna hai?")) return;

    try {
        await api("loc", { stop: true });
    } catch (e) { /* net na ho to bhi logout */ }
    await stopGps();

    ["pin", "plan", "planPin"].forEach(k => localStorage.removeItem("drv2_" + k));
    location.reload();
}

// ==========================================
// SERVER SE BAAT
// ==========================================

async function sync() {
    if (syncing || !plan) return;
    syncing = true;

    try {
        const before = Object.keys(outbox);
        let fresh;

        for (const planId of before) {
            const sent = { ...outbox[planId] };

            fresh = (await api("mark", {
                planId,
                marks: Object.entries(sent).map(([id, m]) => ({ id, ...m }))
            })).plan;

            // Jo pahunch gaya use hatao; beech mein badla ho to rehne do
            Object.keys(sent).forEach(id => {
                if (outbox[planId][id] === sent[id]) delete outbox[planId][id];
            });
            if (!Object.keys(outbox[planId]).length) delete outbox[planId];
            store("outbox", outbox);
        }

        if (!fresh) fresh = (await api("get")).plan;
        offline = false;

        if (usePlan(fresh) && started) {
            notify("Godown ne aapka route badla hai.", "गोदाम ने आपका रूट बदला है");
        }
        if (started) refresh();
        else if (!$("ready").hidden) showReady();

    } catch (error) {
        if (error.code === "auth") {
            syncing = false;
            pin = "";
            store("pin", "");
            started = false;
            $("loginError").textContent = "PIN badal gaya hai, naya PIN dalein.";
            return show("login");
        }
        offline = true;
        showNotice();
    }

    syncing = false;
    if (!offline && Object.keys(outbox).length) sync();
}

let lastSend = 0;

async function sendLocation() {
    if (!tracking || !plan) return;
    lastSend = Date.now();

    const list = pending();

    // Sab ho gaya aur godown pahunch gaye: location band
    if (!list.length && me && distance(me, plan.start) < HOME_KM) {
        try {
            await api("loc", { stop: true });
            tracking = false;
            stopGps();
            drawCard();
            drawTurn();
        } catch (e) { /* agli baar */ }
        return;
    }

    try {
        const fix = me && Date.now() - me.at < 2 * LOC_MS
            ? { lat: me.lat, lng: me.lng, back: backAt() }
            : {};
        const state = await api("loc", fix);
        offline = false;
        showNotice();

        if (state.id !== plan.id || state.rev !== plan.rev ||
            Object.keys(outbox).length) sync();
    } catch (error) {
        if (error.code === "auth") return sync();
        offline = true;
        showNotice();
    }
}

setInterval(sendLocation, LOC_MS);
addEventListener("online", () => sync());
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (started) keepAwake();
    sync();
});

function setMark(id, mark) {
    const s = plan.stops.find(x => x.id === id);
    if (!s) return;

    const full = {
        status: "pending", reason: "", cash: 0, upi: 0, udhaar: 0,
        ...mark, at: Date.now()
    };

    Object.assign(s, full);
    if (target === id) target = null;
    (outbox[plan.id] ||= {})[id] = full;
    store("outbox", outbox);
    store("plan", plan);

    closeSheet();
    follow = true;
    refresh();
    sync();
}

// ==========================================
// MAP
// ==========================================

let map = null;
let car = null;
let pins = [];

async function createMap() {
    if (map) return;

    // Saaf naksha; na mile to OpenStreetMap
    let style = {
        version: 8,
        sources: {
            osm: {
                type: "raster",
                tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
                tileSize: 256,
                maxzoom: 19,
                attribution: "© OpenStreetMap"
            }
        },
        layers: [{ id: "osm", type: "raster", source: "osm" }]
    };

    try {
        const response = await fetch(MAP_STYLE, { signal: AbortSignal.timeout(6000) });
        if (response.ok) style = await response.json();
    } catch (e) { /* OpenStreetMap chalega */ }

    const here = me || plan.start;

    try {
        map = new maplibregl.Map({
            container: "map",
            style,
            center: [here.lng, here.lat],
            zoom: 15,
            attributionControl: { compact: true, customAttribution: "Route: OSRM" }
        });
    } catch (e) {
        gpsError = "Is phone mein map nahi khul raha. Neeche G button se Google Maps kholein.";
        return showNotice();
    }

    // Driver ne map khud hilaya: peecha karna band
    ["dragstart", "rotatestart", "zoomstart", "pitchstart"].forEach(name =>
        map.on(name, event => { if (event.originalEvent) setFollow(false); }));

    await new Promise(done => map.once("style.load", done));

    const empty = { type: "FeatureCollection", features: [] };
    const line = (id, source, color, width, opacity = 1) => map.addLayer({
        id, source, type: "line",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": color, "line-width": width, "line-opacity": opacity }
    });

    map.addSource("rest", { type: "geojson", data: empty });
    map.addSource("now", { type: "geojson", data: empty });
    line("rest", "rest", "#7da6ea", 5, 0.75);
    line("now-edge", "now", "#ffffff", 13);
    line("now", "now", "#1b66e5", 9);
}

function setFollow(on) {
    follow = on;
    $("recenter").hidden = on;
    if (on) moveCamera();
}

function preview() {
    setFollow(false);
    const box = new maplibregl.LngLatBounds();
    [plan.start, ...pending(), me].filter(Boolean).forEach(p => box.extend([p.lng, p.lat]));
    map?.fitBounds(box, { padding: 50, bearing: 0, pitch: 0, duration: 800, maxZoom: 15 });
}

function moveCamera() {
    if (!map || !me || !follow) return;
    map.easeTo({
        center: [me.lng, me.lat],
        bearing,
        pitch: 45,
        zoom: 16.8,
        // Gaadi neeche ki taraf, aage ka rasta zyada dikhe
        padding: { top: $("mapBox").clientHeight * 0.35, bottom: 0, left: 0, right: 0 },
        duration: 900,
        easing: t => t
    });
}

function drawPins() {
    if (!map) return;
    pins.forEach(p => p.remove());

    const next = pending()[0];

    const home = document.createElement("div");
    home.textContent = "🏠";
    home.style.fontSize = "26px";
    pins = [new maplibregl.Marker({ element: home })
        .setLngLat([plan.start.lng, plan.start.lat]).addTo(map)];

    plan.stops.forEach((s, i) => {
        const el = document.createElement("div");
        el.className = "pin-wrap" + (s === next ? " next" : "");
        el.innerHTML = `<div class="pin ${
            s === next ? "next" : s.status === "pending" ? "" : "over"
        }"><span>${s.status === "done" ? "✓" : i + 1}</span></div>`;
        pins.push(new maplibregl.Marker({ element: el, anchor: "bottom" })
            .setLngLat([s.lng, s.lat]).addTo(map));
    });
}

function drawLines() {
    if (!map?.getSource("now")) return;
    const feature = leg => ({
        type: "Feature", properties: {},
        geometry: { type: "LineString", coordinates: leg.path.map(p => [p.lng, p.lat]) }
    });
    map.getSource("now").setData({
        type: "FeatureCollection", features: legs.slice(0, 1).map(feature)
    });
    map.getSource("rest").setData({
        type: "FeatureCollection", features: legs.slice(1).map(feature)
    });
}

// ==========================================
// RASTA
// ==========================================

function here() {
    if (me) return me;
    const done = plan.stops.filter(s => s.status === "done");
    return done[done.length - 1] || plan.start;
}

async function askRoute(points, heading) {
    const coords = points
        .map(p => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");

    // Chalti gaadi ko peeche mudne wala rasta na mile
    const way = heading == null ? ""
        : `&bearings=${Math.round(heading) % 360},75` + ";".repeat(points.length - 1);

    const response = await fetch(
        `${OSRM_URL}/route/v1/driving/${coords}` +
        `?overview=false&steps=true&geometries=geojson${way}`,
        { signal: AbortSignal.timeout(20000) }
    );
    const json = await response.json();
    if (json.code !== "Ok") throw new Error(json.code);
    return json.routes[0].legs;
}

async function updateRoute(force = false) {
    const list = pending();
    const ids = [plan.id, ...list.map(s => s.id)].join();
    if (!force && ids === legIds) return;

    const token = ++routeToken;
    const same = ids === legIds;
    const points = [here(), ...list, plan.start];

    legIds = ids;
    lastRoute = Date.now();
    offCount = 0;

    if (!same) {
        legs = [];
        nav = null;
        drawLines();
        drawTurn();
    }

    try {
        const moving = me?.heading != null && me.speed > 3;
        let raw;
        try {
            raw = await askRoute(points, moving ? me.heading : null);
        } catch (error) {
            if (!moving) throw error;
            raw = await askRoute(points, null);
        }
        if (token !== routeToken) return;
        legs = raw.map(readLeg);

    } catch (error) {
        if (token !== routeToken) return;
        console.warn("Route:", error);

        // Pehle wala rasta ho to wahi chalne do
        if (!same || !legs.length) {
            legs = points.slice(1).map((p, i) => ({
                km: distance(points[i], p) * 1.4,
                approx: true,
                path: [points[i], p].map(({ lat, lng }) => ({ lat, lng })),
                turns: []
            }));
        }
    }

    startLeg();
    drawLines();
    drawCard();
    drawTurn();
}

// OSRM ka jawab → line + mod
function readLeg(leg) {
    const path = [];
    const turns = [];
    let km = 0;

    leg.steps.forEach(step => {
        turns.push({
            at: km,
            type: step.maneuver.type,
            side: step.maneuver.modifier || "",
            exit: step.maneuver.exit,
            name: step.name || ""
        });
        step.geometry.coordinates.forEach(([lng, lat]) => {
            const p = { lat, lng };
            const last = path[path.length - 1];
            if (last && last.lat === lat && last.lng === lng) return;
            if (last) km += distance(last, p);
            path.push(p);
        });
    });

    if (path.length === 1) path.push({ ...path[0] });
    return { km: leg.distance / 1000, path, turns };
}

function startLeg() {
    const leg = legs[0];
    if (!leg) return;

    const sum = [0];
    for (let i = 1; i < leg.path.length; i++) {
        sum.push(sum[i - 1] + distance(leg.path[i - 1], leg.path[i]));
    }

    nav = { leg, sum, done: 0, off: 0, road: null, said: new Set(), arrived: false };
    if (me) trackPath();
}

// Gaadi raste par kahan hai
function trackPath() {
    const { leg, sum } = nav;

    const search = (from, to) => {
        let best = null;
        for (let i = 0; i < leg.path.length - 1; i++) {
            if (sum[i + 1] < from || sum[i] > to) continue;

            const a = leg.path[i];
            const b = leg.path[i + 1];
            const k = Math.cos(a.lat * Math.PI / 180);
            const dx = (b.lng - a.lng) * k;
            const dy = b.lat - a.lat;
            const t = Math.min(1, Math.max(0,
                ((me.lng - a.lng) * k * dx + (me.lat - a.lat) * dy) /
                (dx * dx + dy * dy || 1)
            ));
            const p = { lat: a.lat + t * dy, lng: a.lng + t * (b.lng - a.lng) };
            const off = distance(me, p);

            if (!best || off < best.off) {
                best = { off, done: sum[i] + t * (sum[i + 1] - sum[i]), road: direction(a, b), p };
            }
        }
        return best;
    };

    // Pehle aas-paas dekho, taaki ghoom kar aane wali sadak par na koode
    let hit = search(nav.done - 0.05, nav.done + 0.4);
    if (!hit || hit.off > OFF_ROUTE_KM) {
        const all = search(0, Infinity);
        if (!hit || all.off < hit.off - 0.02) hit = all;
    }

    Object.assign(nav, hit);
}

function leftKm() {
    if (!legs[0]) return 0;
    return nav && !nav.leg.approx
        ? Math.max(0, nav.sum[nav.sum.length - 1] - nav.done)
        : legs[0].km;
}

function totalMin() {
    const km = leftKm() + legs.slice(1).reduce((s, l) => s + l.km, 0);
    return km / plan.speed * 60 + pending().length * plan.stopMin;
}

function backAt() {
    return legs.length ? Math.round(Date.now() + totalMin() * 60000) : 0;
}

// ==========================================
// MOD: NISHAAN + AWAAZ
// ==========================================

const ANGLES = {
    "straight": 0, "slight right": 45, "right": 90, "sharp right": 135,
    "uturn": 180, "sharp left": -135, "left": -90, "slight left": -45
};

function arrow(side) {
    const angle = ANGLES[side] ?? 0;
    const tip = {
        0: "M24 42V10M13 20 24 8 35 20",
        45: "M18 42V28L34 12M21 11H35V25",
        90: "M14 42V22H38M28 11 39 22 28 33",
        135: "M14 42V12L34 32M34 18V33H19",
        180: "M14 42V18Q14 9 24 9T34 18V34M24 25 34 36 44 25"
    }[Math.abs(angle)];
    return `<svg viewBox="0 0 48 48" fill="none" stroke="#fff" stroke-width="6"
        stroke-linecap="round" stroke-linejoin="round"
        style="transform:scaleX(${angle < 0 ? -1 : 1})"><path d="${tip}"/></svg>`;
}

// { icon, text, say } ya null (batane layak nahi)
function instruction(turn) {
    const { type, side, exit } = turn;
    const left = side.includes("left");
    const right = side.includes("right");

    if (type === "arrive") {
        const shop = pending().length > 0;
        return {
            icon: "🏁",
            text: shop
                ? "Dukan" + (left ? " baayi taraf" : right ? " daayi taraf" : " saamne")
                : "Godown",
            say: shop
                ? "दुकान" + (left ? " बाईं तरफ है" : right ? " दाईं तरफ है" : " सामने है")
                : "गोदाम है"
        };
    }

    if (["roundabout", "rotary"].includes(type)) {
        return {
            icon: "🔄",
            text: exit ? `Gol chakkar se ${exit} number exit` : "Gol chakkar par jayein",
            say: exit ? `गोल चक्कर से ${exit} नंबर एग्ज़िट लें` : "गोल चक्कर पर जाएँ"
        };
    }

    if (["depart", "exit roundabout", "exit rotary", "notification"].includes(type)) return null;

    if (side === "uturn") {
        return { icon: arrow(side), text: "U-turn lein", say: "यू टर्न लें" };
    }

    if (!left && !right) return null;

    if (["fork", "on ramp", "off ramp", "merge"].includes(type) || side.startsWith("slight")) {
        if (type === "new name") return null;
        return {
            icon: arrow(left ? "slight left" : "slight right"),
            text: left ? "Baayi taraf rahein" : "Daayi taraf rahein",
            say: left ? "बाईं तरफ रहें" : "दाईं तरफ रहें"
        };
    }

    if (type === "new name") return null;

    return {
        icon: arrow(side),
        text: left ? "Baaye mudein" : "Daaye mudein",
        say: left ? "बाएँ मुड़ें" : "दाएँ मुड़ें"
    };
}

function nextTurn() {
    if (!nav) return null;
    for (let i = 0; i < nav.leg.turns.length; i++) {
        const turn = nav.leg.turns[i];
        if (turn.at < nav.done - 0.005 && turn.type !== "arrive") continue;
        const what = instruction(turn);
        if (what) return { i, km: Math.max(0, turn.at - nav.done), name: turn.name, ...what };
    }
    return null;
}

function speak(text) {
    if (!voiceOn) return;

    if (app) {
        app.TextToSpeech.stop()
            .catch(() => {})
            .then(() => text && app.TextToSpeech.speak({ text, lang: "hi-IN" }))
            .catch(error => console.warn("Awaaz:", error));
        return;
    }

    if (!window.speechSynthesis) return;
    speechSynthesis.cancel();
    const line = new SpeechSynthesisUtterance(text);
    line.lang = "hi-IN";
    speechSynthesis.speak(line);
}

function showTurn(icon, big, small, lost = false) {
    $("turnIcon").innerHTML = icon;
    $("turnDist").textContent = big;
    $("turnText").textContent = small;
    $("turn").classList.toggle("lost", lost);
}

function drawTurn() {
    if (!tracking) return showTurn("✅", "Kaam poora", "Location ab band hai");
    if (!me) return showTurn("📍", "GPS dhoondh rahe hain", "Khule aasman ke neeche jaldi milega", true);
    if (!nav) return showTurn("⏳", "Rasta ban raha hai", "Ek second...");
    if (nav.leg.approx) {
        return showTurn("📴", formatKm(distance(me, goal())), "Seedhi disha. Net aane par rasta banega", true);
    }

    const shop = pending().length > 0;

    if (distance(me, goal()) < ARRIVE_KM) {
        if (!nav.arrived) {
            nav.arrived = true;
            speak(shop ? "आप दुकान पर पहुँच गए" : "आप गोदाम पहुँच गए");
        }
        return showTurn("🏁", "Aap pahunch gaye", goal().name || "Godown");
    }

    if (nav.off > OFF_ROUTE_KM) {
        return showTurn("↩️", "Raste se hat gaye", "Naya rasta ban raha hai...", true);
    }

    const turn = nextTurn();
    if (!turn) return showTurn(arrow("straight"), formatKm(leftKm()), "Seedhe chalte rahein");

    showTurn(
        turn.km > 1 ? arrow("straight") : turn.icon,
        formatKm(turn.km),
        (turn.km > 1 ? "Seedhe, phir " + turn.text.toLowerCase() : turn.text) +
        (turn.name ? " · " + turn.name : "")
    );

    // Teen baar bolo: door se, paas se, aur mod par
    const levels = [0.5, 0.2, 0.045];
    let level = -1;
    levels.forEach((km, i) => { if (turn.km <= km) level = i; });
    if (level < 0 || nav.said.has(`${turn.i}:${level}`)) return;

    levels.forEach((_, i) => { if (i <= level) nav.said.add(`${turn.i}:${i}`); });
    const meters = Math.round(turn.km * 20) * 50;
    speak(level === 2 || meters < 50 ? "अब " + turn.say : `${meters} मीटर बाद ${turn.say}`);
}

// ==========================================
// GPS
// ==========================================

let watch = null;

async function startGps() {
    if (watch !== null) return;

    if (app) {
        watch = "";

        // Driver ko dikhta rahe ki location chalu hai
        await app.LocalNotifications.requestPermissions().catch(() => {});

        watch = await app.BackgroundGeolocation.addWatcher({
            backgroundTitle: "Delivery chalu hai",
            backgroundMessage: "Aapki location godown ko dikh rahi hai",
            requestPermissions: true,
            stale: false,
            distanceFilter: 0
        }, (spot, error) => {
            if (error) {
                gpsError = error.code === "NOT_AUTHORIZED"
                    ? "📍 Location band hai. Phone ki settings mein is app ko Location Allow karein."
                    : "📍 GPS signal nahi mil raha.";
                return showNotice();
            }
            if (spot) onGps({ coords: { ...spot, heading: spot.bearing } });
        });
        return;
    }

    if (!navigator.geolocation) {
        gpsError = "Is phone mein GPS nahi mil raha.";
        return showNotice();
    }

    watch = navigator.geolocation.watchPosition(onGps, error => {
        gpsError = error.code === 1
            ? "📍 Location band hai. Chrome ki settings mein Location Allow karein."
            : "📍 GPS signal nahi mil raha.";
        showNotice();
    }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 });
}

// Kaam khatam: location sach mein band
async function stopGps() {
    const id = watch;
    watch = null;
    if (id === null) return;
    if (app) await app.BackgroundGeolocation.removeWatcher({ id }).catch(() => {});
    else navigator.geolocation.clearWatch(id);
}

function onGps({ coords }) {
    const first = !me;
    me = {
        lat: coords.latitude,
        lng: coords.longitude,
        speed: coords.speed || 0,
        heading: Number.isFinite(coords.heading) ? coords.heading : null,
        accuracy: coords.accuracy || 0,
        at: Date.now()
    };
    gpsError = "";

    if (!started) return;

    if (nav) trackPath();

    const onRoad = nav && !nav.leg.approx && nav.off < OFF_ROUTE_KM;
    if (onRoad) bearing = nav.road;
    else if (me.heading != null && me.speed > 1.5) bearing = me.heading;

    // Screen band ho to timer ruk sakta hai, isliye yahan se bhi bhejo
    if (Date.now() - lastSend > LOC_MS) sendLocation();

    // Raste par ho to gaadi sadak par hi dikhao
    const at = onRoad && nav.off < 0.03 ? nav.p : me;

    if (map) {
        if (!car) {
            const el = document.createElement("div");
            el.className = "car";
            el.innerHTML = `<svg viewBox="0 0 48 48"><circle cx="24" cy="24" r="21"
                fill="#fff" stroke="#1b66e533" stroke-width="5"/>
                <path d="M24 9 36 36 24 30 12 36Z" fill="#1b66e5"/></svg>`;
            car = new maplibregl.Marker({
                element: el, rotationAlignment: "map", pitchAlignment: "map"
            }).setLngLat([at.lng, at.lat]).addTo(map);
        }
        car.setLngLat([at.lng, at.lat]).setRotation(bearing);
    }

    moveCamera();
    drawCard();
    drawTurn();
    showNotice();

    // 2 baar lagataar door mile, tabhi galat mod maano
    offCount = nav && nav.off > Math.max(OFF_ROUTE_KM, Math.min(me.accuracy, 100) / 1000)
        ? offCount + 1 : 0;
    const lost = offCount >= 2 || (nav?.leg.approx && !offline);
    const wait = nav?.leg.approx ? 30000 : REROUTE_GAP_MS;

    if (first) {
        updateRoute(true);
        sendLocation();
    } else if (lost && Date.now() - lastRoute > wait) {
        updateRoute(true);
    }
}

async function keepAwake() {
    try {
        if (app) await app.KeepAwake.keepAwake();
        else await navigator.wakeLock?.request("screen");
    } catch (e) { /* battery saver */ }
}

// ==========================================
// SCREEN
// ==========================================

let noticeText = "";
let noticeTimer = null;

function notify(text, say) {
    noticeText = text;
    speak(say);
    showNotice();
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { noticeText = ""; showNotice(); }, 8000);
}

function showNotice() {
    const waiting = Object.values(outbox)
        .reduce((n, marks) => n + Object.keys(marks).length, 0);

    const text = noticeText || (offline
        ? "📴 Internet nahi hai. " + (waiting
            ? `${waiting} delivery phone mein save hai, net aate hi chali jayegi.`
            : "Kaam karte rahein.")
        : gpsError);

    $("notice").textContent = text;
    $("notice").hidden = !text;
}

function refresh() {
    drawPins();
    drawCard();
    drawTurn();
    showNotice();
    if (!$("list").hidden) drawList();
    updateRoute();
}

function total(key) {
    return plan.stops.reduce((n, s) => n + (s[key] || 0), 0);
}

function rupees(n) {
    return "₹" + n.toLocaleString("en-IN");
}

function googleLink(p) {
    return "https://www.google.com/maps/dir/?api=1&travelmode=driving" +
        `&dir_action=navigate&destination=${p.lat},${p.lng}`;
}

function drawCard() {
    const list = pending();
    const next = list[0];
    const min = leftKm() / plan.speed * 60;
    const eta = legs.length
        ? `${formatTime(min)} · ${formatKm(leftKm())} · ${clock(Date.now() + min * 60000)}`
        : "Rasta ban raha hai...";
    const google = `<a class="round" href="${googleLink(goal())}" target="_blank" rel="noopener"
        aria-label="Google Maps">G</a>`;

    if (next) {
        const phone = (next.phone || "").replace(/[^\d+]/g, "");
        $("card").innerHTML = `
            <div class="head">
                <span class="badge">${plan.stops.indexOf(next) + 1}</span>
                <div>
                    <h2>${safe(next.name)}</h2>
                    <div class="muted">${safe(next.address)}</div>
                </div>
                ${phone ? `<a class="round" href="tel:${phone}" aria-label="Call">📞</a>` : ""}
                ${google}
            </div>
            <div id="eta">${eta} <span class="muted">· ${list.length} baaki</span></div>
            <div class="two">
                <button class="btn green" data-act="deliver">✅ Delivered</button>
                <button class="btn" data-act="skip">Skip / Cancel</button>
            </div>
        `;
        return;
    }

    const count = k => plan.stops.filter(s => s.status === k).length;
    $("card").innerHTML = `
        <div class="head">
            <div>
                <h2>${tracking ? "🎉 Sab ho gaya, godown chalein" : "✅ Kaam poora, shukriya!"}</h2>
                <div class="muted">${count("done")} delivered, ${count("skipped")} skip,
                    ${count("cancelled")} cancel</div>
                <div class="muted">Cash ${rupees(total("cash"))} · UPI ${rupees(total("upi"))}
                    · Udhaar ${rupees(total("udhaar"))}</div>
            </div>
            ${google}
        </div>
        ${tracking ? `<div id="eta">${eta}</div>` : ""}
    `;
}

function drawList() {
    const next = pending()[0];

    $("list").innerHTML = `
        <div class="bar">
            <h2>${plan.stops.filter(s => s.status === "done").length}/${plan.stops.length} delivered</h2>
            <button class="round" data-act="closeList" aria-label="Band karo">✕</button>
        </div>
        ${plan.stops.map((s, i) => `
            <div class="stop">
                <b>${i + 1}. ${safe(s.name)}</b>
                <span class="tag ${s.status}">${s === next ? "Agla" : STATUS_TEXT[s.status]}</span>
                <div class="muted">${safe([s.address, s.reason].filter(Boolean).join(" · "))}</div>
                ${s.status !== "pending"
                    ? `<button class="btn" data-act="undo" data-id="${safe(s.id)}">↩ Undo</button>`
                    : s !== next
                        ? `<button class="btn" data-act="first" data-id="${safe(s.id)}">Pehle yahan jao</button>`
                        : ""}
            </div>
        `).join("")}
        <button class="btn" data-act="logout">Logout</button>
    `;
}

function openSheet(html) {
    $("sheetBox").innerHTML = html;
    $("sheet").hidden = false;
}

function closeSheet() {
    $("sheet").hidden = true;
}

// Sheet khulte waqt jo dukan thi, wahi rahe
let sheetId = null;

function askDelivered() {
    const s = pending()[0];
    sheetId = s.id;
    const far = me ? distance(me, s) : 0;

    openSheet(`
        <h2>${safe(s.name)}</h2>
        <div class="muted">Kitna paisa mila? Na mila ho to khali chhod dein.</div>
        ${far > FAR_KM ? `<div class="warn">⚠️ Aap is dukan se ${formatKm(far)} door hain. Sahi dukan hai na?</div>` : ""}
        <label class="pay">💵 Cash <input id="cash" type="number" inputmode="decimal" min="0" placeholder="₹"></label>
        <label class="pay">📱 UPI <input id="upi" type="number" inputmode="decimal" min="0" placeholder="₹"></label>
        <label class="pay">📒 Udhaar <input id="udhaar" type="number" inputmode="decimal" min="0" placeholder="₹"></label>
        <button class="btn green" data-act="confirm">✅ Haan, maal de diya</button>
        <button class="btn" data-act="closeSheet">Wapas</button>
    `);
}

function askSkip() {
    const s = pending()[0];
    sheetId = s.id;
    const buttons = (status, reasons, color) => reasons.map(r => `
        <button class="btn ${color}" data-act="reason" data-status="${status}"
            data-reason="${r}">${r}</button>`).join("");

    openSheet(`
        <h2>${safe(s.name)}</h2>
        <div class="group">⏭ Skip: abhi nahi hua</div>
        ${buttons("skipped", SKIP_REASONS, "")}
        <div class="group">❌ Cancel: order hi nahi chahiye</div>
        ${buttons("cancelled", CANCEL_REASONS, "red")}
        <button class="btn" style="background:#fff" data-act="closeSheet">Wapas</button>
    `);
}

const actions = {
    start: begin,
    reload: () => open(),
    logout,
    deliver: askDelivered,
    skip: askSkip,
    closeSheet,
    confirm() {
        const value = id => Math.max(0, Number($(id).value) || 0);
        setMark(sheetId, {
            status: "done", cash: value("cash"), upi: value("upi"), udhaar: value("udhaar")
        });
    },
    reason: data => setMark(sheetId, { status: data.status, reason: data.reason }),
    undo(data) {
        if (confirm("Is dukan ko wapas baaki mein dalna hai? Iska payment bhi hat jayega.")) {
            tracking = true;
            startGps();
            setMark(data.id, { status: "pending" });
        }
    },
    first(data) {
        target = data.id;
        $("list").hidden = true;
        setFollow(true);
        refresh();
    },
    list() {
        drawList();
        $("list").hidden = false;
    },
    closeList() { $("list").hidden = true; },
    preview,
    follow: () => setFollow(true),
    voice() {
        voiceOn = !voiceOn;
        store("voice", voiceOn);
        $("voiceBtn").textContent = voiceOn ? "🔊" : "🔇";
        if (voiceOn) speak("आवाज़ चालू है");
        else if (app) app.TextToSpeech.stop().catch(() => {});
        else window.speechSynthesis?.cancel();
    }
};

document.addEventListener("click", event => {
    const button = event.target.closest("[data-act]");
    if (button) actions[button.dataset.act](button.dataset);
});

$("login").addEventListener("submit", async event => {
    event.preventDefault();
    pin = $("pin").value.trim();
    $("loginError").textContent = "";

    if (!/^\d{6}$/.test(pin)) {
        $("loginError").textContent = "PIN 6 number ka hota hai.";
        pin = "";
        return;
    }

    store("pin", pin);
    $("loginBtn").disabled = true;
    await open();
    $("loginBtn").disabled = false;
    $("pin").value = "";
});

$("voiceBtn").textContent = voiceOn ? "🔊" : "🔇";
open();

// Ek baar khulne ke baad page bina net ke bhi khule
navigator.serviceWorker?.register("sw.js").catch(() => {});
