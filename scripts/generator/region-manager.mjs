/**
 * West Marches Atlas — Multi-Region Connected Atlas Manager, Border Portals & Party Transfer
 */

import {
  BIOMES,
  DEFAULT_HEX_SIZE,
  HEX_DIRS,
  MODULE_ID,
  POIS,
  TWO_OVER_SQRT3,
  cellKey,
  computeOverworldDimensions,
  hexCenterPixel,
  hexDistance,
  offsetToWorldAxial,
  worldAxialToOffset
} from "../constants.mjs";
import { autoVerifyRumorsForCells } from "../bastion-board-store.mjs";
import { cyrb128 } from "./noise.mjs";
import { bakeOverworldBackground } from "./overworld-baker.mjs";
import { syncWorldJournalsAndNotes } from "./poi-gen.mjs";
import { generateWorldData } from "./world-gen.mjs";

export const REGION_DIRS = [
  { key: "nw", drx: -1, dry: -1, label: "Nord-Ouest", short: "NO", arrow: "↖" },
  { key: "north", drx: 0, dry: -1, label: "Nord", short: "Nord", arrow: "↑" },
  { key: "ne", drx: 1, dry: -1, label: "Nord-Est", short: "NE", arrow: "↗" },
  { key: "west", drx: -1, dry: 0, label: "Ouest", short: "Ouest", arrow: "←" },
  null,
  { key: "east", drx: 1, dry: 0, label: "Est", short: "Est", arrow: "→" },
  { key: "sw", drx: -1, dry: 1, label: "Sud-Ouest", short: "SO", arrow: "↙" },
  { key: "south", drx: 0, dry: 1, label: "Sud", short: "Sud", arrow: "↓" },
  { key: "se", drx: 1, dry: 1, label: "Sud-Est", short: "SE", arrow: "↘" }
];

export const CARDINAL_REGION_DIRS = {
  north: { key: "north", drx: 0, dry: -1, label: "Nord", arrow: "↑" },
  south: { key: "south", drx: 0, dry: 1, label: "Sud", arrow: "↓" },
  west: { key: "west", drx: -1, dry: 0, label: "Ouest", arrow: "←" },
  east: { key: "east", drx: 1, dry: 0, label: "Est", arrow: "→" }
};

export function formatRegionCoord(rx, ry) {
  const sx = rx > 0 ? `+${rx}` : `${rx}`;
  const sy = ry > 0 ? `+${ry}` : `${ry}`;
  return rx === 0 && ry === 0 ? "[0, 0]" : `[${sx}, ${sy}]`;
}

export function buildRegionSceneName(atlasName, rx, ry) {
  const base = String(atlasName || "Les Marches Sauvages").trim() || "Les Marches Sauvages";
  if (rx === 0 && ry === 0) return `${base} [0, 0]`;

  const ns = ry < 0 ? "Nord" : (ry > 0 ? "Sud" : "");
  const ew = rx > 0 ? "Est" : (rx < 0 ? "Ouest" : "");
  const dirTag = ns && ew ? `${ns}-${ew}` : (ns || ew);
  const sx = rx > 0 ? `+${rx}` : `${rx}`;
  const sy = ry > 0 ? `+${ry}` : `${ry}`;
  return `${base} [${dirTag} ${sx}, ${sy}]`;
}

export function getAtlasMeta(scene) {
  const world = scene?.getFlag(MODULE_ID, "world");
  if (!world) return null;

  const regionX = Number.isInteger(world.regionX) ? world.regionX : 0;
  const regionY = Number.isInteger(world.regionY) ? world.regionY : 0;
  const sectorCols = world.sectorCols || world.cols;
  const sectorRows = world.sectorRows || world.rows;
  const baseHubOffset = world.baseHubOffset
    ? { i: world.baseHubOffset.i, j: world.baseHubOffset.j }
    : {
        i: (world.hubOffset?.i ?? Math.floor(sectorRows / 2) + 1) + regionY * sectorRows,
        j: (world.hubOffset?.j ?? Math.floor(sectorCols / 2) + 1) + regionX * sectorCols
      };
  const atlasId = world.atlasId || cyrb128(String(world.seed || scene.id)).toString(36);
  const rawName = world.atlasName || String(scene.name || "").replace(/\s*\[[^\]]+\].*$/, "").trim();
  const atlasName = rawName || "Les Marches Sauvages";

  return {
    atlasId,
    atlasName,
    regionX,
    regionY,
    sectorCols,
    sectorRows,
    baseHubOffset
  };
}

