/**
 * West Marches Atlas — Biome-Aware POI Placement, Procedural Lore & Journal/Note Sync
 */

import { BIOMES, POIS, cellKey, hexCenterPixel, hexDistance, worldAxialToOffset } from "../constants.mjs";
import { hashCoords, mulberry32 } from "./noise.mjs";

const NAME_PREFIXES = {
  hub_bastion: ["Bastion", "Fort", "Citadelle", "Avant-Poste", "Havre"],
  village: ["Val", "Bourg", "Hameau", "Clairière", "Port", "Combe"],
  camp: ["Camp", "Bivouac", "Halte", "Refuge", "Feu"],
  watchtower: ["Tour", "Guet", "Beffroi", "Vigie", "Échauguette"],
  ruins: ["Ruines", "Vestiges", "Colonnes", "Décombres", "Cité Brisée"],
  dungeon_cave: ["Gouffre", "Caverne", "Catacombes", "Crypte", "Souterrains"],
  shrine: ["Sanctuaire", "Autel", "Monolithe", "Cercle", "Stèle"],
  lair: ["Antre", "Tanière", "Nid", "Fosse", "Repaire"]
};

const BIOME_ADJECTIVES = {
  coast: ["des Brumes Salées", "du Récif d'Or", "de la Marée", "des Embruns"],
  plains: ["des Hautes Herbes", "du Vent Libre", "des Couronnes", "du Soleil Levant"],
  forest: ["d'Émeraude", "des Ramures", "du Chêne Ancien", "des Murmures Verts"],
  taiga: ["du Givre Sombre", "des Sapins Noirs", "du Vent du Nord", "de la Résine"],
  hills: ["de Bruyère", "des Cairn", "de Pierre-Claire", "des Crêtes"],
  mountains: ["de Granit", "des Cimes Fendues", "du Pic Gris", "des Éboulis"],
  snow_peaks: ["des Glaciers", "du Blizzard", "de Cristal Bleu", "du Sommet Blanc"],
  swamp: ["des Miasmes", "des Roseaux Noirs", "de la Tourbe", "des Feux Follets"],
  desert: ["des Dunes d'Ocre", "du Soleil Rouge", "des Sables Vifs", "du Mirage"],
  badlands: ["de Basalte", "des Cendres Chaudes", "de la Faille Ignée", "du Soufre"],
  corrupted: ["du Crépuscule", "de l'Ombre-Fiel", "de la Faille Pourpre", "des Épines Maudites"]
};

const RUMORS = [
  "Un vieux trappeur du Bastion jure y avoir vu des lumières étranges briller chaque nuit sans lune.",
  "Des marchands disparus avaient tracé une croix rouge près de cet endroit sur une carte tachée de vin.",
  "On dit qu'un ancien pacte y fut scellé il y a trois siècles — et que sa magie commence à se fissurer.",
  "Les éclaireurs rapportent que les bêtes sauvages évitent soigneusement les abords immédiats du lieu.",
  "Une prime a été affichée à la taverne pour quiconque en rapportera un relevé précis et la preuve qu'il est sûr."
];

const SECRETS = {
  hub_bastion: "Sous les fondations du bastion se trouve une vieille salle des cartes scellée par la Guilde des Fondateurs.",
  village: "Le chef du village verse secrètement un tribut hebdomadaire à une créature voisine pour protéger les récoltes.",
  camp: "Les occupants gardent un coffret verrouillé contenant l'ordre de mission d'une expédition rivale.",
  watchtower: "Le foyer au sommet de la tour s'allume de lui-même lorsqu'un mort-vivant ou fiélon approche à moins de 3 km.",
  ruins: "Une dalle pivotante sous l'arche effondrée mène à une chambre funéraire intacte protégée par un piège arcanique.",
  dungeon_cave: "Les galeries rejoignent un réseau souterrain plus vaste où repose une relique oubliée des premiers âges.",
  shrine: "Déposer une offrande de sang ou d'argent sur l'autel accorde une bénédiction temporaire… mais attire l'attention du gardien du lieu.",
  lair: "Le monstre régnant garde un trésor mêlé aux restes d'anciens aventuriers — dont une carte menant plus loin dans les Marches."
};

