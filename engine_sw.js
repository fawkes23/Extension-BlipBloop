/*
 * Browsers only let a page use several processor cores at once when it is isolated from other sites.
 * This adds that isolation to the extension's hidden engine frame, and to nothing else: the browser
 * limits this script to the extension's own folder, and it only touches the two files below.
 */
const ENGINE_FILES = ['engine.html', 'mii_worker.js'];

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
    const file = new URL(event.request.url).pathname.split('/').pop();
    if (!ENGINE_FILES.includes(file)) return;
    event.respondWith(fetch(event.request).then(response => {
        const headers = new Headers(response.headers);
        headers.set('Document-Isolation-Policy', 'isolate-and-credentialless');
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }));
});