export function listAtlasRegions(atlasId) {
  const map = new Map();
  if (!atlasId) return map;

  for (const scene of game.scenes ?? []) {
    if (!scene.getFlag(MODULE_ID, "isOverworld")) continue;
    const meta = getAtlasMeta(scene);
    if (!meta || meta.atlasId !== atlasId) continue;
    map.set(`${meta.regionX},${meta.regionY}`, { scene, meta });
  }
  return map;
}

export function collectNeighborAtlasCells(atlasId, targetRx, targetRy) {
  const neighborCells = {};
  const regions = listAtlasRegions(atlasId);
  for (const { scene, meta } of regions.values()) {
    if (Math.abs(meta.regionX - targetRx) > 1 || Math.abs(meta.regionY - targetRy) > 1) continue;
    if (meta.regionX === targetRx && meta.regionY === targetRy) continue;
    const cells = scene.getFlag(MODULE_ID, "cells");
    if (!cells) continue;
    Object.assign(neighborCells, cells);
  }
  return neighborCells;
}

export function detectBorderDirections(world, off) {
  if (!world || !off) return [];
  const borders = [];
  if (off.i <= 1) borders.push(CARDINAL_REGION_DIRS.north);
  if (off.i >= world.rows) borders.push(CARDINAL_REGION_DIRS.south);
  if (off.j <= 1) borders.push(CARDINAL_REGION_DIRS.west);
  if (off.j >= world.cols) borders.push(CARDINAL_REGION_DIRS.east);
  return borders;
}

export async function revealHexAndNotify(scene, wq, wr, includeNeighbors = false) {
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

  await autoVerifyRumorsForCells(scene, newlyRevealed).catch(() => {});
  return true;
}

async function ensureOverworldSceneFolder(preferredFolderId = null) {
  if (preferredFolderId && game.folders?.get(preferredFolderId)) {
    return game.folders.get(preferredFolderId);
  }
  let folder = game.folders?.find((f) => f.type === "Scene" && f.name === "Atlas West Marches");
  if (!folder && game.user?.isGM) {
    folder = await Folder.create({ name: "Atlas West Marches", type: "Scene", color: "#b45309", sorting: "a" });
  }
  return folder ?? null;
}

async function ensureJournalFolder(name = "Atlas West Marches — Lieux") {
  let folder = game.folders?.find((f) => f.type === "JournalEntry" && f.name === name);
  if (!folder && game.user?.isGM) {
    folder = await Folder.create({ name, type: "JournalEntry", color: "#92400e", sorting: "a" });
  }
  return folder ?? null;
}

