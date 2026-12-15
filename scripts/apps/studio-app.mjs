/**
 * West Marches Atlas — World Generator & Hybrid +6 Chunk Expansion Studio (Foundry v14 ApplicationV2)
 */

import { DEFAULT_HEX_SIZE, MODULE_ID, computeOverworldDimensions, hexCenterPixel, worldAxialToOffset } from "../constants.mjs";
import { bakeOverworldBackground } from "../generator/overworld-baker.mjs";
import { syncWorldJournalsAndNotes } from "../generator/poi-gen.mjs";
import {
  REGION_DIRS,
  buildRegionSceneName,
  ensureOrOpenNeighborRegion,
  formatRegionCoord,
  getAtlasMeta,
  listAtlasRegions,
  transferPartyToRegion
} from "../generator/region-manager.mjs";
import { expandWorldData, generateWorldData, reorganizeWorldBiomes } from "../generator/world-gen.mjs";
import { openBastionBoard } from "./bastion-board-app.mjs";
import { WestMarchesBrushApp } from "./brush-hud.mjs";

const { ApplicationV2 } = foundry.applications.api;

function randomSeedString() {
  const words = ["Valombre", "Cendreval", "Brumecimes", "Rocnoir", "Sauvage", "Aubefer", "Givrelame", "Epine"];
  const w = words[Math.floor(Math.random() * words.length)];
  const n = Math.floor(1000 + Math.random() * 9000);
  return `${w}-${n}`;
}

async function ensureOverworldFolder() {
  let folder = game.folders?.find((f) => f.type === "Scene" && f.name === "Atlas West Marches");
  if (!folder && game.user?.isGM) {
    folder = await Folder.create({ name: "Atlas West Marches", type: "Scene", color: "#b45309", sorting: "a" });
  }
  return folder ?? null;
}

