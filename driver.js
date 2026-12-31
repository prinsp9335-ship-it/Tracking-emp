/* ==========================================
   DRIVER WEB
   PIN → driver chuno → delivery
========================================== */

const OSRM_URL = "https://router.project-osrm.org";
const POLL_MS = 120 * 1000;       // server se taaza haal
const REROUTE_GAP_MS = 30 * 1000; // raste se hatne par itni der baad naya rasta
const OFF_ROUTE_KM = 0.12;
const COLORS = [
    "#1769e0", "#d93025", "#8430ce", "#00838f", "#795548",
    "#d01884", "#5f6b00", "#3949ab", "#ad4e00", "#37474f"
];

const $ = id => document.getElementById(id);

let plan = null;
let mine = null;        // mera driver number
let target = null;      // driver ne khud koi aur stop chuna ho
let me = null;          // GPS location
let follow = true;
let gpsError = "";
let offline = false;

let map, routeLayer, pinLayer, meMarker;
let legs = [];
let legIds = "";        // legs kin stops ke liye bane hain
let routeToken = 0;
let lastRoute = 0;
let syncing = false;

// ==========================================
// PHONE MEIN SAVE
// ==========================================

function load(key, fallback) {
    try {
        return JSON.parse(localStorage.getItem("drv_" + key)) ?? fallback;
    } catch (e) {
        return fallback;
    }
}

function store(key, value) {
    try {
        localStorage.setItem("drv_" + key, JSON.stringify(value));
    } catch (e) {
        console.warn("Phone mein save nahi hua.");
    }
}

let pin = load("pin", "");
let queue = load("queue", {});   // internet na ho to yahan ruka rehta hai
let device = load("device", "");

if (!device) {
    device = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    store("device", device);
}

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

function formatTime(minutes) {
    const t = Math.max(1, Math.round(minutes));
    const h = Math.floor(t / 60);
    return [h && `${h} hr`, t % 60 && `${t % 60} min`].filter(Boolean).join(" ");
}

function clock(minutes) {
    return new Date(Date.now() + minutes * 60000)
        .toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

function show(id) {
    ["login", "choose", "dash"].forEach(x => { $(x).hidden = x !== id; });
}

async function api(action, data = {}) {
    if (!window.API_URL) throw new Error("config.js mein API_URL khali hai.");

    let json;
    try {
        // text/plain: Apps Script ke saath browser ko yahi chalta hai
        const response = await fetch(window.API_URL, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({ action, pin, device, ...data })
        });
        json = await response.json();
    } catch (e) {
        const error = new Error("Internet ya server nahi mil raha.");
        error.code = "network";
        throw error;
    }

    if (!json.ok) {
        const error = new Error(json.message);
        error.code = json.code;
        throw error;
    }

    return json.plan;
}

// ==========================================
// PLAN
// ==========================================

function usePlan(fresh) {
    plan = fresh;

    if (!plan || queue.planId !== plan.id) {
        queue = plan ? { planId: plan.id, marks: {} } : {};
        store("queue", queue);
    }

    // Jo abhi server tak nahi pahuncha, wo upar rakho
    plan?.drivers.forEach(d => d.stops.forEach(s => {
        if (queue.marks[s.id]) s.status = queue.marks[s.id];
    }));

    store("plan", plan);
}

function stops() {
    return plan.drivers[mine].stops;
}

function pending() {
    const list = stops().filter(s => s.status === "pending");
    const chosen = list.find(s => s.id === target);
    return chosen ? [chosen, ...list.filter(s => s !== chosen)] : list;
}

async function start(message = "") {
    if (!pin) return show("login");

    try {
        usePlan(await api("get"));
    } catch (error) {
        if (error.code === "auth") {
            pin = "";
            store("pin", "");
            $("loginError").textContent = error.message;
            return show("login");
        }

        // Internet nahi: phone mein rakha plan chalao
        const saved = load("plan", null);
        const last = load("mine", null);

        if (error.code === "network" && saved && last?.planId === saved.id) {
            offline = true;
            usePlan(saved);
            return openDash(last.driver);
        }

        $("loginError").textContent = error.message;
        return show("login");
    }

    offline = false;

    const own = plan
        ? plan.drivers.findIndex(d => d.device === device)
        : -1;

    if (own >= 0) return openDash(own);
    showChoose(message);
}