function dangerTierLabel(dist) {
  if (dist <= 2) return "Tier 1 — Frontière Proche (Niv. 1–3)";
  if (dist <= 5) return "Tier 2 — Terres Sauvages (Niv. 4–6)";
  if (dist <= 9) return "Tier 3 — Profondeurs Oubliées (Niv. 7–10)";
  return "Tier 4 — Confins Mortels (Niv. 11+)";
}

export function makePoiRecord(poiType, customName, biome, wq, wr, seedInt, dist) {
  const rng = mulberry32((seedInt ^ Math.imul(wq + 73, 9187) ^ Math.imul(wr + 131, 6133)) >>> 0);
  const prefs = NAME_PREFIXES[poiType] || ["Lieu"];
  const adjs = BIOME_ADJECTIVES[biome] || ["des Marches"];
  const autoName = `${prefs[Math.floor(rng() * prefs.length)]} ${adjs[Math.floor(rng() * adjs.length)]}`;
  const name = customName?.trim() || autoName;
  const rumor = RUMORS[Math.floor(rng() * RUMORS.length)];
  const secret = SECRETS[poiType] || SECRETS.ruins;

  return {
    type: poiType,
    name,
    dangerTier: dangerTierLabel(dist),
    rumor,
    secret,
    journalId: null,
    noteId: null
  };
}

/**
 * Populate POIs across cells using biome suitability and minimum hex spacing.
 */
export function assignPoisToCells(cells, seedInt, poiDensity = 1.0, targetKeys = null) {
  const keySet = targetKeys ? new Set(targetKeys) : null;
  const existingPoiCoords = [];
  for (const cell of Object.values(cells)) {
    if (cell.poi) existingPoiCoords.push({ wq: cell.wq, wr: cell.wr });
  }

  const assignedKeys = [];
  const sortedKeys = Object.keys(cells).sort();

  for (const key of sortedKeys) {
    if (keySet && !keySet.has(key)) continue;
    const cell = cells[key];
    if (cell.poi || cell.locked) continue;
    if (BIOMES[cell.biome]?.isWater) continue;

    const dist = hexDistance(cell.wq, cell.wr, 0, 0);
    if (dist < 2) continue;

    const chance = Math.min(0.45, 0.14 * poiDensity);
    const roll = hashCoords(seedInt, cell.wq, cell.wr, 443);
    if (roll > chance) continue;

    // Enforce Poisson minimum spacing (at least 2 hexes apart)
    const tooClose = existingPoiCoords.some((p) => hexDistance(cell.wq, cell.wr, p.wq, p.wr) < 2);
    if (tooClose) continue;

    const eligible = Object.values(POIS).filter((p) => {
      if (p.id === "hub_bastion") return false;
      if (!p.biomes.includes(cell.biome) || dist < p.minDist || dist > p.maxDist) return false;
      if (p.id === "village" && dist > 6 && hashCoords(seedInt, cell.wq, cell.wr, 557) >= 0.32) return false;
      if (p.id === "watchtower" && dist > 8 && hashCoords(seedInt, cell.wq, cell.wr, 563) >= 0.55) return false;
      return true;
    });
    if (!eligible.length) continue;

    const pickIdx = Math.floor(hashCoords(seedInt, cell.wq, cell.wr, 719) * eligible.length);
    const picked = eligible[pickIdx];
    cell.poi = makePoiRecord(picked.id, null, cell.biome, cell.wq, cell.wr, seedInt, dist);
    existingPoiCoords.push({ wq: cell.wq, wr: cell.wr });
    assignedKeys.push(key);
  }

  return assignedKeys;
}

async function ensureJournalFolder(name = "Atlas West Marches — Lieux") {
  let folder = game.folders?.find((f) => f.type === "JournalEntry" && f.name === name);
  if (!folder && game.user?.isGM) {
    folder = await Folder.create({ name, type: "JournalEntry", color: "#92400e", sorting: "a" });
  }
  return folder ?? null;
}

