/* global self, caches, fetch, URL */
const CACHE_NAME = "kumiro-static-v3";
const PRECACHE_URLS = [
  "/manifest.webmanifest",
  "/favicon.svg",
  "/offline.html",
  "/offline.css",
  "/theme-init.js",
];
const SENSITIVE_PREFIXES = [
  "/orgs/",
  "/v1/",
  "/admin/",
  "/oauth/",
  "/api/",
  "/__access/",
  "/auth/",
  "/mcp",
];

function isCacheableStaticPath(pathname) {
  return (
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/brand/") ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/favicon.svg" ||
    pathname === "/apple-touch-icon.svg" ||
    pathname === "/og-image.svg" ||
    pathname === "/offline.html" ||
    pathname === "/offline.css" ||
    pathname === "/theme-init.js"
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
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
  if (request.headers.has("authorization")) {
    return;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }
  if (
    url.pathname === "/mcp" ||
    SENSITIVE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) ||
    url.searchParams.has("token") ||
    /[?&]token=/i.test(url.search)
  ) {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async (err) => {
        const offlineFallback = await caches.match("/offline.html");
        if (offlineFallback) {
          return offlineFallback;
        }
        throw err;
      }),
    );
    return;
  }

  if (!isCacheableStaticPath(url.pathname)) {
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) {
        return cached;
      }
      try {
        const response = await fetch(request);
        const cacheControl = (response.headers.get("cache-control") || "").toLowerCase();
        const contentType = (response.headers.get("content-type") || "").toLowerCase();
        const isHtmlAssetFallback =
          (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/brand/")) &&
          contentType.includes("text/html");
        if (
          response &&
          response.ok &&
          response.type === "basic" &&
          !cacheControl.includes("no-store") &&
          !cacheControl.includes("private") &&
          !isHtmlAssetFallback &&
          (!contentType.includes("text/html") || url.pathname === "/offline.html")
        ) {
          void cache.put(request, response.clone());
        }
        return response;
      } catch (err) {
        const fallback = await cache.match(request);
        if (fallback) {
          return fallback;
        }
        throw err;
      }
    }),
  );
});

self.addEventListener("push", (event) => {
  let title = "Kumiro";
  let body = "New workspace activity.";
  let targetUrl = "/app/hub";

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
      try {
        const txt = event.data.text().trim();
        if (txt) {
          body = txt.slice(0, 300);
        }
      } catch {
        // Ignore malformed push payloads and fall back to generic notification copy.
      }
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
      : "/app/hub";
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      for (const client of clients) {
        try {
          if (new URL(client.url).origin === self.location.origin && "focus" in client) {
            if ("navigate" in client && typeof client.navigate === "function") {
              await client.navigate(targetUrl).catch(() => undefined);
            }
            return client.focus();
          }
        } catch {
          // Ignore invalid client URLs
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
