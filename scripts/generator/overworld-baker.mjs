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
  hexJunctionPoint,
  offsetToWorldAxial
} from "../constants.mjs";
import { iterateWorldGrid } from "./world-gen.mjs";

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

/**
 * Composite the explored Overworld map to WebP, upload it to world data storage,
 * and assign it to the Scene's first `Level` (`background.src`).
 * Uses a strictly monotonic unique filename per bake so Foundry v14's 15-minute `PIXI.Assets.cache`
 * can never serve a stale smaller/older resolution texture after map expansion.
 */
export async function bakeOverworldBackground(scene, { stateOverride = null, dimsOverride = null, applyToLevel = true } = {}) {
  if (!scene || !game.user?.isGM) return null;
  const world = stateOverride?.world ?? scene.getFlag(MODULE_ID, "world");
  const cells = stateOverride?.cells ?? scene.getFlag(MODULE_ID, "cells");
  if (!world || !cells) return null;

  const state = { world, cells };
  const hexSize = world.hexSize || 180;
  const hexW = hexSize;
  const hexH = hexSize * TWO_OVER_SQRT3;

  const canvasEl = document.createElement("canvas");
  canvasEl.width = dimsOverride?.width ?? scene.width;
  canvasEl.height = dimsOverride?.height ?? scene.height;
  const ctx = canvasEl.getContext("2d");

  // Parchment/slate ocean outer frame
  ctx.fillStyle = "#121016";
  ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);

  // Preload needed textures in parallel
  const entries = iterateWorldGrid(state);
  const srcs = new Set([`${ASSET_ROOT}/hexes/fog_unexplored.webp`]);
  for (const { cell } of entries) {
    if (cell.explored) {
      srcs.add(`${ASSET_ROOT}/hexes/${cell.biome}_0${cell.variant || 1}.webp`);
      if (cell.poi) {
        const icon = POIS[cell.poi.type]?.icon;
        if (icon) srcs.add(icon);
      }
    }
  }
  await Promise.all(Array.from(srcs).map((s) => loadImageCached(s).catch(() => null)));

  const fogImg = await loadImageCached(`${ASSET_ROOT}/hexes/fog_unexplored.webp`).catch(() => null);
  const drawW = hexW * 1.015;
  const drawH = hexH * 1.015;

  // Pass 1: Hex terrain or Exploration Fog
  for (const { cell, center } of entries) {
    const imgSrc = cell.explored
      ? `${ASSET_ROOT}/hexes/${cell.biome}_0${cell.variant || 1}.webp`
      : `${ASSET_ROOT}/hexes/fog_unexplored.webp`;
    const img = await loadImageCached(imgSrc).catch(() => fogImg);
    if (img) {
      ctx.drawImage(img, center.x - drawW * 0.5, center.y - drawH * 0.5, drawW, drawH);
    }
  }

  // Pass 2: Rivers & Roads strictly on EXPLORED hexes
  for (const { cell, center } of entries) {
    if (!cell.explored) continue;
    if (cell.rivers?.length) strokeNetworkLines(ctx, cell.rivers, center.x, center.y, cell, hexSize, true);
    if (cell.roads?.length) strokeNetworkLines(ctx, cell.roads, center.x, center.y, cell, hexSize, false);
  }

  // Pass 3: POI Cartographer Medallion Stamps strictly on EXPLORED hexes
  for (const { cell, center } of entries) {
    if (!cell.explored || !cell.poi) continue;
    const iconSrc = POIS[cell.poi.type]?.icon;
    if (!iconSrc) continue;
    const iconImg = await loadImageCached(iconSrc).catch(() => null);
    if (iconImg) {
      const iconSize = hexSize * 0.40;
      ctx.drawImage(iconImg, center.x - iconSize * 0.5, center.y - hexSize * 0.04 - iconSize * 0.5, iconSize, iconSize);
    }
  }

  // Encode WebP Blob & upload with a unique monotonic filename to bypass PIXI.Assets.cache completely
  const blob = await new Promise((resolve) => canvasEl.toBlob(resolve, "image/webp", 0.90));
  const worldId = game.world?.id || "default";
  const uploadDir = `worlds/${worldId}/west-marches-atlas`;
  await ensureUploadDirectory(uploadDir);

  const nextRev = (Number(scene.getFlag(MODULE_ID, "bakeRev")) || 0) + 1;
  const fileName = `overworld_${scene.id}_r${nextRev}_${Date.now().toString(36)}.webp`;
  const file = new File([blob], fileName, { type: "image/webp" });

  const uploadRes = await foundry.applications.apps.FilePicker.implementation.upload(
    "data",
    uploadDir,
    file,
    {},
    { notify: false }
  );
  const uploadedPath = uploadRes?.path || `${uploadDir}/${fileName}`;

  const level = scene.firstLevel ?? scene.initialLevel;
  const previousSrc = level?.background?.src || null;

  if (!applyToLevel) {
    return { uploadedPath, nextRev, previousSrc };
  }

  await scene.setFlag(MODULE_ID, "bakeRev", nextRev);

  // Update Foundry v14 Level#background.src
  if (level) {
    await scene.updateEmbeddedDocuments("Level", [{
      _id: level.id,
      "background.src": uploadedPath,
      "background.color": "#121016"
    }]);
  }

  if (previousSrc && previousSrc !== uploadedPath) {
    PIXI.Assets?.unload?.(previousSrc).catch(() => {});
  }

  return uploadedPath;
}
