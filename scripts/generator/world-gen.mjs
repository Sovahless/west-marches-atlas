/**
 * West Marches Atlas — Procedural World Generator, Hydrology, A* Frontier Roads & +6 Hybrid Chunk Expansion
 */

import {
  BIOMES,
  DEFAULT_HEX_SIZE,
  EXPAND_STEP,
  HEX_DIRS,
  SQRT3,
  cellKey,
  hexCenterPixel,
  hexDistance,
  offsetToCubeOddR,
  offsetToWorldAxial,
  oppositeDir,
  worldAxialToOffset
} from "../constants.mjs";
import { Simplex2D, cyrb128, hashCoords } from "./noise.mjs";
import { assignPoisToCells, makePoiRecord } from "./poi-gen.mjs";

function axialToSpace(wq, wr) {
  return {
    x: SQRT3 * (wq + wr * 0.5),
    y: 1.5 * wr
  };
}

function makeFieldSamplers(seed) {
  const baseSeed = cyrb128(seed);
  return {
    baseSeed,
    elev: new Simplex2D((baseSeed + 101) >>> 0),
    ridge: new Simplex2D((baseSeed + 202) >>> 0),
    moist: new Simplex2D((baseSeed + 303) >>> 0),
    temp: new Simplex2D((baseSeed + 404) >>> 0),
    corr: new Simplex2D((baseSeed + 505) >>> 0)
  };
}

/**
 * Evaluate continuous biome, elevation, moisture & temperature at infinite world axial (wq, wr).
 */
export function evaluateWorldTerrain(samplers, wq, wr, preset = "frontier", variantSalt = 0) {
  const { x, y } = axialToSpace(wq, wr);
  const scale = 0.068;
  const dist = hexDistance(wq, wr, 0, 0);

  let e = samplers.elev.fbm(x * scale, y * scale, 4);
  const r = samplers.ridge.ridge(x * scale * 1.15, y * scale * 1.15, 3);
  e = e * 0.68 + r * 0.32;

  // Apply geography preset shaping
  if (preset === "frontier") {
    // Keep heartland near (0,0) mostly habitable; coastal ocean can form on the western/southern fringe
    const coastBias = (-x * 0.015 + y * 0.008);
    e = e - coastBias * 0.14;
    if (dist <= 3) e = Math.max(e, 0.44);
  } else if (preset === "continent") {
    const radial = Math.min(1, dist / 20);
    e = e * (1 - 0.35 * radial * radial);
    if (dist <= 4) e = Math.max(e, 0.45);
  } else if (preset === "archipelago") {
    const islandNoise = samplers.elev.fbm(x * scale * 1.9 + 14.3, y * scale * 1.9 - 7.1, 3);
    e = islandNoise * 0.72 + r * 0.28 - 0.14;
    if (dist <= 1) e = Math.max(e, 0.45);
  } else if (preset === "inland") {
    e = Math.max(0.36, e * 0.85 + 0.18);
  }

  let m = samplers.moist.fbm(x * scale * 0.9 + 31.2, y * scale * 0.9 + 11.7, 4);
  let t = samplers.temp.fbm(x * scale * 0.55 - 19.4, y * scale * 0.55 + 42.1, 3);
  // Subtle north-south climate gradient + altitude cooling
  t = Math.max(0, Math.min(1, t - y * 0.012 - Math.max(0, e - 0.6) * 0.55));
  const c = samplers.corr.fbm(x * scale * 1.1 + 77.7, y * scale * 1.1 - 51.3, 3);

  // Guarantee starting Bastion hex & immediate surrounding charter land are welcoming
  if (wq === 0 && wr === 0) {
    e = 0.46;
    m = 0.52;
    t = 0.55;
  }

  let biome = "plains";
  if (e < 0.27) biome = "deep_ocean";
  else if (e < 0.35) biome = "coast";
  else if (dist >= 7 && c > 0.72 && e > 0.38) biome = "corrupted";
  else if (e > 0.78) biome = t < 0.45 ? "snow_peaks" : "mountains";
  else if (e > 0.67) biome = t < 0.34 ? "snow_peaks" : "mountains";
  else if (e > 0.57) biome = (t > 0.72 && m < 0.34) ? "badlands" : "hills";
  else if (m > 0.67 && t > 0.45) biome = "swamp";
  else if (m < 0.32 && t > 0.64) biome = "desert";
  else if (t > 0.74 && m < 0.44) biome = "badlands";
  else if (m > 0.54) biome = t < 0.38 ? "taiga" : "forest";
  else if (t < 0.32) biome = "taiga";
  else biome = "plains";

  // Ensure Bastion (0,0) is always habitable plains or hills
  if (wq === 0 && wr === 0 && (BIOMES[biome].isWater || biome === "mountains" || biome === "snow_peaks")) {
    biome = "plains";
  }

  const h = hashCoords(samplers.baseSeed, wq, wr, 17 + variantSalt);
  const variant = Math.min(3, Math.floor(h * 3) + 1);

  return {
    wq,
    wr,
    biome,
    variant,
    elevation: Number(e.toFixed(3)),
    moisture: Number(m.toFixed(3)),
    temperature: Number(t.toFixed(3)),
    rivers: [],
    roads: [],
    poi: null,
    explored: dist <= 1,
    locked: wq === 0 && wr === 0,
    battlemapSceneId: null
  };
}

