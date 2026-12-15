/**
 * West Marches Atlas — Shared Bastion Board Store (Rumors, Expeditions & Guild Member Roster)
 *
 * Syncs world state via `bastionBoardData` world setting + GM-serialized socket actions
 * so players can inspect everyone's guild profile ("Qui est Qui"), organize expeditions,
 * write chronicles, and track Tavern rumors with zero coordinate spoilers.
 */

import { MODULE_ID, SOCKET_NAME, SQRT3, hexDistance } from "./constants.mjs";
import { cyrb128 } from "./generator/noise.mjs";

export const MEMBER_ROLES = {
  frontline: { id: "frontline", label: "Frontlane / Tank", icon: "fa-solid fa-shield-halved" },
  striker: { id: "striker", label: "Dégâts / Escarmouche", icon: "fa-solid fa-khanda" },
  support: { id: "support", label: "Soutien / Soins", icon: "fa-solid fa-hand-holding-medical" },
  caster: { id: "caster", label: "Magie / Contrôle", icon: "fa-solid fa-wand-sparkles" },
  scout: { id: "scout", label: "Éclaireur / Survie", icon: "fa-solid fa-compass" },
  face: { id: "face", label: "Diplomatie / Savoir", icon: "fa-solid fa-comments" }
};

export const MEMBER_STATUSES = {
  ready: { id: "ready", label: "Au Bastion (Disponible)", pillClass: "is-green" },
  expedition: { id: "expedition", label: "En Expédition", pillClass: "is-gold" },
  downtime: { id: "downtime", label: "Artisanat / Repos", pillClass: "" },
  unavailable: { id: "unavailable", label: "Convalescence / Absent", pillClass: "is-red" },
  fallen: { id: "fallen", label: "Tombé au Champ d'Honneur", pillClass: "is-red" }
};

export const RUMOR_STATUSES = {
  active: { id: "active", label: "Rumeur Active", pillClass: "is-gold" },
  verified: { id: "verified", label: "Lieu Localisé ✔", pillClass: "is-green" },
  resolved: { id: "resolved", label: "Résolue / Explorée", pillClass: "" },
  false: { id: "false", label: "Fausse Piste ✖", pillClass: "is-red" }
};

export const EXPEDITION_STATUSES = {
  recruiting: { id: "recruiting", label: "Recrutement Ouvert", pillClass: "is-green" },
  underway: { id: "underway", label: "En Route", pillClass: "is-gold" },
  completed: { id: "completed", label: "Terminée", pillClass: "" }
};

export const DEFAULT_BOARD_DATA = {
  rumors: [],
  expeditions: [],
  members: {}
};

let _boardQueue = Promise.resolve();
let _rosterSyncTimer = null;

function isResponsibleGM() {
  if (!game?.user?.isGM) return false;
  const activeGM = game.users?.activeGM;
  return activeGM ? activeGM.id === game.user.id : true;
}

export function normalizeBoardData(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    rumors: Array.isArray(src.rumors) ? structuredClone(src.rumors) : [],
    expeditions: Array.isArray(src.expeditions) ? structuredClone(src.expeditions) : [],
    members: src.members && typeof src.members === "object" ? structuredClone(src.members) : {}
  };
}

export function getBastionBoardData() {
  try {
    return normalizeBoardData(game?.settings?.get(MODULE_ID, "bastionBoardData"));
  } catch {
    return normalizeBoardData(DEFAULT_BOARD_DATA);
  }
}

export function computeTargetHash(atlasId, wq, wr) {
  return cyrb128(`rumor:${atlasId || "default"}:${wq}:${wr}`).toString(36);
}