export async function ensureAtlasRegistryJournal(atlasId, atlasName, seed) {
  if (!atlasId || !game.user?.isGM) return null;

  const regions = listAtlasRegions(atlasId);
  const sorted = Array.from(regions.values()).sort(
    (a, b) => a.meta.regionY - b.meta.regionY || a.meta.regionX - b.meta.regionX
  );

  const listItems = sorted
    .map(({ scene, meta }) => {
      const coord = formatRegionCoord(meta.regionX, meta.regionY);
      const isOrigin = meta.regionX === 0 && meta.regionY === 0;
      return `<li><strong>${foundry.utils.escapeHTML(coord)}</strong> — ${foundry.utils.escapeHTML(scene.name)}${isOrigin ? " <em>(Bastion d'origine)</em>" : ""}</li>`;
    })
    .join("");

  const html = `
    <p><strong>Atlas :</strong> ${foundry.utils.escapeHTML(atlasName || "Les Marches Sauvages")} &bull; <strong>Seed :</strong> <code>${foundry.utils.escapeHTML(String(seed || ""))}</code></p>
    <p>Ce registre relie toutes les régions cartographiées sur la même grille mondiale sans coupure. Le MJ peut cliquer sur les panneaux directionnels aux frontières pour transférer le groupe vers la région voisine.</p>
    <h3>Régions Connectées (${sorted.length})</h3>
    <ul>${listItems || "<li><em>Région initiale [0, 0]</em></li>"}</ul>
  `;

  let journal = game.journal?.find((j) => j.getFlag(MODULE_ID, "atlasRegistryId") === atlasId) ?? null;
  if (!journal) {
    const folder = await ensureJournalFolder();
    journal = await JournalEntry.create({
      name: `Atlas — ${atlasName || "Les Marches Sauvages"}`,
      folder: folder?.id ?? null,
      ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER },
      pages: [{
        name: "Régions Connectées",
        type: "text",
        title: { show: true, level: 1 },
        text: { format: 1, content: html },
        ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER }
      }],
      flags: {
        [MODULE_ID]: {
          atlasRegistryId: atlasId
        }
      }
    });
  } else {
    const page = journal.pages.contents[0];
    if (page) {
      await journal.updateEmbeddedDocuments("JournalEntryPage", [{
        _id: page.id,
        "text.content": html
      }]).catch(() => {});
    }
  }

  return journal;
}

export async function syncRegionBorderNotes(scene) {
  if (!scene || !game.user?.isGM || !scene.getFlag(MODULE_ID, "isOverworld")) return;
  const meta = getAtlasMeta(scene);
  const world = scene.getFlag(MODULE_ID, "world");
  if (!meta || !world) return;

  const regions = listAtlasRegions(meta.atlasId);
  const registryJournal = await ensureAtlasRegistryJournal(meta.atlasId, meta.atlasName, world.seed);
  if (!registryJournal) return;

  const hexSize = world.hexSize || DEFAULT_HEX_SIZE;
  const margin = Math.round(hexSize * 0.72);
  const sceneW = scene.width || 4000;
  const sceneH = scene.height || 4000;

  const borderCoords = {
    north: { x: Math.round(sceneW * 0.5), y: Math.min(sceneH - 1, margin) },
    south: { x: Math.round(sceneW * 0.5), y: Math.max(0, sceneH - margin) },
    west: { x: Math.min(sceneW - 1, margin), y: Math.round(sceneH * 0.5) },
    east: { x: Math.max(0, sceneW - margin), y: Math.round(sceneH * 0.5) }
  };

  const existingByDir = new Map();
  const noteDeletes = [];
  for (const n of scene.notes ?? []) {
    const nf = n.flags?.[MODULE_ID];
    if (nf?.kind !== "regionPortal") continue;
    if (nf.dir && borderCoords[nf.dir] && !existingByDir.has(nf.dir)) {
      existingByDir.set(nf.dir, n);
    } else {
      noteDeletes.push(n.id);
    }
  }

  const noteCreates = [];
  const noteUpdates = [];
  const iconSrc = "icons/svg/direction.svg";

  for (const [dirKey, dirDef] of Object.entries(CARDINAL_REGION_DIRS)) {
    const targetRx = meta.regionX + dirDef.drx;
    const targetRy = meta.regionY + dirDef.dry;
    const neighbor = regions.get(`${targetRx},${targetRy}`);
    const existing = existingByDir.get(dirKey);

    if (!neighbor) {
      if (existing) noteDeletes.push(existing.id);
      continue;
    }

    const pos = borderCoords[dirKey];
    const label = `${dirDef.arrow} ${neighbor.scene.name}`;
    if (!existing) {
      noteCreates.push({
        entryId: registryJournal.id,
        pageId: registryJournal.pages.contents[0]?.id ?? null,
        x: pos.x,
        y: pos.y,
        iconSize: 40,
        global: true,
        text: label,
        texture: {
          src: iconSrc,
          tint: "#fbbf24",
          anchorX: 0.5,
          anchorY: 0.5,
          fit: "contain"
        },
        fontSize: 20,
        textColor: "#fde047",
        textAnchor: CONST.TEXT_ANCHOR_POINTS.BOTTOM,
        flags: {
          [MODULE_ID]: {
            kind: "regionPortal",
            dir: dirKey,
            drx: dirDef.drx,
            dry: dirDef.dry,
            targetRx,
            targetRy,
            targetSceneId: neighbor.scene.id
          }
        }
      });
    } else {
      const oldFlags = existing.flags?.[MODULE_ID] || {};
      if (
        existing.x !== pos.x ||
        existing.y !== pos.y ||
        existing.text !== label ||
        existing.entryId !== registryJournal.id ||
        oldFlags.targetSceneId !== neighbor.scene.id
      ) {
        noteUpdates.push({
          _id: existing.id,
          entryId: registryJournal.id,
          x: pos.x,
          y: pos.y,
          text: label,
          [`flags.${MODULE_ID}.targetRx`]: targetRx,
          [`flags.${MODULE_ID}.targetRy`]: targetRy,
          [`flags.${MODULE_ID}.targetSceneId`]: neighbor.scene.id
        });
      }
    }
  }

  if (noteDeletes.length) {
    await scene.deleteEmbeddedDocuments("Note", noteDeletes).catch(() => {});
  }
  if (noteUpdates.length) {
    await scene.updateEmbeddedDocuments("Note", noteUpdates).catch(() => {});
  }
  if (noteCreates.length) {
    await scene.createEmbeddedDocuments("Note", noteCreates).catch((err) => {
      console.warn("West Marches Atlas | Could not create region border notes:", err);
    });
  }
}