/**
 * Trace downhill rivers from wet highlands to coasts/oceans (or swamp basins).
 */
export function generateHydrology(cells, seedInt, targetKeys = null) {
  const keySet = targetKeys ? new Set(targetKeys) : null;
  const candidates = [];

  for (const [key, cell] of Object.entries(cells)) {
    if (keySet && !keySet.has(key)) continue;
    if (BIOMES[cell.biome]?.isWater) continue;
    if (cell.elevation >= 0.61 && cell.moisture >= 0.36) {
      const rRoll = hashCoords(seedInt, cell.wq, cell.wr, 911);
      if (rRoll > 0.74) candidates.push(cell);
    }
  }

  for (const startCell of candidates) {
    let cur = startCell;
    const visited = new Set([cellKey(cur.wq, cur.wr)]);
    for (let step = 0; step < 26; step++) {
      let bestDir = -1;
      let bestNext = null;
      let bestElev = cur.elevation;

      for (let d = 0; d < 6; d++) {
        const nKey = cellKey(cur.wq + HEX_DIRS[d].dq, cur.wr + HEX_DIRS[d].dr);
        const nb = cells[nKey];
        if (!nb || visited.has(nKey)) continue;
        if (nb.elevation < bestElev) {
          bestElev = nb.elevation;
          bestDir = d;
          bestNext = nb;
        }
      }

      if (!bestNext) {
        // River pools into a swamp if no lower neighbor exists
        if (step >= 2 && !cur.locked && !BIOMES[cur.biome]?.isWater && !cur.poi) {
          cur.biome = "swamp";
        }
        break;
      }

      const opp = oppositeDir(bestDir);
      if (!cur.rivers.includes(bestDir)) cur.rivers.push(bestDir);
      if (!bestNext.rivers.includes(opp)) bestNext.rivers.push(opp);

      // Boost adjacent greenery unless ocean/desert rock
      if (bestNext.biome === "desert" && !bestNext.locked) bestNext.biome = "plains";

      if (BIOMES[bestNext.biome]?.isWater) break;
      cur = bestNext;
      visited.add(cellKey(cur.wq, cur.wr));
    }
  }
}

/**
 * Connect Hub (0,0) to POIs via A* road network with 0.35x cost multiplier on already-built road edges.
 */
