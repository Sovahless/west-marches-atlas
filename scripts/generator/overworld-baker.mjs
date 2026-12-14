/**
 * West Marches Atlas — Offscreen Canvas Background Baker
 *
 * Security & Anti-Metagame Guarantee:
 * Renders ONLY `explored` hexes (biome art, rivers, roads, POI medallions) into the Scene Level's background `.webp`!
 * Unexplored hexes are baked with `fog_unexplored.webp` so players never download hidden world tiles or inspect hidden POIs.
 * Alternates `_a.webp` / `_b.webp` filenames to defeat Foundry/PIXI v7 texture caching on every re-bake.
 */

import {
  ASSET_ROOT,
  HEX_DIRS,
  MODULE_ID,
  POIS,
  TWO_OVER_SQRT3,
  cellKey,
  hexCenterPixel,
  hexEdgeMidpoint,
  hexJunctionPoint
} from "../constants.mjs";
import { cyrb128 } from "./noise.mjs";
import { iterateWorldGrid } from "./world-gen.mjs";

export const CHUNK_PX = 2160; // 12 * 180px (~12x13 hexes per chunk)

const IMG_CACHE = new Map();

export async function loadImageCached(src) {
  if (IMG_CACHE.has(src)) return IMG_CACHE.get(src);
  const p = new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = (err) => {
      IMG_CACHE.delete(src);
      reject(err);
    };
    img.src = src;
  });
  IMG_CACHE.set(src, p);
  return p;
}

function strokeNetworkLines(ctx, dirs, cx, cy, cell, size, isRiver) {
  if (!dirs || !dirs.length) return;
  const uniqueDirs = Array.from(new Set(dirs)).filter((d) => d >= 0 && d < 6).sort((a, b) => a - b);
  if (!uniqueDirs.length) return;

  const pts = uniqueDirs.map((d) => hexEdgeMidpoint(cx, cy, size, d));
  const j = hexJunctionPoint(cx, cy, cell.wq, cell.wr, size, Boolean(cell.poi), isRiver ? 31 : 7);

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const drawCurvePass = (width, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    if (pts.length === 1) {
      const mx = (pts[0].x + j.x) * 0.5 + (j.y - pts[0].y) * 0.14;
      const my = (pts[0].y + j.y) * 0.5 + (pts[0].x - j.x) * 0.14;
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.quadraticCurveTo(mx, my, j.x, j.y);
    } else if (pts.length === 2) {
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.quadraticCurveTo(j.x, j.y, pts[1].x, pts[1].y);
    } else {
      for (const p of pts) {
        const mx = (p.x + j.x) * 0.5;
        const my = (p.y + j.y) * 0.5;
        ctx.moveTo(p.x, p.y);
        ctx.quadraticCurveTo(mx, my, j.x, j.y);
      }
    }
    ctx.stroke();

    // Subtle river spring/confluence pool when a single-branch river terminates inside a land hex
    if (isRiver && pts.length === 1 && !cell.poi) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(j.x, j.y, width * 0.62, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  if (isRiver) {
    drawCurvePass(Math.max(10, size * 0.085), "rgba(28, 36, 44, 0.72)");
    drawCurvePass(Math.max(6, size * 0.056), "#228be6");
    drawCurvePass(Math.max(2, size * 0.022), "rgba(186, 230, 253, 0.72)");
  } else {
    drawCurvePass(Math.max(7, size * 0.055), "rgba(42, 28, 16, 0.78)");
    drawCurvePass(Math.max(4, size * 0.034), "#d6b07a");
  }

  ctx.restore();
}

async function ensureUploadDirectory(dirPath) {
  const parts = dirPath.split("/").filter(Boolean);
  let cur = "";
  const FP = foundry.applications.apps.FilePicker.implementation;
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    try {
      await FP.browse("data", cur);
    } catch {
      await FP.createDirectory("data", cur).catch(() => {});
    }
  }
}

function computeChunkSignature(w, h, chunkEntries) {
  const parts = [`${w}x${h}`];
  const sorted = chunkEntries.slice().sort((a, b) => (a.wq - b.wq) || (a.wr - b.wr));
  for (const { wq, wr, cell } of sorted) {
    if (!cell.explored) {
      parts.push(`${wq},${wr}:0`);
    } else {
      const riv = cell.rivers?.length ? cell.rivers.slice().sort((a, b) => a - b).join(".") : "";
      const rd = cell.roads?.length ? cell.roads.slice().sort((a, b) => a - b).join(".") : "";
      parts.push(`${wq},${wr}:1:${cell.biome}:${cell.variant || 1}:${riv}:${rd}:${cell.poi?.type || ""}`);
    }
  }
  return cyrb128(parts.join("|")).toString(36);
}

/**
 * Pure planner partitioning the Overworld canvas into hub-anchored 12x12 chunks (`CHUNK_PX = 2160`).
 * Interior chunks preserve identical coordinates relative to (anchorX, anchorY) and identical `sig`
 * across all +6 expansions in any direction!
 */
export function buildChunkPlan(state, sceneW, sceneH) {
  const { world } = state;
  const hexSize = world.hexSize || 180;
  const hexW = hexSize;
  const hexH = hexSize * TWO_OVER_SQRT3;

  const hubCenter = hexCenterPixel(world.hubOffset.i, world.hubOffset.j, hexSize);
  const anchorX = Math.round(hubCenter.x);
  const anchorY = Math.round(hubCenter.y);

  const minCx = Math.floor((0 - anchorX) / CHUNK_PX);
  const maxCx = Math.floor((Math.max(1, sceneW) - 1 - anchorX) / CHUNK_PX);
  const minCy = Math.floor((0 - anchorY) / CHUNK_PX);
  const maxCy = Math.floor((Math.max(1, sceneH) - 1 - anchorY) / CHUNK_PX);

  const buckets = new Map();
  for (let cy = minCy; cy <= maxCy; cy++) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      const gx0 = anchorX + cx * CHUNK_PX;
      const gy0 = anchorY + cy * CHUNK_PX;
      const x0 = Math.max(0, gx0);
      const y0 = Math.max(0, gy0);
      const x1 = Math.min(sceneW, gx0 + CHUNK_PX);
      const y1 = Math.min(sceneH, gy0 + CHUNK_PX);
      const w = x1 - x0;
      const h = y1 - y0;
      if (w <= 0 || h <= 0) continue;
      buckets.set(`${cx},${cy}`, { key: `${cx},${cy}`, cx, cy, x0, y0, w, h, entries: [], sig: "" });
    }
  }

  const entries = iterateWorldGrid(state);
  const padX = hexW * 0.65;
  const padY = hexH * 0.65;

  for (const entry of entries) {
    const { x, y } = entry.center;
    const cx0 = Math.max(minCx, Math.floor((x - padX - anchorX) / CHUNK_PX));
    const cx1 = Math.min(maxCx, Math.floor((x + padX - anchorX) / CHUNK_PX));
    const cy0 = Math.max(minCy, Math.floor((y - padY - anchorY) / CHUNK_PX));
    const cy1 = Math.min(maxCy, Math.floor((y + padY - anchorY) / CHUNK_PX));
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        buckets.get(`${cx},${cy}`)?.entries.push(entry);
      }
    }
  }

  for (const chunk of buckets.values()) {
    chunk.sig = computeChunkSignature(chunk.w, chunk.h, chunk.entries);
  }

  return { anchorX, anchorY, minCx, maxCx, minCy, maxCy, chunks: buckets };
}

