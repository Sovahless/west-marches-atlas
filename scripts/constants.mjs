/**
 * West Marches Atlas — Constants, Biomes, POIs & Exact Foundry v14 HEXODDR Math
 *
 * Grid math matches Foundry VTT v14 `common/grid/hexagonal.mjs` (`columns = false, even = false` -> GRID_TYPES.HEXODDR = 2):
 *   - sizeX = size
 *   - sizeY = size * (2 / Math.sqrt(3))
 *   - offsetToCube(i, j): r = i, q = j - ((i - (i & 1)) >> 1), s = -q - r
 *   - cubeToOffset(q, r): i = r, j = q + ((r - (r & 1)) >> 1)
 *   - getCenterPoint(i, j):
 *       isOddRow = (i & 1) !== 0  // odd row index i (1,3,5...) shifts right by +0.5*sizeX
 *       x = (j + (isOddRow ? 0.5 : 0)) * size
 *       y = (2 / Math.sqrt(3)) * (0.75 * i + 0.5) * size
 */

export const MODULE_ID = "west-marches-atlas";
export const SOCKET_NAME = `module.${MODULE_ID}`;
export const ASSET_ROOT = `modules/${MODULE_ID}/assets`;

export const DEFAULT_HEX_SIZE = 180;
export const EXPAND_STEP = 6; // Even integer keeps HEXODDR row stagger parity invariant!

export const SQRT3 = Math.sqrt(3);
export const TWO_OVER_SQRT3 = 2 / SQRT3;

/**
 * Pointy-top 6 directions ordered clockwise starting from North-East (angle -60 deg).
 * Verified against HEXODDR getCenterPoint neighbors.
 */
export const HEX_DIRS = [
  { id: "NE", label: "Nord-Est", dq: 1, dr: -1, angleDeg: -60 },
  { id: "E", label: "Est", dq: 1, dr: 0, angleDeg: 0 },
  { id: "SE", label: "Sud-Est", dq: 0, dr: 1, angleDeg: 60 },
  { id: "SW", label: "Sud-Ouest", dq: -1, dr: 1, angleDeg: 120 },
  { id: "W", label: "Ouest", dq: -1, dr: 0, angleDeg: 180 },
  { id: "NW", label: "Nord-Ouest", dq: 0, dr: -1, angleDeg: -120 }
];

export const BIOMES = {
  deep_ocean: {
    id: "deep_ocean",
    label: "Océan Profond",
    color: "#14385c",
    moveCost: Infinity,
    isWater: true,
    battlemapGround: "ground_deep_ocean.webp",
    scatterProps: []
  },
  coast: {
    id: "coast",
    label: "Eaux Côtières",
    color: "#2b8a9c",
    moveCost: 4.5,
    isWater: true,
    battlemapGround: "ground_coast.webp",
    scatterProps: ["boulder_cluster"]
  },
  plains: {
    id: "plains",
    label: "Plaines",
    color: "#7ca84c",
    moveCost: 1.0,
    isWater: false,
    battlemapGround: "ground_plains.webp",
    scatterProps: ["tree_oak", "boulder_cluster"]
  },
  forest: {
    id: "forest",
    label: "Forêt Dense",
    color: "#36733b",
    moveCost: 2.0,
    isWater: false,
    battlemapGround: "ground_forest_floor.webp",
    scatterProps: ["tree_oak", "boulder_cluster"]
  },
  taiga: {
    id: "taiga",
    label: "Taïga Boréale",
    color: "#2c584e",
    moveCost: 2.4,
    isWater: false,
    battlemapGround: "ground_taiga.webp",
    scatterProps: ["tree_pine", "boulder_cluster"]
  },
  hills: {
    id: "hills",
    label: "Collines Rocheuses",
    color: "#88844c",
    moveCost: 1.9,
    isWater: false,
    battlemapGround: "ground_hills.webp",
    scatterProps: ["boulder_cluster", "tree_oak"]
  },
  mountains: {
    id: "mountains",
    label: "Montagnes",
    color: "#6b6e75",
    moveCost: 5.5,
    isWater: false,
    battlemapGround: "ground_mountains.webp",
    scatterProps: ["boulder_cluster"]
  },
  snow_peaks: {
    id: "snow_peaks",
    label: "Pics Enneigés",
    color: "#cbd5e1",
    moveCost: 6.2,
    isWater: false,
    battlemapGround: "ground_snow_peaks.webp",
    scatterProps: ["boulder_cluster", "tree_pine"]
  },
  swamp: {
    id: "swamp",
    label: "Marais Putride",
    color: "#4a5c39",
    moveCost: 3.6,
    isWater: false,
    battlemapGround: "ground_swamp.webp",
    scatterProps: ["dead_tree_swamp", "boulder_cluster"]
  },
  desert: {
    id: "desert",
    label: "Désert Aride",
    color: "#d49b4b",
    moveCost: 2.2,
    isWater: false,
    battlemapGround: "ground_desert.webp",
    scatterProps: ["boulder_cluster"]
  },
  badlands: {
    id: "badlands",
    label: "Terres Volcaniques",
    color: "#6b3123",
    moveCost: 3.0,
    isWater: false,
    battlemapGround: "ground_badlands.webp",
    scatterProps: ["boulder_cluster", "dead_tree_swamp"]
  },
  corrupted: {
    id: "corrupted",
    label: "Terres Corrompues",
    color: "#5b2d7a",
    moveCost: 3.4,
    isWater: false,
    battlemapGround: "ground_corrupted.webp",
    scatterProps: ["dead_tree_swamp", "stone_pillar", "boulder_cluster"]
  }
};