export async function ensureOrOpenNeighborRegion(sourceScene, drx, dry, { customName = null, viewScene = true } = {}) {
  if (!sourceScene || !game.user?.isGM) return null;
  const meta = getAtlasMeta(sourceScene);
  const world = sourceScene.getFlag(MODULE_ID, "world");
  if (!meta || !world) return null;

  // Normalize missing Atlas metadata onto older single-scene Overworld worlds
  if (!world.atlasId || !world.baseHubOffset || world.regionX === undefined || world.regionY === undefined) {
    await sourceScene.update({
      [`flags.${MODULE_ID}.world.atlasId`]: meta.atlasId,
      [`flags.${MODULE_ID}.world.atlasName`]: meta.atlasName,
      [`flags.${MODULE_ID}.world.regionX`]: meta.regionX,
      [`flags.${MODULE_ID}.world.regionY`]: meta.regionY,
      [`flags.${MODULE_ID}.world.sectorCols`]: meta.sectorCols,
      [`flags.${MODULE_ID}.world.sectorRows`]: meta.sectorRows,
      [`flags.${MODULE_ID}.world.baseHubOffset`]: meta.baseHubOffset
    });
  }

  const targetRx = meta.regionX + drx;
  const targetRy = meta.regionY + dry;
  const existingRegions = listAtlasRegions(meta.atlasId);
  const existing = existingRegions.get(`${targetRx},${targetRy}`);

  if (existing) {
    await syncRegionBorderNotes(sourceScene);
    await syncRegionBorderNotes(existing.scene);
    if (viewScene) await existing.scene.view();
    return { scene: existing.scene, created: false };
  }

  const sceneName = customName?.trim() || buildRegionSceneName(meta.atlasName, targetRx, targetRy);
  ui.notifications?.info(`Génération de la région ${sceneName} depuis la Seed "${world.seed}"...`);

  const neighborCells = collectNeighborAtlasCells(meta.atlasId, targetRx, targetRy);
  const state = generateWorldData({
    seed: world.seed,
    cols: meta.sectorCols,
    rows: meta.sectorRows,
    preset: world.preset || "frontier",
    climateStyle: world.climateStyle || "classic",
    poiDensity: world.poiDensity ?? 1.0,
    hubName: world.hubName || "Bastion d'Avant-Garde",
    hexSize: world.hexSize || DEFAULT_HEX_SIZE,
    atlasId: meta.atlasId,
    atlasName: meta.atlasName,
    regionX: targetRx,
    regionY: targetRy,
    sectorCols: meta.sectorCols,
    sectorRows: meta.sectorRows,
    baseHubOffset: meta.baseHubOffset,
    neighborCells
  });

  const dims = computeOverworldDimensions(state.world.cols, state.world.rows, state.world.hexSize);
  const folder = await ensureOverworldSceneFolder(sourceScene.folder?.id ?? null);
  const defaultLevelId = Scene.metadata?.defaultLevelId ?? "defaultLevel0000";

  const newScene = await Scene.create({
    name: sceneName,
    folder: folder?.id ?? null,
    navigation: true,
    width: dims.width,
    height: dims.height,
    padding: 0,
    grid: {
      type: CONST.GRID_TYPES.HEXODDR,
      size: state.world.hexSize,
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

  await syncWorldJournalsAndNotes(newScene, state);
  await bakeOverworldBackground(newScene, { stateOverride: state });

  // Update Atlas Registry & mutual border portal notes on the new scene and all cardinal neighbors
  await ensureAtlasRegistryJournal(meta.atlasId, meta.atlasName, world.seed);
  await syncRegionBorderNotes(newScene);
  const updatedRegions = listAtlasRegions(meta.atlasId);
  for (const dirDef of Object.values(CARDINAL_REGION_DIRS)) {
    const adj = updatedRegions.get(`${targetRx + dirDef.drx},${targetRy + dirDef.dry}`);
    if (adj?.scene) {
      await syncRegionBorderNotes(adj.scene);
    }
  }

  if (viewScene) await newScene.view();
  ui.notifications?.info(`Région "${newScene.name}" prête et reliée à l'Atlas !`);
  return { scene: newScene, created: true };
}

function findExpeditionTokens(sourceScene, preferredTokenId = null) {
  const allTokens = Array.from(sourceScene.tokens ?? []);
  if (!allTokens.length) return [];

  if (preferredTokenId) {
    const exact = sourceScene.tokens.get(preferredTokenId);
    if (exact) return [exact];
  }

  if (canvas?.ready && canvas.scene?.id === sourceScene.id && canvas.tokens?.controlled?.length) {
    const controlledDocs = canvas.tokens.controlled
      .map((t) => t.document)
      .filter((d) => d && (
        d.actor?.hasPlayerOwner ||
        d.actor?.type === "group" ||
        d.actor?.type === "party" ||
        d.disposition === CONST.TOKEN_DISPOSITIONS.FRIENDLY ||
        d.getFlag(MODULE_ID, "isPartyToken")
      ));
    if (controlledDocs.length) return controlledDocs;
  }

  const groupTokens = allTokens.filter(
    (d) => d.actor?.type === "group" || d.actor?.type === "party" || d.getFlag(MODULE_ID, "isPartyToken")
  );
  if (groupTokens.length) return [groupTokens[0]];

  const playerTokens = allTokens.filter((d) => d.actor?.hasPlayerOwner);
  if (playerTokens.length) return playerTokens;

  return [];
}

export async function transferPartyToRegion(sourceScene, drx, dry, { tokenId = null, activateForPlayers = true } = {}) {
  if (!sourceScene || !game.user?.isGM) return null;
  const sourceWorld = sourceScene.getFlag(MODULE_ID, "world");
  if (!sourceWorld) return null;

  const partyTokens = findExpeditionTokens(sourceScene, tokenId);
  const result = await ensureOrOpenNeighborRegion(sourceScene, drx, dry, { viewScene: false });
  if (!result?.scene) return null;

  const targetScene = result.scene;
  const targetWorld = targetScene.getFlag(MODULE_ID, "world");
  const targetCells = targetScene.getFlag(MODULE_ID, "cells");
  let entryCenter = null;

  if (partyTokens.length && targetWorld && targetCells) {
    const leadDoc = partyTokens[0];
    const srcSizeX = sourceScene.grid?.sizeX ?? sourceWorld.hexSize;
    const srcSizeY = sourceScene.grid?.sizeY ?? (sourceWorld.hexSize * TWO_OVER_SQRT3);
    const srcCenter = leadDoc.getCenterPoint?.({ x: leadDoc.x, y: leadDoc.y }) ?? {
      x: (leadDoc.x ?? 0) + (leadDoc.width ?? 1) * srcSizeX * 0.5,
      y: (leadDoc.y ?? 0) + (leadDoc.height ?? 1) * srcSizeY * 0.5
    };
    const srcOff = sourceScene.grid?.getOffset?.(srcCenter) ?? {
      i: Math.max(1, Math.min(sourceWorld.rows, Math.round(sourceWorld.rows / 2))),
      j: Math.max(1, Math.min(sourceWorld.cols, Math.round(sourceWorld.cols / 2)))
    };
    const { wq: srcWq, wr: srcWr } = offsetToWorldAxial(srcOff.i, srcOff.j, sourceWorld.hubOffset);

    // Pick closest border entry hex on targetScene (preferring passable terrain at equal distance)
    let entryCell = null;
    let bestScore = Infinity;
    for (const c of Object.values(targetCells)) {
      const dist = hexDistance(c.wq, c.wr, srcWq, srcWr);
      const isPassable = Number.isFinite(BIOMES[c.biome]?.moveCost);
      const score = dist * 10 + (isPassable ? 0 : 3);
      if (score < bestScore) {
        bestScore = score;
        entryCell = c;
      }
    }

    if (entryCell) {
      const entryOff = worldAxialToOffset(entryCell.wq, entryCell.wr, targetWorld.hubOffset);
      entryCenter = hexCenterPixel(entryOff.i, entryOff.j, targetWorld.hexSize);
      const tgtSizeX = targetScene.grid?.sizeX ?? targetWorld.hexSize;
      const tgtSizeY = targetScene.grid?.sizeY ?? (targetWorld.hexSize * TWO_OVER_SQRT3);

      const updates = [];
      const creates = [];
      for (const doc of partyTokens) {
        const rawPos = {
          x: entryCenter.x - (doc.width ?? 1) * tgtSizeX * 0.5,
          y: entryCenter.y - (doc.height ?? 1) * tgtSizeY * 0.5
        };
        const existingOnTarget = doc.actorId
          ? targetScene.tokens?.find((t) => t.actorId === doc.actorId)
          : null;
        if (existingOnTarget) {
          const snapped = existingOnTarget.getSnappedPosition?.(rawPos) ?? rawPos;
          updates.push({ _id: existingOnTarget.id, x: snapped.x, y: snapped.y });
        } else {
          const obj = doc.toObject();
          delete obj._id;
          obj.x = Math.round(rawPos.x);
          obj.y = Math.round(rawPos.y);
          creates.push(obj);
        }
      }

      if (updates.length) {
        await targetScene.updateEmbeddedDocuments("Token", updates, { wmaSkipReveal: true }).catch(() => {});
      }
      if (creates.length) {
        const createdDocs = await targetScene.createEmbeddedDocuments("Token", creates, { wmaSkipReveal: true }).catch(() => []);
        const snapCorrections = [];
        for (const cd of createdDocs) {
          const snapped = cd.getSnappedPosition?.({ x: cd.x, y: cd.y });
          if (snapped && Math.hypot(snapped.x - cd.x, snapped.y - cd.y) > 0.5) {
            snapCorrections.push({ _id: cd.id, x: snapped.x, y: snapped.y });
          }
        }
        if (snapCorrections.length) {
          await targetScene.updateEmbeddedDocuments("Token", snapCorrections, { wmaSkipReveal: true }).catch(() => {});
        }
      }

      // Remove transferred tokens from sourceScene so party exists in one active region
      await sourceScene.deleteEmbeddedDocuments("Token", partyTokens.map((d) => d.id)).catch(() => {});

      const includeNeighbors = Boolean(game.settings.get(MODULE_ID, "revealNeighbors"));
      await revealHexAndNotify(targetScene, entryCell.wq, entryCell.wr, includeNeighbors);
    }
  }

  if (activateForPlayers) await targetScene.activate();
  else await targetScene.view();

  if (entryCenter && canvas?.scene?.id === targetScene.id) {
    canvas.animatePan?.({ x: entryCenter.x, y: entryCenter.y, duration: 350 });
  }

  return result;
}
