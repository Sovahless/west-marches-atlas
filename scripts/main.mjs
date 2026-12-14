/**
 * West Marches: Generative Atlas & Battlemaps — Main Entry Point (Foundry VTT v14.371+)
 */

import { WestMarchesBrushApp } from "./apps/brush-hud.mjs";
import { WestMarchesPlayerNoteApp, createSharedPlayerNote } from "./apps/player-note-app.mjs";
import { WestMarchesStudioApp } from "./apps/studio-app.mjs";
import { WestMarchesOverlayLayer } from "./canvas/overlay-layer.mjs";
import {
  BIOMES,
  HEX_DIRS,
  MODULE_ID,
  POIS,
  SOCKET_NAME,
  cellKey,
  hexCenterPixel,
  offsetToWorldAxial,
  pixelToOffsetOddR,
  worldAxialToOffset
} from "./constants.mjs";
import { generateHexBattlemap } from "./generator/battlemap-gen.mjs";
import { bakeOverworldBackground } from "./generator/overworld-baker.mjs";
import { syncWorldJournalsAndNotes } from "./generator/poi-gen.mjs";
import { expandWorldData, generateWorldData, sanitizeCellNetworks } from "./generator/world-gen.mjs";

function isResponsibleGM() {
  if (!game?.user?.isGM) return false;
  const activeGM = game.users?.activeGM;
  return activeGM ? activeGM.id === game.user.id : true;
}

function toggleApp(AppClass, appId) {
  const existing = foundry.applications.instances.get(appId);
  if (existing) existing.close();
  else new AppClass().render({ force: true });
}

async function revealHexAndNotify(scene, wq, wr, includeNeighbors = false) {
  const world = scene.getFlag(MODULE_ID, "world");
  const cells = foundry.utils.deepClone(scene.getFlag(MODULE_ID, "cells"));
  if (!world || !cells) return false;

  const toReveal = [cellKey(wq, wr)];
  if (includeNeighbors) {
    for (const d of HEX_DIRS) toReveal.push(cellKey(wq + d.dq, wr + d.dr));
  }

  const newlyRevealed = [];
  for (const key of toReveal) {
    const c = cells[key];
    if (c && !c.explored) {
      c.explored = true;
      newlyRevealed.push(c);
    }
  }
  if (!newlyRevealed.length) return false;

  await bakeOverworldBackground(scene, { stateOverride: { world, cells } });
  const savedBySync = await syncWorldJournalsAndNotes(scene, { world, cells });
  if (!savedBySync) {
    await scene.setFlag(MODULE_ID, "cells", cells);
  }
  canvas?.westMarchesAtlas?.refreshOverlay();

  for (const c of newlyRevealed) {
    const bDef = BIOMES[c.biome] || BIOMES.plains;
    const pDef = c.poi ? (POIS[c.poi.type] || POIS.ruins) : null;
    await ChatMessage.create({
      speaker: { alias: "Atlas West Marches" },
      content: `
        <div class="wma-chat-card">
          <div class="wma-chat-header">
            <span class="wma-chat-title"><i class="fa-solid fa-compass"></i> Territoire Découvert</span>
            <span class="wma-pill is-gold">(${c.wq}, ${c.wr})</span>
          </div>
          <p>L'expédition pénètre dans un nouveau secteur : <strong>${foundry.utils.escapeHTML(bDef.label)}</strong>.</p>
          ${c.poi ? `<p><strong>Lieu découvert :</strong> ${foundry.utils.escapeHTML(c.poi.name)} <em>(${foundry.utils.escapeHTML(pDef?.label || "")})</em></p>` : ""}
          ${c.poi?.journalId ? `
            <div class="wma-chat-actions">
              <button type="button" class="wma-btn wma-chat-open-journal" data-journal-id="${foundry.utils.escapeHTML(c.poi.journalId)}">
                <i class="fa-solid fa-book-open"></i> Ouvrir le Journal
              </button>
            </div>
          ` : ""}
        </div>
      `
    });
  }

  return true;
}

