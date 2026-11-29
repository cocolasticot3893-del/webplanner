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
      "./goalDiagnostic.js",
      "./nutritionEngine.js",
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
    assert.equal(manifest.background_color, "#0C0B0A");
    assert.equal(manifest.theme_color, "#0C0B0A");
  });

  it("respecte DESIGN.md (PHYSIO_HUD), .design-profile.yaml, sw.js v4, 11 archétypes et les IDs Chantier 4", async () => {
    const yaml = readFileSync(join(ROOT_DIR, ".design-profile.yaml"), "utf8");
    assert.ok(yaml.includes('app_archetype: "PHYSIO_HUD"'));
    assert.ok(yaml.includes('accent_override: "#FB7185"'));
    assert.ok(yaml.includes('app_monogram: "WP"'));

    const sw = readFileSync(join(ROOT_DIR, "sw.js"), "utf8");
    assert.ok(sw.includes('const CACHE_NAME = "webplanner-v4.8"'));

    const { ARCHETYPE_IDS } = await import("../workoutBuilder.js");
    assert.equal(ARCHETYPE_IDS.length, 11);
    assert.ok(ARCHETYPE_IDS.includes("HEAT_ACCLIMATION_CORE"));

    const css = readFileSync(join(ROOT_DIR, "styles.css"), "utf8");
    assert.ok(css.includes("#0C0B0A"));
    assert.ok(css.includes("#FB7185"));
    assert.ok(css.includes("color-scheme: dark"));
    assert.ok(css.includes(":user-invalid"));

    const html = readFileSync(join(ROOT_DIR, "index.html"), "utf8");
    for (const id of [
      "zscore-gauges-panel",
      "empty-state-panel",
      "preview-demo-btn",
      "demo-preview-bar",
      "today-nutrition-panel",
      "week-blueprint-banner",
      "week-baseline-comparison",
      "progression-levels-strip",
      "infer-levels-btn",
      "closed-loop-panel",
      "apply-closed-loop-levels-btn",
      "reoptimize-week-btn",
      "weekly-nutrition-panel",
      "calibrate-avail-btn",
      "capacity-diagnosis-panel",
      "durability-ventilatory-strip",
      "diagnostic-wizard-panel",
      "blueprint-seed-input",
      "start-questionnaire-btn",
      "compile-blueprint-btn",
      "active-blueprint-panel",
      "blueprint-version-select",
      "open-block-review-btn",
      "delete-blueprint-btn",
      "blueprint-directives-form",
      "apply-blueprint-to-week-btn",
      "vault-llm-model-select",
      "vault-llm-autofallback",
      "detect-gemini-models-btn",
      "force-backfill-btn",
      "push-cloud-state-btn",
      "pull-cloud-state-btn",
      "cloud-sync-status-text",
    ]) {
      assert.ok(html.includes(`id="${id}"`), `ID Lot C/3/4 manquant dans index.html : ${id}`);
    }
  });

  it("Lot 3A — bouton unique Aide dans le header, aucun bouton externe Gemini, modale fermée par défaut", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const widgetJs = readFileSync(new URL("../gemini-help-widget.js", import.meta.url), "utf8");

    assert.ok(html.includes('id="open-help-btn"'), "Bouton unique Aide manquant dans index.html");
    assert.equal(widgetJs.includes('class="ghw-fab ghw-fab--gemini"'), false, "Le bouton externe Gemini doit être supprimé");
    assert.equal(widgetJs.includes('<div class="ghw-dock">'), false, "Le dock flottant externe doit être supprimé");
    assert.ok(widgetJs.includes('class="ghw-modal" role="dialog" aria-modal="true" aria-label="Manuel d\\\'utilisation" hidden>'), "La modale Aide doit être fermée (hidden) par défaut");
    assert.ok(widgetJs.includes('class="ghw-drawer" role="dialog" aria-modal="true" aria-label="Chat Gemini" hidden>'), "Le tiroir Gemini doit être fermé (hidden) par défaut");
    assert.ok(widgetJs.includes('data-action="open-chat"'), "L'accès Gemini interne dans la modale doit rester présent");
  });

  it("Lot 3B — sélecteur d'architecture vagues, 5 priorités de leviers et bandeau Panier de Quinzaine", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    for (const id of [
      "plan-architecture-select",
      "lever-priority-kbox",
      "lever-priority-rmt",
      "lever-priority-cwi",
      "lever-priority-heat",
      "lever-priority-hypoxia",
      "quinzaine-basket-banner",
    ]) {
      assert.ok(html.includes(`id="${id}"`), `ID Lot 3B manquant dans index.html : ${id}`);
    }
  });
});
