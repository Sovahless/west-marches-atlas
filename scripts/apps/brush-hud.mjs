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
  hexCenterPixel,
  hexDistance,
  offsetToWorldAxial,
  oppositeDir,
  traceHexLine,
  worldAxialToOffset
} from "../constants.mjs";
import {
  computeRumorDirectionHint,
  computeTargetHash,
  dispatchBastionAction,
  hasPublishedRumorForHex
} from "../bastion-board-store.mjs";
import { generateHexBattlemap } from "../generator/battlemap-gen.mjs";
import { bakeOverworldBackground } from "../generator/overworld-baker.mjs";
import { ensurePoiJournal, makePoiRecord, syncWorldJournalsAndNotes } from "../generator/poi-gen.mjs";
import { getAtlasMeta } from "../generator/region-manager.mjs";
import { regenerateLocalZone } from "../generator/world-gen.mjs";
import { openBastionBoard } from "./bastion-board-app.mjs";

const { ApplicationV2, DialogV2 } = foundry.applications.api;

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
    this.selectedKey = options.selectedKey || "0,0";

    this._pendingCells = null;
    this._dirtyKeys = new Set();
    this._strokeVisitedKeys = new Set();
    this._prevDragHex = null;
    this._linkAnchor = null;
    this._strokeMovedAcrossHex = false;
  }

  _installCanvasTool() {
    const layer = canvas?.westMarchesAtlas;
    if (!layer) return;
    layer.setSelectedHex(this.selectedKey);
    layer.setLinkAnchorHex(this.mode === "link" ? this._linkAnchor?.key ?? null : null);
    layer.setToolHandler({
      capturePointer: this.mode !== "inspect",
      onHexClick: (info) => this._handleHexPointer(info, true),
      onHexDown: (info) => this._handleHexPointer(info, true),
      onHexDrag: (info) => this._handleHexPointer(info, false),
      onHexUp: () => this._commitStroke()
    });
  }

  _clearLinkAnchor() {
    this._linkAnchor = null;
    canvas?.westMarchesAtlas?.setLinkAnchorHex(null);
  }

  _resolveActiveCell(scene, cells) {
    if (!cells) return null;
    if (cells[this.selectedKey]) return cells[this.selectedKey];
    if (cells["0,0"]) {
      this.selectedKey = "0,0";
      return cells["0,0"];
    }
    const world = scene?.getFlag(MODULE_ID, "world");
    if (world?.hubOffset) {
      const centerAx = offsetToWorldAxial(
        Math.floor((world.rows || 19) / 2) + 1,
        Math.floor((world.cols || 25) / 2) + 1,
        world.hubOffset
      );
      const cKey = cellKey(centerAx.wq, centerAx.wr);
      if (cells[cKey]) {
        this.selectedKey = cKey;
        return cells[cKey];
      }
    }
    const first = Object.values(cells)[0] ?? null;
    if (first) this.selectedKey = cellKey(first.wq, first.wr);
    return first;
  }

  async inspectHexKey(key, { pan = false } = {}) {
    const scene = canvas?.scene;
    const cells = scene?.getFlag(MODULE_ID, "cells");
    const world = scene?.getFlag(MODULE_ID, "world");
    if (!cells?.[key] || !world) return;
    this.mode = "inspect";
    this.selectedKey = key;
    canvas?.westMarchesAtlas?.setSelectedHex(key);
    if (pan && canvas?.animatePan) {
      const c = cells[key];
      const off = worldAxialToOffset(c.wq, c.wr, world.hubOffset);
      const pt = hexCenterPixel(off.i, off.j, world.hexSize);
      canvas.animatePan({ x: pt.x, y: pt.y, duration: 250 });
    }
    this.render({ force: true });
  }

  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this._installCanvasTool();
  }

  _onClose(options) {
    this._clearLinkAnchor();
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

  _applyToRadius(cells, centerQ, centerR, radius, fn, previewColor = 0xfacc15) {
    const rad = radius > 1 ? 1 : 0;
    for (const cell of Object.values(cells)) {
      if (hexDistance(cell.wq, cell.wr, centerQ, centerR) <= rad) {
        const k = cellKey(cell.wq, cell.wr);
        if (this._strokeVisitedKeys.has(k)) continue;
        this._strokeVisitedKeys.add(k);
        fn(cell);
        this._dirtyKeys.add(k);
        canvas?.westMarchesAtlas?.drawHexPreview(cell.wq, cell.wr, previewColor);
      }
    }
  }

  _applyLinkStep(cells, fromQ, fromR, toQ, toR) {
    const steps = traceHexLine(fromQ, fromR, toQ, toR);
    const prop = this.linkKind; // "rivers" | "roads"
    const isRiver = prop === "rivers";
    const isErase = this.linkAction === "erase";

    for (let idx = 0; idx < steps.length - 1; idx++) {
      const sA = steps[idx];
      const sB = steps[idx + 1];
      const kA = cellKey(sA.wq, sA.wr);
      const kB = cellKey(sB.wq, sB.wr);
      const cellA = cells[kA];
      const cellB = cells[kB];
      if (!cellA || !cellB) continue;

      const dq = sB.wq - sA.wq;
      const dr = sB.wr - sA.wr;
      const dirIdx = HEX_DIRS.findIndex((d) => d.dq === dq && d.dr === dr);
      if (dirIdx < 0) continue;

      const opp = oppositeDir(dirIdx);
      cellA[prop] = cellA[prop] || [];
      cellB[prop] = cellB[prop] || [];

      if (!isErase) {
        if (!cellA[prop].includes(dirIdx)) cellA[prop].push(dirIdx);
        if (!cellB[prop].includes(opp)) cellB[prop].push(opp);
        // Protect hand-painted rivers/roads from procedural orphan pruning
        cellA.locked = true;
        cellB.locked = true;
      } else {
        cellA[prop] = cellA[prop].filter((x) => x !== dirIdx);
        cellB[prop] = cellB[prop].filter((x) => x !== opp);
      }

      this._dirtyKeys.add(kA);
      this._dirtyKeys.add(kB);
      canvas?.westMarchesAtlas?.drawLinkPreview(cellA, cellB, dirIdx, { isRiver, isErase });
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

    if (isDown) {
      this._strokeVisitedKeys.clear();
      this._strokeMovedAcrossHex = false;
    }

    if (this.mode === "biome" || this.mode === "fog") {
      const isBiome = this.mode === "biome";
      const previewColor = isBiome ? 0xfacc15 : (this.fogAction === "reveal" ? 0x4ade80 : 0x64748b);
      const applyFn = isBiome
        ? (c) => {
            c.biome = this.selectedBiome;
            if (this.autoLockPainted) c.locked = true;
          }
        : (c) => {
            c.explored = this.fogAction === "reveal";
          };

      if (isDown || !this._prevDragHex) {
        this._applyToRadius(cells, info.wq, info.wr, this.brushRadius, applyFn, previewColor);
      } else {
        for (const step of traceHexLine(this._prevDragHex.wq, this._prevDragHex.wr, info.wq, info.wr)) {
          this._applyToRadius(cells, step.wq, step.wr, this.brushRadius, applyFn, previewColor);
        }
      }
      this._prevDragHex = { wq: info.wq, wr: info.wr, key: info.key };
    } else if (this.mode === "lock") {
      if (isDown || !this._strokeVisitedKeys.has(info.key)) {
        this._strokeVisitedKeys.add(info.key);
        cell.locked = !cell.locked;
        this._dirtyKeys.add(info.key);
        canvas?.westMarchesAtlas?.drawHexPreview(cell.wq, cell.wr, cell.locked ? 0xef4444 : 0x4ade80, 0.35);
      }
      this._prevDragHex = { wq: info.wq, wr: info.wr, key: info.key };
    } else if (this.mode === "poi") {
      if (!isDown || this._strokeVisitedKeys.has(info.key)) return;
      this._strokeVisitedKeys.add(info.key);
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
        if (this._linkAnchor) {
          if (this._linkAnchor.key === info.key) {
            // Re-clicking the active anchor hex ends the click-to-click chain cleanly
            this._clearLinkAnchor();
            this._prevDragHex = null;
            this.render({ force: true });
            return;
          }
          // Click-to-click chain: connect anchor -> clicked hex and advance anchor
          this._applyLinkStep(cells, this._linkAnchor.wq, this._linkAnchor.wr, info.wq, info.wr);
          this._linkAnchor = { wq: info.wq, wr: info.wr, key: info.key };
          canvas?.westMarchesAtlas?.setLinkAnchorHex(info.key);
        } else {
          canvas?.westMarchesAtlas?.drawHexPreview(info.wq, info.wr, this.linkKind === "rivers" ? 0x38bdf8 : 0xfacc15, 0.30);
        }
        return;
      }

      if (this._prevDragHex && this._prevDragHex.key !== info.key) {
        this._strokeMovedAcrossHex = true;
        this._clearLinkAnchor();
        this._applyLinkStep(cells, this._prevDragHex.wq, this._prevDragHex.wr, info.wq, info.wr);
        this._prevDragHex = { wq: info.wq, wr: info.wr, key: info.key };
      }
    }
  }

  async _commitStroke() {
    const prevHex = this._prevDragHex;
    const movedAcross = this._strokeMovedAcrossHex;
    this._prevDragHex = null;
    this._strokeMovedAcrossHex = false;
    this._strokeVisitedKeys.clear();
    canvas?.westMarchesAtlas?.clearPreview();

    if (!this._pendingCells || !this._dirtyKeys.size) {
      this._pendingCells = null;
      this._dirtyKeys.clear();
      // Single click on first hex in link mode sets click-to-click start anchor
      if (this.mode === "link" && !movedAcross && prevHex && !this._linkAnchor) {
        this._linkAnchor = prevHex;
        canvas?.westMarchesAtlas?.setLinkAnchorHex(prevHex.key);
        this.render({ force: true });
      }
      return;
    }

    const scene = canvas?.scene;
    const cells = this._pendingCells;
    this._pendingCells = null;
    this._dirtyKeys.clear();
    if (!scene) return;

    const state = { world: scene.getFlag(MODULE_ID, "world"), cells };
    await bakeOverworldBackground(scene, { stateOverride: state });
    const savedBySync = await syncWorldJournalsAndNotes(scene, state);
    if (!savedBySync) {
      await scene.setFlag(MODULE_ID, "cells", cells);
    }
    canvas?.westMarchesAtlas?.refreshOverlay();
    this.render({ force: true });
  }

  async _renderHTML() {
    const scene = canvas?.scene;
    const isOverworld = Boolean(scene?.getFlag(MODULE_ID, "isOverworld"));
    const cells = isOverworld ? scene.getFlag(MODULE_ID, "cells") : null;
    const cell = isOverworld ? this._resolveActiveCell(scene, cells) : null;

    const wrap = document.createElement("div");
    if (!isOverworld || !cell) {
      wrap.innerHTML = `<p class="wma-muted">Ouvrez une scène <strong>Atlas West Marches</strong> pour utiliser l'éditeur et l'inspecteur.</p>`;
      return wrap;
    }

    const tabBtn = (id, icon, label) =>
      `<button type="button" class="wma-tab ${this.mode === id ? "is-active" : ""}" data-mode="${id}"><i class="${icon}"></i> ${label}</button>`;

    let bodyHtml = "";
    if (this.mode === "inspect") {
      const world = scene.getFlag(MODULE_ID, "world");
      const cells = scene.getFlag(MODULE_ID, "cells");
      const bDef = BIOMES[cell.biome] || BIOMES.plains;
      const pDef = cell.poi ? (POIS[cell.poi.type] || POIS.ruins) : null;
      const hasBm = Boolean(cell.battlemapSceneId && game.scenes?.get(cell.battlemapSceneId));
      const thumb = `${ASSET_ROOT}/hexes/${cell.biome}_0${cell.variant || 1}.webp`;

      const neighborButtons = HEX_DIRS.map((d) => {
        const nk = cellKey(cell.wq + d.dq, cell.wr + d.dr);
        const nb = cells?.[nk];
        return `<button type="button" class="wma-btn" data-jump-key="${nk}" ${nb ? "" : "disabled"} title="${nb ? `${d.label} (${nk})` : "Hors carte"}">${d.id}</button>`;
      }).join("");

      bodyHtml = `
        <div class="wma-section">
          <div class="wma-inspect-tip">
            <i class="fa-solid fa-hand-pointer"></i>
            <span><strong>Cliquez sur n'importe quelle case</strong> de la carte pour l'inspecter <em>(ou Alt+Clic à tout moment)</em>.</span>
          </div>

          <div class="wma-jump-row">
            <label for="wma-jump-q" class="wma-muted" style="margin:0;">(q, r)</label>
            <input type="number" id="wma-jump-q" value="${cell.wq}" step="1">
            <input type="number" id="wma-jump-r" value="${cell.wr}" step="1">
            <button type="button" class="wma-btn" data-action="jumpCoords" title="Inspecter ces coordonnées">Aller</button>
            <button type="button" class="wma-btn" data-action="centerCamHex" title="Centrer la caméra sur cet hexagone"><i class="fa-solid fa-crosshairs"></i></button>
          </div>

          <div class="wma-inspector-header">
            <img src="${thumb}" class="wma-inspector-thumb" alt="">
            <div>
              <div style="font-weight:800;font-size:14px;color:#fef3c7;">${foundry.utils.escapeHTML(bDef.label)}</div>
              <div class="wma-muted">Hex <code>(${cell.wq}, ${cell.wr})</code> &bull; Alt. ${Math.round((cell.elevation ?? 0.5) * 100)}% &bull; Hum. ${Math.round((cell.moisture ?? 0.5) * 100)}% &bull; Temp. ${Math.round((cell.temperature ?? 0.5) * 100)}%</div>
              <div class="wma-pill-row">
                <span class="wma-pill ${cell.explored ? "is-green" : "is-red"}">${cell.explored ? "Exploré" : "Brouillard"}</span>
                ${cell.locked ? `<span class="wma-pill is-gold">🔒 Verrouillé</span>` : ""}
                ${cell.rivers?.length ? `<span class="wma-pill">Rivière (${cell.rivers.length})</span>` : ""}
                ${cell.roads?.length ? `<span class="wma-pill">Route (${cell.roads.length})</span>` : ""}
              </div>
            </div>
          </div>

          <div class="wma-neighbor-bar" title="Inspecter un hexagone voisin">
            ${neighborButtons}
          </div>

          ${cell.poi ? (() => {
            const atlasMeta = getAtlasMeta(scene);
            const rumorPublished = hasPublishedRumorForHex(atlasMeta?.atlasId, cell.wq, cell.wr);
            return `
              <div style="background:rgba(0,0,0,0.32);border-radius:5px;padding:7px 9px;margin-bottom:8px;border-left:3px solid #eab308;">
                <div style="font-weight:700;color:#fde047;">${foundry.utils.escapeHTML(cell.poi.name)}</div>
                <div class="wma-muted">${foundry.utils.escapeHTML(pDef?.label || "")} &bull; ${foundry.utils.escapeHTML(cell.poi.dangerTier || "")}</div>
                <div style="display:flex;gap:6px;margin-top:6px;">
                  <button type="button" class="wma-btn" data-action="openPoiJournal" style="flex:1;"><i class="fa-solid fa-book-open"></i> Ouvrir Journal</button>
                  <button type="button" class="wma-btn ${rumorPublished ? "is-active" : ""}" data-action="publishPoiRumor" style="flex:1;" title="Publier cette rumeur sur le Tableau de la Taverne sans révéler les coordonnées exactes">
                    <i class="fa-solid fa-beer-mug-empty"></i> ${rumorPublished ? "Taverne ✔" : "Diffuser Rumeur"}
                  </button>
                </div>
              </div>
            `;
          })() : `<p class="wma-muted">Aucun Point d'Intérêt sur cet hexagone.</p>`}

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
          <p class="wma-muted"><strong>Glissez</strong> sur les hexagones <strong>OU cliquez</strong> Case A puis Case B, C… (verrouille 🔒 automatiquement les cases tracées) :</p>
          <div class="wma-field-row" style="margin-bottom:6px;">
            <button type="button" class="wma-btn ${this.linkKind === "roads" ? "is-active" : ""}" data-link-kind="roads"><i class="fa-solid fa-road"></i> Route</button>
            <button type="button" class="wma-btn ${this.linkKind === "rivers" ? "is-active" : ""}" data-link-kind="rivers"><i class="fa-solid fa-water"></i> Rivière</button>
          </div>
          <div class="wma-field-row" style="margin-bottom:6px;">
            <button type="button" class="wma-btn ${this.linkAction === "add" ? "is-active" : ""}" data-link-action="add"><i class="fa-solid fa-pen"></i> Tracer</button>
            <button type="button" class="wma-btn wma-btn-danger ${this.linkAction === "erase" ? "is-active" : ""}" data-link-action="erase"><i class="fa-solid fa-eraser"></i> Effacer</button>
          </div>
          ${this._linkAnchor ? `
            <div class="wma-inspect-tip" style="margin-top:6px;margin-bottom:0;justify-content:space-between;">
              <span>Départ actif : <strong>(${this._linkAnchor.wq}, ${this._linkAnchor.wr})</strong></span>
              <button type="button" class="wma-btn" data-action="clearLinkAnchor" style="padding:2px 6px;font-size:10px;">Terminer</button>
            </div>
          ` : ""}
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
        if (this.mode !== "link") this._clearLinkAnchor();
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
        this._clearLinkAnchor();
        this.render({ force: true });
      });
    }

    for (const la of el.querySelectorAll("[data-link-action]")) {
      la.addEventListener("click", () => {
        this.linkAction = la.dataset.linkAction;
        this._clearLinkAnchor();
        this.render({ force: true });
      });
    }

    el.querySelector('[data-action="clearLinkAnchor"]')?.addEventListener("click", () => {
      this._clearLinkAnchor();
      this.render({ force: true });
    });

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

    el.querySelector('[data-action="openPoiJournal"]')?.addEventListener("click", async () => {
      const scene = canvas?.scene;
      if (!scene) return;
      const journal = await ensurePoiJournal(scene, this.selectedKey);
      if (journal) journal.sheet.render({ force: true });
    });

    el.querySelector('[data-action="publishPoiRumor"]')?.addEventListener("click", async () => {
      const scene = canvas?.scene;
      const cells = scene?.getFlag(MODULE_ID, "cells");
      const cell = cells?.[this.selectedKey];
      const atlasMeta = getAtlasMeta(scene);
      if (!scene || !cell?.poi || !atlasMeta) return;

      if (hasPublishedRumorForHex(atlasMeta.atlasId, cell.wq, cell.wr)) {
        openBastionBoard({ tab: "rumors" });
        return;
      }

      const bDef = BIOMES[cell.biome] || BIOMES.plains;
      const defaultTitle = cell.explored ? cell.poi.name : `Rumeur — ${bDef.label}`;
      const dirHint = computeRumorDirectionHint(cell.wq, cell.wr);
      const esc = foundry.utils.escapeHTML;

      const formRes = await DialogV2.input({
        window: { title: "Diffuser une Rumeur à la Taverne" },
        content: `
          <div class="wma-field">
            <label for="wma-pr-title">Intitulé affiché aux joueurs</label>
            <input type="text" id="wma-pr-title" name="title" value="${esc(defaultTitle)}">
          </div>
          <div class="wma-field-row">
            <div class="wma-field">
              <label for="wma-pr-source">Source / PNJ</label>
              <input type="text" id="wma-pr-source" name="sourceName" value="Tavernier / Éclaireur">
            </div>
            <div class="wma-field">
              <label for="wma-pr-reward">Prime / Enjeu (optionnel)</label>
              <input type="text" id="wma-pr-reward" name="reward" placeholder="Ex: 200 po / Carte">
            </div>
          </div>
          <div class="wma-field">
            <label for="wma-pr-dir">Piste directionnelle (sans spoiler)</label>
            <input type="text" id="wma-pr-dir" name="directionHint" value="${esc(dirHint)}">
          </div>
          <div class="wma-field">
            <label for="wma-pr-text">Texte de la rumeur</label>
            <textarea id="wma-pr-text" name="rumorText" rows="3">${esc(cell.poi.rumor || "")}</textarea>
          </div>
        `,
        ok: {
          label: "Publier au Bastion",
          icon: "fa-solid fa-beer-mug-empty"
        }
      });

      if (!formRes) return;
      await dispatchBastionAction("addRumor", {
        title: formRes.title || defaultTitle,
        sourceName: formRes.sourceName || "Tavernier",
        reward: formRes.reward || "",
        directionHint: formRes.directionHint ?? dirHint,
        biomeLabel: bDef.label,
        dangerTier: cell.poi.dangerTier || "",
        rumorText: formRes.rumorText || cell.poi.rumor || "",
        targetHash: computeTargetHash(atlasMeta.atlasId, cell.wq, cell.wr),
        coords: cell.explored ? { sceneId: scene.id, wq: cell.wq, wr: cell.wr } : null,
        status: cell.explored ? "verified" : "active",
        isPlayerTip: false
      });
      ui.notifications?.info("Rumeur publiée sur le Tableau du Bastion !");
      this.render({ force: true });
    });

    el.querySelector('[data-action="jumpCoords"]')?.addEventListener("click", () => {
      const q = Number(el.querySelector("#wma-jump-q")?.value);
      const r = Number(el.querySelector("#wma-jump-r")?.value);
      if (!Number.isFinite(q) || !Number.isFinite(r)) return;
      const key = cellKey(Math.trunc(q), Math.trunc(r));
      const cells = canvas?.scene?.getFlag(MODULE_ID, "cells");
      if (!cells?.[key]) {
        ui.notifications?.warn(`Hexagone (${Math.trunc(q)}, ${Math.trunc(r)}) hors des limites de la carte.`);
        return;
      }
      this.inspectHexKey(key, { pan: true });
    });

    el.querySelector('[data-action="centerCamHex"]')?.addEventListener("click", () => {
      this.inspectHexKey(this.selectedKey, { pan: true });
    });

    for (const jb of el.querySelectorAll("[data-jump-key]")) {
      jb.addEventListener("click", () => {
        if (jb.dataset.jumpKey) this.inspectHexKey(jb.dataset.jumpKey, { pan: true });
      });
    }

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
      const state = { world: scene.getFlag(MODULE_ID, "world"), cells };
      await bakeOverworldBackground(scene, { stateOverride: state });
      const savedBySync = await syncWorldJournalsAndNotes(scene, state);
      if (!savedBySync) {
        await scene.setFlag(MODULE_ID, "cells", cells);
      }
      canvas?.westMarchesAtlas?.refreshOverlay();
    });

    el.querySelector('[data-action="regenZone"]')?.addEventListener("click", async () => {
      const scene = canvas?.scene;
      if (!scene?.getFlag(MODULE_ID, "isOverworld")) return;
      const oldState = {
        world: scene.getFlag(MODULE_ID, "world"),
        cells: scene.getFlag(MODULE_ID, "cells")
      };
      const cur = this._resolveActiveCell(scene, oldState.cells);
      if (!cur) return;
      const { state, regeneratedKeys } = regenerateLocalZone(oldState, cur.wq, cur.wr, 2, Date.now());
      await bakeOverworldBackground(scene, { stateOverride: state });
      const savedBySync = await syncWorldJournalsAndNotes(scene, state);
      if (!savedBySync) {
        await scene.setFlag(MODULE_ID, "cells", state.cells);
      }
      canvas?.westMarchesAtlas?.refreshOverlay();
      ui.notifications?.info(`Zone autour de (${cur.wq}, ${cur.wr}) régénérée (${regeneratedKeys.length} hexes mis à jour, verrous 🔒 conservés).`);
      this.render({ force: true });
    });
  }
}
