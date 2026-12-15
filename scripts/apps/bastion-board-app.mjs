/**
 * West Marches Atlas — Shared Bastion Board UI (Tavern Rumors, Expeditions & Guild Roster)
 */

import {
  EXPEDITION_STATUSES,
  MEMBER_ROLES,
  MEMBER_STATUSES,
  RUMOR_STATUSES,
  broadcastExpeditionToChat,
  broadcastRumorToChat,
  dispatchBastionAction,
  findHexByTargetHash,
  getBastionBoardData,
  syncGuildRosterSnapshots
} from "../bastion-board-store.mjs";
import { MODULE_ID, hexCenterPixel, worldAxialToOffset } from "../constants.mjs";

const { ApplicationV2, DialogV2 } = foundry.applications.api;

function getOwnedCharactersForUser(user = game.user) {
  if (!user) return [];
  return Array.from(game.actors ?? [])
    .filter((a) => a.type === "character" && (user.isGM || a.testUserPermission(user, "OWNER")))
    .sort((a, b) => a.name.localeCompare(b.name, "fr"));
}

function getActorDisplayName(actorId, memberData, snapshot) {
  return memberData?.title
    ? `${snapshot?.name || "Aventurier"} — ${memberData.title}`
    : (snapshot?.name || game.actors?.get(actorId)?.name || "Aventurier");
}

function buildExpeditionCounts(expeditions) {
  const counts = new Map();
  for (const exp of expeditions || []) {
    if (exp.status === "recruiting" && !exp.signups?.length) continue;
    for (const s of exp.signups || []) {
      counts.set(s.actorId, (counts.get(s.actorId) || 0) + 1);
    }
  }
  return counts;
}

export class WestMarchesBastionBoardApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "west-marches-bastion-board",
    classes: ["wma-app", "wma-bastion-board"],
    tag: "div",
    window: {
      title: "WMA.Bastion.Title",
      icon: "fa-solid fa-beer-mug-empty",
      resizable: true
    },
    position: {
      width: 780,
      height: 650
    }
  };

  constructor(options = {}) {
    super(options);
    this.tab = options.tab || "rumors"; // rumors | expeditions | members
    this.rumorFilter = "all"; // all | active | verified | resolved
    this.showNewRumorForm = false;
    this.expFilter = "open"; // open | completed | all
    this.showNewExpForm = false;
    this.prefillRumorId = null;
    this.editingReportExpId = null;
    this.memberFilter = "all"; // all | ready | expedition | fallen
    this.memberSearch = "";
    this.showHiddenMembers = false;
  }

  async _focusMapLocation(coords, targetHash) {
    let target = null;
    if (coords?.sceneId) {
      const s = game.scenes?.get(coords.sceneId);
      if (s) target = { scene: s, wq: coords.wq, wr: coords.wr };
    } else if (game.user?.isGM && targetHash) {
      target = findHexByTargetHash(targetHash);
    }
    if (!target?.scene) {
      ui.notifications?.warn("Carte ou hexagone introuvable.");
      return;
    }

    if (canvas?.scene?.id !== target.scene.id) {
      await target.scene.view();
    }
    const world = target.scene.getFlag(MODULE_ID, "world");
    if (world && canvas?.animatePan) {
      const off = worldAxialToOffset(target.wq, target.wr, world.hubOffset);
      const pt = hexCenterPixel(off.i, off.j, world.hexSize);
      canvas.animatePan({ x: pt.x, y: pt.y, duration: 350 });
    }
  }

  async _openMemberProfileEditor(actorId) {
    const data = getBastionBoardData();
    const member = data.members[actorId];
    const actor = game.actors?.get(actorId);
    const snap = member?.snapshot;
    const esc = foundry.utils.escapeHTML;

    const roleOptions = Object.values(MEMBER_ROLES)
      .map((r) => `<option value="${r.id}" ${member?.role === r.id ? "selected" : ""}>${esc(r.label)}</option>`)
      .join("");
    const statusOptions = Object.values(MEMBER_STATUSES)
      .map((s) => `<option value="${s.id}" ${member?.status === s.id ? "selected" : ""}>${esc(s.label)}</option>`)
      .join("");

    const result = await DialogV2.input({
      window: { title: `Profil Guilde — ${snap?.name || actor?.name || "Aventurier"}` },
      content: `
        <div class="wma-field">
          <label for="wma-mp-title">Titre / Surnom au Bastion (optionnel)</label>
          <input type="text" id="wma-mp-title" name="title" value="${esc(member?.title || "")}" placeholder="Ex: L'Éclaireur des Cimes, Brise-Fer...">
        </div>
        <div class="wma-field-row">
          <div class="wma-field">
            <label for="wma-mp-role">Rôle en Expédition</label>
            <select id="wma-mp-role" name="role">${roleOptions}</select>
          </div>
          <div class="wma-field">
            <label for="wma-mp-status">Statut Actuel</label>
            <select id="wma-mp-status" name="status">${statusOptions}</select>
          </div>
        </div>
        <div class="wma-field">
          <label for="wma-mp-bio">Présentation / Devise RP (visible par toute la table)</label>
          <textarea id="wma-mp-bio" name="bio" rows="4" placeholder="Décrivez votre personnage, ses spécialités, ou ce que les autres aventuriers savent de lui à la taverne...">${esc(member?.bio || "")}</textarea>
        </div>
      `,
      ok: {
        label: "Enregistrer le Profil",
        icon: "fa-solid fa-check"
      }
    });

    if (!result) return;
    await dispatchBastionAction("updateMemberProfile", {
      actorId,
      title: result.title,
      role: result.role,
      status: result.status,
      bio: result.bio
    });
  }

  _renderRumorsTab(data, isGM) {
    const esc = foundry.utils.escapeHTML;
    const activeCount = data.rumors.filter((r) => r.status === "active").length;
    const verifiedCount = data.rumors.filter((r) => r.status === "verified").length;
    const resolvedCount = data.rumors.filter((r) => r.status === "resolved" || r.status === "false").length;

    const filtered = data.rumors.filter((r) => {
      if (this.rumorFilter === "active") return r.status === "active";
      if (this.rumorFilter === "verified") return r.status === "verified";
      if (this.rumorFilter === "resolved") return r.status === "resolved" || r.status === "false";
      return true;
    });

    const formHtml = this.showNewRumorForm ? `
      <div class="wma-section wma-board-form">
        <div class="wma-section-title"><i class="fa-solid fa-plus"></i> ${isGM ? "Publier une Rumeur / Contrat" : "Partager une Piste d'Aventurier"}</div>
        <div class="wma-field-row">
          <div class="wma-field">
            <label for="wma-r-title">Titre / Intitulé</label>
            <input type="text" id="wma-r-title" placeholder="Ex: La Tour Engloutie des Roseaux">
          </div>
          <div class="wma-field">
            <label for="wma-r-source">Source / Témoin</label>
            <input type="text" id="wma-r-source" value="${isGM ? "Tavernier / Éclaireur" : esc(game.user?.name || "Aventurier")}">
          </div>
        </div>
        <div class="wma-field-row">
          <div class="wma-field">
            <label for="wma-r-dir">Direction / Secteur estimé</label>
            <input type="text" id="wma-r-dir" placeholder="Ex: ~4–6 hexes au Nord-Est du Bastion">
          </div>
          <div class="wma-field">
            <label for="wma-r-danger">Danger estimé</label>
            <input type="text" id="wma-r-danger" placeholder="Ex: Tier 2 (Niv. 4–6)">
          </div>
          <div class="wma-field">
            <label for="wma-r-reward">Prime / Enjeu (optionnel)</label>
            <input type="text" id="wma-r-reward" placeholder="Ex: 250 po / Relique">
          </div>
        </div>
        <div class="wma-field">
          <label for="wma-r-text">Rumeur ou piste rapportée</label>
          <textarea id="wma-r-text" rows="3" placeholder="Ce que racontent les voyageurs, marchands ou survivants à la taverne..."></textarea>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button type="button" class="wma-btn" data-action="cancelRumor">Annuler</button>
          <button type="button" class="wma-btn wma-btn-primary" style="width:auto;" data-action="submitRumor">
            <i class="fa-solid fa-thumbtack"></i> Épingler au Tableau
          </button>
        </div>
      </div>
    ` : "";

    const cardsHtml = filtered.length
      ? filtered.map((r) => {
          const st = RUMOR_STATUSES[r.status] || RUMOR_STATUSES.active;
          const canLocate = Boolean(r.coords || (isGM && r.targetHash));
          const canDelete = isGM || (r.isPlayerTip && r.authorId === game.user?.id);
          const statusOpts = Object.values(RUMOR_STATUSES)
            .map((opt) => `<option value="${opt.id}" ${r.status === opt.id ? "selected" : ""}>${esc(opt.label)}</option>`)
            .join("");

          return `
            <article class="wma-board-card wma-rumor-card ${r.status === "resolved" || r.status === "false" ? "is-dimmed" : ""}">
              <div class="wma-card-head">
                <div>
                  <h3 class="wma-card-title">${esc(r.title)}</h3>
                  <div class="wma-muted">
                    Source : <strong>${esc(r.sourceName || "Taverne")}</strong>
                    ${r.isPlayerTip ? `&bull; <span style="color:#93c5fd;">Piste Joueur (${esc(r.authorName)})</span>` : ""}
                  </div>
                </div>
                <div class="wma-pill-row" style="margin:0;justify-content:flex-end;">
                  <span class="wma-pill ${st.pillClass}">${esc(st.label)}</span>
                  ${r.dangerTier ? `<span class="wma-pill">${esc(r.dangerTier)}</span>` : ""}
                  ${r.reward ? `<span class="wma-pill is-gold">💰 ${esc(r.reward)}</span>` : ""}
                </div>
              </div>
              ${(r.directionHint || r.biomeLabel) ? `
                <div class="wma-card-hint">
                  <i class="fa-solid fa-compass"></i>
                  <span>${esc(r.directionHint)}${r.biomeLabel ? ` &bull; <em>${esc(r.biomeLabel)}</em>` : ""}${r.coords ? ` &bull; <code>(${r.coords.wq}, ${r.coords.wr})</code>` : ""}</span>
                </div>
              ` : ""}
              <blockquote class="wma-rumor-quote">${esc(r.rumorText)}</blockquote>
              <div class="wma-card-actions">
                <button type="button" class="wma-btn" data-action="launchExpFromRumor" data-rumor-id="${r.id}">
                  <i class="fa-solid fa-flag"></i> Monter une Expédition
                </button>
                ${canLocate ? `
                  <button type="button" class="wma-btn" data-action="locateRumor" data-rumor-id="${r.id}" title="${r.coords ? "Centrer la carte sur ce lieu découvert" : "Aperçu MJ uniquement"}">
                    <i class="fa-solid fa-crosshairs"></i> ${r.coords ? "Voir sur la Carte" : "Voir (MJ)"}
                  </button>
                ` : ""}
                <button type="button" class="wma-btn" data-action="chatRumor" data-rumor-id="${r.id}" title="Partager cette rumeur dans le chat">
                  <i class="fa-solid fa-bullhorn"></i> Chat
                </button>
                <div style="flex:1;"></div>
                ${isGM ? `<select class="wma-inline-select" data-rumor-status="${r.id}">${statusOpts}</select>` : ""}
                ${canDelete ? `<button type="button" class="wma-btn wma-btn-danger" data-action="deleteRumor" data-rumor-id="${r.id}" title="Supprimer"><i class="fa-solid fa-trash"></i></button>` : ""}
              </div>
            </article>
          `;
        }).join("")
      : `<div class="wma-empty-state">Aucune rumeur dans cette catégorie. ${isGM ? "Ouvrez l'Inspecteur de carte sur un POI pour diffuser une rumeur en 1 clic, ou créez-en une manuellement ci-dessus." : "Revenez bientôt consulter les rumeurs de la taverne ou proposez une piste !"}</div>`;

    return `
      <div class="wma-board-toolbar">
        <div class="wma-filter-group">
          <button type="button" class="wma-btn ${this.rumorFilter === "all" ? "is-active" : ""}" data-rumor-filter="all">Toutes (${data.rumors.length})</button>
          <button type="button" class="wma-btn ${this.rumorFilter === "active" ? "is-active" : ""}" data-rumor-filter="active">Actives (${activeCount})</button>
          <button type="button" class="wma-btn ${this.rumorFilter === "verified" ? "is-active" : ""}" data-rumor-filter="verified">Localisées (${verifiedCount})</button>
          <button type="button" class="wma-btn ${this.rumorFilter === "resolved" ? "is-active" : ""}" data-rumor-filter="resolved">Archivées (${resolvedCount})</button>
        </div>
        <button type="button" class="wma-btn wma-btn-primary" style="width:auto;" data-action="toggleNewRumor">
          <i class="fa-solid fa-plus"></i> ${isGM ? "Nouvelle Rumeur" : "Partager une Piste"}
        </button>
      </div>
      ${formHtml}
      <div class="wma-board-list">${cardsHtml}</div>
    `;
  }

  _renderExpeditionsTab(data, isGM) {
    const esc = foundry.utils.escapeHTML;
    const ownedChars = getOwnedCharactersForUser(game.user);
    const openCount = data.expeditions.filter((e) => e.status !== "completed").length;
    const doneCount = data.expeditions.filter((e) => e.status === "completed").length;

    const filtered = data.expeditions.filter((e) => {
      if (this.expFilter === "open") return e.status !== "completed";
      if (this.expFilter === "completed") return e.status === "completed";
      return true;
    });

    const prefillRumor = this.prefillRumorId ? data.rumors.find((r) => r.id === this.prefillRumorId) : null;
    const rumorOptions = [
      `<option value="">— Objectif libre (sans rumeur liée) —</option>`,
      ...data.rumors
        .filter((r) => r.status !== "false")
        .map((r) => `<option value="${r.id}" ${this.prefillRumorId === r.id ? "selected" : ""}>${esc(r.title)}${r.directionHint ? ` (${esc(r.directionHint)})` : ""}</option>`)
    ].join("");

    const creatorCharOpts = [
      `<option value="">— Ne pas inscrire de personnage tout de suite —</option>`,
      ...ownedChars.map((a) => `<option value="${a.id}" ${game.user?.character?.id === a.id ? "selected" : ""}>${esc(a.name)}</option>`)
    ].join("");

    const formHtml = this.showNewExpForm ? `
      <div class="wma-section wma-board-form">
        <div class="wma-section-title"><i class="fa-solid fa-flag"></i> Organiser une Expédition</div>
        <div class="wma-field-row">
          <div class="wma-field" style="flex:2;">
            <label for="wma-e-title">Titre / Objectif de la sortie</label>
            <input type="text" id="wma-e-title" value="${prefillRumor ? esc(`Expédition : ${prefillRumor.title}`) : ""}" placeholder="Ex: Reconnaissance au Marais des Roseaux">
          </div>
          <div class="wma-field">
            <label for="wma-e-date">Date / Créneau prévu</label>
            <input type="text" id="wma-e-date" placeholder="Ex: Vendredi 21h">
          </div>
          <div class="wma-field" style="flex:0 0 95px;">
            <label for="wma-e-max">Places max</label>
            <input type="number" id="wma-e-max" value="5" min="2" max="12" step="1">
          </div>
        </div>
        <div class="wma-field-row">
          <div class="wma-field">
            <label for="wma-e-rumor">Rumeur liée</label>
            <select id="wma-e-rumor">${rumorOptions}</select>
          </div>
          <div class="wma-field">
            <label for="wma-e-target">Destination / Secteur</label>
            <input type="text" id="wma-e-target" value="${prefillRumor ? esc(prefillRumor.directionHint || "") : ""}" placeholder="Ex: Secteur Nord-Est, Ruines...">
          </div>
        </div>
        <div class="wma-field-row">
          <div class="wma-field">
            <label for="wma-e-char">M'inscrire avec mon personnage</label>
            <select id="wma-e-char">${creatorCharOpts}</select>
          </div>
        </div>
        <div class="wma-field">
          <label for="wma-e-notes">Briefing &amp; Préparation</label>
          <textarea id="wma-e-notes" rows="2" placeholder="Niveau conseillé, équipement à prévoir (rations, torches, cordes)...">${prefillRumor ? esc(prefillRumor.rumorText) : ""}</textarea>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button type="button" class="wma-btn" data-action="cancelExp">Annuler</button>
          <button type="button" class="wma-btn wma-btn-primary" style="width:auto;" data-action="submitExp">
            <i class="fa-solid fa-check"></i> Publier l'Expédition
          </button>
        </div>
      </div>
    ` : "";

    const cardsHtml = filtered.length
      ? filtered.map((exp) => {
          const st = EXPEDITION_STATUSES[exp.status] || EXPEDITION_STATUSES.recruiting;
          const signups = Array.isArray(exp.signups) ? exp.signups : [];
          const levels = signups.map((s) => Number(s.level)).filter((n) => Number.isFinite(n) && n > 0);
          const avgLevel = levels.length ? (levels.reduce((a, b) => a + b, 0) / levels.length).toFixed(1) : null;
          const linkedRumor = exp.rumorId ? data.rumors.find((r) => r.id === exp.rumorId) : null;
          const isLeaderOrGM = isGM || exp.leaderUserId === game.user?.id;

          const chipsHtml = signups.length
            ? signups.map((s) => {
                const actor = game.actors?.get(s.actorId);
                const canKick = isLeaderOrGM || (actor ? actor.testUserPermission(game.user, "OWNER") : s.userId === game.user?.id);
                return `
                  <div class="wma-signup-chip">
                    <img src="${esc(s.img || "icons/svg/mystery-man.svg")}" alt="">
                    <div class="wma-chip-meta">
                      <strong>${esc(s.charName)}${s.level ? ` (${s.level})` : ""}</strong>
                      <span>${esc(s.classSummary || "")} &bull; ${esc(s.playerName || "")}</span>
                    </div>
                    ${canKick ? `<button type="button" class="wma-chip-remove" data-action="removeSignup" data-exp-id="${exp.id}" data-actor-id="${s.actorId}" title="Retirer"><i class="fa-solid fa-xmark"></i></button>` : ""}
                  </div>
                `;
              }).join("")
            : `<p class="wma-muted">Aucun aventurier inscrit pour le moment.</p>`;

          const userJoinedChars = ownedChars.filter((a) => !signups.some((s) => s.actorId === a.id));
          const signupControlHtml = (exp.status === "recruiting" || isGM) && ownedChars.length
            ? `
              <div class="wma-exp-signup-bar">
                ${userJoinedChars.length ? `
                  <select class="wma-inline-select" data-exp-char-select="${exp.id}">
                    ${userJoinedChars.map((a) => `<option value="${a.id}" ${game.user?.character?.id === a.id ? "selected" : ""}>${esc(a.name)}</option>`).join("")}
                  </select>
                  <button type="button" class="wma-btn" data-action="joinExp" data-exp-id="${exp.id}" ${signups.length >= (exp.maxParty || 5) ? "disabled" : ""}>
                    <i class="fa-solid fa-hand-fist"></i> S'inscrire
                  </button>
                ` : `<span class="wma-muted">Votre personnage est inscrit.</span>`}
              </div>
            `
            : "";

          const statusOpts = Object.values(EXPEDITION_STATUSES)
            .map((opt) => `<option value="${opt.id}" ${exp.status === opt.id ? "selected" : ""}>${esc(opt.label)}</option>`)
            .join("");

          const reportEditorHtml = this.editingReportExpId === exp.id ? `
            <div class="wma-report-editor">
              <label for="wma-rep-${exp.id}" style="font-size:11px;font-weight:700;color:#fde047;">Rapport d'Expédition (résumé de session, découvertes, pertes &amp; pistes)</label>
              <textarea id="wma-rep-${exp.id}" rows="4" placeholder="Racontez ce qui s'est passé durant la sortie...">${esc(exp.report || "")}</textarea>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px;flex-wrap:wrap;">
                ${isGM ? `
                  <label style="display:flex;align-items:center;gap:6px;font-size:11px;cursor:pointer;">
                    <input type="checkbox" id="wma-rep-arch-${exp.id}" checked>
                    <span>Archiver aussi dans le Journal <em>Chroniques des Expéditions</em></span>
                  </label>
                ` : `<span></span>`}
                <div style="display:flex;gap:6px;">
                  <button type="button" class="wma-btn" data-action="cancelReport">Annuler</button>
                  <button type="button" class="wma-btn wma-btn-primary" style="width:auto;" data-action="saveReport" data-exp-id="${exp.id}">
                    <i class="fa-solid fa-scroll"></i> Enregistrer le Rapport
                  </button>
                </div>
              </div>
            </div>
          ` : "";

          return `
            <article class="wma-board-card wma-exp-card ${exp.status === "completed" ? "is-dimmed" : ""}">
              <div class="wma-card-head">
                <div>
                  <h3 class="wma-card-title">${esc(exp.title)}</h3>
                  <div class="wma-muted">
                    Menée par <strong>${esc(exp.leaderName || "Aventurier")}</strong>
                    ${exp.scheduledFor ? ` &bull; 📅 <strong>${esc(exp.scheduledFor)}</strong>` : ""}
                    ${exp.targetLabel ? ` &bull; 📍 ${esc(exp.targetLabel)}` : ""}
                  </div>
                </div>
                <div class="wma-pill-row" style="margin:0;justify-content:flex-end;">
                  <span class="wma-pill ${st.pillClass}">${esc(st.label)}</span>
                  <span class="wma-pill is-gold">👥 ${signups.length}/${exp.maxParty || 5}</span>
                  ${avgLevel ? `<span class="wma-pill">Niv. moyen ${avgLevel}</span>` : ""}
                </div>
              </div>
              ${linkedRumor ? `<div class="wma-card-hint"><i class="fa-solid fa-beer-mug-empty"></i> <span>Rumeur liée : <strong>${esc(linkedRumor.title)}</strong></span></div>` : ""}
              ${exp.notes ? `<p style="margin:4px 0 8px 0;font-size:12px;color:#e7e5e4;">${esc(exp.notes)}</p>` : ""}
              <div class="wma-signup-strip">${chipsHtml}</div>
              ${signupControlHtml}
              ${exp.report && this.editingReportExpId !== exp.id ? `
                <div class="wma-report-box">
                  <div style="font-weight:700;color:#fde047;margin-bottom:3px;"><i class="fa-solid fa-scroll"></i> Rapport de Mission</div>
                  <div style="white-space:pre-line;font-size:12px;">${esc(exp.report)}</div>
                </div>
              ` : ""}
              ${reportEditorHtml}
              <div class="wma-card-actions">
                <button type="button" class="wma-btn" data-action="chatExp" data-exp-id="${exp.id}">
                  <i class="fa-solid fa-bullhorn"></i> Appel dans le Chat
                </button>
                ${exp.journalId && game.journal?.get(exp.journalId) ? `
                  <button type="button" class="wma-btn" data-action="openChronicle" data-journal-id="${exp.journalId}">
                    <i class="fa-solid fa-book-open"></i> Chronique
                  </button>
                ` : ""}
                ${isLeaderOrGM ? `
                  <button type="button" class="wma-btn" data-action="editReport" data-exp-id="${exp.id}">
                    <i class="fa-solid fa-feather-pointed"></i> ${exp.report ? "Modifier Rapport" : "Écrire Rapport"}
                  </button>
                ` : ""}
                <div style="flex:1;"></div>
                ${isLeaderOrGM ? `<select class="wma-inline-select" data-exp-status="${exp.id}">${statusOpts}</select>` : ""}
                ${isLeaderOrGM ? `<button type="button" class="wma-btn wma-btn-danger" data-action="deleteExp" data-exp-id="${exp.id}" title="Supprimer"><i class="fa-solid fa-trash"></i></button>` : ""}
              </div>
            </article>
          `;
        }).join("")
      : `<div class="wma-empty-state">Aucune expédition dans cet onglet. Cliquez sur <strong>+ Proposer une Expédition</strong> pour recruter un groupe !</div>`;

    return `
      <div class="wma-board-toolbar">
        <div class="wma-filter-group">
          <button type="button" class="wma-btn ${this.expFilter === "open" ? "is-active" : ""}" data-exp-filter="open">Actives (${openCount})</button>
          <button type="button" class="wma-btn ${this.expFilter === "completed" ? "is-active" : ""}" data-exp-filter="completed">Terminées (${doneCount})</button>
          <button type="button" class="wma-btn ${this.expFilter === "all" ? "is-active" : ""}" data-exp-filter="all">Toutes (${data.expeditions.length})</button>
        </div>
        <button type="button" class="wma-btn wma-btn-primary" style="width:auto;" data-action="toggleNewExp">
          <i class="fa-solid fa-plus"></i> Proposer une Expédition
        </button>
      </div>
      ${formHtml}
      <div class="wma-board-list">${cardsHtml}</div>
    `;
  }

  _renderMembersTab(data, isGM) {
    const esc = foundry.utils.escapeHTML;
    const expCounts = buildExpeditionCounts(data.expeditions);
    const entries = Object.values(data.members || {}).filter((m) => m?.snapshot);

    const visibleBase = entries.filter((m) => this.showHiddenMembers || !m.hidden);
    const readyCount = visibleBase.filter((m) => m.status === "ready").length;
    const expCount = visibleBase.filter((m) => m.status === "expedition").length;
    const fallenCount = visibleBase.filter((m) => m.status === "fallen").length;

    const search = this.memberSearch.trim().toLowerCase();
    const filtered = visibleBase
      .filter((m) => {
        if (this.memberFilter === "ready" && m.status !== "ready") return false;
        if (this.memberFilter === "expedition" && m.status !== "expedition") return false;
        if (this.memberFilter === "fallen" && m.status !== "fallen") return false;
        if (search) {
          const snap = m.snapshot;
          const hay = [
            snap.name,
            m.title,
            snap.classSummary,
            snap.species,
            snap.background,
            ...(snap.owners || []).map((o) => o.name)
          ].join(" ").toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if ((a.status === "fallen") !== (b.status === "fallen")) return a.status === "fallen" ? 1 : -1;
        return (a.snapshot.name || "").localeCompare(b.snapshot.name || "", "fr");
      });

    const cardsHtml = filtered.length
      ? filtered.map((m) => {
          const snap = m.snapshot;
          const roleDef = MEMBER_ROLES[m.role] || MEMBER_ROLES.frontline;
          const statusDef = MEMBER_STATUSES[m.status] || MEMBER_STATUSES.ready;
          const actor = game.actors?.get(m.actorId);
          const canViewSheet = Boolean(actor?.testUserPermission?.(game.user, "LIMITED"));
          const canEditProfile = isGM || Boolean(actor?.testUserPermission?.(game.user, "OWNER"));
          const trips = expCounts.get(m.actorId) || 0;
          const bioText = m.bio || snap.publicBioExcerpt || "";

          const ownersHtml = snap.owners?.length
            ? snap.owners
                .map((o) => `<span class="wma-owner-tag"><span class="wma-owner-dot" style="background:${esc(o.color)};"></span>${esc(o.name)}</span>`)
                .join("")
            : `<span class="wma-muted">Compagnon / PNJ du Bastion</span>`;

          const detailParts = [];
          if (snap.level) detailParts.push(`Niv. ${snap.level}`);
          if (snap.classSummary) detailParts.push(snap.classSummary);
          if (snap.species) detailParts.push(snap.species);
          if (snap.background) detailParts.push(snap.background);

          return `
            <article class="wma-member-card ${m.status === "fallen" ? "is-fallen" : ""} ${m.hidden ? "is-hidden-member" : ""}">
              <div class="wma-member-top">
                <img class="wma-member-avatar" src="${esc(snap.img || "icons/svg/mystery-man.svg")}" alt="${esc(snap.name)}">
                <div style="min-width:0;flex:1;">
                  <div class="wma-member-name">
                    ${esc(snap.name)}
                    ${m.title ? `<span class="wma-member-title">— ${esc(m.title)}</span>` : ""}
                  </div>
                  <div class="wma-member-sub">${esc(detailParts.join(" • "))}</div>
                  <div class="wma-owner-row">${ownersHtml}</div>
                </div>
              </div>
              <div class="wma-pill-row" style="margin:6px 0;">
                <span class="wma-pill"><i class="${roleDef.icon}"></i> ${esc(roleDef.label)}</span>
                <span class="wma-pill ${statusDef.pillClass}">${esc(statusDef.label)}</span>
                <span class="wma-pill is-gold">🗺 ${trips} sortie${trips > 1 ? "s" : ""}</span>
                ${m.hidden ? `<span class="wma-pill is-red">Masqué</span>` : ""}
              </div>
              ${bioText ? `<p class="wma-member-bio">${esc(bioText)}</p>` : `<p class="wma-muted" style="font-style:italic;">Aucune présentation RP renseignée.</p>`}
              <div class="wma-card-actions" style="margin-top:auto;">
                ${canViewSheet ? `
                  <button type="button" class="wma-btn" data-action="openActorSheet" data-actor-id="${m.actorId}">
                    <i class="fa-solid fa-id-card"></i> Fiche
                  </button>
                ` : ""}
                ${canEditProfile ? `
                  <button type="button" class="wma-btn" data-action="editMemberProfile" data-actor-id="${m.actorId}">
                    <i class="fa-solid fa-pen-to-square"></i> Éditer Profil
                  </button>
                ` : ""}
                <div style="flex:1;"></div>
                ${isGM ? `
                  <button type="button" class="wma-btn" data-action="toggleMemberHidden" data-actor-id="${m.actorId}" title="${m.hidden ? "Réafficher dans le registre" : "Masquer ce personnage du registre public"}">
                    <i class="fa-solid ${m.hidden ? "fa-eye" : "fa-eye-slash"}"></i>
                  </button>
                ` : ""}
              </div>
            </article>
          `;
        }).join("")
      : `<div class="wma-empty-state" style="grid-column:1 / -1;">Aucun membre trouvé. Assurez-vous que les personnages des joueurs ont un propriétaire configuré dans Foundry, puis cliquez sur <strong>Synchroniser</strong>.</div>`;

    // For GM when viewing hidden/unassigned actors, allow pinning unowned character Actors (e.g. guild mercenaries/pregens)
    let unownedHtml = "";
    if (isGM && this.showHiddenMembers) {
      const unlinkedChars = Array.from(game.actors ?? [])
        .filter((a) => a.type === "character" && !data.members[a.id])
        .sort((a, b) => a.name.localeCompare(b.name, "fr"));
      if (unlinkedChars.length) {
        unownedHtml = `
          <div class="wma-section" style="margin-top:10px;">
            <div class="wma-section-title"><i class="fa-solid fa-user-plus"></i> Personnages sans joueur attribué (Épingler au Registre)</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              ${unlinkedChars.map((a) => `
                <button type="button" class="wma-btn" data-action="pinMember" data-actor-id="${a.id}">
                  <i class="fa-solid fa-thumbtack"></i> ${esc(a.name)}
                </button>
              `).join("")}
            </div>
          </div>
        `;
      }
    }

    return `
      <div class="wma-board-toolbar">
        <div class="wma-filter-group">
          <button type="button" class="wma-btn ${this.memberFilter === "all" ? "is-active" : ""}" data-member-filter="all">Tous (${visibleBase.length})</button>
          <button type="button" class="wma-btn ${this.memberFilter === "ready" ? "is-active" : ""}" data-member-filter="ready">🟢 Disponibles (${readyCount})</button>
          <button type="button" class="wma-btn ${this.memberFilter === "expedition" ? "is-active" : ""}" data-member-filter="expedition">🏕 En Expédition (${expCount})</button>
          <button type="button" class="wma-btn ${this.memberFilter === "fallen" ? "is-active" : ""}" data-member-filter="fallen">💀 Mémorial (${fallenCount})</button>
        </div>
        <div style="display:flex;gap:6px;align-items:center;">
          <input type="text" id="wma-member-search" value="${esc(this.memberSearch)}" placeholder="Rechercher nom, joueur, classe..." style="width:190px;">
          ${isGM ? `
            <button type="button" class="wma-btn ${this.showHiddenMembers ? "is-active" : ""}" data-action="toggleShowHidden" title="Afficher les membres masqués et personnages sans joueur">
              <i class="fa-solid fa-eye"></i>
            </button>
            <button type="button" class="wma-btn" data-action="syncMembers" title="Resynchroniser les fiches de personnages">
              <i class="fa-solid fa-rotate"></i>
            </button>
          ` : ""}
        </div>
      </div>
      <div class="wma-member-grid">${cardsHtml}</div>
      ${unownedHtml}
    `;
  }

  async _renderHTML() {
    const data = getBastionBoardData();
    const isGM = Boolean(game.user?.isGM);

    const activeRumorsCount = data.rumors.filter((r) => r.status === "active" || r.status === "verified").length;
    const openExpCount = data.expeditions.filter((e) => e.status !== "completed").length;
    const memberCount = Object.values(data.members || {}).filter((m) => m?.snapshot && !m.hidden).length;

    let bodyHtml = "";
    if (this.tab === "expeditions") bodyHtml = this._renderExpeditionsTab(data, isGM);
    else if (this.tab === "members") bodyHtml = this._renderMembersTab(data, isGM);
    else bodyHtml = this._renderRumorsTab(data, isGM);

    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <nav class="wma-board-nav">
        <button type="button" class="wma-board-tab ${this.tab === "rumors" ? "is-active" : ""}" data-board-tab="rumors">
          <i class="fa-solid fa-beer-mug-empty"></i> Rumeurs de Taverne <span class="wma-tab-count">${activeRumorsCount}</span>
        </button>
        <button type="button" class="wma-board-tab ${this.tab === "expeditions" ? "is-active" : ""}" data-board-tab="expeditions">
          <i class="fa-solid fa-compass"></i> Tableau des Expéditions <span class="wma-tab-count">${openExpCount}</span>
        </button>
        <button type="button" class="wma-board-tab ${this.tab === "members" ? "is-active" : ""}" data-board-tab="members">
          <i class="fa-solid fa-shield-halved"></i> Membres ("Qui est Qui") <span class="wma-tab-count">${memberCount}</span>
        </button>
      </nav>
      <div class="wma-board-body">${bodyHtml}</div>
    `;
    return wrap;
  }

  _replaceHTML(result, content, _options) {
    content.replaceChildren(result);
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const el = this.element;

    for (const tb of el.querySelectorAll("[data-board-tab]")) {
      tb.addEventListener("click", () => {
        this.tab = tb.dataset.boardTab;
        this.render({ force: true });
      });
    }

    // --- Rumors Tab Handlers ---
    for (const fb of el.querySelectorAll("[data-rumor-filter]")) {
      fb.addEventListener("click", () => {
        this.rumorFilter = fb.dataset.rumorFilter;
        this.render({ force: true });
      });
    }

    el.querySelector('[data-action="toggleNewRumor"]')?.addEventListener("click", () => {
      this.showNewRumorForm = !this.showNewRumorForm;
      this.render({ force: true });
    });

    el.querySelector('[data-action="cancelRumor"]')?.addEventListener("click", () => {
      this.showNewRumorForm = false;
      this.render({ force: true });
    });

    el.querySelector('[data-action="submitRumor"]')?.addEventListener("click", async () => {
      const title = el.querySelector("#wma-r-title")?.value?.trim();
      const rumorText = el.querySelector("#wma-r-text")?.value?.trim();
      if (!title || !rumorText) {
        ui.notifications?.warn("Indiquez un titre et un texte pour la rumeur.");
        return;
      }
      await dispatchBastionAction("addRumor", {
        title,
        sourceName: el.querySelector("#wma-r-source")?.value?.trim() || "",
        directionHint: el.querySelector("#wma-r-dir")?.value?.trim() || "",
        dangerTier: el.querySelector("#wma-r-danger")?.value?.trim() || "",
        reward: el.querySelector("#wma-r-reward")?.value?.trim() || "",
        rumorText,
        isPlayerTip: !game.user?.isGM
      });
      this.showNewRumorForm = false;
      this.render({ force: true });
    });

    for (const btn of el.querySelectorAll('[data-action="launchExpFromRumor"]')) {
      btn.addEventListener("click", () => {
        this.prefillRumorId = btn.dataset.rumorId;
        this.tab = "expeditions";
        this.showNewExpForm = true;
        this.render({ force: true });
      });
    }

    for (const btn of el.querySelectorAll('[data-action="locateRumor"]')) {
      btn.addEventListener("click", async () => {
        const data = getBastionBoardData();
        const r = data.rumors.find((item) => item.id === btn.dataset.rumorId);
        if (r) await this._focusMapLocation(r.coords, r.targetHash);
      });
    }

    for (const btn of el.querySelectorAll('[data-action="chatRumor"]')) {
      btn.addEventListener("click", () => broadcastRumorToChat(btn.dataset.rumorId));
    }

    for (const sel of el.querySelectorAll("[data-rumor-status]")) {
      sel.addEventListener("change", async () => {
        await dispatchBastionAction("updateRumorStatus", {
          rumorId: sel.dataset.rumorStatus,
          status: sel.value
        });
      });
    }

    for (const btn of el.querySelectorAll('[data-action="deleteRumor"]')) {
      btn.addEventListener("click", async () => {
        await dispatchBastionAction("deleteRumor", { rumorId: btn.dataset.rumorId });
      });
    }

    // --- Expeditions Tab Handlers ---
    for (const fb of el.querySelectorAll("[data-exp-filter]")) {
      fb.addEventListener("click", () => {
        this.expFilter = fb.dataset.expFilter;
        this.render({ force: true });
      });
    }

    el.querySelector('[data-action="toggleNewExp"]')?.addEventListener("click", () => {
      this.showNewExpForm = !this.showNewExpForm;
      if (!this.showNewExpForm) this.prefillRumorId = null;
      this.render({ force: true });
    });

    el.querySelector('[data-action="cancelExp"]')?.addEventListener("click", () => {
      this.showNewExpForm = false;
      this.prefillRumorId = null;
      this.render({ force: true });
    });

    el.querySelector('[data-action="submitExp"]')?.addEventListener("click", async () => {
      const title = el.querySelector("#wma-e-title")?.value?.trim();
      if (!title) {
        ui.notifications?.warn("Donnez un titre ou un objectif à l'expédition.");
        return;
      }
      await dispatchBastionAction("createExpedition", {
        title,
        scheduledFor: el.querySelector("#wma-e-date")?.value?.trim() || "",
        maxParty: Number(el.querySelector("#wma-e-max")?.value || 5),
        rumorId: el.querySelector("#wma-e-rumor")?.value || null,
        targetLabel: el.querySelector("#wma-e-target")?.value?.trim() || "",
        creatorActorId: el.querySelector("#wma-e-char")?.value || null,
        notes: el.querySelector("#wma-e-notes")?.value?.trim() || ""
      });
      this.showNewExpForm = false;
      this.prefillRumorId = null;
      this.render({ force: true });
    });

    for (const btn of el.querySelectorAll('[data-action="joinExp"]')) {
      btn.addEventListener("click", async () => {
        const expId = btn.dataset.expId;
        const actorId = el.querySelector(`[data-exp-char-select="${expId}"]`)?.value;
        if (!actorId) return;
        await dispatchBastionAction("toggleSignup", { expeditionId: expId, actorId });
      });
    }

    for (const btn of el.querySelectorAll('[data-action="removeSignup"]')) {
      btn.addEventListener("click", async () => {
        await dispatchBastionAction("toggleSignup", {
          expeditionId: btn.dataset.expId,
          actorId: btn.dataset.actorId
        });
      });
    }

    for (const btn of el.querySelectorAll('[data-action="chatExp"]')) {
      btn.addEventListener("click", () => broadcastExpeditionToChat(btn.dataset.expId));
    }

    for (const btn of el.querySelectorAll('[data-action="openChronicle"]')) {
      btn.addEventListener("click", () => {
        game.journal?.get(btn.dataset.journalId)?.sheet?.render({ force: true });
      });
    }

    for (const sel of el.querySelectorAll("[data-exp-status]")) {
      sel.addEventListener("change", async () => {
        await dispatchBastionAction("updateExpedition", {
          expeditionId: sel.dataset.expStatus,
          status: sel.value
        });
      });
    }

    for (const btn of el.querySelectorAll('[data-action="editReport"]')) {
      btn.addEventListener("click", () => {
        this.editingReportExpId = this.editingReportExpId === btn.dataset.expId ? null : btn.dataset.expId;
        this.render({ force: true });
      });
    }

    el.querySelector('[data-action="cancelReport"]')?.addEventListener("click", () => {
      this.editingReportExpId = null;
      this.render({ force: true });
    });

    for (const btn of el.querySelectorAll('[data-action="saveReport"]')) {
      btn.addEventListener("click", async () => {
        const expId = btn.dataset.expId;
        const report = el.querySelector(`#wma-rep-${expId}`)?.value ?? "";
        const archiveToJournal = Boolean(el.querySelector(`#wma-rep-arch-${expId}`)?.checked);
        await dispatchBastionAction("updateExpedition", {
          expeditionId: expId,
          report,
          archiveToJournal
        });
        this.editingReportExpId = null;
        this.render({ force: true });
      });
    }

    for (const btn of el.querySelectorAll('[data-action="deleteExp"]')) {
      btn.addEventListener("click", async () => {
        await dispatchBastionAction("deleteExpedition", { expeditionId: btn.dataset.expId });
      });
    }

    // --- Members Tab Handlers ---
    for (const fb of el.querySelectorAll("[data-member-filter]")) {
      fb.addEventListener("click", () => {
        this.memberFilter = fb.dataset.memberFilter;
        this.render({ force: true });
      });
    }

    const searchInp = el.querySelector("#wma-member-search");
    if (searchInp) {
      searchInp.addEventListener("input", () => {
        this.memberSearch = searchInp.value;
        // Preserve focus & cursor while re-filtering grid
        const pos = searchInp.selectionStart ?? searchInp.value.length;
        this.render({ force: true }).then(() => {
          const nextInp = this.element?.querySelector("#wma-member-search");
          if (nextInp) {
            nextInp.focus();
            nextInp.setSelectionRange(pos, pos);
          }
        });
      });
    }

    el.querySelector('[data-action="toggleShowHidden"]')?.addEventListener("click", () => {
      this.showHiddenMembers = !this.showHiddenMembers;
      this.render({ force: true });
    });

    el.querySelector('[data-action="syncMembers"]')?.addEventListener("click", async () => {
      await syncGuildRosterSnapshots();
      ui.notifications?.info("Registre des membres synchronisé avec les fiches d'acteurs !");
      this.render({ force: true });
    });

    for (const btn of el.querySelectorAll('[data-action="openActorSheet"]')) {
      btn.addEventListener("click", () => {
        game.actors?.get(btn.dataset.actorId)?.sheet?.render({ force: true });
      });
    }

    for (const btn of el.querySelectorAll('[data-action="editMemberProfile"]')) {
      btn.addEventListener("click", () => this._openMemberProfileEditor(btn.dataset.actorId));
    }

    for (const btn of el.querySelectorAll('[data-action="toggleMemberHidden"]')) {
      btn.addEventListener("click", async () => {
        await dispatchBastionAction("toggleMemberVisibility", {
          actorId: btn.dataset.actorId,
          mode: "hidden"
        });
      });
    }

    for (const btn of el.querySelectorAll('[data-action="pinMember"]')) {
      btn.addEventListener("click", async () => {
        await dispatchBastionAction("toggleMemberVisibility", {
          actorId: btn.dataset.actorId,
          mode: "pin"
        });
      });
    }
  }
}

export function openBastionBoard({ tab = null } = {}) {
  let app = foundry.applications.instances.get("west-marches-bastion-board");
  if (app) {
    if (tab) app.tab = tab;
    app.render({ force: true });
    app.bringToFront?.();
  } else {
    app = new WestMarchesBastionBoardApp({ tab: tab || "rumors" });
    app.render({ force: true });
  }
  return app;
}
