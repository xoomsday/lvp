const CACHE_SERIAL = '25';
const CACHE_BASE = 'lvp-cache-';
const CACHE_NAME = CACHE_BASE + CACHE_SERIAL;

const ASSETS_TO_CACHE = [
    './',
    './LocalVideoPlayer.html',
    './lvp.css',
    './lvp.js',
    './indexeddb.js',
    './LVP.png',
    './manifest.json',
    './favicon.ico',
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(ASSETS_TO_CACHE))
            .then(() => self.skipWaiting()),
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((cacheNames) => Promise.all(
                cacheNames
                    .filter((name) => name.startsWith(CACHE_BASE) && name !== CACHE_NAME)
                    .map((name) => caches.delete(name)),
            ))
            .then(() => self.clients.claim()),
    );
});

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') {
        return;
    }
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin) {
        return;
    }

    event.respondWith(
        fetch(event.request)
            .then((response) => {
                if (response && response.status === 200 && response.type === 'basic') {
                    const copy = response.clone();
                    event.waitUntil(
                        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)),
                    );
                }
                return response;
            })
            .catch(() => caches.match(event.request)),
    );
});
