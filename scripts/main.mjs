/**
 * West Marches: Generative Atlas & Battlemaps — Main Entry Point (Foundry VTT v14.371+)
 */

import { WestMarchesBastionBoardApp, openBastionBoard } from "./apps/bastion-board-app.mjs";
import { WestMarchesBrushApp } from "./apps/brush-hud.mjs";
import { WestMarchesPlayerNoteApp, createSharedPlayerNote } from "./apps/player-note-app.mjs";
import { WestMarchesStudioApp } from "./apps/studio-app.mjs";
import {
  DEFAULT_BOARD_DATA,
  handleBastionSocketAction,
  scheduleRosterSync,
  syncGuildRosterSnapshots
} from "./bastion-board-store.mjs";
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
import {
  detectBorderDirections,
  ensureOrOpenNeighborRegion,
  formatRegionCoord,
  getAtlasMeta,
  listAtlasRegions,
  revealHexAndNotify,
  syncRegionBorderNotes,
  transferPartyToRegion
} from "./generator/region-manager.mjs";
import { expandWorldData, generateWorldData, sanitizeCellNetworks } from "./generator/world-gen.mjs";

const _borderPromptCooldown = new Map();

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

  game.settings.register(MODULE_ID, "bastionBoardData", {
    name: "Bastion Board Data",
    scope: "world",
    config: false,
    type: Object,
    default: DEFAULT_BOARD_DATA,
    onChange: () => {
      foundry.applications.instances.get("west-marches-bastion-board")?.render({ force: true });
      foundry.applications.instances.get("west-marches-brush-hud")?.render({ force: true });
    }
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

  const borders = detectBorderDirections(world, off);
  if (borders.length) {
    const meta = getAtlasMeta(scene);
    const regions = meta ? listAtlasRegions(meta.atlasId) : new Map();
    const now = Date.now();
    const dueBorders = borders.filter((b) => {
      const ck = `${scene.id}:${b.key}`;
      const last = _borderPromptCooldown.get(ck) ?? 0;
      if (now - last < 12000) return false;
      _borderPromptCooldown.set(ck, now);
      return true;
    });

    if (dueBorders.length && meta) {
      const buttonsHtml = dueBorders
        .map((b) => {
          const tx = meta.regionX + b.drx;
          const ty = meta.regionY + b.dry;
          const existing = regions.get(`${tx},${ty}`);
          const label = existing
            ? `${b.arrow} Traverser vers ${foundry.utils.escapeHTML(existing.scene.name)}`
            : `${b.arrow} Générer &amp; Traverser : ${b.label} ${formatRegionCoord(tx, ty)}`;
          return `<button type="button" class="wma-btn wma-chat-region-travel" data-source-scene-id="${foundry.utils.escapeHTML(scene.id)}" data-token-id="${foundry.utils.escapeHTML(tokenDoc.id)}" data-drx="${b.drx}" data-dry="${b.dry}">${label}</button>`;
        })
        .join("");

      const gmIds = ChatMessage.getWhisperRecipients?.("GM")?.map((u) => u.id) ?? [];
      await ChatMessage.create({
        speaker: { alias: "Atlas West Marches" },
        whisper: gmIds,
        content: `
          <div class="wma-chat-card">
            <div class="wma-chat-header">
              <span class="wma-chat-title"><i class="fa-solid fa-route"></i> Frontière de Région Atteinte</span>
              <span class="wma-pill is-gold">${foundry.utils.escapeHTML(formatRegionCoord(meta.regionX, meta.regionY))}</span>
            </div>
            <p>Le pion <strong>${foundry.utils.escapeHTML(tokenDoc.name)}</strong> atteint la bordure de cette région. Souhaitez-vous poursuivre vers la région voisine sur la même Seed ?</p>
            <div class="wma-chat-actions" style="flex-direction:column;">
              ${buttonsHtml}
            </div>
          </div>
        `
      });
    }
  }
}

Hooks.once("ready", async () => {
  console.log("West Marches Atlas | Ready!");

  game.socket?.on(SOCKET_NAME, async (msg) => {
    if (msg?.action === "createPlayerNote" && isResponsibleGM()) {
      await createSharedPlayerNote(msg.payload);
    } else if (msg?.action === "bastionBoardAction" && isResponsibleGM()) {
      await handleBastionSocketAction(msg);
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
      ensureOrOpenNeighborRegion,
      transferPartyToRegion,
      listAtlasRegions,
      syncRegionBorderNotes,
      openBastionBoard,
      openStudio: () => toggleApp(WestMarchesStudioApp, "west-marches-studio"),
      openBrushHud: () => toggleApp(WestMarchesBrushApp, "west-marches-brush-hud")
    };
  }

  await migrateExistingOverworldScenes().catch((err) => {
    console.error("West Marches Atlas | Migration error:", err);
  });
  await syncGuildRosterSnapshots().catch(() => {});
});

// Wire Alt + Left-Click quick-inspect shortcut on Overworld scenes & refresh open Studio HUD
Hooks.on("canvasReady", () => {
  foundry.applications.instances.get("west-marches-studio")?.render({ force: true });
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

  tokenTools.westMarchesBastionBoard = {
    name: "westMarchesBastionBoard",
    title: "WMA.Controls.BastionBoard",
    icon: "fa-solid fa-beer-mug-empty",
    order: Object.keys(tokenTools).length,
    button: true,
    visible: true,
    onChange: () => toggleApp(WestMarchesBastionBoardApp, "west-marches-bastion-board")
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

// Inject "Tableau du Bastion" header button in ActorDirectory sidebar for all Players & GMs
Hooks.on("renderActorDirectory", (_app, html) => {
  const root = html instanceof HTMLElement ? html : html?.[0];
  const headerActions = root?.querySelector(".header-actions");
  if (!headerActions || headerActions.querySelector(".wma-bastion-dir-btn")) return;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "wma-dir-btn wma-bastion-dir-btn";
  btn.innerHTML = `<i class="fa-solid fa-shield-halved"></i> Tableau du Bastion`;
  btn.addEventListener("click", () => toggleApp(WestMarchesBastionBoardApp, "west-marches-bastion-board"));
  headerActions.appendChild(btn);
});

// Keep Bastion Guild Roster snapshots automatically synced when PCs level up or change items/portraits
Hooks.on("updateActor", (actor) => {
  if (isResponsibleGM() && actor?.type === "character") scheduleRosterSync();
});
Hooks.on("createItem", (item) => {
  if (isResponsibleGM() && item?.parent?.type === "character") scheduleRosterSync();
});
Hooks.on("updateItem", (item) => {
  if (isResponsibleGM() && item?.parent?.type === "character") scheduleRosterSync();
});
Hooks.on("deleteItem", (item) => {
  if (isResponsibleGM() && item?.parent?.type === "character") scheduleRosterSync();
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

// Handle double-click on Multi-Region Border Portal Notes
Hooks.on("activateNote", (note) => {
  const pFlags = note?.document?.flags?.[MODULE_ID];
  if (pFlags?.kind !== "regionPortal") return;
  if (!game.user?.isGM) return true;

  const sourceScene = note.document.parent;
  const targetCoord = formatRegionCoord(pFlags.targetRx ?? 0, pFlags.targetRy ?? 0);
  foundry.applications.api.DialogV2.wait({
    window: { title: "Portail de Région West Marches" },
    content: `<p>Basculer vers la région voisine <strong>${foundry.utils.escapeHTML(note.document.text || targetCoord)}</strong> ?</p>`,
    buttons: [
      {
        action: "transfer",
        label: "Transférer le Groupe & Activer",
        icon: "fa-solid fa-people-group",
        default: true,
        callback: () => transferPartyToRegion(sourceScene, pFlags.drx, pFlags.dry, { activateForPlayers: true })
      },
      {
        action: "view",
        label: "Voir la Région (MJ seul)",
        icon: "fa-solid fa-eye",
        callback: () => ensureOrOpenNeighborRegion(sourceScene, pFlags.drx, pFlags.dry, { viewScene: true })
      }
    ]
  });
  return false;
});

// Bind Discovery Chat Card journal buttons & Frontier region travel buttons (Foundry v14 renderChatMessageHTML)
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
  for (const btn of root.querySelectorAll(".wma-chat-region-travel")) {
    if (btn.dataset.wmaBound) continue;
    btn.dataset.wmaBound = "1";
    btn.addEventListener("click", async () => {
      if (!game.user?.isGM) return;
      const srcScene = game.scenes?.get(btn.dataset.sourceSceneId);
      if (!srcScene) {
        ui.notifications?.warn("Scène source introuvable.");
        return;
      }
      btn.disabled = true;
      try {
        await transferPartyToRegion(srcScene, Number(btn.dataset.drx), Number(btn.dataset.dry), {
          tokenId: btn.dataset.tokenId || null,
          activateForPlayers: true
        });
      } finally {
        btn.disabled = false;
      }
    });
  }
  for (const btn of root.querySelectorAll(".wma-chat-open-bastion")) {
    if (btn.dataset.wmaBound) continue;
    btn.dataset.wmaBound = "1";
    btn.addEventListener("click", () => {
      openBastionBoard({ tab: btn.dataset.tab || "rumors" });
    });
  }
});