function showChoose(message = "") {
    mine = null;
    show("choose");
    $("chooseError").textContent = message;

    if (!plan) {
        $("planInfo").textContent = "Abhi koi plan save nahi hua. Thodi der baad dekhein.";
        $("picks").innerHTML = "";
        return;
    }

    $("planInfo").textContent = `Plan save hua: ${plan.savedAt}`;
    $("picks").innerHTML = plan.drivers.map((d, i) => {
        if (!d.stops.length) return "";
        const left = d.stops.filter(s => s.status === "pending").length;
        return `
            <button class="pick" data-driver="${i}"
                style="border-left-color:${COLORS[i % COLORS.length]}">
                ${safe(d.name)}
                <span>${d.stops.length} stops · ${left} baaki${
                    d.device ? " · 🔒 Liya ja chuka hai" : ""
                }</span>
            </button>
        `;
    }).join("");
}

async function pick(d) {
    const taken = plan.drivers[d].device;
    const force = !!taken && taken !== device;

    if (force && !confirm(
        `${plan.drivers[d].name} ka route kisi aur phone par khula hai. ` +
        "Phir bhi is phone par lena hai?"
    )) return;

    $("chooseError").textContent = "Khul raha hai...";

    try {
        usePlan(await api("claim", { planId: plan.id, driver: d, force }));
        openDash(d);
    } catch (error) {
        if (["taken", "changed"].includes(error.code)) {
            return start(error.message);
        }
        $("chooseError").textContent = error.message;
    }
}

// ==========================================
// STATUS SYNC
// ==========================================

function setStatus(id, status) {
    const s = stops().find(x => x.id === id);
    if (!s) return;

    s.status = status;
    if (target === id) target = null;

    queue.marks[id] = status;
    store("queue", queue);
    store("plan", plan);

    refresh();
    sync();
}

async function sync() {
    if (syncing || mine === null) return;
    syncing = true;

    const sent = { ...queue.marks };
    const planId = plan.id;

    try {
        const marks = Object.entries(sent)
            .map(([id, status]) => ({ id, status }));

        const fresh = await api(
            marks.length ? "mark" : "get",
            { planId, marks }
        );

        offline = false;

        // Jo pahunch gaya use queue se hatao
        Object.keys(sent).forEach(id => {
            if (queue.marks[id] === sent[id]) delete queue.marks[id];
        });
        store("queue", queue);

        if (!fresh || fresh.id !== planId) {
            usePlan(fresh);
            showChoose("Naya plan aa gaya hai, apna driver dobara chunein.");
        } else {
            usePlan(fresh);
            if (plan.drivers[mine].device !== device) {
                showChoose("Ye route ab kisi aur phone par khul gaya hai.");
            } else {
                refresh();
            }
        }

    } catch (error) {
        if (error.code === "changed") {
            await start("Naya plan aa gaya hai, apna driver dobara chunein.");
        } else if (error.code === "auth") {
            await start();
        } else {
            offline = true;
            showNotice();
        }
    }

    syncing = false;

    // Is beech naya mark laga ho to turant bhejo
    if (!offline && mine !== null && Object.keys(queue.marks).length) sync();
}

setInterval(sync, POLL_MS);
setInterval(() => {
    if (mine !== null && Object.keys(queue.marks || {}).length) sync();
}, 20000);
addEventListener("online", sync);
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    keepAwake();
    sync();
});

// ==========================================
// DASHBOARD
// ==========================================

function openDash(d) {
    mine = d;
    store("mine", { planId: plan.id, driver: d });
    show("dash");
    $("list").hidden = true;
    $("listBtn").textContent = "📋 List";

    if (!map) createMap();
    map.invalidateSize(false);

    legs = [];
    legIds = "";
    refresh();
    preview();
    follow = true;
    startGps();
    keepAwake();
    if (Object.keys(queue.marks).length) sync();
}