export const BIOME_LIST = Object.values(BIOMES);

export const POIS = {
  hub_bastion: {
    id: "hub_bastion",
    label: "Bastion (Hub)",
    icon: `${ASSET_ROOT}/pois/hub_bastion.webp`,
    biomes: ["plains", "hills"],
    minDist: 0,
    maxDist: 0
  },
  village: {
    id: "village",
    label: "Village Frontalier",
    icon: `${ASSET_ROOT}/pois/village.webp`,
    biomes: ["plains", "hills", "coast", "forest"],
    minDist: 2,
    maxDist: 99
  },
  camp: {
    id: "camp",
    label: "Campement",
    icon: `${ASSET_ROOT}/pois/camp.webp`,
    biomes: ["plains", "forest", "taiga", "hills", "desert", "coast"],
    minDist: 2,
    maxDist: 99
  },
  watchtower: {
    id: "watchtower",
    label: "Tour de Guet",
    icon: `${ASSET_ROOT}/pois/watchtower.webp`,
    biomes: ["hills", "mountains", "plains", "taiga"],
    minDist: 2,
    maxDist: 99
  },
  ruins: {
    id: "ruins",
    label: "Ruines Anciennes",
    icon: `${ASSET_ROOT}/pois/ruins.webp`,
    biomes: ["forest", "hills", "plains", "swamp", "desert", "corrupted", "taiga"],
    minDist: 3,
    maxDist: 99
  },
  dungeon_cave: {
    id: "dungeon_cave",
    label: "Grotte / Donjon",
    icon: `${ASSET_ROOT}/pois/dungeon_cave.webp`,
    biomes: ["mountains", "hills", "badlands", "snow_peaks", "taiga", "swamp"],
    minDist: 3,
    maxDist: 99
  },
  shrine: {
    id: "shrine",
    label: "Sanctuaire Mystique",
    icon: `${ASSET_ROOT}/pois/shrine.webp`,
    biomes: ["forest", "taiga", "snow_peaks", "corrupted", "swamp", "desert", "plains"],
    minDist: 3,
    maxDist: 99
  },
  lair: {
    id: "lair",
    label: "Antre de Monstre",
    icon: `${ASSET_ROOT}/pois/lair.webp`,
    biomes: ["mountains", "badlands", "corrupted", "swamp", "snow_peaks", "desert"],
    minDist: 4,
    maxDist: 99
  }
};

export const POI_LIST = Object.values(POIS);

export function cellKey(wq, wr) {
  return `${wq},${wr}`;
}

export function parseCellKey(key) {
  const [q, r] = String(key).split(",").map(Number);
  return { wq: q, wr: r };
}

export function hexDistance(q1, r1, q2 = 0, r2 = 0) {
  const dq = q1 - q2;
  const dr = r1 - r2;
  const ds = -(q1 + r1) - -(q2 + r2);
  return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(ds));
}

export function offsetToCubeOddR(i, j) {
  const r = i;
  const q = j - ((i - (i & 1)) >> 1);
  return { q, r, s: -q - r };
}

export function cubeToOffsetOddR(q, r) {
  const i = r;
  const j = q + ((r - (r & 1)) >> 1);
  return { i, j };
}

export function hexCenterPixel(i, j, size = DEFAULT_HEX_SIZE) {
  const isOddRow = (i & 1) !== 0;
  return {
    x: (j + (isOddRow ? 0.5 : 0)) * size,
    y: TWO_OVER_SQRT3 * (0.75 * i + 0.5) * size
  };
}

