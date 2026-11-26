import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, "..");

describe("WebPlanner PWA — câblage ESM, Service Worker et sécurité DOM/CSP", () => {
  it("app.js s'importe en ESM sans erreur et tous ses imports relatifs existent", async () => {
    const appCode = readFileSync(join(ROOT_DIR, "app.js"), "utf8");
    const importMatches = [...appCode.matchAll(/from\s+["'](\.[^"']+)["']/g)];
    assert.ok(importMatches.length >= 7);

    for (const match of importMatches) {
      const targetPath = join(ROOT_DIR, match[1]);
      assert.ok(existsSync(targetPath), `Import manquant sur disque : ${match[1]}`);
    }

    // Import dynamique ESM réel pour vérifier l'intégrité des symboles exportés
    await import("../app.js");
  });

  it("app.js interdit strictement innerHTML, outerHTML, insertAdjacentHTML et eval", () => {
    const appCode = readFileSync(join(ROOT_DIR, "app.js"), "utf8");
    assert.equal(/\binnerHTML\b/.test(appCode), false);
    assert.equal(/\bouterHTML\b/.test(appCode), false);
    assert.equal(/\binsertAdjacentHTML\b/.test(appCode), false);
    assert.equal(/\bdocument\.write\b/.test(appCode), false);
    assert.equal(/\beval\s*\(/.test(appCode), false);
    assert.equal(/\bnew\s+Function\b/.test(appCode), false);
  });

  it("index.html applique la CSP stricte, les 4 onglets, errorGuard defer et <dialog> natifs", () => {
    const html = readFileSync(join(ROOT_DIR, "index.html"), "utf8");
    assert.equal(html.includes("'unsafe-inline'"), false);
    assert.equal(/\sstyle=/.test(html), false);
    assert.match(html, /default-src 'self'/);
    assert.match(html, /frame-src 'none'/);
    assert.match(html, /object-src 'none'/);
    assert.match(html, /worker-src 'self'/);
    assert.match(html, /<script src="\.\/errorGuard\.js" defer><\/script>/);
    assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);

    for (const tabId of ["tab-today", "tab-week", "tab-goals", "tab-settings"]) {
      assert.ok(html.includes(`id="${tabId}"`), `Onglet manquant : ${tabId}`);
    }
    assert.ok(html.includes('id="publish-dialog"'));
    assert.ok(html.includes('id="slot-edit-dialog"'));
    assert.equal(html.includes('role="dialog"'), false);
    assert.equal(html.includes('aria-modal='), false);
  });

  it("sw.js pré-cache tous les assets locaux existants et exclut les hôtes API", () => {
    const sw = readFileSync(join(ROOT_DIR, "sw.js"), "utf8");
    const match = sw.match(/const PRECACHE_ASSETS = \[([\s\S]*?)\];/);
    assert.ok(match, "PRECACHE_ASSETS introuvable dans sw.js");

    const assets = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const requiredAssets = [
      "./",
      "./index.html",
      "./styles.css",
      "./app.js",
      "./plannerEngine.js",
      "./workoutBuilder.js",
      "./geminiCoach.js",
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

    for (const req of requiredAssets) {
      assert.ok(assets.includes(req), `Asset absent de sw.js : ${req}`);
      if (req !== "./") {
        assert.ok(existsSync(join(ROOT_DIR, req)), `Fichier manquant : ${req}`);
      }
    }

    assert.ok(sw.includes("intervals.icu"));
    assert.ok(sw.includes("generativelanguage.googleapis.com"));
    assert.ok(sw.includes("script.google.com"));
    assert.equal(sw.includes("ignoreSearch"), false);

    const manifest = JSON.parse(
      readFileSync(join(ROOT_DIR, "manifest.webmanifest"), "utf8")
    );
    assert.equal(manifest.start_url, "./index.html");
    assert.equal(manifest.icons[0].src, "./icon.svg");
  });
});