export function computeRumorDirectionHint(wq, wr) {
  if (wq === 0 && wr === 0) return "Au Bastion (0, 0)";

  const dx = SQRT3 * (wq + wr * 0.5);
  const dy = 1.5 * wr;
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;

  // Screen/Canvas Y increases Southward: 0° = East, +90° = South, ±180° = West, -90° = North
  let dirLabel = "à l'Est";
  if (deg >= -22.5 && deg < 22.5) dirLabel = "à l'Est";
  else if (deg >= 22.5 && deg < 67.5) dirLabel = "au Sud-Est";
  else if (deg >= 67.5 && deg < 112.5) dirLabel = "au Sud";
  else if (deg >= 112.5 && deg < 157.5) dirLabel = "au Sud-Ouest";
  else if (deg >= 157.5 || deg < -157.5) dirLabel = "à l'Ouest";
  else if (deg >= -157.5 && deg < -112.5) dirLabel = "au Nord-Ouest";
  else if (deg >= -112.5 && deg < -67.5) dirLabel = "au Nord";
  else if (deg >= -67.5 && deg < -22.5) dirLabel = "au Nord-Est";

  const dist = hexDistance(wq, wr, 0, 0);
  const spread = Math.max(1, Math.round(dist * 0.22));
  const minD = Math.max(1, dist - spread);
  const maxD = dist + spread;
  return `À ~${minD}–${maxD} hexagones ${dirLabel} du Bastion`;
}

export function getSceneAtlasId(scene) {
  const world = scene?.getFlag?.(MODULE_ID, "world");
  if (!world) return null;
  return world.atlasId || cyrb128(String(world.seed || scene.id)).toString(36);
}

export function findHexByTargetHash(targetHash) {
  if (!targetHash) return null;
  for (const scene of game?.scenes ?? []) {
    if (!scene.getFlag?.(MODULE_ID, "isOverworld")) continue;
    const atlasId = getSceneAtlasId(scene);
    const cells = scene.getFlag?.(MODULE_ID, "cells");
    if (!atlasId || !cells) continue;
    for (const cell of Object.values(cells)) {
      if (computeTargetHash(atlasId, cell.wq, cell.wr) === targetHash) {
        return { scene, cell, wq: cell.wq, wr: cell.wr };
      }
    }
  }
  return null;
}

export function hasPublishedRumorForHex(atlasId, wq, wr) {
  if (!atlasId) return false;
  const hash = computeTargetHash(atlasId, wq, wr);
  const data = getBastionBoardData();
  return data.rumors.some((r) => r.targetHash === hash);
}

function stripHtmlExcerpt(html, maxLen = 220) {
  const text = String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  return text.length > maxLen ? `${text.slice(0, maxLen - 1).trimEnd()}…` : text;
}

/**
 * Extract a cross-player readable character snapshot (works in D&D 5e v6.1.2+ with generic fallback).
 */
export function extractCharacterSnapshot(actor) {
  if (!actor) return null;
  const items = Array.from(actor.items ?? []);
  const classes = items.filter((i) => i.type === "class");
  const subclasses = items.filter((i) => i.type === "subclass");

  const classParts = [];
  let classLevelSum = 0;
  for (const cls of classes) {
    const clsId = cls.system?.identifier;
    const sub = clsId ? subclasses.find((s) => s.system?.classIdentifier === clsId) : null;
    const lv = Number(cls.system?.levels) || 0;
    classLevelSum += lv;
    const label = sub ? `${cls.name} (${sub.name})` : cls.name;
    classParts.push(lv > 0 ? `${label} ${lv}` : label);
  }

  let classSummary = classParts.join(" / ");
  if (!classSummary && typeof actor.system?.details?.class === "string") {
    classSummary = actor.system.details.class;
  }

  const rawLevel = Number(actor.system?.details?.level);
  const level = Number.isFinite(rawLevel) && rawLevel > 0 ? rawLevel : (classLevelSum > 0 ? classLevelSum : null);

  const raceItem = items.find((i) => i.type === "race" || i.type === "species");
  const species =
    raceItem?.name ||
    actor.system?.details?.race?.name ||
    (typeof actor.system?.details?.race === "string" ? actor.system.details.race : "") ||
    "";

  const bgItem = items.find((i) => i.type === "background");
  const background =
    bgItem?.name ||
    (typeof actor.system?.details?.background === "string"
      ? actor.system.details.background
      : actor.system?.details?.background?.name || "") ||
    "";

  const owners = [];
  for (const u of globalThis.game?.users ?? []) {
    if (u.isGM) continue;
    const isLinkedChar = u.character?.id === actor.id;
    const isOwner = typeof actor.testUserPermission === "function"
      ? actor.testUserPermission(u, "OWNER")
      : Number(actor.ownership?.[u.id]) >= 3;
    if (isLinkedChar || isOwner) {
      owners.push({
        id: u.id,
        name: u.name,
        color: String(u.color || "#eab308")
      });
    }
  }

  const hasPlayerOwner = owners.length > 0 || Boolean(actor.hasPlayerOwner);
  const publicBioExcerpt = stripHtmlExcerpt(actor.system?.details?.biography?.public || "");

  return {
    actorId: actor.id,
    name: actor.name || "Aventurier",
    img: actor.img || actor.prototypeToken?.texture?.src || "icons/svg/mystery-man.svg",
    owners,
    hasPlayerOwner,
    level,
    classSummary: classSummary || "Aventurier",
    species,
    background,
    publicBioExcerpt
  };
}

