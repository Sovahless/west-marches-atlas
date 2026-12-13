/**
 * West Marches Atlas — 1-Click Linked Square Tactical Battlemap Generator (Foundry v14)
 *
 * Uses exact Foundry v14 APIs:
 * - Level#background.src (`updateEmbeddedDocuments("Level", ...)`)
 * - `CONST.EDGE_SENSE_TYPES` (`NONE`, `LIMITED`, `NORMAL`) + `CONST.WALL_MOVEMENT_TYPES` + `CONST.EDGE_DIRECTIONS`
 * - `TileDocument` occlusion (`modes: [CONST.OCCLUSION_MODES.RADIAL]`)
 * - `RegionDocument` with `modifyMovementCost` RegionBehavior for river difficult terrain
 * - Bidirectional link back to the Overworld Scene
 */

import { ASSET_ROOT, BIOMES, HEX_DIRS, MODULE_ID, POIS, cellKey } from "../constants.mjs";
import { cyrb128, mulberry32 } from "./noise.mjs";
import { loadImageCached } from "./overworld-baker.mjs";

const COLS = 30;
const ROWS = 22;
const GRID_PX = 100;
const WIDTH = COLS * GRID_PX;  // 3000
const HEIGHT = ROWS * GRID_PX; // 2200

function dirToBorderPoint(dirIdx, rng, margin = 120) {
  const rad = (HEX_DIRS[dirIdx].angleDeg * Math.PI) / 180;
  const cx = WIDTH * 0.5;
  const cy = HEIGHT * 0.5;
  const dx = Math.cos(rad);
  const dy = Math.sin(rad);

  const tx = dx !== 0 ? (dx > 0 ? (WIDTH - cx) / dx : -cx / dx) : Infinity;
  const ty = dy !== 0 ? (dy > 0 ? (HEIGHT - cy) / dy : -cy / dy) : Infinity;
  const t = Math.min(Math.abs(tx), Math.abs(ty));
  const bx = cx + dx * t;
  const by = cy + dy * t;

  // Jitter slightly along the edge for organic entry
  const jitter = (rng() - 0.5) * margin;
  return {
    x: Math.max(0, Math.min(WIDTH, Math.round(bx + (-dy) * jitter))),
    y: Math.max(0, Math.min(HEIGHT, Math.round(by + dx * jitter)))
  };
}

function buildSplineChain(dirs, rng) {
  if (!dirs?.length) return [];
  const anchors = dirs.map((d) => dirToBorderPoint(d, rng));
  const center = {
    x: WIDTH * 0.5 + (rng() - 0.5) * 320,
    y: HEIGHT * 0.5 + (rng() - 0.5) * 260
  };

  if (anchors.length === 1) {
    // Dead-end river or road enters from edge and reaches central clearing/pool
    return [anchors[0], { x: (anchors[0].x + center.x) * 0.5 + (rng() - 0.5) * 240, y: (anchors[0].y + center.y) * 0.5 + (rng() - 0.5) * 220 }, center];
  }
  if (anchors.length === 2) {
    const p0 = anchors[0];
    const p2 = anchors[1];
    const m1 = { x: (p0.x + center.x) * 0.5 + (rng() - 0.5) * 240, y: (p0.y + center.y) * 0.5 + (rng() - 0.5) * 200 };
    const m2 = { x: (center.x + p2.x) * 0.5 + (rng() - 0.5) * 240, y: (center.y + p2.y) * 0.5 + (rng() - 0.5) * 200 };
    return [p0, m1, center, m2, p2];
  }
  // 3+ branches converge at center
  return { hub: center, branches: anchors.map((a) => [a, { x: (a.x + center.x) * 0.5 + (rng() - 0.5) * 160, y: (a.y + center.y) * 0.5 + (rng() - 0.5) * 160 }, center]) };
}

function sampleSplinePolyline(chain, steps = 20) {
  if (!Array.isArray(chain) || chain.length < 2) return [];
  const pts = [];
  for (let i = 0; i < chain.length - 1; i++) {
    const p0 = chain[Math.max(0, i - 1)];
    const p1 = chain[i];
    const p2 = chain[i + 1];
    const p3 = chain[Math.min(chain.length - 1, i + 2)];
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const x = 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
      const y = 0.5 * ((2 * p1.y) + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
      pts.push({ x, y });
    }
  }
  pts.push(chain[chain.length - 1]);
  return pts;
}

function strokePolyline(ctx, polylines, width, color) {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  for (const poly of polylines) {
    if (poly.length < 2) continue;
    ctx.beginPath();
    ctx.moveTo(poly[0].x, poly[0].y);
    for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i].x, poly[i].y);
    ctx.stroke();
  }
  ctx.restore();
}