async function bakeSingleChunkWebp({ sceneId, chunk, hexSize, imgMap, fogImg, uploadDir }) {
  const hexW = hexSize;
  const hexH = hexSize * TWO_OVER_SQRT3;
  const drawW = hexW * 1.015;
  const drawH = hexH * 1.015;

  const canvasEl = document.createElement("canvas");
  canvasEl.width = chunk.w;
  canvasEl.height = chunk.h;
  const ctx = canvasEl.getContext("2d");

  ctx.fillStyle = "#121016";
  ctx.fillRect(0, 0, chunk.w, chunk.h);

  ctx.save();
  ctx.translate(-chunk.x0, -chunk.y0);

  // Pass 1: Hex terrain or Exploration Fog (synchronous lookup from preloaded imgMap)
  for (const { cell, center } of chunk.entries) {
    const imgSrc = cell.explored
      ? `${ASSET_ROOT}/hexes/${cell.biome}_0${cell.variant || 1}.webp`
      : `${ASSET_ROOT}/hexes/fog_unexplored.webp`;
    const img = imgMap.get(imgSrc) ?? fogImg;
    if (img) {
      ctx.drawImage(img, center.x - drawW * 0.5, center.y - drawH * 0.5, drawW, drawH);
    }
  }

  // Pass 2: Rivers & Roads strictly on EXPLORED hexes
  for (const { cell, center } of chunk.entries) {
    if (!cell.explored) continue;
    if (cell.rivers?.length) strokeNetworkLines(ctx, cell.rivers, center.x, center.y, cell, hexSize, true);
    if (cell.roads?.length) strokeNetworkLines(ctx, cell.roads, center.x, center.y, cell, hexSize, false);
  }

  // Pass 3: POI Cartographer Medallion Stamps strictly on EXPLORED hexes
  for (const { cell, center } of chunk.entries) {
    if (!cell.explored || !cell.poi) continue;
    const iconSrc = POIS[cell.poi.type]?.icon;
    if (!iconSrc) continue;
    const iconImg = imgMap.get(iconSrc);
    if (iconImg) {
      const iconSize = hexSize * 0.40;
      ctx.drawImage(iconImg, center.x - iconSize * 0.5, center.y - hexSize * 0.04 - iconSize * 0.5, iconSize, iconSize);
    }
  }

  ctx.restore();

  const blob = await new Promise((resolve) => canvasEl.toBlob(resolve, "image/webp", 0.86));
  const safeKey = chunk.key.replace(",", "_");
  const fileName = `chunk_${sceneId}_${safeKey}_${chunk.sig}_${Date.now().toString(36)}.webp`;
  const file = new File([blob], fileName, { type: "image/webp" });

  const uploadRes = await foundry.applications.apps.FilePicker.implementation.upload(
    "data",
    uploadDir,
    file,
    {},
    { notify: false }
  );
  return uploadRes?.path || `${uploadDir}/${fileName}`;
}

