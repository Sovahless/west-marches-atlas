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
    oceanAngle: ((baseSeed % 360) * Math.PI) / 180,
    elev: new Simplex2D((baseSeed + 101) >>> 0),
    ridge: new Simplex2D((baseSeed + 202) >>> 0),
    moist: new Simplex2D((baseSeed + 303) >>> 0),
    temp: new Simplex2D((baseSeed + 404) >>> 0),
    corr: new Simplex2D((baseSeed + 505) >>> 0),
    warpX: new Simplex2D((baseSeed + 606) >>> 0),
    warpY: new Simplex2D((baseSeed + 707) >>> 0)
  };
}

function pickDominantLandBiome(cells, cell, fallback = "plains") {
  const counts = {};
  let best = fallback;
  let bestCount = 0;
  for (const d of HEX_DIRS) {
    const nb = cells[cellKey(cell.wq + d.dq, cell.wr + d.dr)];
    if (!nb || BIOMES[nb.biome]?.isWater) continue;
    counts[nb.biome] = (counts[nb.biome] || 0) + 1;
    if (counts[nb.biome] > bestCount) {
      bestCount = counts[nb.biome];
      best = nb.biome;
    }
  }
  return best;
}

/**
 * Evaluate coherent macro-regional biome, elevation, moisture & temperature at infinite world axial (wq, wr).
 */