function buildJournalPagesData(cell, poi) {
  const biomeLabel = BIOMES[cell.biome]?.label || cell.biome;
  const poiDef = POIS[poi.type] || POIS.ruins;
  const explorerOwnership = cell.explored
    ? CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER
    : CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE;

  return [
    {
      name: "Notes des Explorateurs",
      type: "text",
      title: { show: true, level: 1 },
      text: {
        format: 1,
        content: `
          <p><strong>Type :</strong> ${foundry.utils.escapeHTML(poiDef.label)} &bull; <strong>Biome :</strong> ${foundry.utils.escapeHTML(biomeLabel)} &bull; <strong>Coordonnées :</strong> <code>(${cell.wq}, ${cell.wr})</code></p>
          <blockquote><p><strong>Rumeur du Bastion :</strong> ${foundry.utils.escapeHTML(poi.rumor)}</p></blockquote>
          <h3>Observations d'Expédition</h3>
          <p><em>Notez ici ce que votre groupe a découvert sur place, les périls rencontrés et les pistes vers les hexagones voisins…</em></p>
        `
      },
      ownership: { default: explorerOwnership }
    },
    {
      name: "Secrets du MJ",
      type: "text",
      title: { show: true, level: 1 },
      text: {
        format: 1,
        content: `
          <p><strong>Danger estimé :</strong> ${foundry.utils.escapeHTML(poi.dangerTier || "Variable")}</p>
          <p><strong>Vérité / Accroche :</strong> ${foundry.utils.escapeHTML(poi.secret)}</p>
          <hr>
          <p><em>Astuce MJ : Utilisez l'Inspecteur d'Hexagone West Marches sur (${cell.wq}, ${cell.wr}) pour générer la battlemap tactique liée en 1 clic !</em></p>
        `
      },
      ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE }
    }
  ];
}

/**
 * Create (on demand) the 2-page JournalEntry for a single POI hex when the GM inspects an unexplored POI.
 */
export async function ensurePoiJournal(scene, key) {
  if (!scene || !key || !game.user?.isGM) return null;
  const cells = foundry.utils.deepClone(scene.getFlag("west-marches-atlas", "cells"));
  const cell = cells?.[key];
  if (!cell?.poi) return null;

  const existing = cell.poi.journalId ? game.journal?.get(cell.poi.journalId) : null;
  if (existing) return existing;

  const folder = await ensureJournalFolder();
  const journal = await JournalEntry.create({
    name: cell.poi.name,
    folder: folder?.id ?? null,
    ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER },
    pages: buildJournalPagesData(cell, cell.poi),
    flags: {
      "west-marches-atlas": {
        sceneId: scene.id,
        wq: cell.wq,
        wr: cell.wr,
        poiType: cell.poi.type
      }
    }
  });
  cell.poi.journalId = journal.id;
  await scene.setFlag("west-marches-atlas", "cells", cells);
  return journal;
}

/**
 * Lazy & batched POI Journal + Note synchronizer:
 * - Only creates JournalEntries for EXPLORED POIs (or updates existing ones) in ONE batched createDocuments call!
 * - Undiscovered POIs create zero DB overhead during world generation or +6 expansions until discovered (or inspected).
 */
