// ===== Service Worker：讓網站可「加到主畫面」，並在離線時仍能開啟 =====
// 策略：網路優先 → 有網路時永遠拿最新版（更新程式後不會卡在舊版），離線時才用快取
// 只處理本站檔案；OCR 引擎（jsdelivr CDN）不快取，PaddleOCR 與 ONNX Runtime 首次載入需連網

const CACHE = "carb-helper-v10-wasm-backend";
const PRECACHE = [
    "./", "index.html", "history.html", "rewards.html",
    "style.css", "app.js", "points.js", "label-parser.js", "manifest.webmanifest",
    "icons/icon-192.png", "icons/icon-512.png", "icons/icon-maskable-512.png", "icons/apple-touch-icon.png"
];

self.addEventListener("install", function (e) {
    e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(PRECACHE); }));
    self.skipWaiting();
});

self.addEventListener("activate", function (e) {
    // 刪除舊版本的快取
    e.waitUntil(caches.keys().then(function (keys) {
        return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); }));
});

self.addEventListener("fetch", function (e) {
    const req = e.request;
    if (req.method !== "GET" || new URL(req.url).origin !== location.origin) return;
    e.respondWith(
        fetch(req).then(function (res) {
            if (res.ok) {
                const copy = res.clone();
                caches.open(CACHE).then(function (c) { c.put(req, copy); });
            }
            return res;
        }).catch(function () {
            return caches.match(req, { ignoreSearch: true }).then(function (hit) {
                return hit || caches.match("index.html");
            });
        })
    );
});