function minDistToPolylines(px, py, polylines) {
  let best = Infinity;
  for (const poly of polylines) {
    for (const pt of poly) {
      const d = Math.hypot(px - pt.x, py - pt.y);
      if (d < best) best = d;
    }
  }
  return best;
}

function buildRiverPolygon(polyline, halfWidth = 110) {
  if (polyline.length < 2) return [];
  const left = [];
  const right = [];
  for (let i = 0; i < polyline.length; i++) {
    const a = polyline[Math.max(0, i - 1)];
    const b = polyline[Math.min(polyline.length - 1, i + 1)];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const nx = -(b.y - a.y) / len;
    const ny = (b.x - a.x) / len;
    left.push({ x: Math.round(polyline[i].x + nx * halfWidth), y: Math.round(polyline[i].y + ny * halfWidth) });
    right.push({ x: Math.round(polyline[i].x - nx * halfWidth), y: Math.round(polyline[i].y - ny * halfWidth) });
  }
  return [...left, ...right.reverse()];
}

async function ensureFolder(name, type) {
  let folder = game.folders?.find((f) => f.type === type && f.name === name);
  if (!folder && game.user?.isGM) {
    folder = await Folder.create({ name, type, color: "#4c1d95", sorting: "a" });
  }
  return folder ?? null;
}