function enqueueBoardOp(fn) {
  const next = _boardQueue.then(fn);
  _boardQueue = next.catch((err) => {
    console.error("West Marches Atlas | Bastion Board error:", err);
  });
  return next;
}

async function saveBoardDataIfChanged(nextData, prevJson = null) {
  const nextJson = JSON.stringify(nextData);
  if (prevJson !== null && nextJson === prevJson) return false;
  await game.settings.set(MODULE_ID, "bastionBoardData", nextData);
  return true;
}

export async function syncGuildRosterSnapshots() {
  if (!isResponsibleGM()) return false;
  return enqueueBoardOp(async () => {
    const data = getBastionBoardData();
    const prevJson = JSON.stringify(data);

    for (const actor of game.actors ?? []) {
      if (actor.type !== "character") continue;
      const snap = extractCharacterSnapshot(actor);
      if (!snap) continue;
      const existing = data.members[actor.id];
      if (!snap.hasPlayerOwner && !existing?.pinnedByGM) continue;

      data.members[actor.id] = {
        actorId: actor.id,
        title: existing?.title || "",
        role: existing?.role || "frontline",
        status: existing?.status || "ready",
        bio: existing?.bio || "",
        hidden: Boolean(existing?.hidden),
        pinnedByGM: Boolean(existing?.pinnedByGM),
        snapshot: snap
      };
    }

    // Prune deleted actors unless kept in the Memorial (fallen)
    for (const [actorId, entry] of Object.entries(data.members)) {
      if (!game.actors?.get(actorId) && entry?.status !== "fallen") {
        delete data.members[actorId];
      }
    }

    return saveBoardDataIfChanged(data, prevJson);
  });
}

export function scheduleRosterSync(delayMs = 350) {
  if (!isResponsibleGM()) return;
  clearTimeout(_rosterSyncTimer);
  _rosterSyncTimer = setTimeout(() => {
    syncGuildRosterSnapshots().catch(() => {});
  }, delayMs);
}

async function ensureExpeditionChronicleJournal() {
  let folder = game.folders?.find((f) => f.type === "JournalEntry" && f.name === "Atlas West Marches — Lieux");
  if (!folder && game.user?.isGM) {
    folder = await Folder.create({ name: "Atlas West Marches — Lieux", type: "JournalEntry", color: "#92400e", sorting: "a" });
  }

  let journal = game.journal?.find((j) => j.getFlag(MODULE_ID, "isExpeditionChronicle") === true) ?? null;
  if (!journal) {
    journal = await JournalEntry.create({
      name: "Chroniques des Expéditions — West Marches",
      folder: folder?.id ?? null,
      ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER },
      pages: [],
      flags: { [MODULE_ID]: { isExpeditionChronicle: true } }
    });
  }
  return journal;
}