// Poora route ek saath dikhao
function preview() {
    follow = false;
    map.fitBounds(
        [plan.start, ...stops()].map(p => [p.lat, p.lng]),
        { paddingTopLeft: [25, 45], paddingBottomRight: [25, 25] }
    );
}

function createMap() {
    map = L.map("map", { preferCanvas: true, zoomControl: false })
        .setView([plan.start.lat, plan.start.lng], 13);

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap | Routes: OSRM"
    }).addTo(map);

    routeLayer = L.layerGroup().addTo(map);
    pinLayer = L.layerGroup().addTo(map);
    map.on("dragstart", () => { follow = false; });
}

function refresh() {
    if (mine === null) return;
    drawPins();
    drawCard();
    drawList();
    showNotice();
    updateRoute();
}

function showNotice() {
    const waiting = Object.keys(queue.marks || {}).length;
    const text =
        offline
            ? "📴 Internet nahi hai." +
              (waiting ? ` ${waiting} update phone mein save hain, net aate hi chale jayenge.` : "")
            : gpsError;
    $("notice").textContent = text;
    $("notice").hidden = !text;
}

function drawPins() {
    pinLayer.clearLayers();
    const next = pending()[0];

    L.marker([plan.start.lat, plan.start.lng], {
        icon: L.divIcon({
            className: "",
            html: `<div class="num" style="background:#101b2d">🏠</div>`,
            iconSize: [26, 26]
        })
    }).addTo(pinLayer).bindPopup("Godown");

    stops().forEach((s, i) => {
        // Agla stop hara, baaki kaale, nipte hue grey
        const color = s === next ? "#12a150"
            : s.status === "pending" ? "#1b1f27" : "#98a2b3";

        L.marker([s.lat, s.lng], {
            icon: L.divIcon({
                className: "",
                html: `<div class="drop ${s === next ? "next" : ""}"
                    style="background:${color}"><span>${s.status === "done" ? "✓" : i + 1}</span></div>`,
                iconSize: [30, 30],
                iconAnchor: [15, 36],
                popupAnchor: [0, -34]
            }),
            zIndexOffset: s === next ? 1000 : 0
        }).addTo(pinLayer).bindPopup(
            `<b>${i + 1}. ${safe(s.name)}</b><br>${safe(s.address)}`
        );
    });

    // Upar line bhi likho
    const all = stops();
    const done = all.filter(s => s.status === "done").length;
    $("who").textContent = plan.drivers[mine].name;
    $("progress").textContent = `${done}/${all.length} delivered`;
}

// Abhi wale raste par kitna bacha hai (km), aur raste se kitna door hain
function along(leg) {
    if (!me || leg.approx) return { left: leg.km, off: 0 };

    let near = 0;
    let off = Infinity;
    leg.path.forEach(([lat, lng], i) => {
        const d = distance(me, { lat, lng });
        if (d < off) { off = d; near = i; }
    });

    // Do points ke beech lambi seedhi sadak ho to usme se door na maano
    for (let i = Math.max(0, near - 1); i < Math.min(leg.path.length - 1, near + 1); i++) {
        const [aLat, aLng] = leg.path[i];
        const [bLat, bLng] = leg.path[i + 1];
        const kx = Math.cos(me.lat * Math.PI / 180);
        const dx = (bLng - aLng) * kx;
        const dy = bLat - aLat;
        const t = Math.min(1, Math.max(0,
            (((me.lng - aLng) * kx) * dx + (me.lat - aLat) * dy) /
            (dx * dx + dy * dy || 1)
        ));
        off = Math.min(off, distance(me, {
            lat: aLat + t * (bLat - aLat),
            lng: aLng + t * (bLng - aLng)
        }));
    }

    let left = 0;
    for (let i = near; i < leg.path.length - 1; i++) {
        left += distance(
            { lat: leg.path[i][0], lng: leg.path[i][1] },
            { lat: leg.path[i + 1][0], lng: leg.path[i + 1][1] }
        );
    }

    return { left: Math.min(left, leg.km), off };
}

