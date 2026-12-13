/**
 * West Marches Atlas — Floating GM Brush Palette & Hex Inspector HUD (Foundry v14 ApplicationV2)
 */

import {
  ASSET_ROOT,
  BIOMES,
  BIOME_LIST,
  HEX_DIRS,
  MODULE_ID,
  POIS,
  POI_LIST,
  cellKey,
  hexDistance,
  oppositeDir
} from "../constants.mjs";
import { generateHexBattlemap } from "../generator/battlemap-gen.mjs";
import { bakeOverworldBackground } from "../generator/overworld-baker.mjs";
import { makePoiRecord, syncWorldJournalsAndNotes } from "../generator/poi-gen.mjs";
import { regenerateLocalZone } from "../generator/world-gen.mjs";

const { ApplicationV2 } = foundry.applications.api;

export class WestMarchesBrushApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "west-marches-brush-hud",
    classes: ["wma-app", "wma-brush-hud"],
    tag: "div",
    window: {
      title: "WMA.Brush.Title",
      icon: "fa-solid fa-paintbrush",
      resizable: false,
      minimizable: true
    },
    position: {
      width: 340,
      height: "auto",
      top: 72,
      left: 112
    }
  };

  constructor(options = {}) {
    super(options);
    this.mode = "inspect"; // inspect | biome | link | poi | fog | lock
    this.selectedBiome = "plains";
    this.brushRadius = 1; // 1 = single hex, 2 = 7-hex ring
    this.autoLockPainted = true;
    this.linkKind = "roads"; // roads | rivers
    this.linkAction = "add"; // add | erase
    this.selectedPoi = "ruins";
    this.fogAction = "reveal"; // reveal | hide
    this.selectedKey = "0,0";

    this._pendingCells = null;
    this._dirtyKeys = new Set();
    this._prevDragHex = null;
  }

  _installCanvasTool() {
    const layer = canvas?.westMarchesAtlas;
    if (!layer) return;
    layer.setSelectedHex(this.selectedKey);
    layer.setToolHandler({
      capturePointer: this.mode !== "inspect",
      onHexDown: (info) => this._handleHexPointer(info, true),
      onHexDrag: (info) => this._handleHexPointer(info, false),
      onHexUp: () => this._commitStroke()
    });
  }

  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this._installCanvasTool();
  }

  _onClose(options) {
    canvas?.westMarchesAtlas?.setToolHandler(null);
    super._onClose(options);
  }

  _ensureWorkingCopy() {
    const scene = canvas?.scene;
    if (!scene?.getFlag(MODULE_ID, "isOverworld")) return null;
    if (!this._pendingCells) {
      this._pendingCells = foundry.utils.deepClone(scene.getFlag(MODULE_ID, "cells"));
    }
    return this._pendingCells;
  }

  _applyToRadius(cells, centerQ, centerR, radius, fn) {
    const rad = radius > 1 ? 1 : 0;
    for (const cell of Object.values(cells)) {
      if (hexDistance(cell.wq, cell.wr, centerQ, centerR) <= rad) {
        fn(cell);
        this._dirtyKeys.add(cellKey(cell.wq, cell.wr));
        canvas?.westMarchesAtlas?.drawHexPreview(cell.wq, cell.wr);
      }
    }
  }

  _handleHexPointer(info, isDown) {
    const scene = canvas?.scene;
    if (!scene?.getFlag(MODULE_ID, "isOverworld")) return;

    if (this.mode === "inspect") {
      if (!isDown) return;
      this.selectedKey = info.key;
      canvas?.westMarchesAtlas?.setSelectedHex(info.key);
      this.render({ force: true });
      return;
    }

    const cells = this._ensureWorkingCopy();
    if (!cells) return;
    const cell = cells[info.key];
    if (!cell) return;

    if (this.mode === "biome") {
      this._applyToRadius(cells, info.wq, info.wr, this.brushRadius, (c) => {
        c.biome = this.selectedBiome;
        if (this.autoLockPainted) c.locked = true;
      });
    } else if (this.mode === "fog") {
      const reveal = this.fogAction === "reveal";
      this._applyToRadius(cells, info.wq, info.wr, this.brushRadius, (c) => {
        c.explored = reveal;
      });
    } else if (this.mode === "lock") {
      if (isDown || !this._dirtyKeys.has(info.key)) {
        cell.locked = !cell.locked;
        this._dirtyKeys.add(info.key);
        canvas?.westMarchesAtlas?.drawHexPreview(cell.wq, cell.wr, cell.locked ? 0xef4444 : 0x4ade80, 0.35);
      }
    } else if (this.mode === "poi") {
      if (!isDown) return;
      if (this.selectedPoi === "erase") {
        if (cell.poi?.type === "hub_bastion") {
          ui.notifications?.warn("Impossible de supprimer le Bastion de départ (0, 0) ici.");
          return;
        }
        cell.poi = null;
      } else {
        const dist = hexDistance(cell.wq, cell.wr, 0, 0);
        cell.poi = makePoiRecord(this.selectedPoi, null, cell.biome, cell.wq, cell.wr, Date.now() & 0xffff, dist);
        cell.locked = true;
      }
      this._dirtyKeys.add(info.key);
      canvas?.westMarchesAtlas?.drawHexPreview(cell.wq, cell.wr);
    } else if (this.mode === "link") {
      if (isDown) {
        this._prevDragHex = { wq: info.wq, wr: info.wr, key: info.key };
        canvas?.westMarchesAtlas?.drawHexPreview(info.wq, info.wr, 0x38bdf8, 0.35);
        return;
      }
      if (this._prevDragHex && this._prevDragHex.key !== info.key) {
        const prev = cells[this._prevDragHex.key];
        const dq = info.wq - this._prevDragHex.wq;
        const dr = info.wr - this._prevDragHex.wr;
        const dirIdx = HEX_DIRS.findIndex((d) => d.dq === dq && d.dr === dr);
        if (dirIdx >= 0 && prev) {
          const opp = oppositeDir(dirIdx);
          const prop = this.linkKind; // "rivers" | "roads"
          prev[prop] = prev[prop] || [];
          cell[prop] = cell[prop] || [];
          if (this.linkAction === "add") {
            if (!prev[prop].includes(dirIdx)) prev[prop].push(dirIdx);
            if (!cell[prop].includes(opp)) cell[prop].push(opp);
          } else {
            prev[prop] = prev[prop].filter((x) => x !== dirIdx);
            cell[prop] = cell[prop].filter((x) => x !== opp);
          }
          this._dirtyKeys.add(prev ? this._prevDragHex.key : info.key);
          this._dirtyKeys.add(info.key);
          canvas?.westMarchesAtlas?.drawHexPreview(info.wq, info.wr, 0x38bdf8, 0.45);
          this._prevDragHex = { wq: info.wq, wr: info.wr, key: info.key };
        }
      }
    }
  }

  async _commitStroke() {
    this._prevDragHex = null;
    canvas?.westMarchesAtlas?.clearPreview();
    if (!this._pendingCells || !this._dirtyKeys.size) {
      this._pendingCells = null;
      this._dirtyKeys.clear();
      return;
    }

    const scene = canvas?.scene;
    const cells = this._pendingCells;
    this._pendingCells = null;
    this._dirtyKeys.clear();
    if (!scene) return;

    await scene.setFlag(MODULE_ID, "cells", cells);
    const state = { world: scene.getFlag(MODULE_ID, "world"), cells };
    await syncWorldJournalsAndNotes(scene, state);
    await bakeOverworldBackground(scene);
    canvas?.westMarchesAtlas?.refreshOverlay();
    this.render({ force: true });
  }

  async _renderHTML() {
    const scene = canvas?.scene;
    const isOverworld = Boolean(scene?.getFlag(MODULE_ID, "isOverworld"));
    const cells = isOverworld ? scene.getFlag(MODULE_ID, "cells") : null;
    const cell = cells?.[this.selectedKey] ?? cells?.["0,0"] ?? null;

    const wrap = document.createElement("div");
    if (!isOverworld || !cell) {
      wrap.innerHTML = `<p class="wma-muted">Ouvrez une scène <strong>Atlas West Marches</strong> pour utiliser l'éditeur et l'inspecteur.</p>`;
      return wrap;
    }

    const tabBtn = (id, icon, label) =>
      `<button type="button" class="wma-tab ${this.mode === id ? "is-active" : ""}" data-mode="${id}"><i class="${icon}"></i> ${label}</button>`;

    let bodyHtml = "";
    if (this.mode === "inspect") {
      const bDef = BIOMES[cell.biome] || BIOMES.plains;
      const pDef = cell.poi ? (POIS[cell.poi.type] || POIS.ruins) : null;
      const hasBm = Boolean(cell.battlemapSceneId && game.scenes?.get(cell.battlemapSceneId));
      const thumb = `${ASSET_ROOT}/hexes/${cell.biome}_0${cell.variant || 1}.webp`;

      bodyHtml = `
        <div class="wma-section">
          <div class="wma-inspector-header">
            <img src="${thumb}" class="wma-inspector-thumb" alt="">
            <div>
              <div style="font-weight:800;font-size:14px;color:#fef3c7;">${foundry.utils.escapeHTML(bDef.label)}</div>
              <div class="wma-muted">Hex <code>(${cell.wq}, ${cell.wr})</code> &bull; Alt. ${Math.round((cell.elevation ?? 0.5) * 100)}%</div>
              <div class="wma-pill-row">
                <span class="wma-pill ${cell.explored ? "is-green" : "is-red"}">${cell.explored ? "Exploré" : "Brouillard"}</span>
                ${cell.locked ? `<span class="wma-pill is-gold">🔒 Verrouillé</span>` : ""}
                ${cell.rivers?.length ? `<span class="wma-pill">Rivière (${cell.rivers.length})</span>` : ""}
                ${cell.roads?.length ? `<span class="wma-pill">Route (${cell.roads.length})</span>` : ""}
              </div>
            </div>
          </div>

          ${cell.poi ? `
            <div style="background:rgba(0,0,0,0.32);border-radius:5px;padding:7px 9px;margin-bottom:8px;border-left:3px solid #eab308;">
              <div style="font-weight:700;color:#fde047;">${foundry.utils.escapeHTML(cell.poi.name)}</div>
              <div class="wma-muted">${foundry.utils.escapeHTML(pDef?.label || "")} &bull; ${foundry.utils.escapeHTML(cell.poi.dangerTier || "")}</div>
              <div style="display:flex;gap:6px;margin-top:6px;">
                <button type="button" class="wma-btn" data-action="openPoiJournal" style="flex:1;"><i class="fa-solid fa-book-open"></i> Ouvrir Journal</button>
              </div>
            </div>
          ` : `<p class="wma-muted">Aucun Point d'Intérêt sur cet hexagone.</p>`}

          <button type="button" class="wma-btn wma-btn-primary" data-action="generateBattlemap">
            <i class="fa-solid fa-chess-board"></i> ${hasBm ? "Ouvrir la Battlemap Tactique" : "Générer la Battlemap Tactique"}
          </button>
          ${hasBm ? `
            <button type="button" class="wma-btn" data-action="regenBattlemap" style="width:100%;margin-top:5px;">
              <i class="fa-solid fa-arrows-rotate"></i> Régénérer une variante tactique
            </button>
          ` : ""}
        </div>
      `;
    } else if (this.mode === "biome") {
      bodyHtml = `
        <div class="wma-section">
          <div class="wma-field-row" style="margin-bottom:8px;">
            <button type="button" class="wma-btn ${this.brushRadius === 1 ? "is-active" : ""}" data-radius="1">Rayon 1 hex</button>
            <button type="button" class="wma-btn ${this.brushRadius === 2 ? "is-active" : ""}" data-radius="2">Rayon 7 hex</button>
          </div>
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;margin-bottom:8px;cursor:pointer;">
            <input type="checkbox" id="wma-autolock" ${this.autoLockPainted ? "checked" : ""}> Verrouiller (🔒) les cases peintes
          </label>
          <div class="wma-swatch-grid">
            ${BIOME_LIST.map((b) => `
              <button type="button" class="wma-swatch ${this.selectedBiome === b.id ? "is-selected" : ""}" data-biome="${b.id}">
                <img src="${ASSET_ROOT}/hexes/${b.id}_01.webp" alt="">
                <span>${foundry.utils.escapeHTML(b.label)}</span>
              </button>
            `).join("")}
          </div>
        </div>
      `;
    } else if (this.mode === "link") {
      bodyHtml = `
        <div class="wma-section">
          <p class="wma-muted">Maintenez le clic et glissez d'un hexagone à son voisin pour tracer ou effacer :</p>
          <div class="wma-field-row" style="margin-bottom:6px;">
            <button type="button" class="wma-btn ${this.linkKind === "roads" ? "is-active" : ""}" data-link-kind="roads"><i class="fa-solid fa-road"></i> Route</button>
            <button type="button" class="wma-btn ${this.linkKind === "rivers" ? "is-active" : ""}" data-link-kind="rivers"><i class="fa-solid fa-water"></i> Rivière</button>
          </div>
          <div class="wma-field-row">
            <button type="button" class="wma-btn ${this.linkAction === "add" ? "is-active" : ""}" data-link-action="add"><i class="fa-solid fa-pen"></i> Tracer</button>
            <button type="button" class="wma-btn wma-btn-danger ${this.linkAction === "erase" ? "is-active" : ""}" data-link-action="erase"><i class="fa-solid fa-eraser"></i> Effacer</button>
          </div>
        </div>
      `;
    } else if (this.mode === "poi") {
      bodyHtml = `
        <div class="wma-section">
          <p class="wma-muted">Cliquez un hexagone pour placer un Point d'Intérêt et générer son Journal :</p>
          <div class="wma-swatch-grid">
            ${POI_LIST.filter((p) => p.id !== "hub_bastion").map((p) => `
              <button type="button" class="wma-swatch ${this.selectedPoi === p.id ? "is-selected" : ""}" data-poi="${p.id}">
                <img src="${p.icon}" alt="">
                <span>${foundry.utils.escapeHTML(p.label)}</span>
              </button>
            `).join("")}
            <button type="button" class="wma-swatch ${this.selectedPoi === "erase" ? "is-selected" : ""}" data-poi="erase">
              <i class="fa-solid fa-trash" style="font-size:20px;color:#f87171;margin:8px 0;"></i>
              <span>Retirer POI</span>
            </button>
          </div>
        </div>
      `;
    } else if (this.mode === "fog") {
      const xray = Boolean(game.settings.get(MODULE_ID, "gmXrayFog"));
      bodyHtml = `
        <div class="wma-section">
          <div class="wma-field-row" style="margin-bottom:6px;">
            <button type="button" class="wma-btn ${this.fogAction === "reveal" ? "is-active" : ""}" data-fog="reveal"><i class="fa-solid fa-eye"></i> Révéler</button>
            <button type="button" class="wma-btn wma-btn-danger ${this.fogAction === "hide" ? "is-active" : ""}" data-fog="hide"><i class="fa-solid fa-eye-slash"></i> Cacher</button>
          </div>
          <div class="wma-field-row" style="margin-bottom:8px;">
            <button type="button" class="wma-btn ${this.brushRadius === 1 ? "is-active" : ""}" data-radius="1">1 hex</button>
            <button type="button" class="wma-btn ${this.brushRadius === 2 ? "is-active" : ""}" data-radius="2">7 hex</button>
          </div>
          <button type="button" class="wma-btn" data-action="toggleXray" style="width:100%;margin-bottom:6px;">
            <i class="fa-solid fa-glasses"></i> Rayons X MJ : ${xray ? "ACTIVÉS" : "DÉSACTIVÉS"}
          </button>
          <button type="button" class="wma-btn wma-btn-danger" data-action="fogResetAll" style="width:100%;">
            <i class="fa-solid fa-cloud"></i> Couvrir tout (sauf Bastion)
          </button>
        </div>
      `;
    } else if (this.mode === "lock") {
      bodyHtml = `
        <div class="wma-section">
          <p class="wma-muted">Cliquez des hexagones pour basculer 🔒 (les hex verrouillés sont protégés lors des régénérations locales).</p>
          <button type="button" class="wma-btn wma-btn-primary" data-action="regenZone" style="margin-top:6px;">
            <i class="fa-solid fa-dice"></i> Régénérer autour de (${cell.wq}, ${cell.wr}) (Rayon 2)
          </button>
        </div>
      `;
    }

    wrap.innerHTML = `
      <div class="wma-tabs">
        ${tabBtn("inspect", "fa-solid fa-magnifying-glass", "Inspecter")}
        ${tabBtn("biome", "fa-solid fa-mountain-sun", "Biomes")}
        ${tabBtn("link", "fa-solid fa-route", "Rivières/Routes")}
        ${tabBtn("poi", "fa-solid fa-dungeon", "POIs")}
        ${tabBtn("fog", "fa-solid fa-cloud", "Brouillard")}
        ${tabBtn("lock", "fa-solid fa-lock", "Verrou/Zone")}
      </div>
      ${bodyHtml}
    `;
    return wrap;
  }

  _replaceHTML(result, content, _options) {
    content.replaceChildren(result);
  }

  _onRender(context, options) {
    super._onRender(context, options);
    this._installCanvasTool();
    const el = this.element;

    for (const tb of el.querySelectorAll("[data-mode]")) {
      tb.addEventListener("click", () => {
        this.mode = tb.dataset.mode;
        this.render({ force: true });
      });
    }

    for (const b of el.querySelectorAll("[data-biome]")) {
      b.addEventListener("click", () => {
        this.selectedBiome = b.dataset.biome;
        this.render({ force: true });
      });
    }

    for (const r of el.querySelectorAll("[data-radius]")) {
      r.addEventListener("click", () => {
        this.brushRadius = Number(r.dataset.radius) || 1;
        this.render({ force: true });
      });
    }

    el.querySelector("#wma-autolock")?.addEventListener("change", (ev) => {
      this.autoLockPainted = Boolean(ev.target.checked);
    });

    for (const lk of el.querySelectorAll("[data-link-kind]")) {
      lk.addEventListener("click", () => {
        this.linkKind = lk.dataset.linkKind;
        this.render({ force: true });
      });
    }

    for (const la of el.querySelectorAll("[data-link-action]")) {
      la.addEventListener("click", () => {
        this.linkAction = la.dataset.linkAction;
        this.render({ force: true });
      });
    }

    for (const p of el.querySelectorAll("[data-poi]")) {
      p.addEventListener("click", () => {
        this.selectedPoi = p.dataset.poi;
        this.render({ force: true });
      });
    }

    for (const f of el.querySelectorAll("[data-fog]")) {
      f.addEventListener("click", () => {
        this.fogAction = f.dataset.fog;
        this.render({ force: true });
      });
    }

    el.querySelector('[data-action="openPoiJournal"]')?.addEventListener("click", () => {
      const cells = canvas?.scene?.getFlag(MODULE_ID, "cells");
      const jId = cells?.[this.selectedKey]?.poi?.journalId;
      const journal = jId ? game.journal?.get(jId) : null;
      if (journal) journal.sheet.render({ force: true });
    });

    const launchBattlemap = async (forceNewVariant) => {
      const scene = canvas?.scene;
      const cells = scene?.getFlag(MODULE_ID, "cells");
      const cell = cells?.[this.selectedKey];
      if (!scene || !cell) return;
      ui.notifications?.info(`Génération de la Battlemap tactique pour (${cell.wq}, ${cell.wr})...`);
      await generateHexBattlemap(scene, cell.wq, cell.wr, { forceNewVariant });
    };

    el.querySelector('[data-action="generateBattlemap"]')?.addEventListener("click", () => launchBattlemap(false));
    el.querySelector('[data-action="regenBattlemap"]')?.addEventListener("click", () => launchBattlemap(true));

    el.querySelector('[data-action="toggleXray"]')?.addEventListener("click", async () => {
      const cur = Boolean(game.settings.get(MODULE_ID, "gmXrayFog"));
      await game.settings.set(MODULE_ID, "gmXrayFog", !cur);
      canvas?.westMarchesAtlas?.refreshOverlay();
      this.render({ force: true });
    });

    el.querySelector('[data-action="fogResetAll"]')?.addEventListener("click", async () => {
      const scene = canvas?.scene;
      if (!scene?.getFlag(MODULE_ID, "isOverworld")) return;
      const cells = foundry.utils.deepClone(scene.getFlag(MODULE_ID, "cells"));
      for (const c of Object.values(cells)) {
        c.explored = hexDistance(c.wq, c.wr, 0, 0) <= 1;
      }
      await scene.setFlag(MODULE_ID, "cells", cells);
      await syncWorldJournalsAndNotes(scene, { world: scene.getFlag(MODULE_ID, "world"), cells });
      await bakeOverworldBackground(scene);
      canvas?.westMarchesAtlas?.refreshOverlay();
    });

    el.querySelector('[data-action="regenZone"]')?.addEventListener("click", async () => {
      const scene = canvas?.scene;
      if (!scene?.getFlag(MODULE_ID, "isOverworld")) return;
      const oldState = {
        world: scene.getFlag(MODULE_ID, "world"),
        cells: scene.getFlag(MODULE_ID, "cells")
      };
      const cur = oldState.cells[this.selectedKey] ?? oldState.cells["0,0"];
      const { state, regeneratedKeys } = regenerateLocalZone(oldState, cur.wq, cur.wr, 2, Date.now());
      await scene.setFlag(MODULE_ID, "cells", state.cells);
      await syncWorldJournalsAndNotes(scene, state);
      await bakeOverworldBackground(scene);
      canvas?.westMarchesAtlas?.refreshOverlay();
      ui.notifications?.info(`Zone autour de (${cur.wq}, ${cur.wr}) régénérée (${regeneratedKeys.length} hexes mis à jour, verrous 🔒 conservés).`);
      this.render({ force: true });
    });
  }
}