async function archiveExpeditionReportToJournal(exp) {
  if (!exp?.report?.trim()) return null;
  const journal = await ensureExpeditionChronicleJournal();
  if (!journal) return null;

  const partyHtml = (exp.signups || [])
    .map((s) => `<li><strong>${foundry.utils.escapeHTML(s.charName)}</strong> (${foundry.utils.escapeHTML(s.classSummary || "")}${s.level ? ` Niv. ${s.level}` : ""}) — <em>${foundry.utils.escapeHTML(s.playerName || "")}</em></li>`)
    .join("");
  const reportParagraphs = String(exp.report)
    .split(/\r?\n+/)
    .filter((line) => line.trim())
    .map((line) => `<p>${foundry.utils.escapeHTML(line)}</p>`)
    .join("");

  const content = `
    <p><strong>Chef d'expédition :</strong> ${foundry.utils.escapeHTML(exp.leaderName || "Inconnu")}${exp.scheduledFor ? ` &bull; <strong>Date :</strong> ${foundry.utils.escapeHTML(exp.scheduledFor)}` : ""}${exp.targetLabel ? ` &bull; <strong>Objectif :</strong> ${foundry.utils.escapeHTML(exp.targetLabel)}` : ""}</p>
    <h3>Participants (${exp.signups?.length || 0})</h3>
    <ul>${partyHtml || "<li><em>Aucun participant enregistré</em></li>"}</ul>
    <h3>Rapport de Mission</h3>
    ${reportParagraphs}
  `;

  const existingPage = journal.pages.find((p) => p.getFlag(MODULE_ID, "expeditionId") === exp.id);
  const pageTitle = exp.scheduledFor ? `${exp.title} (${exp.scheduledFor})` : exp.title;
  if (existingPage) {
    await journal.updateEmbeddedDocuments("JournalEntryPage", [{
      _id: existingPage.id,
      name: pageTitle,
      "text.content": content
    }]).catch(() => {});
  } else {
    await journal.createEmbeddedDocuments("JournalEntryPage", [{
      name: pageTitle,
      type: "text",
      title: { show: true, level: 1 },
      text: { format: 1, content },
      ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER },
      flags: { [MODULE_ID]: { expeditionId: exp.id } }
    }]).catch(() => {});
  }

  return journal;
}