function drawCard() {
    const list = pending();
    const next = list[0];
    const ready = legs.length === list.length + 1;
    let eta = "Rasta ban raha hai...";

    if (ready) {
        const min = km => km / plan.speed * 60;
        const now = along(legs[0]).left;
        const total = min(now + legs.slice(1).reduce((s, l) => s + l.km, 0)) +
            list.length * plan.stopMin;

        eta = `🚗 ${formatTime(min(now))} · ${now.toFixed(1)} km · ${clock(min(now))} tak` +
            `<div class="muted">Poora kaam: ${formatTime(total)}, godown wapsi ${clock(total)} tak</div>`;
    }

    $("address").innerHTML = next ? `
        <b>${stops().indexOf(next) + 1}. ${safe(next.name)}</b>
        <div>${safe(next.address)}</div>
    ` : "<b>🎉 Sab stops ho gaye</b>";

    $("card").innerHTML = next ? `
        <div class="muted">CURRENT STOP · ${list.length} baaki · ID ${safe(next.id)}</div>
        <div id="eta">${eta}</div>
        <div class="row">
            <button class="light" data-act="preview">🗺️ Poora route</button>
            <button class="blue" data-act="nav" data-id="${safe(next.id)}">🧭 Navigate</button>
        </div>
        <div class="row">
            <button class="green" data-act="done" data-id="${safe(next.id)}">✅ Delivered</button>
            <button class="light" data-act="skipped" data-id="${safe(next.id)}">⏭ Skip</button>
        </div>
    ` : `
        <div id="eta">${eta.split("<div")[0]}</div>
        <button class="blue wide" style="margin:0" data-act="home">🧭 Godown wapas chalo</button>
    `;
}

function drawList() {
    const next = pending()[0];

    $("list").innerHTML = stops().map((s, i) => `
        <div class="stop ${s.status}">
            <b>${i + 1}. ${safe(s.name)}</b>
            ${s.status === "done" ? "✅" : s.status === "skipped" ? "(skip kiya)" : s === next ? "⬅ agla" : ""}
            <div class="muted">ID: ${safe(s.id)} · ${safe(s.address)}</div>
            <div class="row">
                ${s.status === "pending" ? `
                    <button class="light" data-act="target" data-id="${safe(s.id)}">Pehle yahan jao</button>
                    <button class="green" data-act="done" data-id="${safe(s.id)}">Delivered</button>
                ` : `
                    <button class="light" data-act="pending" data-id="${safe(s.id)}">↩ Undo</button>
                `}
            </div>
        </div>
    `).join("") + `<button class="light wide" data-act="switch">Driver badlo</button>`;
}

function navigate(p) {
    // Google Maps app: live traffic, awaaz aur turn-by-turn
    window.open(
        "https://www.google.com/maps/dir/?api=1&travelmode=driving" +
        `&dir_action=navigate&destination=${p.lat},${p.lng}`,
        "_blank"
    );
}

// ==========================================
// RASTA: ABHI KI JAGAH → STOPS → GODOWN
// ==========================================

function here() {
    if (me) return me;
    const done = stops().filter(s => s.status === "done");
    return done[done.length - 1] || plan.start;
}