export function evaluateWorldTerrain(
  samplers,
  wq,
  wr,
  preset = "frontier",
  variantSalt = 0,
  climateStyle = "classic"
) {
  const { x, y } = axialToSpace(wq, wr);
  const dist = hexDistance(wq, wr, 0, 0);

  // Domain warping turns rigid grid bands into organic peninsulas, valleys & climate zones
  const wx = x + (samplers.warpX.fbm(x * 0.022, y * 0.022, 2, 2.0, 0.4) - 0.5) * 5.0;
  const wy = y + (samplers.warpY.fbm(x * 0.022 + 19.7, y * 0.022 - 31.4, 2, 2.0, 0.4) - 0.5) * 5.0;

  // Macro regional elevation & mountain spine ridges
  const elevBase = samplers.elev.fbm(wx * 0.028, wy * 0.028, 3, 2.0, 0.38);
  const ridgeVal = samplers.ridge.ridge(wx * 0.032, wy * 0.032, 2, 2.0, 0.38);
  let e = elevBase * 0.72 + ridgeVal * 0.28;

  // Geography preset shaping (coherent seas instead of inland puddles)
  if (preset === "frontier") {
    const rawProj = (wx * Math.cos(samplers.oceanAngle) + wy * Math.sin(samplers.oceanAngle)) / 18;
    const coastProj = Math.max(-0.95, Math.min(0.95, rawProj));
    e = e * 0.72 + 0.24 + coastProj * 0.28;
    if (rawProj > -0.35 && dist <= 20) e = Math.max(e, 0.37);
    if (dist <= 3) e = Math.max(e, 0.44);
  } else if (preset === "continent") {
    if (dist <= 18) {
      const radial = Math.min(1.25, dist / 14);
      e = e * 0.72 + 0.30 - 0.28 * radial * radial;
      if (dist <= 4) e = Math.max(e, 0.45);
    } else {
      const overseas = Math.min(1, (dist - 18) / 14);
      const homeSea = e * 0.72 + 0.30 - 0.28 * 1.5625;
      const farContinent = e * 0.82 + 0.08;
      e = homeSea * (1 - overseas) + farContinent * overseas;
    }
  } else if (preset === "archipelago") {
    const islandNoise = samplers.elev.fbm(wx * 0.042 + 14.3, wy * 0.042 - 7.1, 2, 2.0, 0.35);
    e = islandNoise * 0.78 + ridgeVal * 0.22 - 0.08;
    if (dist <= 2) e = Math.max(e, 0.44);
  } else if (preset === "inland") {
    e = Math.max(0.38, e * 0.78 + 0.24);
  }

  const m = samplers.moist.fbm(wx * 0.026 + 31.2, wy * 0.026 + 11.7, 3, 2.0, 0.36);
  const tRaw = samplers.temp.fbm(wx * 0.020 - 19.4, wy * 0.020 + 42.1, 2, 2.0, 0.35);
  const t = Math.max(0, Math.min(1, tRaw * 0.65 + 0.22 - wy * 0.016 - Math.max(0, e - 0.58) * 0.60));
  const c = samplers.corr.fbm(wx * 0.026 + 77.7, wy * 0.026 - 51.3, 2, 2.0, 0.35);

  if (wq === 0 && wr === 0) {
    e = 0.46;
  }

  let biome = "plains";
  if (e < 0.28) {
    biome = "deep_ocean";
  } else if (e < 0.36) {
    biome = "coast";
  } else {
    const isTemperate = climateStyle === "temperate";
    const isExotic = climateStyle === "exotic";
    const minCorrDist = isExotic ? 6 : 10;
    const corrThresh = isExotic ? 0.71 : 0.79;
    const minAridDist = isExotic ? 5 : 8;

    if (!isTemperate && dist >= minCorrDist && c > corrThresh && e > 0.38) {
      biome = "corrupted";
    } else if (!isTemperate && dist >= minAridDist && t > (isExotic ? 0.60 : 0.65) && m < (isExotic ? 0.38 : 0.34)) {
      biome = e > 0.56 ? "badlands" : "desert";
    } else if (e > 0.74) {
      biome = t < 0.42 ? "snow_peaks" : "mountains";
    } else if (e > 0.63) {
      biome = t < 0.28 ? "snow_peaks" : "mountains";
    } else if (e > 0.54) {
      biome = "hills";
    } else if ((e < 0.44 && m > 0.60 && t > 0.36) || (m > 0.69 && t > 0.38)) {
      biome = "swamp";
    } else if (t < 0.35) {
      biome = m > 0.35 ? "taiga" : "plains";
    } else if (m > 0.51) {
      biome = "forest";
    } else {
      biome = "plains";
    }
  }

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
 * 2-Pass Regional Biome Coherence Filter:
 * - Absorbs tiny inland coast/ocean puddles and builds clean 1-hex coastal shelves hugging seas
 * - Removes isolated 1-hex biome confetti and impossible hot/frozen climate clashes
 * - Strictly preserves locked cells & Bastion (0,0)
 */
export function smoothRegionalBiomes(cells, { preset = "frontier", targetKeys = null } = {}) {
  const keySet = targetKeys ? new Set(targetKeys) : null;
  const iterKeys = keySet ? Array.from(keySet) : Object.keys(cells);
  const canMutate = (k, cell) => Boolean(cell) && (!keySet || keySet.has(k)) && !cell.locked && !(cell.wq === 0 && cell.wr === 0);

  // Pass A: Heal small inland water puddles & shape clean coastal shelves
  const visitedWater = new Set();
  for (const startKey of iterKeys) {
    const startCell = cells[startKey];
    if (!startCell || visitedWater.has(startKey) || !BIOMES[startCell.biome]?.isWater) continue;
    const queue = [startKey];
    const comp = [];
    let touchesBorder = false;
    visitedWater.add(startKey);

    while (queue.length) {
      const k = queue.shift();
      const c = cells[k];
      comp.push({ key: k, cell: c });
      let neighborCount = 0;
      for (const d of HEX_DIRS) {
        const nk = cellKey(c.wq + d.dq, c.wr + d.dr);
        const nb = cells[nk];
        if (!nb) continue;
        neighborCount++;
        if (BIOMES[nb.biome]?.isWater && !visitedWater.has(nk)) {
          visitedWater.add(nk);
          queue.push(nk);
        }
      }
      if (neighborCount < 6) touchesBorder = true;
    }

    const minSeaSize = preset === "archipelago" ? 3 : 6;
    if ((!touchesBorder && comp.length < minSeaSize) || comp.length < 3) {
      for (const { key, cell } of comp) {
        if (!canMutate(key, cell)) continue;
        cell.elevation = Math.max(cell.elevation ?? 0.39, 0.39);
        cell.biome = (cell.moisture ?? 0.5) > 0.56 ? "swamp" : ((cell.moisture ?? 0.5) > 0.48 ? "forest" : "plains");
      }
    }
  }

  for (const k of iterKeys) {
    const cell = cells[k];
    if (!canMutate(k, cell) || !BIOMES[cell.biome]?.isWater) continue;
    let touchesLand = false;
    for (const d of HEX_DIRS) {
      const nb = cells[cellKey(cell.wq + d.dq, cell.wr + d.dr)];
      if (nb && !BIOMES[nb.biome]?.isWater) {
        touchesLand = true;
        break;
      }
    }
    if (touchesLand) cell.biome = "coast";
    else cell.biome = (cell.elevation ?? 0.25) < 0.32 ? "deep_ocean" : "coast";
  }

  // Pass B: 2-pass anti-confetti & ecotone clash filter (scoped to iterKeys + 1-ring read snapshot when targeted)
  const HOT_ARID = new Set(["desert", "badlands"]);
  const COLD_WET = new Set(["snow_peaks", "taiga", "swamp", "forest"]);
  let scopeKeys = iterKeys;
  if (keySet) {
    const scopeSet = new Set(iterKeys);
    for (const k of iterKeys) {
      const c = cells[k];
      if (!c) continue;
      for (const d of HEX_DIRS) {
        const nk = cellKey(c.wq + d.dq, c.wr + d.dr);
        if (cells[nk]) scopeSet.add(nk);
      }
    }
    scopeKeys = Array.from(scopeSet);
  }

  for (let pass = 0; pass < 2; pass++) {
    const snap = new Map();
    for (const sk of scopeKeys) {
      if (cells[sk]) snap.set(sk, cells[sk].biome);
    }

    for (const k of iterKeys) {
      const cell = cells[k];
      if (!canMutate(k, cell)) continue;
      const curBiome = snap.get(k);
      if (BIOMES[curBiome]?.isWater) continue;

      const landCounts = {};
      let touchesWater = false;
      let touchesColdWet = false;
      let topBiome = null;
      let topCount = 0;

      for (const d of HEX_DIRS) {
        const nb = cells[cellKey(cell.wq + d.dq, cell.wr + d.dr)];
        if (!nb) continue;
        const nbBiome = snap.get(cellKey(nb.wq, nb.wr));
        if (BIOMES[nbBiome]?.isWater) {
          touchesWater = true;
          continue;
        }
        landCounts[nbBiome] = (landCounts[nbBiome] || 0) + 1;
        if (COLD_WET.has(nbBiome)) touchesColdWet = true;
        if (landCounts[nbBiome] > topCount) {
          topCount = landCounts[nbBiome];
          topBiome = nbBiome;
        }
      }

      if (!topBiome) continue;
      const sameCount = landCounts[curBiome] || 0;
      let nextBiome = curBiome;

      if (curBiome === "snow_peaks" && (landCounts.snow_peaks || 0) === 0 && (landCounts.mountains || 0) < 2) {
        nextBiome = "mountains";
      } else if (curBiome === "mountains" && ((landCounts.mountains || 0) + (landCounts.snow_peaks || 0)) === 0 && (landCounts.hills || 0) < 2) {
        nextBiome = "hills";
      } else if ((curBiome === "mountains" || curBiome === "snow_peaks") && touchesWater && ((landCounts.mountains || 0) + (landCounts.snow_peaks || 0)) < 2) {
        nextBiome = "hills";
      } else if (curBiome === "corrupted" && (landCounts.corrupted || 0) < 2) {
        nextBiome = topBiome === "corrupted" ? "hills" : topBiome;
      } else if (curBiome === "badlands" && ((landCounts.badlands || 0) + (landCounts.desert || 0)) < 2) {
        nextBiome = "hills";
      } else if (curBiome === "desert" && ((landCounts.desert || 0) + (landCounts.badlands || 0)) < 2) {
        nextBiome = "plains";
      }

      if (HOT_ARID.has(nextBiome) && touchesColdWet) {
        nextBiome = (cell.elevation ?? 0.5) > 0.52 ? "hills" : "plains";
      }

      const finalSameCount = landCounts[nextBiome] || 0;
      if ((finalSameCount === 0 && topCount >= 2) || topCount >= 4) {
        nextBiome = topBiome;
      }

      // Avoid putting corrupted/desert back onto Bastion-adjacent ring or impossible clashes during majority adoption
      if (HOT_ARID.has(nextBiome) && touchesColdWet) {
        nextBiome = (cell.elevation ?? 0.5) > 0.52 ? "hills" : "plains";
      }

      cell.biome = nextBiome;
    }
  }
}

/**
 * Trace downhill rivers from wet highlands to coasts/oceans (or >=3-hex swamp basins).
 * Builds candidate path before committing so short 1-2 hex dry-land stubs are discarded cleanly.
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
    const steps = [];
    let reachedWater = false;
    let joinedRiver = false;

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

      if (!bestNext) break;

      steps.push({ from: cur, to: bestNext, dir: bestDir, opp: oppositeDir(bestDir) });
      if (BIOMES[bestNext.biome]?.isWater) {
        reachedWater = true;
        break;
      }
      if (bestNext.rivers?.length) {
        joinedRiver = true;
        break;
      }
      cur = bestNext;
      visited.add(cellKey(cur.wq, cur.wr));
    }

    if (!reachedWater && !joinedRiver && steps.length < 3) continue;

    for (const { from, to, dir, opp } of steps) {
      from.rivers = from.rivers || [];
      to.rivers = to.rivers || [];
      if (!from.rivers.includes(dir)) from.rivers.push(dir);
      if (!to.rivers.includes(opp)) to.rivers.push(opp);
      if (to.biome === "desert" && !to.locked) to.biome = "plains";
    }

    if (!reachedWater && !joinedRiver && steps.length >= 3) {
      const endCell = steps[steps.length - 1].to;
      if (!endCell.locked && !BIOMES[endCell.biome]?.isWater && !endCell.poi) {
        endCell.biome = "swamp";
      }
    }
  }
}

/**
 * Enforce strict bidirectional edge symmetry on `roads` & `rivers` and prune dry-land orphan river stubs.
 * Preserves cross-border seams connected to `externalCells` (adjacent Atlas regions).
 */
export function sanitizeCellNetworks(cells, { pruneHalfEdges = true, externalCells = null } = {}) {
  const cleanProp = (prop) => {
    for (const cell of Object.values(cells)) {
      const arr = Array.isArray(cell[prop]) ? cell[prop] : [];
      const seen = new Set();
      cell[prop] = [];
      for (const d of arr) {
        if (Number.isInteger(d) && d >= 0 && d < 6 && !seen.has(d)) {
          seen.add(d);
          cell[prop].push(d);
        }
      }
    }
    for (const cell of Object.values(cells)) {
      cell[prop] = cell[prop].filter((d) => {
        const nKey = cellKey(cell.wq + HEX_DIRS[d].dq, cell.wr + HEX_DIRS[d].dr);
        const opp = oppositeDir(d);
        const nb = cells[nKey];
        if (!nb) {
          const extNb = externalCells?.[nKey];
          return Boolean(extNb && Array.isArray(extNb[prop]) && extNb[prop].includes(opp));
        }
        if (nb[prop].includes(opp)) return true;
        if (pruneHalfEdges) return false;
        nb[prop].push(opp);
        return true;
      });
    }
  };

  cleanProp("roads");
  cleanProp("rivers");

  // Prune disconnected <3-edge dry-land river fragments; pool >=3-edge inland river ends into swamp if dry
  const seenKeys = new Set();
  for (const [startKey, startCell] of Object.entries(cells)) {
    if (seenKeys.has(startKey) || !startCell.rivers?.length) continue;

    const queue = [startKey];
    const component = [];
    let edgeDoubleCount = 0;
    let touchesWaterOrSwamp = false;
    seenKeys.add(startKey);

    while (queue.length) {
      const k = queue.shift();
      const c = cells[k];
      component.push(c);
      if (BIOMES[c.biome]?.isWater || c.biome === "swamp") touchesWaterOrSwamp = true;
      for (const d of c.rivers) {
        edgeDoubleCount++;
        const nKey = cellKey(c.wq + HEX_DIRS[d].dq, c.wr + HEX_DIRS[d].dr);
        if (cells[nKey]) {
          if (!seenKeys.has(nKey)) {
            seenKeys.add(nKey);
            queue.push(nKey);
          }
        } else if (externalCells?.[nKey]) {
          const ext = externalCells[nKey];
          if (ext.rivers?.includes(oppositeDir(d)) || BIOMES[ext.biome]?.isWater || ext.biome === "swamp") {
            touchesWaterOrSwamp = true;
          }
        }
      }
    }

    const edgeCount = edgeDoubleCount / 2;
    const hasLockedCell = component.some((c) => c.locked);
    if (!touchesWaterOrSwamp && !hasLockedCell) {
      if (edgeCount < 3) {
        for (const c of component) c.rivers = [];
      } else {
        const lowest = component
          .filter((c) => !c.locked && !c.poi && !BIOMES[c.biome]?.isWater)
          .sort((a, b) => (a.elevation ?? 0.5) - (b.elevation ?? 0.5))[0];
        if (lowest) lowest.biome = "swamp";
      }
    }
  }
}

class MinHeap {
  constructor() {
    this.items = [];
  }
  get size() {
    return this.items.length;
  }
  push(key, f) {
    const arr = this.items;
    arr.push({ key, f });
    let i = arr.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (arr[p].f <= arr[i].f) break;
      const tmp = arr[p];
      arr[p] = arr[i];
      arr[i] = tmp;
      i = p;
    }
  }
  pop() {
    const arr = this.items;
    const top = arr[0];
    const last = arr.pop();
    if (arr.length > 0) {
      arr[0] = last;
      let i = 0;
      const n = arr.length;
      while (true) {
        let best = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < n && arr[l].f < arr[best].f) best = l;
        if (r < n && arr[r].f < arr[best].f) best = r;
        if (best === i) break;
        const tmp = arr[i];
        arr[i] = arr[best];
        arr[best] = tmp;
        i = best;
      }
    }
    return top;
  }
}