Hooks.once("init", () => {
  console.log("West Marches Atlas | Initializing module for Foundry VTT v14...");

  // Register custom v14 CanvasLayer in interface group
  CONFIG.Canvas.layers.westMarchesAtlas = {
    layerClass: WestMarchesOverlayLayer,
    group: "interface"
  };

  game.settings.register(MODULE_ID, "autoRevealOnMove", {
    name: "WMA.Settings.AutoRevealName",
    hint: "WMA.Settings.AutoRevealHint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, "revealNeighbors", {
    name: "WMA.Settings.RevealNeighborsName",
    hint: "WMA.Settings.RevealNeighborsHint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  game.settings.register(MODULE_ID, "showHexCoords", {
    name: "WMA.Settings.ShowCoordsName",
    hint: "WMA.Settings.ShowCoordsHint",
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
    onChange: () => canvas?.westMarchesAtlas?.refreshOverlay()
  });

  game.settings.register(MODULE_ID, "gmXrayFog", {
    name: "WMA.Settings.GmXrayName",
    hint: "WMA.Settings.GmXrayHint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => canvas?.westMarchesAtlas?.refreshOverlay()
  });
});

async function migrateExistingOverworldScenes() {
  if (!isResponsibleGM()) return;
  let migrated = 0;

  for (const scene of game.scenes ?? []) {
    if (!scene.getFlag(MODULE_ID, "isOverworld")) continue;
    const rawWorld = scene.getFlag(MODULE_ID, "world");
    const rawCells = scene.getFlag(MODULE_ID, "cells");
    if (!rawWorld || !rawCells) continue;

    const flagGridVer = scene.getFlag(MODULE_ID, "gridSchemaVersion");
    const flagBakeVer = scene.getFlag(MODULE_ID, "bakeSchemaVersion");
    if (flagGridVer === 2 && rawWorld.gridSchemaVersion === 2 && flagBakeVer === 5) continue;

    // Remove legacy module-created arrow tokens so GMs cleanly use their own Party/Group Actor token
    const arrowIds = (scene.tokens?.contents ?? [])
      .filter((t) => !t.actorId && t.getFlag(MODULE_ID, "isPartyToken") === true)
      .map((t) => t.id);
    if (arrowIds.length) {
      await scene.deleteEmbeddedDocuments("Token", arrowIds).catch(() => {});
    }

    const world = foundry.utils.deepClone(rawWorld);
    const cells = foundry.utils.deepClone(rawCells);
    world.gridSchemaVersion = 2;
    sanitizeCellNetworks(cells);

    await scene.update({
      [`flags.${MODULE_ID}.gridSchemaVersion`]: 2,
      [`flags.${MODULE_ID}.bakeSchemaVersion`]: 5,
      [`flags.${MODULE_ID}.world`]: world,
      [`flags.${MODULE_ID}.cells`]: cells
    });

    await syncWorldJournalsAndNotes(scene, { world, cells });

    // Re-align shared player expedition notes to true HEXODDR coordinates
    const noteUpdates = [];
    for (const note of scene.notes ?? []) {
      const nFlags = note.flags?.[MODULE_ID];
      if (nFlags?.kind === "playerNote" && Number.isFinite(nFlags.wq) && Number.isFinite(nFlags.wr)) {
        const off = worldAxialToOffset(nFlags.wq, nFlags.wr, world.hubOffset);
        const center = hexCenterPixel(off.i, off.j, world.hexSize);
        noteUpdates.push({
          _id: note.id,
          x: Math.round(center.x),
          y: Math.round(center.y - world.hexSize * 0.22)
        });
      }
    }
    if (noteUpdates.length) {
      await scene.updateEmbeddedDocuments("Note", noteUpdates).catch(() => {});
    }

    // Snap any remaining tokens cleanly onto exact float HEXODDR centers
    const tokenUpdates = [];
    for (const tokenDoc of scene.tokens ?? []) {
      const snapped = tokenDoc.getSnappedPosition?.({ x: tokenDoc.x, y: tokenDoc.y });
      if (snapped && Math.hypot(snapped.x - tokenDoc.x, snapped.y - tokenDoc.y) > 0.5) {
        tokenUpdates.push({ _id: tokenDoc.id, x: snapped.x, y: snapped.y });
      }
    }
    if (tokenUpdates.length) {
      await scene.updateEmbeddedDocuments("Token", tokenUpdates, { wmaSkipReveal: true }).catch(() => {});
    }

    await bakeOverworldBackground(scene);
    if (canvas?.scene?.id === scene.id) {
      canvas?.westMarchesAtlas?.refreshOverlay();
    }
    migrated++;
  }

  if (migrated > 0) {
    ui.notifications?.info(`West Marches Atlas v1.1.1 : ${migrated} carte(s) réalignée(s) sur les chunks 12×12 !`);
  }
}