export function hexEdgeMidpoint(cx, cy, size, dirIdx) {
  const rad = (HEX_DIRS[dirIdx].angleDeg * Math.PI) / 180;
  const r = size * 0.5;
  return {
    x: cx + Math.cos(rad) * r,
    y: cy + Math.sin(rad) * r
  };
}

export function hexJunctionPoint(cx, cy, wq, wr, size, hasPoi = false, salt = 0) {
  if (hasPoi) return { x: cx, y: cy };
  let h = (Math.imul(wq | 0, 374761393) ^ Math.imul(wr | 0, 668265263) ^ Math.imul(salt | 0, 2147483647)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  const u1 = ((h & 0xffff) / 65535) * 2 - 1;
  const u2 = (((h >>> 16) & 0xffff) / 65535) * 2 - 1;
  const jitter = size * 0.14;
  return {
    x: cx + u1 * jitter,
    y: cy + u2 * jitter
  };
}

export function computeOverworldDimensions(cols, rows, size = DEFAULT_HEX_SIZE) {
  const sizeX = size;
  const sizeY = size * TWO_OVER_SQRT3;
  return {
    sizeX,
    sizeY,
    width: Math.ceil((cols + 2) * sizeX),
    height: Math.ceil(((rows + 2) * 0.75 + 0.5) * sizeY)
  };
}

export function hexVertices(cx, cy, size = DEFAULT_HEX_SIZE) {
  const hw = size * 0.5;
  const hh = size * TWO_OVER_SQRT3 * 0.5;
  return [
    { x: cx, y: cy - hh },
    { x: cx + hw, y: cy - hh * 0.5 },
    { x: cx + hw, y: cy + hh * 0.5 },
    { x: cx, y: cy + hh },
    { x: cx - hw, y: cy + hh * 0.5 },
    { x: cx - hw, y: cy - hh * 0.5 }
  ];
}

export function worldAxialToOffset(wq, wr, hubOffset) {
  const hubCube = offsetToCubeOddR(hubOffset.i, hubOffset.j);
  return cubeToOffsetOddR(hubCube.q + wq, hubCube.r + wr);
}

export function offsetToWorldAxial(i, j, hubOffset) {
  const hubCube = offsetToCubeOddR(hubOffset.i, hubOffset.j);
  const c = offsetToCubeOddR(i, j);
  return { wq: c.q - hubCube.q, wr: c.r - hubCube.r };
}

/**
 * Exact pointy-top pixel -> HEXODDR offset rounding (matches Foundry v14 HexagonalGrid#pointToCube + cubeRound + cubeToOffset).
 */
export function pixelToOffsetOddR(x, y, size = DEFAULT_HEX_SIZE) {
  const xs = x / size;
  const ys = y / size;
  const r = TWO_OVER_SQRT3 * ys - (2 / 3);
  const q = -0.5 * r + xs;
  const s = -q - r;

  let iq = Math.round(q);
  let ir = Math.round(r);
  let is = Math.round(s);
  const dq = Math.abs(iq - q);
  const dr = Math.abs(ir - r);
  const ds = Math.abs(is - s);

  if (dq > dr && dq > ds) iq = -ir - is;
  else if (dr > ds) ir = -iq - is;
  else is = -iq - ir;

  return cubeToOffsetOddR(iq | 0, ir | 0);
}

export function oppositeDir(dirIdx) {
  return (dirIdx + 3) % 6;
}

/**
 * Trace an adjacent-step hex line between (q0, r0) and (q1, r1) in axial coordinates.
 * Every consecutive pair in the returned array is guaranteed to have hexDistance === 1.
 */
export function traceHexLine(q0, r0, q1, r1) {
  const n = hexDistance(q0, r0, q1, r1);
  if (n === 0) return [{ wq: q0, wr: r0 }];

  const s0 = -q0 - r0;
  const s1 = -q1 - r1;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    // Tiny tie-break nudge avoids alternating ambiguity on hex edges
    const q = q0 + (q1 - q0) * t + 1e-6;
    const r = r0 + (r1 - r0) * t + 1e-6;
    const s = s0 + (s1 - s0) * t - 2e-6;

    let iq = Math.round(q);
    let ir = Math.round(r);
    let is = Math.round(s);
    const dq = Math.abs(iq - q);
    const dr = Math.abs(ir - r);
    const ds = Math.abs(is - s);
    if (dq > dr && dq > ds) iq = -ir - is;
    else if (dr > ds) ir = -iq - is;
    else is = -iq - ir;

    const prev = out[out.length - 1];
    if (!prev || prev.wq !== iq || prev.wr !== ir) {
      out.push({ wq: iq | 0, wr: ir | 0 });
    }
  }
  return out;
}
