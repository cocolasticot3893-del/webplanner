/**
 * Service Worker offline-first pour WebPlanner.
 * StratÃ©gie Cache-First sur les assets statiques versionnÃ©s de mÃªme origine.
 * Network-Only strict sur Intervals.icu, Gemini API et Google Apps Script.
 */

const CACHE_NAME = "webplanner-v4.11";

const PRECACHE_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./ecosystemLedger.js",
  "./goalDiagnostic.js",
  "./nutritionEngine.js",
  "./plannerEngine.js",
  "./workoutBuilder.js",
  "./geminiCoach.js",
  "./gemini-help-widget.js",
  "./gemini-help-init.js",
  "./intervalsPlannerClient.js",
  "./plannerVault.js",
  "./storage.js",
  "./vault.js",
  "./outbox.js",
  "./driveSync.js",
  "./errorGuard.js",
  "./icon.svg",
  "./manifest.webmanifest",
];

const PRECACHE_PATHS = new Set(
  PRECACHE_ASSETS.map((asset) => new URL(asset, self.location.href).pathname)
);
const SNAPSHOT_ASSET = "./data/horizon_snapshot.json";
const SNAPSHOT_PATH = new URL(SNAPSHOT_ASSET, self.location.href).pathname;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await Promise.all(
          PRECACHE_ASSETS.map(async (assetUrl) => {
            const response = await fetch(assetUrl, { cache: "no-cache" });
            if (!response.ok) {
              throw new Error(
                `Ã‰chec du prÃ©-cache (${response.status}) : ${assetUrl}`
              );
            }
            return cache.put(assetUrl, response);
          })
        );
        // PrÃ©-cache non bloquant du snapshot DuckDB statique s'il est dÃ©ployÃ©
        try {
          const snapRes = await fetch(SNAPSHOT_ASSET, { cache: "no-cache" });
          if (snapRes.ok) {
            await cache.put(SNAPSHOT_ASSET, snapRes);
          }
        } catch {
          // Optionnel en Mode Van
        }
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((oldKey) => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

/**
 * VÃ©rifie si la requÃªte cible un hÃ´te API externe Ã  traiter en Network-Only strict.
 * @param {URL} url
 * @returns {boolean}
 */
function isNetworkOnlyHost(url) {
  const host = url.hostname.toLowerCase();
  return (
    host === "intervals.icu" ||
    host.endsWith(".intervals.icu") ||
    host === "generativelanguage.googleapis.com" ||
    host === "script.google.com" ||
    host === "script.googleusercontent.com"
  );
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (isNetworkOnlyHost(url) || url.origin !== self.location.origin) {
    return;
  }

  // Network-First pour ./data/horizon_snapshot.json (fraÃ®cheur en ligne + repli offline)
  if (url.pathname === SNAPSHOT_PATH && !url.search) {
    event.respondWith(
      fetch(request)
        .then(async (networkRes) => {
          if (networkRes.ok) {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(SNAPSHOT_ASSET, networkRes.clone());
          }
          return networkRes;
        })
        .catch(async () => {
          const cachedSnap = await caches.match(SNAPSHOT_ASSET);
          if (cachedSnap) return cachedSnap;
          return new Response("Snapshot analytique indisponible hors-ligne.", {
            status: 503,
            statusText: "Service Unavailable",
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
        })
    );
    return;
  }

  if (!PRECACHE_PATHS.has(url.pathname) || url.search) {
    return;
  }

  event.respondWith(
    caches.match(request).then((cachedResponse) => {
      if (cachedResponse) {
        return cachedResponse;
      }

      return fetch(request).catch(async () => {
        if (request.mode === "navigate") {
          const shell = await caches.match("./index.html");
          if (shell) {
            return shell;
          }
        }
        return new Response("Ressource indisponible hors-ligne.", {
          status: 503,
          statusText: "Service Unavailable",
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      });
    })
  );
});