async function handlePartyTokenReveal(tokenDoc, changes = {}, options = {}) {
  if (!isResponsibleGM() || options?.wmaSkipReveal) return;
  const scene = tokenDoc?.parent;
  if (!scene?.getFlag(MODULE_ID, "isOverworld")) return;
  if (!game.settings.get(MODULE_ID, "autoRevealOnMove")) return;

  const actor = tokenDoc.actor;
  const isPartyToken = Boolean(
    actor?.hasPlayerOwner ||
    actor?.type === "group" ||
    actor?.type === "party" ||
    actor?.type === "character" ||
    tokenDoc.disposition === CONST.TOKEN_DISPOSITIONS.FRIENDLY ||
    tokenDoc.getFlag(MODULE_ID, "isPartyToken")
  );
  if (!isPartyToken) return;

  const world = scene.getFlag(MODULE_ID, "world");
  if (!world) return;

  const tx = changes.x ?? tokenDoc.x;
  const ty = changes.y ?? tokenDoc.y;
  const center = tokenDoc.getCenterPoint?.({ x: tx, y: ty }) ?? {
    x: tx + (tokenDoc.width ?? 1) * (scene.grid?.sizeX ?? world.hexSize) * 0.5,
    y: ty + (tokenDoc.height ?? 1) * (scene.grid?.sizeY ?? world.hexSize) * 0.5
  };
  const off = scene.grid?.getOffset?.(center) ?? pixelToOffsetOddR(center.x, center.y, world.hexSize);
  if (!off || off.i < 1 || off.i > world.rows || off.j < 1 || off.j > world.cols) return;

  const { wq, wr } = offsetToWorldAxial(off.i, off.j, world.hubOffset);
  const includeNeighbors = Boolean(game.settings.get(MODULE_ID, "revealNeighbors"));
  await revealHexAndNotify(scene, wq, wr, includeNeighbors);
}

Hooks.once("ready", async () => {
  console.log("West Marches Atlas | Ready!");

  game.socket?.on(SOCKET_NAME, async (msg) => {
    if (msg?.action === "createPlayerNote" && isResponsibleGM()) {
      await createSharedPlayerNote(msg.payload);
    }
  });

  const mod = game.modules.get(MODULE_ID);
  if (mod) {
    mod.api = {
      generateWorldData,
      expandWorldData,
      bakeOverworldBackground,
      generateHexBattlemap,
      syncWorldJournalsAndNotes,
      openStudio: () => toggleApp(WestMarchesStudioApp, "west-marches-studio"),
      openBrushHud: () => toggleApp(WestMarchesBrushApp, "west-marches-brush-hud")
    };
  }

  await migrateExistingOverworldScenes().catch((err) => {
    console.error("West Marches Atlas | Migration error:", err);
  });
});

// Wire Alt + Left-Click quick-inspect shortcut on Overworld scenes
Hooks.on("canvasReady", () => {
  canvas?.westMarchesAtlas?.setQuickInspectHandler((info) => {
    if (!info || !game.user?.isGM) return;
    let app = foundry.applications.instances.get("west-marches-brush-hud");
    if (!app) {
      app = new WestMarchesBrushApp({ selectedKey: info.key });
      app.render({ force: true });
    } else {
      app.inspectHexKey(info.key);
      app.bringToFront?.();
    }
  });
});