export function generateRoads(cells, targetPoiKeys = null) {
  const hub = cells["0,0"];
  if (!hub) return;

  const destinations = [];
  for (const [key, cell] of Object.entries(cells)) {
    if (key === "0,0" || !cell.poi) continue;
    if (targetPoiKeys && !targetPoiKeys.has(key)) continue;
    const t = cell.poi.type;
    const dist = hexDistance(cell.wq, cell.wr, 0, 0);
    if (t === "village" || t === "watchtower" || (t === "camp" && dist <= 9) || (t === "ruins" && dist <= 7) || (t === "shrine" && dist <= 6)) {
      destinations.push(cell);
    }
  }

  destinations.sort((a, b) => hexDistance(a.wq, a.wr) - hexDistance(b.wq, b.wr));

  for (const goal of destinations) {
    const startKey = "0,0";
    const goalKey = cellKey(goal.wq, goal.wr);
    const open = new Map([[startKey, 0]]);
    const cameFrom = new Map();
    const gScore = new Map([[startKey, 0]]);
    const closed = new Set();

    let found = false;
    while (open.size > 0) {
      let currentKey = null;
      let bestF = Infinity;
      for (const [k, f] of open.entries()) {
        if (f < bestF) {
          bestF = f;
          currentKey = k;
        }
      }
      if (!currentKey) break;
      if (currentKey === goalKey) {
        found = true;
        break;
      }

      open.delete(currentKey);
      closed.add(currentKey);
      const cur = cells[currentKey];

      for (let d = 0; d < 6; d++) {
        const nq = cur.wq + HEX_DIRS[d].dq;
        const nr = cur.wr + HEX_DIRS[d].dr;
        const nKey = cellKey(nq, nr);
        const nb = cells[nKey];
        if (!nb || closed.has(nKey)) continue;

        const baseCost = BIOMES[nb.biome]?.moveCost ?? 2.0;
        if (!Number.isFinite(baseCost)) continue;

        const hasExistingRoad = cur.roads.includes(d);
        const riverPenalty = cur.rivers.includes(d) ? 0.6 : 0;
        const stepCost = baseCost * (hasExistingRoad ? 0.32 : 1.0) + riverPenalty;
        const tentativeG = (gScore.get(currentKey) ?? Infinity) + stepCost;

        if (tentativeG < (gScore.get(nKey) ?? Infinity)) {
          cameFrom.set(nKey, { prevKey: currentKey, dir: d });
          gScore.set(nKey, tentativeG);
          open.set(nKey, tentativeG + hexDistance(nq, nr, goal.wq, goal.wr) * 0.9);
        }
      }
    }

    if (!found) continue;
    let traceKey = goalKey;
    while (cameFrom.has(traceKey)) {
      const { prevKey, dir } = cameFrom.get(traceKey);
      const prevCell = cells[prevKey];
      const nextCell = cells[traceKey];
      const opp = oppositeDir(dir);
      if (!prevCell.roads.includes(dir)) prevCell.roads.push(dir);
      if (!nextCell.roads.includes(opp)) nextCell.roads.push(opp);
      traceKey = prevKey;
    }
  }
}

/**
 * Generate a complete West Marches Overworld state `{ world, cells }`.
 */
export function generateWorldData({
  seed = "MarchesSauvages",
  cols = 25,
  rows = 19,
  preset = "frontier",
  poiDensity = 1.0,
  hubName = "Bastion d'Avant-Garde",
  hexSize = DEFAULT_HEX_SIZE
} = {}) {
  const samplers = makeFieldSamplers(seed);
  // Start hub near visual center; i=Math.floor(rows/2)+1, j=Math.floor(cols/2)+1
  const hubOffset = {
    i: Math.floor(rows / 2) + 1,
    j: Math.floor(cols / 2) + 1
  };

  const cells = {};
  for (let i = 1; i <= rows; i++) {
    for (let j = 1; j <= cols; j++) {
      const { wq, wr } = offsetToWorldAxial(i, j, hubOffset);
      cells[cellKey(wq, wr)] = evaluateWorldTerrain(samplers, wq, wr, preset);
    }
  }

  // Starting Hub Bastion at (0,0)
  cells["0,0"].poi = makePoiRecord("hub_bastion", hubName, cells["0,0"].biome, 0, 0, samplers.baseSeed, 0);
  cells["0,0"].locked = true;
  cells["0,0"].explored = true;

  generateHydrology(cells, samplers.baseSeed);
  assignPoisToCells(cells, samplers.baseSeed, poiDensity);
  generateRoads(cells);

  return {
    world: {
      seed: String(seed),
      cols,
      rows,
      preset,
      poiDensity: Number(poiDensity) || 1.0,
      hubName: String(hubName || "Bastion d'Avant-Garde"),
      hexSize,
      hubOffset
    },
    cells
  };
}

/**
 * Hybrid Seeded Expansion:
 * Expands the grid by +6 rows/cols in `direction` ("north" | "south" | "west" | "east" | "all").
 * Because EXPAND_STEP = 6 is EVEN, row stagger parity is 100% invariant and zero existing POIs or edits are lost!
 */