/**
 * Connect Hub (0,0) (or cross-border roads / region anchor in outer Atlas sectors) to POIs via binary-heap A* road network.
 */
export function generateRoads(cells, targetPoiKeys = null, { externalCells = null } = {}) {
  const anchors = [];
  const anchorKeys = new Set();
  const addAnchor = (c) => {
    if (!c) return;
    const ak = cellKey(c.wq, c.wr);
    if (!anchorKeys.has(ak)) {
      anchorKeys.add(ak);
      anchors.push(c);
    }
  };

  if (cells["0,0"]) addAnchor(cells["0,0"]);

  if (externalCells) {
    for (const c of Object.values(cells)) {
      if (!Number.isFinite(BIOMES[c.biome]?.moveCost)) continue;
      for (let d = 0; d < 6; d++) {
        const ext = externalCells[cellKey(c.wq + HEX_DIRS[d].dq, c.wr + HEX_DIRS[d].dr)];
        if (ext?.roads?.includes(oppositeDir(d))) {
          c.roads = c.roads || [];
          if (!c.roads.includes(d)) c.roads.push(d);
          addAnchor(c);
        }
      }
    }
  }

  if (anchors.length === 0) {
    let bestAnchor = null;
    let bestDist = Infinity;
    for (const c of Object.values(cells)) {
      if (!Number.isFinite(BIOMES[c.biome]?.moveCost)) continue;
      const d = hexDistance(c.wq, c.wr, 0, 0);
      if (d < bestDist) {
        bestDist = d;
        bestAnchor = c;
      }
    }
    if (bestAnchor) addAnchor(bestAnchor);
  }

  if (anchors.length === 0) return;

  const destinations = [];
  for (const [key, cell] of Object.entries(cells)) {
    if (!cell.poi || anchorKeys.has(key)) continue;
    if (targetPoiKeys && !targetPoiKeys.has(key)) continue;
    const t = cell.poi.type;
    let anchorDist = Infinity;
    for (const a of anchors) {
      const ad = hexDistance(cell.wq, cell.wr, a.wq, a.wr);
      if (ad < anchorDist) anchorDist = ad;
    }
    if (
      t === "village" ||
      t === "watchtower" ||
      (t === "camp" && anchorDist <= 11) ||
      (t === "ruins" && anchorDist <= 8) ||
      (t === "shrine" && anchorDist <= 7)
    ) {
      destinations.push({ cell, anchorDist });
    }
  }

  destinations.sort((a, b) => a.anchorDist - b.anchorDist);

  for (const { cell: goal } of destinations) {
    let startCell = anchors[0];
    let bestAnchorDist = hexDistance(goal.wq, goal.wr, startCell.wq, startCell.wr);
    for (let idx = 1; idx < anchors.length; idx++) {
      const ad = hexDistance(goal.wq, goal.wr, anchors[idx].wq, anchors[idx].wr);
      if (ad < bestAnchorDist) {
        bestAnchorDist = ad;
        startCell = anchors[idx];
      }
    }

    const startKey = cellKey(startCell.wq, startCell.wr);
    const goalKey = cellKey(goal.wq, goal.wr);
    const heap = new MinHeap();
    heap.push(startKey, 0);
    const cameFrom = new Map();
    const gScore = new Map([[startKey, 0]]);
    const closed = new Set();

    let found = false;
    while (heap.size > 0) {
      const { key: currentKey } = heap.pop();
      if (closed.has(currentKey)) continue;
      if (currentKey === goalKey) {
        found = true;
        break;
      }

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
          heap.push(nKey, tentativeG + hexDistance(nq, nr, goal.wq, goal.wr) * 0.9);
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
 * Generate a West Marches Overworld region `{ world, cells }` on an infinite global hex lattice.
 * Uses a 3-hex border halo so biomes, rivers, roads, and POIs stay seamless across adjacent Atlas regions.
 */
export function generateWorldData({
  seed = "MarchesSauvages",
  cols = 25,
  rows = 19,
  preset = "frontier",
  climateStyle = "classic",
  poiDensity = 1.0,
  hubName = "Bastion d'Avant-Garde",
  hexSize = DEFAULT_HEX_SIZE,
  atlasId = null,
  atlasName = null,
  regionX = 0,
  regionY = 0,
  sectorCols = null,
  sectorRows = null,
  baseHubOffset = null,
  neighborCells = null
} = {}) {
  const samplers = makeFieldSamplers(seed);
  const effSectorCols = sectorCols || cols;
  const effSectorRows = sectorRows || rows;
  const effBaseHubOffset = baseHubOffset
    ? { i: baseHubOffset.i, j: baseHubOffset.j }
    : {
        i: Math.floor(effSectorRows / 2) + 1,
        j: Math.floor(effSectorCols / 2) + 1
      };
  const hubOffset = {
    i: effBaseHubOffset.i - regionY * effSectorRows,
    j: effBaseHubOffset.j - regionX * effSectorCols
  };
  const effAtlasId = atlasId || samplers.baseSeed.toString(36);

  const HALO = 3;
  const workCells = {};
  const regionKeys = [];
  const regionKeySet = new Set();

  for (let i = 1 - HALO; i <= rows + HALO; i++) {
    for (let j = 1 - HALO; j <= cols + HALO; j++) {
      const { wq, wr } = offsetToWorldAxial(i, j, hubOffset);
      const key = cellKey(wq, wr);
      const inRegion = i >= 1 && i <= rows && j >= 1 && j <= cols;
      if (inRegion) {
        regionKeys.push(key);
        regionKeySet.add(key);
      }

      if (!inRegion && neighborCells?.[key]) {
        const cloned = structuredClone(neighborCells[key]);
        cloned.locked = true;
        workCells[key] = cloned;
      } else {
        workCells[key] = evaluateWorldTerrain(samplers, wq, wr, preset, 0, climateStyle);
      }
    }
  }

  // Starting Hub Bastion at (0,0) when this region contains the global origin
  if (workCells["0,0"]) {
    workCells["0,0"].poi = makePoiRecord("hub_bastion", hubName, workCells["0,0"].biome, 0, 0, samplers.baseSeed, 0);
    workCells["0,0"].locked = true;
    workCells["0,0"].explored = true;
  }

  smoothRegionalBiomes(workCells, { preset });
  generateHydrology(workCells, samplers.baseSeed);
  assignPoisToCells(workCells, samplers.baseSeed, poiDensity, regionKeys);

  const cells = {};
  for (const key of regionKeys) {
    cells[key] = workCells[key];
  }

  const haloExternalCells = {};
  for (const [k, c] of Object.entries(workCells)) {
    if (!regionKeySet.has(k)) {
      haloExternalCells[k] = neighborCells?.[k] ?? c;
    }
  }

  generateRoads(cells, null, { externalCells: neighborCells });
  sanitizeCellNetworks(cells, { externalCells: haloExternalCells });

  return {
    world: {
      seed: String(seed),
      atlasId: effAtlasId,
      atlasName: String(atlasName || "Les Marches Sauvages"),
      regionX,
      regionY,
      sectorCols: effSectorCols,
      sectorRows: effSectorRows,
      baseHubOffset: effBaseHubOffset,
      cols,
      rows,
      preset,
      climateStyle,
      poiDensity: Number(poiDensity) || 1.0,
      hubName: String(hubName || "Bastion d'Avant-Garde"),
      hexSize,
      hubOffset,
      gridSchemaVersion: 2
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
  if ((world.regionX ?? 0) === 0 && (world.regionY ?? 0) === 0) {
    world.sectorCols = world.cols;
    world.sectorRows = world.rows;
    world.baseHubOffset = { i: world.hubOffset.i, j: world.hubOffset.j };
  }

  const newHubPixel = hexCenterPixel(world.hubOffset.i, world.hubOffset.j, world.hexSize);
  const shiftDelta = {
    dx: newHubPixel.x - oldHubPixel.x,
    dy: newHubPixel.y - oldHubPixel.y
  };

  const climateStyle = world.climateStyle || "classic";
  const newKeys = [];
  for (let i = 1; i <= world.rows; i++) {
    for (let j = 1; j <= world.cols; j++) {
      const { wq, wr } = offsetToWorldAxial(i, j, world.hubOffset);
      const key = cellKey(wq, wr);
      if (!cells[key]) {
        const cell = evaluateWorldTerrain(samplers, wq, wr, world.preset, 0, climateStyle);
        cell.explored = false; // New frontier starts under Fog of War
        cells[key] = cell;
        newKeys.push(key);
      }
    }
  }

  if (newKeys.length) {
    smoothRegionalBiomes(cells, { preset: world.preset, targetKeys: newKeys });
  }
  generateHydrology(cells, samplers.baseSeed, newKeys);
  const newPoiKeys = assignPoisToCells(cells, samplers.baseSeed, world.poiDensity, newKeys);
  if (newPoiKeys.length) {
    generateRoads(cells, new Set(newPoiKeys));
  }
  sanitizeCellNetworks(cells);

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
  const climateStyle = world.climateStyle || "classic";
  const unlockedKeys = [];

  for (const [key, cell] of Object.entries(cells)) {
    if (hexDistance(cell.wq, cell.wr, centerQ, centerR) > radius) continue;
    if (cell.locked) continue;

    const wasExplored = Boolean(cell.explored);
    const fresh = evaluateWorldTerrain(samplers, cell.wq, cell.wr, world.preset, salt & 0xffff, climateStyle);
    fresh.explored = wasExplored;
    cells[key] = fresh;
    unlockedKeys.push(key);
  }

  if (unlockedKeys.length) {
    const unlockedSet = new Set(unlockedKeys);
    // Strip edges from untouched neighbors pointing into regenerated cells before re-routing
    for (const [k, cell] of Object.entries(cells)) {
      if (unlockedSet.has(k)) continue;
      for (const prop of ["roads", "rivers"]) {
        if (!cell[prop]?.length) continue;
        cell[prop] = cell[prop].filter((d) => {
          const nKey = cellKey(cell.wq + HEX_DIRS[d].dq, cell.wr + HEX_DIRS[d].dr);
          return !unlockedSet.has(nKey);
        });
      }
    }
    smoothRegionalBiomes(cells, { preset: world.preset, targetKeys: unlockedKeys });
    generateHydrology(cells, samplers.baseSeed, unlockedKeys);
    assignPoisToCells(cells, samplers.baseSeed, world.poiDensity, unlockedKeys);
    generateRoads(cells);
    sanitizeCellNetworks(cells);
  }

  return {
    state: { world, cells },
    regeneratedKeys: unlockedKeys
  };
}

/**
 * Re-evaluate unlocked cells on an existing world using macro-regional terrain + 2-pass smoothing
 * while preserving exploration state, locked cells, and any existing POIs / linked battlemaps.
 */
export function reorganizeWorldBiomes(state, climateStyle = "classic") {
  const world = structuredClone(state.world);
  const cells = structuredClone(state.cells);
  world.climateStyle = climateStyle || world.climateStyle || "classic";
  const samplers = makeFieldSamplers(world.seed);
  const unlockedKeys = [];

  for (const [key, oldCell] of Object.entries(cells)) {
    if (oldCell.locked || (oldCell.wq === 0 && oldCell.wr === 0)) continue;

    const fresh = evaluateWorldTerrain(samplers, oldCell.wq, oldCell.wr, world.preset, 0, world.climateStyle);
    fresh.explored = Boolean(oldCell.explored);
    fresh.battlemapSceneId = oldCell.battlemapSceneId ?? null;
    if (oldCell.poi) {
      fresh.poi = structuredClone(oldCell.poi);
      if (BIOMES[fresh.biome]?.isWater) {
        fresh.biome = "plains";
        fresh.elevation = Math.max(fresh.elevation, 0.42);
      }
    }
    cells[key] = fresh;
    unlockedKeys.push(key);
  }

  if (unlockedKeys.length) {
    const unlockedSet = new Set(unlockedKeys);
    for (const [k, cell] of Object.entries(cells)) {
      if (unlockedSet.has(k)) continue;
      for (const prop of ["roads", "rivers"]) {
        if (!cell[prop]?.length) continue;
        cell[prop] = cell[prop].filter((d) => {
          const nKey = cellKey(cell.wq + HEX_DIRS[d].dq, cell.wr + HEX_DIRS[d].dr);
          return !unlockedSet.has(nKey);
        });
      }
    }
    smoothRegionalBiomes(cells, { preset: world.preset, targetKeys: unlockedKeys });
    for (const key of unlockedKeys) {
      if (cells[key]?.poi && BIOMES[cells[key].biome]?.isWater) {
        cells[key].biome = "plains";
      }
    }
    generateHydrology(cells, samplers.baseSeed, unlockedKeys);
    generateRoads(cells);
    sanitizeCellNetworks(cells);
  }

  return {
    state: { world, cells },
    updatedCount: unlockedKeys.length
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