async function _applyActionAsGM(actionType, payload = {}, userId = null) {
  const user = game.users?.get(userId) || game.user;
  if (!user) return { ok: false, error: "Utilisateur introuvable." };

  return enqueueBoardOp(async () => {
    const data = getBastionBoardData();

    if (actionType === "addRumor") {
      const isPlayerTip = !user.isGM || Boolean(payload.isPlayerTip);
      const targetHash = payload.targetHash || null;
      if (targetHash && data.rumors.some((r) => r.targetHash === targetHash)) {
        return { ok: true, duplicate: true };
      }

      const status = user.isGM && payload.status && RUMOR_STATUSES[payload.status]
        ? payload.status
        : "active";

      const rumor = {
        id: foundry.utils.randomID(),
        title: String(payload.title || "Rumeur des Marches").trim().slice(0, 120),
        rumorText: String(payload.rumorText || "").trim().slice(0, 1500),
        directionHint: String(payload.directionHint || "").trim().slice(0, 140),
        biomeLabel: String(payload.biomeLabel || "").trim().slice(0, 80),
        dangerTier: String(payload.dangerTier || "").trim().slice(0, 80),
        reward: String(payload.reward || "").trim().slice(0, 140),
        sourceName: String(payload.sourceName || (isPlayerTip ? user.name : "Rumeur de Taverne")).trim().slice(0, 80),
        status,
        isPlayerTip,
        targetHash,
        coords: user.isGM && payload.coords ? payload.coords : null,
        authorId: user.id,
        authorName: user.name,
        createdAt: Date.now()
      };
      data.rumors.unshift(rumor);
      await saveBoardDataIfChanged(data);
      return { ok: true, rumor };
    }

    if (actionType === "updateRumorStatus") {
      if (!user.isGM) return { ok: false, error: "Réservé au MJ." };
      const r = data.rumors.find((item) => item.id === payload.rumorId);
      if (!r || !RUMOR_STATUSES[payload.status]) return { ok: false };
      r.status = payload.status;
      if (payload.status === "verified" && r.targetHash && !r.coords) {
        const hit = findHexByTargetHash(r.targetHash);
        if (hit) r.coords = { sceneId: hit.scene.id, wq: hit.wq, wr: hit.wr };
      }
      await saveBoardDataIfChanged(data);
      return { ok: true, rumor: r };
    }

    if (actionType === "deleteRumor") {
      const idx = data.rumors.findIndex((item) => item.id === payload.rumorId);
      if (idx < 0) return { ok: false };
      const target = data.rumors[idx];
      if (!user.isGM && !(target.isPlayerTip && target.authorId === user.id)) {
        return { ok: false, error: "Permission refusée." };
      }
      data.rumors.splice(idx, 1);
      await saveBoardDataIfChanged(data);
      return { ok: true };
    }

    if (actionType === "createExpedition") {
      const title = String(payload.title || "").trim().slice(0, 120);
      if (!title) return { ok: false, error: "Titre requis." };
      const maxParty = Math.max(2, Math.min(12, Number(payload.maxParty) || 5));

      const signups = [];
      if (payload.creatorActorId) {
        const actor = game.actors?.get(payload.creatorActorId);
        if (actor && actor.type === "character" && (user.isGM || actor.testUserPermission(user, "OWNER"))) {
          const snap = extractCharacterSnapshot(actor);
          if (snap) {
            signups.push({
              actorId: actor.id,
              userId: user.id,
              playerName: user.name,
              charName: snap.name,
              classSummary: snap.classSummary,
              level: snap.level,
              img: snap.img
            });
          }
        }
      }

      const exp = {
        id: foundry.utils.randomID(),
        title,
        rumorId: payload.rumorId || null,
        targetLabel: String(payload.targetLabel || "").trim().slice(0, 140),
        scheduledFor: String(payload.scheduledFor || "").trim().slice(0, 80),
        maxParty,
        notes: String(payload.notes || "").trim().slice(0, 1500),
        report: "",
        journalId: null,
        status: "recruiting",
        leaderUserId: user.id,
        leaderName: user.name,
        signups,
        createdAt: Date.now()
      };
      data.expeditions.unshift(exp);
      await saveBoardDataIfChanged(data);
      return { ok: true, expedition: exp };
    }

    if (actionType === "toggleSignup") {
      const exp = data.expeditions.find((e) => e.id === payload.expeditionId);
      const actor = payload.actorId ? game.actors?.get(payload.actorId) : null;
      if (!exp || !actor || actor.type !== "character") return { ok: false };
      if (!user.isGM && !actor.testUserPermission(user, "OWNER")) {
        return { ok: false, error: "Vous ne possédez pas ce personnage." };
      }

      exp.signups = Array.isArray(exp.signups) ? exp.signups : [];
      const existingIdx = exp.signups.findIndex((s) => s.actorId === actor.id);
      if (existingIdx >= 0) {
        exp.signups.splice(existingIdx, 1);
      } else {
        if (exp.status !== "recruiting" && !user.isGM) {
          return { ok: false, error: "Les inscriptions sont closes." };
        }
        if (exp.signups.length >= (exp.maxParty || 5)) {
          return { ok: false, error: "Le groupe est déjà complet !" };
        }
        const snap = extractCharacterSnapshot(actor);
        exp.signups.push({
          actorId: actor.id,
          userId: user.id,
          playerName: user.name,
          charName: snap?.name || actor.name,
          classSummary: snap?.classSummary || "",
          level: snap?.level ?? null,
          img: snap?.img || actor.img || "icons/svg/mystery-man.svg"
        });
      }
      await saveBoardDataIfChanged(data);
      return { ok: true, expedition: exp };
    }

    if (actionType === "updateExpedition") {
      const exp = data.expeditions.find((e) => e.id === payload.expeditionId);
      if (!exp) return { ok: false };
      if (!user.isGM && exp.leaderUserId !== user.id) {
        return { ok: false, error: "Seul le meneur de l'expédition ou le MJ peut la modifier." };
      }
      if (payload.status && EXPEDITION_STATUSES[payload.status]) exp.status = payload.status;
      if (typeof payload.scheduledFor === "string") exp.scheduledFor = payload.scheduledFor.trim().slice(0, 80);
      if (typeof payload.notes === "string") exp.notes = payload.notes.trim().slice(0, 1500);
      if (typeof payload.report === "string") exp.report = payload.report.trim().slice(0, 3000);

      if (payload.archiveToJournal && exp.report) {
        const journal = await archiveExpeditionReportToJournal(exp);
        if (journal) exp.journalId = journal.id;
      }

      await saveBoardDataIfChanged(data);
      return { ok: true, expedition: exp };
    }

    if (actionType === "deleteExpedition") {
      const idx = data.expeditions.findIndex((e) => e.id === payload.expeditionId);
      if (idx < 0) return { ok: false };
      const exp = data.expeditions[idx];
      if (!user.isGM && exp.leaderUserId !== user.id) {
        return { ok: false, error: "Permission refusée." };
      }
      data.expeditions.splice(idx, 1);
      await saveBoardDataIfChanged(data);
      return { ok: true };
    }

    if (actionType === "updateMemberProfile") {
      const actor = payload.actorId ? game.actors?.get(payload.actorId) : null;
      const existing = data.members[payload.actorId];
      const isOwner = actor ? actor.testUserPermission(user, "OWNER") : false;
      if (!user.isGM && !isOwner) {
        return { ok: false, error: "Vous ne pouvez modifier que vos propres personnages." };
      }
      if (!actor && !existing) return { ok: false };

      const snap = actor ? extractCharacterSnapshot(actor) : existing?.snapshot;
      const role = MEMBER_ROLES[payload.role] ? payload.role : (existing?.role || "frontline");
      const status = MEMBER_STATUSES[payload.status] ? payload.status : (existing?.status || "ready");

      data.members[payload.actorId] = {
        actorId: payload.actorId,
        title: String(payload.title ?? existing?.title ?? "").trim().slice(0, 80),
        role,
        status,
        bio: String(payload.bio ?? existing?.bio ?? "").trim().slice(0, 500),
        hidden: Boolean(existing?.hidden),
        pinnedByGM: Boolean(existing?.pinnedByGM),
        snapshot: snap
      };
      await saveBoardDataIfChanged(data);
      return { ok: true, member: data.members[payload.actorId] };
    }

    if (actionType === "toggleMemberVisibility") {
      if (!user.isGM) return { ok: false, error: "Réservé au MJ." };
      const actor = payload.actorId ? game.actors?.get(payload.actorId) : null;
      const existing = data.members[payload.actorId];
      if (!actor && !existing) return { ok: false };
      const snap = actor ? extractCharacterSnapshot(actor) : existing?.snapshot;

      const cur = existing || {
        actorId: payload.actorId,
        title: "",
        role: "frontline",
        status: "ready",
        bio: "",
        hidden: false,
        pinnedByGM: true,
        snapshot: snap
      };
      if (payload.mode === "pin") cur.pinnedByGM = !cur.pinnedByGM;
      else cur.hidden = !cur.hidden;
      cur.snapshot = snap;
      data.members[payload.actorId] = cur;
      await saveBoardDataIfChanged(data);
      return { ok: true, member: cur };
    }

    return { ok: false, error: `Action inconnue : ${actionType}` };
  });
}