// Add Scene Controls tools (Foundry v14 Record<string, SceneControl> shape)
Hooks.on("getSceneControlButtons", (controls) => {
  const tokenTools = controls?.tokens?.tools;
  if (!tokenTools) return;

  const scene = canvas?.scene;
  const isOverworld = Boolean(scene?.getFlag(MODULE_ID, "isOverworld"));
  const isBattlemap = Boolean(scene?.getFlag(MODULE_ID, "isBattlemap"));

  tokenTools.westMarchesStudio = {
    name: "westMarchesStudio",
    title: "WMA.Controls.Studio",
    icon: "fa-solid fa-compass",
    order: Object.keys(tokenTools).length,
    button: true,
    visible: Boolean(game.user?.isGM),
    onChange: () => toggleApp(WestMarchesStudioApp, "west-marches-studio")
  };

  if (isOverworld) {
    tokenTools.westMarchesBrush = {
      name: "westMarchesBrush",
      title: "WMA.Controls.BrushHud",
      icon: "fa-solid fa-paintbrush",
      order: Object.keys(tokenTools).length,
      button: true,
      visible: Boolean(game.user?.isGM),
      onChange: () => toggleApp(WestMarchesBrushApp, "west-marches-brush-hud")
    };

    tokenTools.westMarchesPlayerNote = {
      name: "westMarchesPlayerNote",
      title: "WMA.Controls.PlayerNote",
      icon: "fa-solid fa-thumbtack",
      order: Object.keys(tokenTools).length,
      button: true,
      visible: true,
      onChange: () => toggleApp(WestMarchesPlayerNoteApp, "west-marches-player-note")
    };
  }

  if (isBattlemap) {
    const overworldId = scene.getFlag(MODULE_ID, "overworldSceneId");
    tokenTools.westMarchesReturn = {
      name: "westMarchesReturn",
      title: "WMA.Controls.ReturnOverworld",
      icon: "fa-solid fa-map",
      order: Object.keys(tokenTools).length,
      button: true,
      visible: Boolean(overworldId && game.scenes?.get(overworldId)),
      onChange: () => game.scenes?.get(overworldId)?.view()
    };
  }
});

// Inject "Atlas West Marches" header button in SceneDirectory sidebar for GMs
Hooks.on("renderSceneDirectory", (_app, html) => {
  if (!game.user?.isGM) return;
  const root = html instanceof HTMLElement ? html : html?.[0];
  const headerActions = root?.querySelector(".header-actions");
  if (!headerActions || headerActions.querySelector(".wma-dir-btn")) return;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "wma-dir-btn";
  btn.innerHTML = `<i class="fa-solid fa-compass"></i> Atlas West Marches`;
  btn.addEventListener("click", () => toggleApp(WestMarchesStudioApp, "west-marches-studio"));
  headerActions.appendChild(btn);
});

// Auto-reveal hex when a player-owned, Party/Group, or Friendly token is placed or moved onto an Overworld hex
Hooks.on("createToken", async (tokenDoc, options) => {
  await handlePartyTokenReveal(tokenDoc, {}, options);
});

Hooks.on("updateToken", async (tokenDoc, changes, options) => {
  if (!("x" in changes) && !("y" in changes)) return;
  await handlePartyTokenReveal(tokenDoc, changes, options);
});

// Refresh overlay when Scene flags update across connected clients
Hooks.on("updateScene", (scene, changes) => {
  if (scene.id === canvas?.scene?.id && changes?.flags?.[MODULE_ID]) {
    canvas?.westMarchesAtlas?.refreshOverlay();
  }
});

// Bind Discovery Chat Card journal buttons (Foundry v14 renderChatMessageHTML)
Hooks.on("renderChatMessageHTML", (_message, html) => {
  const root = html instanceof HTMLElement ? html : html?.[0];
  if (!root) return;
  for (const btn of root.querySelectorAll(".wma-chat-open-journal")) {
    if (btn.dataset.wmaBound) continue;
    btn.dataset.wmaBound = "1";
    btn.addEventListener("click", () => {
      const j = game.journal?.get(btn.dataset.journalId);
      if (j) j.sheet.render({ force: true });
    });
  }
});
