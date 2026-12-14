/**
 * West Marches Atlas — Shared Player Expedition Note / Pin Application (Foundry v14 ApplicationV2)
 */

import { MODULE_ID, SOCKET_NAME, hexCenterPixel, worldAxialToOffset } from "../constants.mjs";

const { ApplicationV2 } = foundry.applications.api;

const NOTE_CATEGORIES = {
  camp: { label: "Camp / Refuge Sûr", icon: "icons/svg/tent.svg" },
  danger: { label: "Danger / Embuscade", icon: "icons/svg/skull.svg" },
  treasure: { label: "Ressource / Piste de Butin", icon: "icons/svg/chest.svg" },
  mystery: { label: "Mystère / Indices", icon: "icons/svg/eye.svg" },
  blocked: { label: "Passage Bloqué / Péril", icon: "icons/svg/hazard.svg" }
};

export async function createSharedPlayerNote({ sceneId, wq, wr, title, category, body, authorName }) {
  const scene = game.scenes?.get(sceneId);
  if (!scene?.getFlag(MODULE_ID, "isOverworld")) return null;
  const world = scene.getFlag(MODULE_ID, "world");
  const cells = scene.getFlag(MODULE_ID, "cells");
  const cell = cells?.[`${wq},${wr}`];
  if (!world || !cell || !cell.explored) return null;

  let folder = game.folders?.find((f) => f.type === "JournalEntry" && f.name === "Atlas West Marches — Lieux");
  if (!folder) {
    folder = await Folder.create({ name: "Atlas West Marches — Lieux", type: "JournalEntry", color: "#92400e", sorting: "a" });
  }

  let logJournal = game.journal?.find((j) => j.getFlag(MODULE_ID, "isPlayerExpeditionLog") && j.getFlag(MODULE_ID, "sceneId") === scene.id);
  if (!logJournal) {
    logJournal = await JournalEntry.create({
      name: `Carnet des Aventuriers — ${scene.name}`,
      folder: folder?.id ?? null,
      ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER },
      pages: [],
      flags: { [MODULE_ID]: { isPlayerExpeditionLog: true, sceneId: scene.id } }
    });
  }

  const catMeta = NOTE_CATEGORIES[category] || NOTE_CATEGORIES.mystery;
  const [page] = await logJournal.createEmbeddedDocuments("JournalEntryPage", [{
    name: `${title} (${wq}, ${wr})`,
    type: "text",
    title: { show: true, level: 1 },
    text: {
      format: 1,
      content: `
        <p><strong>Auteur :</strong> ${foundry.utils.escapeHTML(authorName || "Explorateur")} &bull; <strong>Catégorie :</strong> ${foundry.utils.escapeHTML(catMeta.label)} &bull; <strong>Hex :</strong> <code>(${wq}, ${wr})</code></p>
        <p>${foundry.utils.escapeHTML(body || "")}</p>
      `
    },
    ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER }
  }]);

  const off = worldAxialToOffset(wq, wr, world.hubOffset);
  const center = hexCenterPixel(off.i, off.j, world.hexSize);

  const [note] = await scene.createEmbeddedDocuments("Note", [{
    entryId: logJournal.id,
    pageId: page?.id ?? null,
    x: Math.round(center.x + (Math.random() - 0.5) * 32),
    y: Math.round(center.y - world.hexSize * 0.22),
    iconSize: 36,
    text: title,
    texture: { src: catMeta.icon, anchorX: 0.5, anchorY: 0.5, fit: "contain" },
    fontSize: 18,
    textColor: "#bae6fd",
    textAnchor: CONST.TEXT_ANCHOR_POINTS.TOP,
    flags: { [MODULE_ID]: { kind: "playerNote", wq, wr } }
  }]);

  return { logJournal, page, note };
}

export class WestMarchesPlayerNoteApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "west-marches-player-note",
    classes: ["wma-app", "wma-player-note"],
    tag: "div",
    window: {
      title: "WMA.Controls.PlayerNote",
      icon: "fa-solid fa-thumbtack",
      resizable: false
    },
    position: {
      width: 370,
      height: "auto"
    }
  };

  constructor(options = {}) {
    super(options);
    this.pickedHex = options.pickedHex ?? null;
  }

  _installCanvasTool() {
    canvas?.westMarchesAtlas?.setToolHandler({
      capturePointer: true,
      onHexDown: (info) => {
        if (!info.cell.explored && !game.user?.isGM) {
          ui.notifications?.warn("Vous ne pouvez épingler une note que sur un hexagone déjà exploré.");
          return;
        }
        this.pickedHex = { wq: info.wq, wr: info.wr };
        canvas?.westMarchesAtlas?.setSelectedHex(info.key);
        this.render({ force: true });
      }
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

  async _renderHTML() {
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div class="wma-section">
        <p class="wma-muted">
          ${this.pickedHex
            ? `Hex sélectionné : <strong>(${this.pickedHex.wq}, ${this.pickedHex.wr})</strong> (cliquez un autre hexagone exploré pour changer).`
            : `Cliquez sur un <strong>hexagone exploré</strong> de la carte pour choisir son emplacement.`}
        </p>
        <div class="wma-field">
          <label for="wma-pnote-title">Titre du marqueur</label>
          <input type="text" id="wma-pnote-title" placeholder="Ex: Pont détruit / Nid de griffons">
        </div>
        <div class="wma-field">
          <label for="wma-pnote-cat">Icône de catégorie</label>
          <select id="wma-pnote-cat">
            ${Object.entries(NOTE_CATEGORIES).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join("")}
          </select>
        </div>
        <div class="wma-field">
          <label for="wma-pnote-body">Note partagée avec la table</label>
          <textarea id="wma-pnote-body" rows="3" placeholder="Détails découverts par le groupe..."></textarea>
        </div>
        <button type="button" class="wma-btn wma-btn-primary" data-action="submitPlayerNote">
          <i class="fa-solid fa-thumbtack"></i> Épingler sur l'Atlas
        </button>
      </div>
    `;
    return wrap;
  }

  _replaceHTML(result, content, _options) {
    content.replaceChildren(result);
  }

  _onRender(context, options) {
    super._onRender(context, options);
    this.element.querySelector('[data-action="submitPlayerNote"]')?.addEventListener("click", async () => {
      if (!this.pickedHex) {
        ui.notifications?.warn("Cliquez d'abord un hexagone exploré sur la carte !");
        return;
      }
      const title = this.element.querySelector("#wma-pnote-title")?.value?.trim() || "Note d'Expédition";
      const category = this.element.querySelector("#wma-pnote-cat")?.value || "mystery";
      const body = this.element.querySelector("#wma-pnote-body")?.value?.trim() || "";
      const payload = {
        sceneId: canvas.scene.id,
        wq: this.pickedHex.wq,
        wr: this.pickedHex.wr,
        title,
        category,
        body,
        authorName: game.user?.name || "Aventurier"
      };

      if (game.user?.isGM) {
        await createSharedPlayerNote(payload);
      } else if (game.users?.activeGM) {
        game.socket?.emit(SOCKET_NAME, { action: "createPlayerNote", payload });
      } else {
        ui.notifications?.warn("Un MJ doit être connecté pour enregistrer une note partagée.");
        return;
      }

      ui.notifications?.info(`Marqueur "${title}" épinglé sur (${this.pickedHex.wq}, ${this.pickedHex.wr}) !`);
      this.close();
    });
  }
}