export async function dispatchBastionAction(actionType, payload = {}) {
  if (game.user?.isGM) {
    const res = await _applyActionAsGM(actionType, payload, game.user.id);
    if (!res?.ok && res?.error) ui.notifications?.warn(res.error);
    return res;
  }

  if (!game.users?.activeGM) {
    ui.notifications?.warn("Un MJ doit être connecté pour enregistrer les modifications sur le Tableau du Bastion.");
    return { ok: false, error: "No active GM" };
  }

  game.socket?.emit(SOCKET_NAME, {
    action: "bastionBoardAction",
    actionType,
    payload,
    userId: game.user.id
  });
  return { ok: true, emitted: true };
}

export async function handleBastionSocketAction(msg) {
  if (!isResponsibleGM() || !msg?.actionType) return null;
  const res = await _applyActionAsGM(msg.actionType, msg.payload || {}, msg.userId || null);
  return res;
}

export async function autoVerifyRumorsForCells(scene, newlyRevealedCells) {
  if (!isResponsibleGM() || !scene || !newlyRevealedCells?.length) return 0;
  const atlasId = getSceneAtlasId(scene);
  if (!atlasId) return 0;

  return enqueueBoardOp(async () => {
    const data = getBastionBoardData();
    const verifiedRumors = [];

    for (const c of newlyRevealedCells) {
      const hash = computeTargetHash(atlasId, c.wq, c.wr);
      for (const r of data.rumors) {
        if (r.targetHash === hash && r.status === "active") {
          r.status = "verified";
          r.coords = { sceneId: scene.id, wq: c.wq, wr: c.wr };
          verifiedRumors.push({ rumor: r, cell: c });
        }
      }
    }

    if (!verifiedRumors.length) return 0;
    await saveBoardDataIfChanged(data);

    for (const { rumor, cell } of verifiedRumors) {
      await ChatMessage.create({
        speaker: { alias: "Tableau du Bastion" },
        content: `
          <div class="wma-chat-card">
            <div class="wma-chat-header">
              <span class="wma-chat-title"><i class="fa-solid fa-beer-mug-empty"></i> Rumeur Vérifiée !</span>
              <span class="wma-pill is-green">(${cell.wq}, ${cell.wr})</span>
            </div>
            <p>L'expédition a localisé la source de la rumeur : <strong>${foundry.utils.escapeHTML(rumor.title)}</strong>.</p>
            <div class="wma-chat-actions">
              <button type="button" class="wma-btn wma-chat-open-bastion" data-tab="rumors">
                <i class="fa-solid fa-beer-mug-empty"></i> Voir au Tableau du Bastion
              </button>
            </div>
          </div>
        `
      });
    }

    return verifiedRumors.length;
  });
}

