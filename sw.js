// Driver page ko phone mein rakhta hai, taaki bina net ke bhi khule.
// Net ho to hamesha naya version aata hai.
const CACHE = "driver-v1";
const FILES = ["driver.html", "driver.js", "config.js"];

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

async function fresh(request) {
    const cache = await caches.open(CACHE);
    try {
        const response = await fetch(request, { signal: AbortSignal.timeout(8000) });
        if (response.ok || response.type === "opaque") cache.put(request, response.clone());
        return response;
    } catch (error) {
        const saved = await cache.match(request);
        if (saved) return saved;
        throw error;
    }
}

async function saved(request) {
    const found = await (await caches.open(CACHE)).match(request);
    return found || fresh(request);
}

self.addEventListener("fetch", event => {
    const url = new URL(event.request.url);
    if (event.request.method !== "GET") return;

    if (url.host === "unpkg.com") {
        event.respondWith(saved(event.request));
    } else if (url.origin === location.origin &&
        FILES.includes(url.pathname.split("/").pop())) {
        event.respondWith(fresh(event.request));
    }
});