export function expandWorldData(state, direction) {
  const world = structuredClone(state.world);
  const cells = structuredClone(state.cells);
  const samplers = makeFieldSamplers(world.seed);
  const step = EXPAND_STEP;

  const oldHubPixel = hexCenterPixel(world.hubOffset.i, world.hubOffset.j, world.hexSize);

  let addNorth = 0, addSouth = 0, addWest = 0, addEast = 0;
  if (direction === "north" || direction === "all") addNorth = step;
  if (direction === "south" || direction === "all") addSouth = step;
  if (direction === "west" || direction === "all") addWest = step;
  if (direction === "east" || direction === "all") addEast = step;

  world.rows += addNorth + addSouth;
  world.cols += addWest + addEast;
  world.hubOffset = {
    i: world.hubOffset.i + addNorth,
    j: world.hubOffset.j + addWest
  };

  const newHubPixel = hexCenterPixel(world.hubOffset.i, world.hubOffset.j, world.hexSize);
  const shiftDelta = {
    dx: newHubPixel.x - oldHubPixel.x,
    dy: newHubPixel.y - oldHubPixel.y
  };

  const newKeys = [];
  for (let i = 1; i <= world.rows; i++) {
    for (let j = 1; j <= world.cols; j++) {
      const { wq, wr } = offsetToWorldAxial(i, j, world.hubOffset);
      const key = cellKey(wq, wr);
      if (!cells[key]) {
        const cell = evaluateWorldTerrain(samplers, wq, wr, world.preset);
        cell.explored = false; // New frontier starts under Fog of War
        cells[key] = cell;
        newKeys.push(key);
      }
    }
  }

  generateHydrology(cells, samplers.baseSeed, newKeys);
  const newPoiKeys = assignPoisToCells(cells, samplers.baseSeed, world.poiDensity, newKeys);
  if (newPoiKeys.length) {
    generateRoads(cells, new Set(newPoiKeys));
  }

  return {
    state: { world, cells },
    shiftDelta,
    addedCount: newKeys.length
  };
}

/**
 * Regenerate a local radius around (centerQ, centerR), strictly preserving any cell with `locked === true`!
 */
export function regenerateLocalZone(state, centerQ, centerR, radius = 2, salt = Date.now()) {
  const world = structuredClone(state.world);
  const cells = structuredClone(state.cells);
  const samplers = makeFieldSamplers(`${world.seed}:${salt}`);
  const unlockedKeys = [];

  for (const [key, cell] of Object.entries(cells)) {
    if (hexDistance(cell.wq, cell.wr, centerQ, centerR) > radius) continue;
    if (cell.locked) continue;

    const wasExplored = Boolean(cell.explored);
    const fresh = evaluateWorldTerrain(samplers, cell.wq, cell.wr, world.preset, salt & 0xffff);
    fresh.explored = wasExplored;
    cells[key] = fresh;
    unlockedKeys.push(key);
  }

  if (unlockedKeys.length) {
    generateHydrology(cells, samplers.baseSeed, unlockedKeys);
    const newPois = assignPoisToCells(cells, samplers.baseSeed, world.poiDensity, unlockedKeys);
    if (newPois.length) {
      generateRoads(cells, new Set(newPois));
    }
  }

  return {
    state: { world, cells },
    regeneratedKeys: unlockedKeys
  };
}

/**
 * Helper to return sorted list of `{ i, j, wq, wr, cell }` for the current world grid.
 */
export function iterateWorldGrid(state) {
  const out = [];
  const { world, cells } = state;
  for (let i = 1; i <= world.rows; i++) {
    for (let j = 1; j <= world.cols; j++) {
      const { wq, wr } = offsetToWorldAxial(i, j, world.hubOffset);
      const cell = cells[cellKey(wq, wr)];
      if (cell) out.push({ i, j, wq, wr, cell, center: hexCenterPixel(i, j, world.hexSize) });
    }
  }
  return out;
}

export function getCellAtOffset(state, i, j) {
  const { wq, wr } = offsetToWorldAxial(i, j, state.world.hubOffset);
  return state.cells[cellKey(wq, wr)] ?? null;
}

export function getOffsetForAxial(state, wq, wr) {
  return worldAxialToOffset(wq, wr, state.world.hubOffset);
}