export class WestMarchesStudioApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "west-marches-studio",
    classes: ["wma-app", "wma-studio"],
    tag: "div",
    window: {
      title: "WMA.Studio.Title",
      icon: "fa-solid fa-compass",
      resizable: true
    },
    position: {
      width: 470,
      height: "auto"
    }
  };

  constructor(options = {}) {
    super(options);
    this.transferOnRegionClick = false;
  }

  async _renderHTML() {
    const activeScene = canvas?.scene;
    const isOverworld = Boolean(activeScene?.getFlag(MODULE_ID, "isOverworld"));
    const world = isOverworld ? activeScene.getFlag(MODULE_ID, "world") : null;
    const meta = isOverworld && world ? getAtlasMeta(activeScene) : null;
    const regions = meta ? listAtlasRegions(meta.atlasId) : new Map();
    const hasMultipleRegions = regions.size > 1;

    let multiRegionHtml = "";
    if (isOverworld && world && meta) {
      const compassHtml = REGION_DIRS.map((dir) => {
        if (!dir) {
          const curCoord = formatRegionCoord(meta.regionX, meta.regionY);
          return `
            <div class="wma-region-cell is-current" title="Région actuellement ouverte">
              <div class="wma-rc-title"><i class="fa-solid fa-location-dot"></i> Actuelle</div>
              <div class="wma-rc-coord">${curCoord}</div>
              <div class="wma-rc-sub">${world.cols}×${world.rows}</div>
            </div>
          `;
        }
        const tx = meta.regionX + dir.drx;
        const ty = meta.regionY + dir.dry;
        const tCoord = formatRegionCoord(tx, ty);
        const existing = regions.get(`${tx},${ty}`);
        if (existing) {
          return `
            <button type="button" class="wma-region-cell is-existing" data-region-dir="${dir.key}" data-drx="${dir.drx}" data-dry="${dir.dry}" title="${foundry.utils.escapeHTML(existing.scene.name)} — Cliquer pour ouvrir ou transférer le groupe">
              <div class="wma-rc-title">✔ ${dir.arrow} ${dir.short}</div>
              <div class="wma-rc-coord">${tCoord}</div>
              <div class="wma-rc-sub">Ouvrir</div>
            </button>
          `;
        }
        return `
          <button type="button" class="wma-region-cell is-unexplored" data-region-dir="${dir.key}" data-drx="${dir.drx}" data-dry="${dir.dry}" title="Générer une nouvelle scène connectée ${dir.label} ${tCoord} sur la même Seed">
            <div class="wma-rc-title">+ ${dir.arrow} ${dir.short}</div>
            <div class="wma-rc-coord">${tCoord}</div>
            <div class="wma-rc-sub">Générer</div>
          </button>
        `;
      }).join("");

      const sortedRegions = Array.from(regions.values()).sort(
        (a, b) => a.meta.regionY - b.meta.regionY || a.meta.regionX - b.meta.regionX
      );
      const jumpSelectHtml = sortedRegions.length > 1
        ? `
          <div class="wma-field-row" style="margin-top:8px;">
            <select id="wma-region-jump" style="flex:1;">
              ${sortedRegions.map(({ scene: rs, meta: rm }) => {
                const isOrigin = rm.regionX === 0 && rm.regionY === 0;
                const label = `${formatRegionCoord(rm.regionX, rm.regionY)} ${rs.name}${isOrigin ? " ★ Bastion" : ""}`;
                return `<option value="${rs.id}" ${rs.id === activeScene.id ? "selected" : ""}>${foundry.utils.escapeHTML(label)}</option>`;
              }).join("")}
            </select>
            <button type="button" class="wma-btn" data-action="jumpRegion" style="flex:0 0 auto;">
              <i class="fa-solid fa-compass"></i> Aller
            </button>
          </div>
        `
        : "";

      multiRegionHtml = `
        <div class="wma-section">
          <div class="wma-section-title"><i class="fa-solid fa-globe"></i> Atlas Multi-Régions (Campagne Longue Durée)</div>
          <p class="wma-muted">
            Atlas : <strong>${foundry.utils.escapeHTML(meta.atlasName)}</strong> &bull;
            Secteur : <strong>${formatRegionCoord(meta.regionX, meta.regionY)}</strong> &bull;
            ${regions.size} région(s) (${meta.sectorCols}×${meta.sectorRows}) &bull;
            Seed <code>${foundry.utils.escapeHTML(world.seed)}</code>
          </p>
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#fef3c7;margin:6px 0;cursor:pointer;">
            <input type="checkbox" id="wma-transfer-party" ${this.transferOnRegionClick ? "checked" : ""}>
            <span>Transférer le Pion Groupe &amp; Activer pour les joueurs lors du clic</span>
          </label>
          <div class="wma-region-compass">
            ${compassHtml}
          </div>
          ${jumpSelectHtml}
        </div>
      `;
    }

    const activeToolsHtml = isOverworld && world ? `
      <div class="wma-section">
        <div class="wma-section-title"><i class="fa-solid fa-up-right-and-down-left-from-center"></i> Outils &amp; Extension de la Région Active</div>
        <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:8px;">
          <button type="button" class="wma-btn wma-btn-primary" data-action="openInspector">
            <i class="fa-solid fa-magnifying-glass-location"></i> Ouvrir l'Inspecteur de Cases &amp; Pinceaux (Battlemaps)
          </button>
          <button type="button" class="wma-btn" data-action="openBastionBoard">
            <i class="fa-solid fa-beer-mug-empty"></i> Tableau du Bastion (Rumeurs, Expéditions &amp; Membres)
          </button>
          <button type="button" class="wma-btn" data-action="reorganizeBiomes" title="Recalcule des régions cohérentes sur les cases non verrouillées en gardant vos POIs et l'exploration">
            <i class="fa-solid fa-earth-europe"></i> Lisser / Régénérer des Biomes Cohérents (Garder Verrous 🔒)
          </button>
        </div>
        ${hasMultipleRegions ? `
          <p class="wma-muted" style="color:#fbbf24;">
            <i class="fa-solid fa-circle-info"></i> L'extension <strong>+6</strong> sur place est verrouillée car cet Atlas possède déjà plusieurs régions connectées (ajoutez plutôt une nouvelle région voisine ci-dessus pour garder une grille sans recouvrement).
          </p>
        ` : `
          <p class="wma-muted">
            Ajoute +6 rangées/colonnes depuis la même Seed sur cette scène (recommandé jusqu'à ~45×35 hexes ; au-delà, créez une région voisine).
          </p>
        `}
        <div class="wma-expand-grid">
          <div></div>
          <button type="button" class="wma-btn" data-expand="north" ${hasMultipleRegions ? "disabled" : ""}><i class="fa-solid fa-arrow-up"></i> Nord (+6)</button>
          <div></div>
          <button type="button" class="wma-btn" data-expand="west" ${hasMultipleRegions ? "disabled" : ""}><i class="fa-solid fa-arrow-left"></i> Ouest (+6)</button>
          <button type="button" class="wma-btn" data-expand="all" ${hasMultipleRegions ? "disabled" : ""}><i class="fa-solid fa-maximize"></i> Tout (+6)</button>
          <button type="button" class="wma-btn" data-expand="east" ${hasMultipleRegions ? "disabled" : ""}><i class="fa-solid fa-arrow-right"></i> Est (+6)</button>
          <div></div>
          <button type="button" class="wma-btn" data-expand="south" ${hasMultipleRegions ? "disabled" : ""}><i class="fa-solid fa-arrow-down"></i> Sud (+6)</button>
          <div></div>
        </div>
      </div>
    ` : `
      <div class="wma-section">
        <div class="wma-section-title"><i class="fa-solid fa-globe"></i> Atlas Multi-Régions</div>
        <p class="wma-muted">Ouvrez ou générez d'abord une scène West Marches pour débloquer l'Atlas multi-régions et l'extension de chunks.</p>
      </div>
    `;

    const wrap = document.createElement("div");
    wrap.innerHTML = `
      ${multiRegionHtml}
      ${activeToolsHtml}
      <details class="wma-section wma-details" ${isOverworld ? "" : "open"}>
        <summary class="wma-section-title" style="cursor:pointer;margin-bottom:6px;"><i class="fa-solid fa-map"></i> Nouvelle Carte / Nouvel Atlas West Marches</summary>
        <div class="wma-field">
          <label for="wma-region-name">Nom de la région / Atlas</label>
          <input type="text" id="wma-region-name" value="Les Marches Sauvages">
        </div>
        <div class="wma-field-row">
          <div class="wma-field">
            <label for="wma-seed">Seed du monde</label>
            <input type="text" id="wma-seed" value="${randomSeedString()}">
          </div>
          <div class="wma-field" style="flex:0 0 auto;">
            <button type="button" class="wma-btn" data-action="rollSeed" title="Seed aléatoire">
              <i class="fa-solid fa-dice"></i> Aléatoire
            </button>
          </div>
        </div>
        <div class="wma-field-row">
          <div class="wma-field">
            <label for="wma-preset">Preset géographique</label>
            <select id="wma-preset">
              <option value="frontier" selected>Marches Frontalières (Recommandé)</option>
              <option value="continent">Continent &amp; Côtes</option>
              <option value="archipelago">Archipel &amp; Îles</option>
              <option value="inland">Terres Intérieures Sauvages</option>
            </select>
          </div>
          <div class="wma-field">
            <label for="wma-size">Taille de secteur</label>
            <select id="wma-size">
              <option value="19x15">19 × 15 hexes (285)</option>
              <option value="25x19" selected>25 × 19 hexes (475)</option>
              <option value="33x25">33 × 25 hexes (825)</option>
              <option value="45x35">45 × 35 hexes (1 575 — Grand Secteur)</option>
            </select>
          </div>
        </div>
        <div class="wma-field-row">
          <div class="wma-field">
            <label for="wma-hub-name">Bastion de départ (0, 0)</label>
            <input type="text" id="wma-hub-name" value="Bastion d'Avant-Garde">
          </div>
          <div class="wma-field">
            <label for="wma-poi-density">Densité de POIs</label>
            <select id="wma-poi-density">
              <option value="0.6">Faible (0.6×)</option>
              <option value="1.0" selected>Normale (1.0×)</option>
              <option value="1.5">Riche (1.5×)</option>
            </select>
          </div>
        </div>
        <div class="wma-field">
          <label for="wma-climate">Climat &amp; Cohérence des Biomes</label>
          <select id="wma-climate">
            <option value="classic" selected>Classique D&amp;D — Grandes régions cohérentes (Recommandé)</option>
            <option value="temperate">Tempéré Réaliste — Sans lave ni corruption</option>
            <option value="exotic">Haute Fantaisie — Régions exotiques fréquentes</option>
          </select>
        </div>
        <button type="button" class="wma-btn wma-btn-primary" data-action="generateWorld">
          <i class="fa-solid fa-wand-magic-sparkles"></i> Générer la Carte West Marches
        </button>
      </details>
    `;
    return wrap;
  }

  _replaceHTML(result, content, _options) {
    content.replaceChildren(result);
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const el = this.element;

    el.querySelector("#wma-transfer-party")?.addEventListener("change", (ev) => {
      this.transferOnRegionClick = Boolean(ev.currentTarget.checked);
    });

    for (const regBtn of el.querySelectorAll("[data-region-dir]")) {
      regBtn.addEventListener("click", async () => {
        const scene = canvas?.scene;
        if (!scene?.getFlag(MODULE_ID, "isOverworld")) return;
        const drx = Number(regBtn.dataset.drx);
        const dry = Number(regBtn.dataset.dry);
        if (!Number.isFinite(drx) || !Number.isFinite(dry)) return;

        regBtn.disabled = true;
        try {
          if (this.transferOnRegionClick) {
            await transferPartyToRegion(scene, drx, dry, { activateForPlayers: true });
          } else {
            await ensureOrOpenNeighborRegion(scene, drx, dry, { viewScene: true });
          }
          this.render({ force: true });
        } catch (err) {
          console.error("West Marches Atlas | Multi-region error:", err);
          ui.notifications?.error(`Erreur multi-région : ${err.message}`);
        } finally {
          regBtn.disabled = false;
        }
      });
    }

    el.querySelector('[data-action="jumpRegion"]')?.addEventListener("click", async () => {
      const targetId = el.querySelector("#wma-region-jump")?.value;
      const targetScene = targetId ? game.scenes?.get(targetId) : null;
      if (!targetScene) return;
      if (this.transferOnRegionClick) await targetScene.activate();
      else await targetScene.view();
      this.render({ force: true });
    });

    el.querySelector('[data-action="rollSeed"]')?.addEventListener("click", () => {
      const inp = el.querySelector("#wma-seed");
      if (inp) inp.value = randomSeedString();
    });

    el.querySelector('[data-action="generateWorld"]')?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const name = el.querySelector("#wma-region-name")?.value?.trim() || "Les Marches Sauvages";
        const seed = el.querySelector("#wma-seed")?.value?.trim() || randomSeedString();
        const preset = el.querySelector("#wma-preset")?.value || "frontier";
        const climateStyle = el.querySelector("#wma-climate")?.value || "classic";
        const [cols, rows] = (el.querySelector("#wma-size")?.value || "25x19").split("x").map(Number);
        const poiDensity = Number(el.querySelector("#wma-poi-density")?.value || 1.0);
        const hubName = el.querySelector("#wma-hub-name")?.value?.trim() || "Bastion d'Avant-Garde";

        ui.notifications?.info("Génération de l'Atlas West Marches et cuisson de la carte...");
        const state = generateWorldData({
          seed,
          cols,
          rows,
          preset,
          climateStyle,
          poiDensity,
          hubName,
          hexSize: DEFAULT_HEX_SIZE,
          atlasName: name,
          regionX: 0,
          regionY: 0
        });
        const dims = computeOverworldDimensions(cols, rows, DEFAULT_HEX_SIZE);
        const folder = await ensureOverworldFolder();

        const defaultLevelId = Scene.metadata?.defaultLevelId ?? "defaultLevel0000";
        const scene = await Scene.create({
          name: buildRegionSceneName(name, 0, 0),
          folder: folder?.id ?? null,
          navigation: true,
          width: dims.width,
          height: dims.height,
          padding: 0,
          grid: {
            type: CONST.GRID_TYPES.HEXODDR,
            size: DEFAULT_HEX_SIZE,
            distance: 6,
            units: "mi",
            alpha: 0.25,
            color: "#1e1610"
          },
          tokenVision: false,
          fog: { mode: CONST.FOG_EXPLORATION_MODES?.DISABLED ?? 0 },
          initialLevel: defaultLevelId,
          levels: [{
            _id: defaultLevelId,
            name: "Atlas",
            elevation: { bottom: 0, top: 20 },
            background: { color: "#121016" }
          }],
          flags: {
            [MODULE_ID]: {
              isOverworld: true,
              gridSchemaVersion: 2,
              bakeSchemaVersion: 5,
              world: state.world,
              cells: state.cells
            }
          }
        });

        await syncWorldJournalsAndNotes(scene, state);
        await bakeOverworldBackground(scene);
        await scene.view();
        ui.notifications?.info(`Atlas "${name}" créé (${Object.keys(state.cells).length} hexagones) !`);
        this.render({ force: true });
      } catch (err) {
        console.error("West Marches Atlas | World generation error:", err);
        ui.notifications?.error(`Erreur lors de la génération : ${err.message}`);
      } finally {
        btn.disabled = false;
      }
    });

    for (const expBtn of el.querySelectorAll("[data-expand]")) {
      expBtn.addEventListener("click", async () => {
        const direction = expBtn.dataset.expand;
        const scene = canvas?.scene;
        if (!scene?.getFlag(MODULE_ID, "isOverworld")) return;

        expBtn.disabled = true;
        try {
          const oldState = {
            world: scene.getFlag(MODULE_ID, "world"),
            cells: scene.getFlag(MODULE_ID, "cells")
          };
          const { state, shiftDelta, addedCount } = expandWorldData(oldState, direction);
          const dims = computeOverworldDimensions(state.world.cols, state.world.rows, state.world.hexSize);

          await scene.update({
            width: dims.width,
            height: dims.height,
            [`flags.${MODULE_ID}.gridSchemaVersion`]: 2,
            [`flags.${MODULE_ID}.bakeSchemaVersion`]: 5,
            [`flags.${MODULE_ID}.world`]: state.world,
            [`flags.${MODULE_ID}.cells`]: state.cells
          });

          // If expanded North or West, shift tokens (exact float HEXODDR snap), notes, drawings & manual tiles
          if (shiftDelta.dx !== 0 || shiftDelta.dy !== 0) {
            const tokenUpdates = scene.tokens.map((doc) => {
              const raw = { x: (doc.x ?? 0) + shiftDelta.dx, y: (doc.y ?? 0) + shiftDelta.dy };
              const snapped = doc.getSnappedPosition?.(raw) ?? raw;
              return { _id: doc.id, x: snapped.x, y: snapped.y };
            });
            if (tokenUpdates.length) {
              await scene.updateEmbeddedDocuments("Token", tokenUpdates, { wmaSkipReveal: true }).catch(() => {});
            }

            const noteUpdates = [];
            for (const note of scene.notes ?? []) {
              const nFlags = note.flags?.[MODULE_ID];
              if (nFlags?.kind === "poi") continue; // Synced below from cell coordinates
              if (nFlags?.kind === "playerNote" && Number.isFinite(nFlags.wq) && Number.isFinite(nFlags.wr)) {
                const off = worldAxialToOffset(nFlags.wq, nFlags.wr, state.world.hubOffset);
                const center = hexCenterPixel(off.i, off.j, state.world.hexSize);
                noteUpdates.push({
                  _id: note.id,
                  x: Math.round(center.x),
                  y: Math.round(center.y - state.world.hexSize * 0.22)
                });
              } else {
                noteUpdates.push({
                  _id: note.id,
                  x: Math.round((note.x ?? 0) + shiftDelta.dx),
                  y: Math.round((note.y ?? 0) + shiftDelta.dy)
                });
              }
            }
            if (noteUpdates.length) {
              await scene.updateEmbeddedDocuments("Note", noteUpdates).catch(() => {});
            }

            const drawingUpdates = (scene.drawings ?? []).map((doc) => ({
              _id: doc.id,
              x: Math.round((doc.x ?? 0) + shiftDelta.dx),
              y: Math.round((doc.y ?? 0) + shiftDelta.dy)
            }));
            if (drawingUpdates.length) {
              await scene.updateEmbeddedDocuments("Drawing", drawingUpdates).catch(() => {});
            }

            // Only shift manual non-chunk tiles (chunk tiles are positioned/updated incrementally by bakeOverworldBackground)
            const manualTileUpdates = (scene.tiles ?? [])
              .filter((doc) => !doc.getFlag(MODULE_ID, "isChunkTile"))
              .map((doc) => ({
                _id: doc.id,
                x: Math.round((doc.x ?? 0) + shiftDelta.dx),
                y: Math.round((doc.y ?? 0) + shiftDelta.dy)
              }));
            if (manualTileUpdates.length) {
              await scene.updateEmbeddedDocuments("Tile", manualTileUpdates).catch(() => {});
            }
          }

          await syncWorldJournalsAndNotes(scene, state);
          await bakeOverworldBackground(scene, { stateOverride: state, dimsOverride: dims });
          canvas.westMarchesAtlas?.refreshOverlay();
          ui.notifications?.info(`Extension (${direction}) réussie : +${addedCount} nouveaux hexagones générés !`);
          this.render({ force: true });
        } catch (err) {
          console.error("West Marches Atlas | Expansion error:", err);
          ui.notifications?.error(`Erreur d'extension : ${err.message}`);
        } finally {
          expBtn.disabled = false;
        }
      });
    }

    el.querySelector('[data-action="openBastionBoard"]')?.addEventListener("click", () => {
      openBastionBoard({ tab: "rumors" });
    });

    el.querySelector('[data-action="openInspector"]')?.addEventListener("click", () => {
      const existing = foundry.applications.instances.get("west-marches-brush-hud");
      if (existing) {
        existing.mode = "inspect";
        existing.render({ force: true });
        existing.bringToFront?.();
      } else {
        new WestMarchesBrushApp().render({ force: true });
      }
    });

    el.querySelector('[data-action="reorganizeBiomes"]')?.addEventListener("click", async (ev) => {
      const scene = canvas?.scene;
      if (!scene?.getFlag(MODULE_ID, "isOverworld")) return;
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const climateStyle = el.querySelector("#wma-climate")?.value || "classic";
        const oldState = {
          world: scene.getFlag(MODULE_ID, "world"),
          cells: scene.getFlag(MODULE_ID, "cells")
        };
        const { state, updatedCount } = reorganizeWorldBiomes(oldState, climateStyle);
        await scene.update({
          [`flags.${MODULE_ID}.world`]: state.world,
          [`flags.${MODULE_ID}.cells`]: state.cells
        });
        await syncWorldJournalsAndNotes(scene, state);
        await bakeOverworldBackground(scene);
        canvas?.westMarchesAtlas?.refreshOverlay();
        ui.notifications?.info(`Biomes réorganisés en grandes régions cohérentes (${updatedCount} cases lissées, POIs & verrous 🔒 conservés) !`);
      } catch (err) {
        console.error("West Marches Atlas | Biome reorganization error:", err);
        ui.notifications?.error(`Erreur de lissage : ${err.message}`);
      } finally {
        btn.disabled = false;
      }
    });
  }
}