async function ensureUploadDir(dirPath) {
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

export async function generateHexBattlemap(overworldScene, wq, wr, { forceNewVariant = false } = {}) {
  if (!overworldScene || !game.user?.isGM) return null;

  const world = overworldScene.getFlag(MODULE_ID, "world");
  const cells = overworldScene.getFlag(MODULE_ID, "cells");
  const key = cellKey(wq, wr);
  const cell = cells?.[key];
  if (!world || !cell) return null;

  // Return existing battlemap unless forceNewVariant is requested
  if (!forceNewVariant && cell.battlemapSceneId) {
    const existing = game.scenes?.get(cell.battlemapSceneId);
    if (existing) {
      await existing.view();
      return existing;
    }
  }

  const salt = forceNewVariant ? Math.floor(Math.random() * 999999) : 0;
  const rng = mulberry32(cyrb128(`${world.seed}:bm:${wq}:${wr}:${salt}`));
  const biomeDef = BIOMES[cell.biome] || BIOMES.plains;

  // 1. Bake 3000x2200 tactical ground canvas
  const groundUrl = `${ASSET_ROOT}/battlemaps/${biomeDef.battlemapGround}`;
  const groundImg = await loadImageCached(groundUrl);

  const canvasEl = document.createElement("canvas");
  canvasEl.width = WIDTH;
  canvasEl.height = HEIGHT;
  const ctx = canvasEl.getContext("2d");

  const pattern = ctx.createPattern(groundImg, "repeat");
  ctx.fillStyle = pattern;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  // Subtle organic tonal variation patches across the battlefield so tiling never feels rigid
  for (let p = 0; p < 16; p++) {
    const gx = rng() * WIDTH;
    const gy = rng() * HEIGHT;
    const rad = 220 + rng() * 340;
    const grad = ctx.createRadialGradient(gx, gy, 20, gx, gy, rad);
    const dark = rng() > 0.45;
    grad.addColorStop(0, dark ? "rgba(14, 12, 10, 0.14)" : "rgba(255, 244, 214, 0.08)");
    grad.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(gx, gy, rad, 0, Math.PI * 2);
    ctx.fill();
  }

  // Convert hex roads & rivers into battlemap polylines
  const roadPolys = [];
  if (cell.roads?.length) {
    const ch = buildSplineChain(cell.roads, rng);
    if (Array.isArray(ch)) roadPolys.push(sampleSplinePolyline(ch, 24));
    else if (ch.branches) ch.branches.forEach((b) => roadPolys.push(sampleSplinePolyline(b, 18)));
  }

  const riverPolys = [];
  if (cell.rivers?.length) {
    const ch = buildSplineChain(cell.rivers, rng);
    if (Array.isArray(ch)) riverPolys.push(sampleSplinePolyline(ch, 26));
    else if (ch.branches) ch.branches.forEach((b) => riverPolys.push(sampleSplinePolyline(b, 18)));
  }

  // Paint Road first (if bridge crosses river, bridge Tile sits on top!)
  if (roadPolys.length) {
    strokePolyline(ctx, roadPolys, 220, "rgba(56, 38, 22, 0.55)");
    strokePolyline(ctx, roadPolys, 170, "#8b6d47");
    strokePolyline(ctx, roadPolys, 120, "#a8875a");
  }

  // Paint River with muddy shoreline, deep blue water & foam highlights
  if (riverPolys.length) {
    strokePolyline(ctx, riverPolys, 310, "rgba(62, 48, 34, 0.72)");
    strokePolyline(ctx, riverPolys, 250, "#1d5b79");
    strokePolyline(ctx, riverPolys, 190, "#2b8a9c");
    strokePolyline(ctx, riverPolys, 90, "rgba(165, 243, 252, 0.35)");
  }

  // 2. Upload tactical ground WebP
  const blob = await new Promise((resolve) => canvasEl.toBlob(resolve, "image/webp", 0.90));
  const worldId = game.world?.id || "default";
  const uploadDir = `worlds/${worldId}/west-marches-atlas`;
  await ensureUploadDir(uploadDir);

  const stamp = forceNewVariant ? `_${Date.now()}` : "";
  const fileName = `battlemap_${overworldScene.id}_${wq}_${wr}${stamp}.webp`;
  const file = new File([blob], fileName, { type: "image/webp" });
  const uploadRes = await foundry.applications.apps.FilePicker.implementation.upload(
    "data",
    uploadDir,
    file,
    {},
    { notify: false }
  );
  const bgPath = uploadRes?.path || `${uploadDir}/${fileName}`;

  // 3. Build TileDocument props, WallDocuments, AmbientLights & River RegionDocument
  const tiles = [];
  const walls = [];
  const lights = [];
  const regions = [];
  const occupied = [];

  const addTreeOrRockWall = (cx, cy, halfSize, sight = CONST.EDGE_SENSE_TYPES.LIMITED) => {
    walls.push({
      c: [Math.round(cx - halfSize), Math.round(cy), Math.round(cx + halfSize), Math.round(cy)],
      light: sight,
      sight,
      sound: CONST.EDGE_SENSE_TYPES.NONE,
      move: CONST.WALL_MOVEMENT_TYPES.NORMAL,
      dir: CONST.EDGE_DIRECTIONS.BOTH
    });
    walls.push({
      c: [Math.round(cx), Math.round(cy - halfSize), Math.round(cx), Math.round(cy + halfSize)],
      light: sight,
      sight,
      sound: CONST.EDGE_SENSE_TYPES.NONE,
      move: CONST.WALL_MOVEMENT_TYPES.NORMAL,
      dir: CONST.EDGE_DIRECTIONS.BOTH
    });
  };

  // Bridge intersection if both road & river exist
  if (riverPolys.length && roadPolys.length) {
    let bestPair = null;
    let bestDist = Infinity;
    for (const rp of riverPolys) {
      for (let idx = 2; idx < rp.length - 2; idx++) {
        const pt = rp[idx];
        const d = minDistToPolylines(pt.x, pt.y, roadPolys);
        if (d < bestDist) {
          bestDist = d;
          bestPair = { pt, prev: rp[idx - 1], next: rp[idx + 1] };
        }
      }
    }
    if (bestPair) {
      const tangAngle = Math.atan2(bestPair.next.y - bestPair.prev.y, bestPair.next.x - bestPair.prev.x);
      // Bridge crosses perpendicular to river tangent
      const bridgeDeg = ((tangAngle * 180) / Math.PI) + 90;
      const bw = 380;
      const bh = 220;
      tiles.push({
        name: "Pont de Bois",
        texture: { src: `${ASSET_ROOT}/props/wooden_bridge.webp` },
        x: Math.round(bestPair.pt.x - bw * 0.5),
        y: Math.round(bestPair.pt.y - bh * 0.5),
        width: bw,
        height: bh,
        rotation: Math.round(bridgeDeg),
        elevation: 0,
        sort: 50
      });
      occupied.push({ x: bestPair.pt.x, y: bestPair.pt.y, r: 220 });
    }
  }

  // River v14 RegionDocument for Difficult Terrain (x2 movement cost)
  for (let ri = 0; ri < riverPolys.length; ri++) {
    const polyPts = buildRiverPolygon(riverPolys[ri], 110);
    if (polyPts.length >= 6) {
      regions.push({
        name: `Rivière — Terrain Difficile #${ri + 1}`,
        color: "#0284c7",
        shapes: [{
          type: "polygon",
          points: polyPts.flatMap((p) => [p.x, p.y])
        }],
        visibility: CONST.REGION_VISIBILITY.LAYER_UNLOCKED,
        behaviors: [{
          name: "Courant (Terrain Difficile ×2)",
          type: "modifyMovementCost",
          system: {
            difficulties: { walk: 2 }
          }
        }]
      });
    }
  }

  // Centerpiece POI Setpiece around (1500, 1100)
  const poiType = cell.poi?.type;
  const cx = WIDTH * 0.5;
  const cy = HEIGHT * 0.5;

  if (poiType === "ruins" || poiType === "watchtower" || poiType === "hub_bastion") {
    occupied.push({ x: cx, y: cy, r: 440 });
    const wallSegments = [
      { x: cx - 260, y: cy - 220, rot: 0 },
      { x: cx + 260, y: cy - 220, rot: 0 },
      { x: cx - 260, y: cy + 220, rot: 0 },
      { x: cx + 260, y: cy + 220, rot: 0 },
      { x: cx - 340, y: cy - 80, rot: 90 },
      { x: cx + 340, y: cy + 80, rot: 90 }
    ];
    for (const seg of wallSegments) {
      const sz = 280;
      tiles.push({
        name: "Mur en Ruines",
        texture: { src: `${ASSET_ROOT}/props/ruined_wall.webp` },
        x: Math.round(seg.x - sz * 0.5),
        y: Math.round(seg.y - sz * 0.5),
        width: sz,
        height: sz,
        rotation: seg.rot,
        sort: 60
      });
      const half = 115;
      const rad = (seg.rot * Math.PI) / 180;
      const dx = Math.cos(rad) * half;
      const dy = Math.sin(rad) * half;
      walls.push({
        c: [Math.round(seg.x - dx), Math.round(seg.y - dy), Math.round(seg.x + dx), Math.round(seg.y + dy)],
        light: CONST.EDGE_SENSE_TYPES.NORMAL,
        sight: CONST.EDGE_SENSE_TYPES.NORMAL,
        sound: CONST.EDGE_SENSE_TYPES.NORMAL,
        move: CONST.WALL_MOVEMENT_TYPES.NORMAL,
        dir: CONST.EDGE_DIRECTIONS.BOTH
      });
    }
    // 2 inner stone pillars
    for (const px of [cx - 120, cx + 120]) {
      tiles.push({
        name: "Pilier de Pierre",
        texture: { src: `${ASSET_ROOT}/props/stone_pillar.webp` },
        x: Math.round(px - 80),
        y: Math.round(cy - 80),
        width: 160,
        height: 160,
        sort: 65
      });
      addTreeOrRockWall(px, cy, 42, CONST.EDGE_SENSE_TYPES.NORMAL);
    }
  } else if (poiType === "camp" || poiType === "village") {
    occupied.push({ x: cx, y: cy, r: 400 });
    const camps = [
      { x: cx - 180, y: cy - 110, rot: 15 },
      { x: cx + 190, y: cy - 90, rot: -130 },
      { x: cx - 40, y: cy + 170, rot: 75 }
    ];
    for (const cp of camps) {
      tiles.push({
        name: "Tente & Feu de Camp",
        texture: { src: `${ASSET_ROOT}/props/camp_tent_fire.webp` },
        x: Math.round(cp.x - 130),
        y: Math.round(cp.y - 130),
        width: 260,
        height: 260,
        rotation: cp.rot,
        sort: 60
      });
      lights.push({
        x: Math.round(cp.x + Math.cos((cp.rot * Math.PI) / 180) * 55),
        y: Math.round(cp.y + Math.sin((cp.rot * Math.PI) / 180) * 55),
        config: {
          bright: 20,
          dim: 40,
          color: "#ff9b3d",
          alpha: 0.45,
          animation: { type: "torch", speed: 5, intensity: 5 }
        }
      });
    }
  } else if (poiType === "shrine") {
    occupied.push({ x: cx, y: cy, r: 360 });
    for (let k = 0; k < 4; k++) {
      const ang = (Math.PI / 4) + (k * Math.PI) / 2;
      const sx = cx + Math.cos(ang) * 210;
      const sy = cy + Math.sin(ang) * 210;
      tiles.push({
        name: "Obélisque Runique",
        texture: { src: `${ASSET_ROOT}/props/stone_pillar.webp` },
        x: Math.round(sx - 85),
        y: Math.round(sy - 85),
        width: 170,
        height: 170,
        sort: 65
      });
      addTreeOrRockWall(sx, sy, 42, CONST.EDGE_SENSE_TYPES.NORMAL);
    }
    lights.push({
      x: Math.round(cx),
      y: Math.round(cy),
      config: {
        bright: 15,
        dim: 35,
        color: "#a855f7",
        alpha: 0.5,
        animation: { type: "pulse", speed: 3, intensity: 4 }
      }
    });
  } else if (poiType === "dungeon_cave" || poiType === "lair") {
    occupied.push({ x: cx, y: cy, r: 420 });
    for (let k = 0; k < 6; k++) {
      const ang = Math.PI * 0.9 + (k * Math.PI * 1.2) / 5;
      const bx = cx + Math.cos(ang) * 260;
      const by = cy + Math.sin(ang) * 260;
      tiles.push({
        name: "Paroi Rocheuse",
        texture: { src: `${ASSET_ROOT}/props/boulder_cluster.webp` },
        x: Math.round(bx - 125),
        y: Math.round(by - 125),
        width: 250,
        height: 250,
        rotation: Math.round(rng() * 360),
        sort: 60
      });
      addTreeOrRockWall(bx, by, 72, CONST.EDGE_SENSE_TYPES.NORMAL);
    }
  }

  // Biome scatter props (trees, boulders, pillars) avoiding rivers, roads, and center POI
  const scatterTargets = {
    forest: 24,
    taiga: 22,
    swamp: 16,
    corrupted: 16,
    mountains: 16,
    hills: 12,
    badlands: 14,
    snow_peaks: 12,
    plains: 7,
    desert: 8,
    coast: 6,
    deep_ocean: 0
  }[cell.biome] ?? 8;

  const propPool = biomeDef.scatterProps || [];
  if (propPool.length && scatterTargets > 0) {
    let placed = 0;
    let attempts = 0;
    while (placed < scatterTargets && attempts < scatterTargets * 14) {
      attempts++;
      const px = 180 + rng() * (WIDTH - 360);
      const py = 180 + rng() * (HEIGHT - 360);

      if (minDistToPolylines(px, py, riverPolys) < 210) continue;
      if (minDistToPolylines(px, py, roadPolys) < 165) continue;
      if (occupied.some((o) => Math.hypot(px - o.x, py - o.y) < o.r + 120)) continue;

      const propId = propPool[Math.floor(rng() * propPool.length)];
      const isTree = propId === "tree_oak" || propId === "tree_pine" || propId === "dead_tree_swamp";
      const size = isTree ? Math.round(230 + rng() * 110) : Math.round(170 + rng() * 90);

      const tileData = {
        name: propId,
        texture: { src: `${ASSET_ROOT}/props/${propId}.webp` },
        x: Math.round(px - size * 0.5),
        y: Math.round(py - size * 0.5),
        width: size,
        height: size,
        rotation: Math.round(rng() * 360),
        sort: isTree ? 200 : 80
      };
      if (isTree && propId !== "dead_tree_swamp") {
        tileData.occlusion = {
          modes: [CONST.OCCLUSION_MODES.RADIAL],
          alpha: 0.35
        };
      }

      tiles.push(tileData);
      addTreeOrRockWall(px, py, isTree ? 22 : Math.round(size * 0.28), CONST.EDGE_SENSE_TYPES.LIMITED);
      occupied.push({ x: px, y: py, r: size * 0.42 });
      placed++;
    }
  }

  // 4. Create the Square Tactical Scene (Foundry v14 schema)
  const folder = await ensureFolder("Battlemaps — West Marches", "Scene");
  const sceneName = cell.poi
    ? `${cell.poi.name} (${wq}, ${wr})`
    : `${biomeDef.label} (${wq}, ${wr})`;

  const defaultLevelId = Scene.metadata?.defaultLevelId ?? "defaultLevel0000";
  const battlemapScene = await Scene.create({
    name: sceneName,
    folder: folder?.id ?? null,
    navigation: true,
    width: WIDTH,
    height: HEIGHT,
    padding: 0,
    grid: {
      type: CONST.GRID_TYPES.SQUARE,
      size: GRID_PX,
      distance: 5,
      units: "ft",
      alpha: 0.2,
      color: "#000000"
    },
    tokenVision: true,
    fog: { mode: CONST.FOG_EXPLORATION_MODES?.SHARED ?? 2 },
    initialLevel: defaultLevelId,
    levels: [{
      _id: defaultLevelId,
      name: "Surface Tactique",
      elevation: { bottom: 0, top: 20 },
      background: { src: bgPath, color: "#14110e" }
    }],
    tiles,
    walls,
    lights,
    regions,
    flags: {
      [MODULE_ID]: {
        isBattlemap: true,
        overworldSceneId: overworldScene.id,
        wq,
        wr,
        biome: cell.biome
      }
    }
  });

  // Update Overworld cell link
  cells[key].battlemapSceneId = battlemapScene.id;
  await overworldScene.setFlag(MODULE_ID, "cells", cells);

  await battlemapScene.view();
  return battlemapScene;
}