export async function syncWorldJournalsAndNotes(scene, state) {
  if (!scene || !state || !game.user?.isGM) return false;
  const { world, cells } = state;
  let flagsDirty = false;
  let folder = null;
  const getFolder = async () => {
    if (!folder) folder = await ensureJournalFolder();
    return folder;
  };

  // Pass 1: Collect explored POIs missing a JournalEntry and batch-create in 1 DB operation
  const missingEntries = [];
  for (const [key, cell] of Object.entries(cells)) {
    if (!cell.poi || !cell.explored) continue;
    const off = worldAxialToOffset(cell.wq, cell.wr, world.hubOffset);
    if (off.i < 1 || off.i > world.rows || off.j < 1 || off.j > world.cols) continue;
    const existing = cell.poi.journalId ? game.journal?.get(cell.poi.journalId) : null;
    if (!existing) {
      missingEntries.push({ key, cell });
    }
  }

  if (missingEntries.length) {
    const f = await getFolder();
    const payloads = missingEntries.map(({ cell }) => ({
      name: cell.poi.name,
      folder: f?.id ?? null,
      ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER },
      pages: buildJournalPagesData(cell, cell.poi),
      flags: {
        "west-marches-atlas": {
          sceneId: scene.id,
          wq: cell.wq,
          wr: cell.wr,
          poiType: cell.poi.type
        }
      }
    }));
    const createdJournals = await JournalEntry.createDocuments(payloads);
    for (let idx = 0; idx < createdJournals.length; idx++) {
      missingEntries[idx].cell.poi.journalId = createdJournals[idx].id;
      flagsDirty = true;
    }
  }

  // Pass 2: Sync existing Journal page ownership & Scene NoteDocuments in batches
  const desiredIcon = "icons/svg/book.svg";
  const desiredIconSize = 32;
  const noteCreates = [];
  const noteUpdates = [];
  const noteDeletes = [];

  for (const [key, cell] of Object.entries(cells)) {
    if (!cell.poi) continue;
    const poi = cell.poi;
    const off = worldAxialToOffset(cell.wq, cell.wr, world.hubOffset);
    if (off.i < 1 || off.i > world.rows || off.j < 1 || off.j > world.cols) continue;

    const journal = poi.journalId ? game.journal?.get(poi.journalId) : null;
    if (journal) {
      const explorerPage = journal.pages.find((p) => p.name === "Notes des Explorateurs");
      const desiredLevel = cell.explored
        ? CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER
        : CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE;
      if (explorerPage && explorerPage.ownership?.default !== desiredLevel) {
        await journal.updateEmbeddedDocuments("JournalEntryPage", [{
          _id: explorerPage.id,
          "ownership.default": desiredLevel
        }]).catch(() => {});
      }
    }

    const existingNote = poi.noteId ? scene.notes?.get(poi.noteId) : null;
    if (!cell.explored) {
      if (existingNote) {
        noteDeletes.push(existingNote.id);
        poi.noteId = null;
        flagsDirty = true;
      }
      continue;
    }

    if (!journal) continue;

    // Place a discreet 32px Journal book badge at the bottom-right corner so it never duplicates the baked medallion
    const center = hexCenterPixel(off.i, off.j, world.hexSize);
    const pinPos = { x: Math.round(center.x + world.hexSize * 0.23), y: Math.round(center.y + world.hexSize * 0.22) };

    if (!existingNote) {
      noteCreates.push({
        _cellKey: key,
        entryId: journal.id,
        pageId: journal.pages.find((p) => p.name === "Notes des Explorateurs")?.id ?? null,
        x: pinPos.x,
        y: pinPos.y,
        iconSize: desiredIconSize,
        text: poi.name,
        texture: { src: desiredIcon, anchorX: 0.5, anchorY: 0.5, fit: "contain" },
        fontSize: 18,
        textColor: "#fef3c7",
        textAnchor: CONST.TEXT_ANCHOR_POINTS.BOTTOM,
        flags: { "west-marches-atlas": { cellKey: key, kind: "poi" } }
      });
    } else if (
      existingNote.x !== pinPos.x ||
      existingNote.y !== pinPos.y ||
      existingNote.text !== poi.name ||
      existingNote.iconSize !== desiredIconSize ||
      existingNote.texture?.src !== desiredIcon
    ) {
      noteUpdates.push({
        _id: existingNote.id,
        x: pinPos.x,
        y: pinPos.y,
        iconSize: desiredIconSize,
        text: poi.name,
        "texture.src": desiredIcon
      });
    }
  }

  if (noteDeletes.length) {
    await scene.deleteEmbeddedDocuments("Note", noteDeletes).catch(() => {});
  }
  if (noteUpdates.length) {
    await scene.updateEmbeddedDocuments("Note", noteUpdates).catch(() => {});
  }
  if (noteCreates.length) {
    const cleanPayloads = noteCreates.map(({ _cellKey, ...rest }) => rest);
    const created = await scene.createEmbeddedDocuments("Note", cleanPayloads).catch((err) => {
      console.warn("West Marches Atlas | Could not create Note pins:", err);
      return [];
    });
    for (let idx = 0; idx < created.length; idx++) {
      const key = noteCreates[idx]._cellKey;
      if (cells[key]?.poi) {
        cells[key].poi.noteId = created[idx].id;
        flagsDirty = true;
      }
    }
  }

  if (flagsDirty) {
    await scene.setFlag("west-marches-atlas", "cells", cells);
  }
  return flagsDirty;
}