export async function broadcastRumorToChat(rumorId) {
  const data = getBastionBoardData();
  const r = data.rumors.find((item) => item.id === rumorId);
  if (!r) return;
  const statusDef = RUMOR_STATUSES[r.status] || RUMOR_STATUSES.active;

  await ChatMessage.create({
    speaker: { alias: r.sourceName || "Taverne du Bastion" },
    content: `
      <div class="wma-chat-card">
        <div class="wma-chat-header">
          <span class="wma-chat-title"><i class="fa-solid fa-beer-mug-empty"></i> ${foundry.utils.escapeHTML(r.title)}</span>
          <span class="wma-pill ${statusDef.pillClass}">${foundry.utils.escapeHTML(statusDef.label)}</span>
        </div>
        ${r.directionHint ? `<p><strong>Piste :</strong> ${foundry.utils.escapeHTML(r.directionHint)}${r.biomeLabel ? ` (${foundry.utils.escapeHTML(r.biomeLabel)})` : ""}</p>` : ""}
        <blockquote><p>${foundry.utils.escapeHTML(r.rumorText)}</p></blockquote>
        ${r.reward ? `<p><strong>Prime / Enjeu :</strong> ${foundry.utils.escapeHTML(r.reward)}</p>` : ""}
        <div class="wma-chat-actions">
          <button type="button" class="wma-btn wma-chat-open-bastion" data-tab="rumors">
            <i class="fa-solid fa-compass"></i> Ouvrir le Tableau des Rumeurs
          </button>
        </div>
      </div>
    `
  });
}

export async function broadcastExpeditionToChat(expeditionId) {
  const data = getBastionBoardData();
  const exp = data.expeditions.find((item) => item.id === expeditionId);
  if (!exp) return;
  const statusDef = EXPEDITION_STATUSES[exp.status] || EXPEDITION_STATUSES.recruiting;
  const membersList = (exp.signups || [])
    .map((s) => `${foundry.utils.escapeHTML(s.charName)}${s.level ? ` (${s.level})` : ""}`)
    .join(", ");

  await ChatMessage.create({
    speaker: { alias: `Expédition — ${exp.leaderName || "Bastion"}` },
    content: `
      <div class="wma-chat-card">
        <div class="wma-chat-header">
          <span class="wma-chat-title"><i class="fa-solid fa-flag"></i> ${foundry.utils.escapeHTML(exp.title)}</span>
          <span class="wma-pill ${statusDef.pillClass}">${(exp.signups || []).length}/${exp.maxParty || 5}</span>
        </div>
        ${exp.scheduledFor ? `<p><strong>Départ prévu :</strong> ${foundry.utils.escapeHTML(exp.scheduledFor)}</p>` : ""}
        ${exp.targetLabel ? `<p><strong>Destination :</strong> ${foundry.utils.escapeHTML(exp.targetLabel)}</p>` : ""}
        ${exp.notes ? `<p>${foundry.utils.escapeHTML(exp.notes)}</p>` : ""}
        <p><strong>Inscrits :</strong> ${membersList || "<em>Places libres — rejoignez l'expédition !</em>"}</p>
        <div class="wma-chat-actions">
          <button type="button" class="wma-btn wma-chat-open-bastion" data-tab="expeditions">
            <i class="fa-solid fa-hand-fist"></i> S'inscrire sur le Tableau du Bastion
          </button>
        </div>
      </div>
    `
  });
}