async function updateRoute(force = false) {
    const list = pending();
    const ids = [plan.id, mine, ...list.map(s => s.id)].join();

    if (!force && ids === legIds) return;

    const token = ++routeToken;
    const points = [here(), ...list, plan.start];

    if (ids !== legIds) legs = [];
    legIds = ids;
    lastRoute = Date.now();

    try {
        const coords = points
            .map(p => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
        const response = await fetch(
            `${OSRM_URL}/route/v1/driving/${coords}` +
            "?overview=false&steps=true&geometries=geojson"
        );
        const json = await response.json();
        if (token !== routeToken) return;
        if (json.code !== "Ok") throw new Error(json.code);

        legs = json.routes[0].legs.map(leg => ({
            km: leg.distance / 1000,
            path: leg.steps.flatMap(s =>
                s.geometry.coordinates.map(([lng, lat]) => [lat, lng]))
        }));

    } catch (error) {
        if (token !== routeToken) return;
        console.warn("Route:", error);

        // Server na mile to andaaza (sadak seedhi doori se ~1.4 guna)
        legs = points.slice(1).map((p, i) => ({
            km: distance(points[i], p) * 1.4,
            approx: true,
            path: [[points[i].lat, points[i].lng], [p.lat, p.lng]]
        }));
    }

    if (mine === null) return;

    routeLayer.clearLayers();
    [...legs].reverse().forEach((leg, r) => {
        const first = r === legs.length - 1;
        L.polyline(leg.path, {
            color: first ? "#0f53d6" : "#7fb0ff",
            weight: first ? 7 : 4,
            opacity: first ? 0.95 : 0.7,
            dashArray: leg.approx ? "8 8" : null,
            interactive: false
        }).addTo(routeLayer);
    });

    drawCard();
}

// ==========================================
// GPS
// ==========================================

let gpsWatch = null;

function startGps() {
    if (gpsWatch !== null) return;

    if (!navigator.geolocation) {
        gpsError = "Is phone mein GPS nahi mil raha.";
        return showNotice();
    }

    gpsWatch = navigator.geolocation.watchPosition(onGps, error => {
        gpsError = error.code === 1
            ? "📍 Location allow karein, tabhi gaadi map par chalegi."
            : "📍 GPS signal nahi mil raha.";
        showNotice();
    }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
}

function onGps(position) {
    const first = !me;
    me = { lat: position.coords.latitude, lng: position.coords.longitude };
    gpsError = "";

    if (mine === null) return;

    if (!meMarker) {
        meMarker = L.marker([me.lat, me.lng], {
            icon: L.divIcon({ className: "", html: `<div class="me"></div>`, iconSize: [20, 20] }),
            zIndexOffset: 2000
        }).addTo(map);
    } else {
        meMarker.setLatLng([me.lat, me.lng]);
    }

    if (follow) map.setView([me.lat, me.lng], first ? 15 : map.getZoom());

    showNotice();
    drawCard();

    // Raste se hat gaye to naya rasta banao
    const lost = legs[0] &&
        (legs[0].approx || along(legs[0]).off > OFF_ROUTE_KM);

    if (first || (lost && Date.now() - lastRoute > REROUTE_GAP_MS)) {
        updateRoute(true);
    }
}

// Screen band na ho
async function keepAwake() {
    try {
        if (mine !== null) await navigator.wakeLock?.request("screen");
    } catch (e) { /* battery saver mein allowed nahi hota */ }
}

// ==========================================
// BUTTONS
// ==========================================

$("loginForm").addEventListener("submit", async event => {
    event.preventDefault();
    pin = $("pin").value.trim();
    if (!pin) return;

    $("loginError").textContent = "";
    $("loginBtn").disabled = true;
    store("pin", pin);
    await start();
    $("loginBtn").disabled = false;
});

$("reloadBtn").addEventListener("click", () => start());

$("picks").addEventListener("click", event => {
    const button = event.target.closest("[data-driver]");
    if (button) pick(Number(button.dataset.driver));
});

$("listBtn").addEventListener("click", () => {
    const open = $("list").hidden;
    $("list").hidden = !open;
    $("listBtn").textContent = open ? "🗺️ Map" : "📋 List";
});

$("follow").addEventListener("click", () => {
    follow = true;
    if (me) map.setView([me.lat, me.lng], 16);
});

$("dash").addEventListener("click", event => {
    const button = event.target.closest("[data-act]");
    if (!button) return;

    const { act, id } = button.dataset;

    if (act === "home") return navigate(plan.start);
    if (act === "preview") return preview();
    if (act === "switch") return showChoose();
    if (act === "nav") return navigate(stops().find(s => s.id === id));

    if (act === "target") {
        target = id;
        $("listBtn").click();
        return refresh();
    }

    setStatus(id, act);
});

start();