let _bakeQueue = Promise.resolve();

/**
 * Incrementally bake ONLY changed/new 12x12 hex chunks as locked TileDocuments.
 * Serializes concurrent calls and double-buffers chunk swaps so old tiles stay visible
 * until new chunk textures are drawn on canvas (eliminating black-frame flashes).
 */
export function bakeOverworldBackground(scene, options = {}) {
  const next = _bakeQueue.then(() => _runBakeOverworldBackground(scene, options));
  _bakeQueue = next.catch((err) => {
    console.error("West Marches Atlas | Chunk bake error:", err);
  });
  return next;
}

async function _runBakeOverworldBackground(scene, { stateOverride = null, dimsOverride = null } = {}) {
  if (!scene || !game.user?.isGM) return null;
  const world = stateOverride?.world ?? scene.getFlag(MODULE_ID, "world");
  const cells = stateOverride?.cells ?? scene.getFlag(MODULE_ID, "cells");
  if (!world || !cells) return null;

  const state = { world, cells };
  const hexSize = world.hexSize || 180;
  const sceneW = dimsOverride?.width ?? scene.width;
  const sceneH = dimsOverride?.height ?? scene.height;

  const plan = buildChunkPlan(state, sceneW, sceneH);

  // Index existing chunk TileDocuments (keep newest per chunkKey; defer deletion of older/stale tiles until new ones draw)
  const existingByKey = new Map();
  const deferredTileDeletes = [];
  const staleSrcs = [];

  for (const t of scene.tiles ?? []) {
    if (!t.getFlag(MODULE_ID, "isChunkTile")) continue;
    const ck = t.getFlag(MODULE_ID, "chunkKey");
    if (ck && plan.chunks.has(ck)) {
      const prev = existingByKey.get(ck);
      if (prev) {
        deferredTileDeletes.push(prev.id);
        if (prev.texture?.src) staleSrcs.push(prev.texture.src);
      }
      existingByKey.set(ck, t);
    } else {
      deferredTileDeletes.push(t.id);
      if (t.texture?.src) staleSrcs.push(t.texture.src);
    }
  }

  const dirtyChunks = [];
  const tileUpdates = [];
  const tileCreates = [];

  for (const chunk of plan.chunks.values()) {
    const existing = existingByKey.get(chunk.key);
    const sameSig = existing && existing.getFlag(MODULE_ID, "sig") === chunk.sig;
    if (sameSig) {
      if (
        existing.x !== chunk.x0 ||
        existing.y !== chunk.y0 ||
        existing.width !== chunk.w ||
        existing.height !== chunk.h ||
        existing.sort !== -100000 ||
        existing.texture?.anchorX !== 0 ||
        existing.texture?.anchorY !== 0
      ) {
        tileUpdates.push({
          _id: existing.id,
          x: chunk.x0,
          y: chunk.y0,
          width: chunk.w,
          height: chunk.h,
          sort: -100000,
          "texture.anchorX": 0,
          "texture.anchorY": 0
        });
      }
    } else {
      dirtyChunks.push({ chunk, existing });
    }
  }

  if (dirtyChunks.length > 0) {
    // Preload ONLY the textures referenced by dirty chunks
    const srcs = new Set([`${ASSET_ROOT}/hexes/fog_unexplored.webp`]);
    for (const { chunk } of dirtyChunks) {
      for (const { cell } of chunk.entries) {
        if (cell.explored) {
          srcs.add(`${ASSET_ROOT}/hexes/${cell.biome}_0${cell.variant || 1}.webp`);
          if (cell.poi) {
            const icon = POIS[cell.poi.type]?.icon;
            if (icon) srcs.add(icon);
          }
        }
      }
    }

    const imgMap = new Map();
    await Promise.all(
      Array.from(srcs).map(async (src) => {
        const img = await loadImageCached(src).catch(() => null);
        if (img) imgMap.set(src, img);
      })
    );
    const fogImg = imgMap.get(`${ASSET_ROOT}/hexes/fog_unexplored.webp`) ?? null;

    const worldId = game.world?.id || "default";
    const uploadDir = `worlds/${worldId}/west-marches-atlas`;
    await ensureUploadDirectory(uploadDir);

    // Bake & upload dirty chunks in parallel batches of 4, then double-buffer swap via new TileDocument
    const BATCH = 4;
    for (let i = 0; i < dirtyChunks.length; i += BATCH) {
      const slice = dirtyChunks.slice(i, i + BATCH);
      const uploadedPaths = await Promise.all(
        slice.map(({ chunk }) =>
          bakeSingleChunkWebp({ sceneId: scene.id, chunk, hexSize, imgMap, fogImg, uploadDir })
        )
      );

      // Pre-warm uploaded textures in Foundry's PIXI cache before creating documents
      if (typeof foundry?.canvas?.loadTexture === "function") {
        await Promise.all(
          uploadedPaths.map((p) => foundry.canvas.loadTexture(p).catch(() => null))
        );
      }

      for (let j = 0; j < slice.length; j++) {
        const { chunk, existing } = slice[j];
        const uploadedPath = uploadedPaths[j];
        tileCreates.push({
          x: chunk.x0,
          y: chunk.y0,
          width: chunk.w,
          height: chunk.h,
          elevation: 0,
          sort: -100000,
          locked: true,
          hidden: false,
          alpha: 1,
          texture: {
            src: uploadedPath,
            anchorX: 0,
            anchorY: 0,
            fit: "fill",
            scaleX: 1,
            scaleY: 1
          },
          flags: {
            [MODULE_ID]: {
              isChunkTile: true,
              chunkKey: chunk.key,
              cx: chunk.cx,
              cy: chunk.cy,
              sig: chunk.sig
            }
          }
        });

        if (existing) {
          // Keep existing tile visible directly underneath (-100001 < -100000) without mutating texture.src
          tileUpdates.push({
            _id: existing.id,
            x: chunk.x0,
            y: chunk.y0,
            width: chunk.w,
            height: chunk.h,
            sort: -100001,
            "texture.anchorX": 0,
            "texture.anchorY": 0
          });
          deferredTileDeletes.push(existing.id);
          if (existing.texture?.src && existing.texture.src !== uploadedPath) {
            staleSrcs.push(existing.texture.src);
          }
        }
      }
    }
  }

  // 1. Apply non-destructive position / anchor / z-order updates
  if (tileUpdates.length) {
    await scene.updateEmbeddedDocuments("Tile", tileUpdates).catch(() => {});
  }

  // 2. Create new/replacement chunk tiles on top while old tiles stay visible underneath
  let createdTiles = [];
  if (tileCreates.length) {
    createdTiles = await scene.createEmbeddedDocuments("Tile", tileCreates).catch((err) => {
      console.error("West Marches Atlas | Failed to create chunk tiles:", err);
      return [];
    });
  }

  // 3. Wait until newly created chunk tiles finish drawing (+ short grace window for remote Player clients)
  if (createdTiles.length) {
    if (canvas?.ready && canvas.scene?.id === scene.id) {
      await Promise.all(
        createdTiles.map((doc) => doc.object?._drawing).filter(Boolean)
      ).catch(() => {});
    }
    if (deferredTileDeletes.length) {
      await new Promise((resolve) => setTimeout(resolve, 180));
    }
  }

  // 4. Delete superseded/stale old tiles only AFTER replacement tiles are drawn
  let deletedCount = 0;
  if (deferredTileDeletes.length && (tileCreates.length === 0 || createdTiles.length > 0)) {
    const validDeletes = Array.from(new Set(deferredTileDeletes)).filter((id) => scene.tiles?.has(id));
    if (validDeletes.length) {
      await scene.deleteEmbeddedDocuments("Tile", validDeletes).catch(() => {});
      deletedCount = validDeletes.length;
    }
  }

  // Clear legacy monolithic Level#background.src when migrating from single-image baker
  const level = scene.firstLevel ?? scene.initialLevel;
  if (level?.background?.src) {
    staleSrcs.push(level.background.src);
    await scene.updateEmbeddedDocuments("Level", [{
      _id: level.id,
      "background.src": null,
      "background.color": "#121016"
    }]).catch(() => {});
  }

  for (const oldSrc of staleSrcs) {
    PIXI.Assets?.unload?.(oldSrc).catch(() => {});
  }

  return {
    totalChunks: plan.chunks.size,
    bakedChunks: dirtyChunks.length,
    updatedTiles: tileUpdates.length,
    createdTiles: createdTiles.length,
    deletedTiles: deletedCount
  };
}
