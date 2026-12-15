/* global self, caches, fetch, URL */
const CACHE_NAME = "kumiro-static-v1";
const PRECACHE_URLS = ["/manifest.webmanifest", "/favicon.svg"];
const SENSITIVE_PREFIXES = ["/orgs/", "/v1/", "/admin/", "/oauth/", "/api/", "/__access/"];

function isCacheableStaticPath(pathname) {
  return (
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/brand/") ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/favicon.svg" ||
    pathname === "/apple-touch-icon.svg" ||
    pathname === "/og-image.svg"
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }
  if (
    SENSITIVE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) ||
    url.searchParams.has("token") ||
    /[?&]token=/i.test(url.search)
  ) {
    return;
  }
  if (!isCacheableStaticPath(url.pathname)) {
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      const networkPromise = fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === "basic") {
            void cache.put(request, response.clone());
          }
          return response;
        })
        .catch(() => cached);
      return cached ?? networkPromise;
    }),
  );
});

self.addEventListener("push", (event) => {
  let title = "Kumiro";
  let body = "New workspace activity.";
  let targetUrl = "/hub";

  if (event.data) {
    try {
      const data = event.data.json();
      if (data && typeof data.title === "string" && data.title.trim()) {
        title = data.title.trim().slice(0, 120);
      }
      if (data && typeof data.body === "string" && data.body.trim()) {
        body = data.body.trim().slice(0, 300);
      }
      if (
        data &&
        typeof data.url === "string" &&
        data.url.startsWith("/") &&
        !data.url.startsWith("//")
      ) {
        targetUrl = data.url;
      }
    } catch {
      // Ignore malformed push payloads and fall back to generic notification copy.
    }
  }

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "/favicon.svg",
      badge: "/favicon.svg",
      data: { url: targetUrl },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rawUrl = event.notification?.data?.url;
  const targetPath =
    typeof rawUrl === "string" && rawUrl.startsWith("/") && !rawUrl.startsWith("//")
      ? rawUrl
      : "/hub";
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && "focus" in client) {
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
