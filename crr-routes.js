// ─── CHRONO RALLYE RACE — ROUTES SERVEUR ───────────────────────────────────────
// Se greffe sur l'existant : réutilise l'authentification (jetons signés),
// le rate-limit et le stockage (Postgres si dispo, sinon fichier sur le Volume).
// Le client n'envoie JAMAIS de temps : il envoie ses choix, le serveur recalcule.
'use strict';

const fs = require('fs');
const path = require('path');
const E = require('./crr-engine.js');
const { RALLYES } = require('./crr-rallyes.js');

module.exports = function mountCRR(deps) {
  const { app, pool, isDbReady, tokenFrom, rateLimit, DATA_DIR, visiblesPour } = deps;

  // ── Stockage ────────────────────────────────────────────────────────────────
  const FILE = path.join(DATA_DIR, 'crr.json');
  let store = { ecuries: {}, jokers: {}, completions: {}, resultats: {}, rallyes: {} };
  // rallyes : { id: {...} } — rallyes créés/édités via la page admin (priment sur crr-rallyes.js)
  // resultats : { rallyeId: { crewId: { ES1: 3, ES2: 'Ab', ... } } } — saisis via la page admin
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && typeof raw === 'object') store = {
      ecuries: raw.ecuries || {}, jokers: raw.jokers || {}, completions: raw.completions || {},
      resultats: raw.resultats || {}, rallyes: raw.rallyes || {},
    };
  } catch (e) { /* premier lancement */ }

  // ── Compte administrateur ───────────────────────────────────────────────────
  // Défini par la variable d'environnement CRR_ADMIN (modifiable dans Railway
  // sans toucher au code). Valeur de repli : 'zezeben'.
  const ADMIN = (process.env.CRR_ADMIN || 'zezeben').trim().toLowerCase();
  function estAdmin(req) {
    const u = tokenFrom(req);
    return u && String(u).trim().toLowerCase() === ADMIN ? u : null;
  }
  function saveFile() {
    try { fs.writeFileSync(FILE, JSON.stringify(store)); }
    catch (e) { console.error('CRR sauvegarde fichier échouée:', e.message); }
  }

  // Les tables sont créées dès que Postgres répond. On ne se fie PAS à isDbReady()
  // au démarrage : server.js le met à true plus tard (à la fin de initDb()), donc
  // au moment où ce module est monté le drapeau est encore false. On attend donc
  // que la base réponde, puis on crée les tables.
  let tablesPretes = false;

  async function initTables(essai) {
    essai = essai || 1;
    if (!pool) { console.log('CRR — stockage : FICHIER (pas de Postgres)'); return; }
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS crr_config (
        cle  TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        maj  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS crr_resultats (
        rallye TEXT PRIMARY KEY,
        data   TEXT NOT NULL,
        maj    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS crr_ecuries (
        rallye TEXT NOT NULL,
        joueur TEXT NOT NULL,
        equipages JSONB NOT NULL,
        voiture TEXT NOT NULL,
        cout INT NOT NULL,
        cree BIGINT NOT NULL,
        joker_rallye TEXT,
        PRIMARY KEY (rallye, joueur)
      )`);
      // migration douce : ajoute la colonne si la table existait déjà sans elle
      await pool.query(`ALTER TABLE crr_ecuries ADD COLUMN IF NOT EXISTS joker_rallye TEXT`);
      await pool.query(`CREATE TABLE IF NOT EXISTS crr_jokers (
        rallye TEXT NOT NULL,
        joueur TEXT NOT NULL,
        joker TEXT NOT NULL,
        ss TEXT NOT NULL,
        equipage TEXT NOT NULL,
        pose BIGINT NOT NULL,
        PRIMARY KEY (rallye, joueur, joker)
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS stats_evenements (
        id     BIGSERIAL PRIMARY KEY,
        jeu    TEXT NOT NULL,
        type   TEXT NOT NULL,
        joueur TEXT,
        ts     BIGINT NOT NULL
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS stats_ev_jeu_type ON stats_evenements (jeu, type)`);
      tablesPretes = true;
      console.log('CRR — stockage : POSTGRES ✔ (tables prêtes)');
      chargerResultatsDb();          // récupère les résultats saisis en admin
      chargerRallyesDb();            // récupère les rallyes créés en admin
    } catch (e) {
      // Postgres pas encore joignable au démarrage : on réessaie quelques fois.
      if (essai < 5) {
        console.log('CRR — Postgres pas encore prêt (essai ' + essai + '), nouvelle tentative dans 3s…');
        setTimeout(() => initTables(essai + 1), 3000);
      } else {
        console.error('CRR — tables indisponibles → repli fichier :', e.message);
      }
    }
  }
  initTables();

  // Postgres n'est utilisé que si les tables existent VRAIMENT.
  // Sinon on écrit dans le fichier du Volume : le jeu marche quand même.
  function pg() { return !!pool && tablesPretes && isDbReady(); }

  const cle = (r, u) => r + '|' + u;

  // Mémorise l'instant où un rallye devient complet (toutes spéciales saisies).
  // Renvoie ce timestamp (ou null si le rallye n'est pas encore complet).
  function completeDepuis(r) {
    if (!E.pret(r)) return null;
    const nb = r.speciales.length;
    const courues = r.speciales.filter((s, i) => E.speciqleCourue(r, i)).length;
    if (!(courues >= nb && nb > 0)) return null;      // pas complet
    if (!store.completions[r.id]) {                   // 1re fois qu'on le voit complet
      store.completions[r.id] = Date.now();
      saveFile();
    }
    return store.completions[r.id];
  }
  // état d'un rallye en tenant compte de la période de grâce de 24 h
  function etatDe(r, now) {
    now = now || Date.now();
    // Un rallye en BROUILLON n'est jamais ouvert aux joueurs : il reste "attente"
    // (visible et modifiable seulement dans la page admin) jusqu'à ce que tu le publies.
    if (r.brouillon) return 'attente';
    // Clôture MANUELLE : case « Rallye terminé » cochée dans la page admin.
    if (r.termine) return 'termine';
    const e = E.etat(r, now, completeDepuis(r));
    // Clôture automatique : un rallye "en cours" est considéré terminé dès qu'un
    // rallye PLUS RÉCENT a démarré (ouvert à la composition ou déjà parti).
    // Ainsi l'ancien passe en "terminé" tout seul quand le suivant est lancé.
    if (e === 'encours' && r.debut) {
      const debutR = Date.parse(r.debut);
      const suivantDemarre = baseRallyes().some(autre => {
        if (autre.id === r.id || !autre.debut || autre.brouillon) return false;   // un brouillon ne clôture rien
        if (champDe(autre) !== champDe(r)) return false;          // seulement dans le MÊME championnat
        if (Date.parse(autre.debut) <= debutR) return false;      // pas plus récent
        const ea = E.etat(autre, now, completeDepuis(autre));     // état brut (sans récursion)
        return ea === 'ouvert' || ea === 'encours';
      });
      if (suivantDemarre) return 'termine';
    }
    return e;
  }

  // Un joker rallye posé sur la voiture (ancienne règle) ne compte plus : on le masque partout.
  function sansJokerVoiture(ec) {
    if (ec && ec.jokerRallye && ec.jokerRallye.cible === 'voiture') return Object.assign({}, ec, { jokerRallye: null });
    return ec;
  }
  async function getEcurie(rallyeId, user) {
    if (pg()) {
      const q = await pool.query('SELECT equipages,voiture,cout,joker_rallye FROM crr_ecuries WHERE rallye=$1 AND joueur=$2', [rallyeId, user]);
      if (!q.rowCount) return null;
      const r = q.rows[0];
      return sansJokerVoiture({ user, equipages: r.equipages, voiture: r.voiture, cout: r.cout,
               jokerRallye: r.joker_rallye ? JSON.parse(r.joker_rallye) : null });
    }
    return sansJokerVoiture(store.ecuries[cle(rallyeId, user)] || null);
  }
  async function getEcuries(rallyeId) {
    if (pg()) {
      const q = await pool.query('SELECT joueur,equipages,voiture,cout,joker_rallye FROM crr_ecuries WHERE rallye=$1', [rallyeId]);
      return q.rows.map(r => sansJokerVoiture({ user: r.joueur, equipages: r.equipages, voiture: r.voiture, cout: r.cout,
               jokerRallye: r.joker_rallye ? JSON.parse(r.joker_rallye) : null }));
    }
    return Object.keys(store.ecuries)
      .filter(k => k.startsWith(rallyeId + '|'))
      .map(k => sansJokerVoiture(store.ecuries[k]));
  }
  async function setEcurie(rallyeId, ec) {
    if (pg()) {
      await pool.query(
        `INSERT INTO crr_ecuries (rallye,joueur,equipages,voiture,cout,cree,joker_rallye) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (rallye,joueur) DO UPDATE SET equipages=$3, voiture=$4, cout=$5, cree=$6, joker_rallye=$7`,
        [rallyeId, ec.user, JSON.stringify(ec.equipages), ec.voiture, ec.cout, Date.now(),
         ec.jokerRallye ? JSON.stringify(ec.jokerRallye) : null]
      );
      return;
    }
    store.ecuries[cle(rallyeId, ec.user)] = ec;
    saveFile();
  }
  // Spéciales annulées d'un rallye : un joker spéciale posé dessus est rendu au joueur.
  // Il reste en base (si l'annulation était une erreur, il revient tout seul), mais il ne compte plus :
  // ni dans le quota de 3, ni comme joker déjà utilisé.
  function ssAnnulees(rallyeId) {
    const r = tousRallyes().find(x => x.id === rallyeId);
    return r ? (r.speciales || []).map(s => s.code).filter(c => E.specialeAnnulee(r, c)) : [];
  }
  async function jokersBruts(rallyeId, user) {
    if (pg()) {
      const q = await pool.query('SELECT joker,ss,equipage FROM crr_jokers WHERE rallye=$1 AND joueur=$2 ORDER BY pose', [rallyeId, user]);
      return q.rows;
    }
    return store.jokers[cle(rallyeId, user)] || [];
  }
  async function getJokers(rallyeId, user) {
    const an = ssAnnulees(rallyeId);
    return (await jokersBruts(rallyeId, user)).filter(j => !an.includes(j.ss));
  }
  async function getTousJokers(rallyeId) {
    const par = {}, an = ssAnnulees(rallyeId);
    if (pg()) {
      const q = await pool.query('SELECT joueur,joker,ss,equipage FROM crr_jokers WHERE rallye=$1', [rallyeId]);
      q.rows.filter(r => !an.includes(r.ss)).forEach(r => { (par[r.joueur] = par[r.joueur] || []).push({ joker: r.joker, ss: r.ss, equipage: r.equipage }); });
      return par;
    }
    for (const k in store.jokers) {
      if (!k.startsWith(rallyeId + '|')) continue;
      par[k.split('|')[1]] = store.jokers[k].filter(j => !an.includes(j.ss));
    }
    return par;
  }
  // Écurie modifiée : les jokers spéciale posés sur un équipage qui n'en fait plus partie
  // sont annulés (sinon ils compteraient dans le quota de 3 sans jamais servir).
  // Renvoie le nombre de jokers annulés.
  async function retirerJokersHorsEcurie(rallyeId, user, equipages) {
    const garder = equipages.map(String);
    if (pg()) {
      const q = await pool.query(
        'DELETE FROM crr_jokers WHERE rallye=$1 AND joueur=$2 AND NOT (equipage = ANY($3::text[]))',
        [rallyeId, user, garder]
      );
      return q.rowCount || 0;
    }
    const k = cle(rallyeId, user);
    const avant = store.jokers[k] || [];
    const apres = avant.filter(j => garder.includes(String(j.equipage)));
    if (apres.length !== avant.length) { store.jokers[k] = apres; saveFile(); }
    return avant.length - apres.length;
  }
  async function retirerJoker(rallyeId, user, joker, ss) {
    if (pg()) return pool.query('DELETE FROM crr_jokers WHERE rallye=$1 AND joueur=$2 AND joker=$3 AND ss=$4', [rallyeId, user, joker, ss]);
    const k = cle(rallyeId, user);
    store.jokers[k] = (store.jokers[k] || []).filter(j => !(j.joker === joker && j.ss === ss));
  }
  async function addJoker(rallyeId, user, jk) {
    // Un joker rendu (spéciale annulée) laisse sa place : le même s'il est reposé,
    // sinon le plus ancien, pour ne jamais dépasser le quota même si l'annulation est corrigée.
    const an = ssAnnulees(rallyeId), bruts = await jokersBruts(rallyeId, user), rendus = bruts.filter(j => an.includes(j.ss));
    const laisse = rendus.find(j => j.joker === jk.joker) || (bruts.length >= E.MAX_JOKERS ? rendus[0] : null);
    if (laisse) await retirerJoker(rallyeId, user, laisse.joker, laisse.ss);
    if (pg()) {
      await pool.query(
        'INSERT INTO crr_jokers (rallye,joueur,joker,ss,equipage,pose) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
        [rallyeId, user, jk.joker, jk.ss, jk.equipage, Date.now()]
      );
      return;
    }
    const k = cle(rallyeId, user);
    (store.jokers[k] = store.jokers[k] || []).push(jk);
    saveFile();
  }

  // ── Persistance des résultats saisis en admin ───────────────────────────────
  async function sauverResultatsDb(rid) {
    if (!pg()) return;                       // pas de Postgres : le fichier suffit
    try {
      await pool.query(
        `INSERT INTO crr_resultats (rallye, data, maj) VALUES ($1,$2,NOW())
         ON CONFLICT (rallye) DO UPDATE SET data=$2, maj=NOW()`,
        [rid, JSON.stringify(store.resultats[rid] || {})]);
    } catch (e) { console.error('CRR sauvegarde résultats:', e.message); }
  }
  async function chargerResultatsDb() {
    // Appelé dès que nos tables sont prêtes, souvent AVANT que server.js ne déclare la base prête :
    // on ne passe donc pas par pg(), sinon rien n'était chargé.
    if (!pool || !tablesPretes) return;
    try {
      const { rows } = await pool.query('SELECT rallye, data FROM crr_resultats');
      for (const r of rows) {
        try { store.resultats[r.rallye] = JSON.parse(r.data) || {}; } catch (_) {}
      }
      if (rows.length) console.log(`CRR — résultats chargés depuis Postgres (${rows.length} rallye(s))`);
    } catch (e) { console.error('CRR chargement résultats:', e.message); }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────
  // Renvoie une COPIE du rallye dont les résultats fusionnent :
  //   1) ceux saisis via la page admin (prioritaires),
  //   2) ceux écrits dans crr-rallyes.js (repli).
  // Les anciens rallyes continuent donc de marcher sans migration.
  function avecResultats(r) {
    const saisis = store.resultats[r.id];
    if (!saisis || !Object.keys(saisis).length) return r;
    const fusion = {};
    for (const id of Object.keys(r.resultats || {})) fusion[id] = Object.assign({}, r.resultats[id]);
    for (const id of Object.keys(saisis)) fusion[id] = Object.assign({}, fusion[id] || {}, saisis[id]);
    return Object.assign({}, r, { resultats: fusion });
  }

  // Liste de base : les rallyes du fichier + ceux créés en admin.
  // Un rallye créé en admin avec le même id REMPLACE celui du fichier.
  function baseRallyes() {
    const parId = {};
    for (const r of RALLYES) parId[r.id] = r;
    for (const id of Object.keys(store.rallyes)) parId[id] = store.rallyes[id];
    const liste = Object.keys(parId).map(id => parId[id]);
    // tri par date de début quand elle existe
    liste.sort((a, b) => {
      const da = a.debut ? Date.parse(a.debut) : Infinity;
      const db = b.debut ? Date.parse(b.debut) : Infinity;
      if (da !== db) return da - db;
      return 0;
    });
    return liste;
  }

  // Tous les rallyes, avec les résultats saisis en admin déjà fusionnés.
  function tousRallyes() { return baseRallyes().map(avecResultats); }

  // Rallye "courant" = le dernier dont la clôture est passée, sinon le prochain.
  function rallyeCourant() {
    const now = Date.now();
    // ombre locale : version fusionnée (fichier + admin), sans les brouillons (réservés à l'admin)
    const RALLYES = tousRallyes().filter(r => !r.brouillon);
    // 1) un rallye OUVERT à la composition prime : c'est celui qu'on peut jouer
    //    maintenant, il passe devant un vieux rallye resté "en cours".
    const ouverts = RALLYES.filter(r => etatDe(r, now) === 'ouvert');
    if (ouverts.length) return ouverts[0];
    // 2) sinon, un rallye en cours (parti mais pas fini)
    const enCours = RALLYES.filter(r => etatDe(r, now) === 'encours');
    if (enCours.length) return enCours[enCours.length - 1];
    // 3) le prochain du calendrier (données pas encore saisies).
    //    On se fie à `debut` (date ISO) si elle existe, sinon à l'ordre du fichier.
    const attente = RALLYES.filter(r => etatDe(r, now) === 'attente');
    if (attente.length) {
      const avec = attente.filter(r => r.debut);
      if (avec.length) {
        // Un rallye qui a lieu AUJOURD'HUI reste le rallye courant toute la journée :
        // on compare au début de la journée, pas à l'heure actuelle.
        const d = new Date(now);
        const debutDuJour = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        const aVenir = avec.filter(r => Date.parse(r.debut) >= debutDuJour)
                           .sort((a, b) => Date.parse(a.debut) - Date.parse(b.debut));
        if (aVenir.length) return aVenir[0];           // aujourd'hui, sinon le prochain
        const passes = avec.slice().sort((a, b) => Date.parse(b.debut) - Date.parse(a.debut));
        return passes[0];                              // sinon le plus récent
      }
      return attente[0];
    }
    // 4) sinon le dernier couru (null si le calendrier est vide)
    return RALLYES[RALLYES.length - 1] || null;
  }
  function trouverRallye(id) {
    const r = baseRallyes().find(x => x.id === id && !x.brouillon);   // un brouillon n'est jamais servi aux joueurs
    return r ? avecResultats(r) : rallyeCourant();
  }

  // Vue publique d'un rallye : on n'expose que ce qui est utile au client.
  // ── Championnats ─────────────────────────────────────────────────────────
  // Chaque rallye appartient à UN championnat ; chaque championnat a son classement par saison.
  const CHAMPS = [
    { id: 'wrc',         nom: 'Championnat du monde',  court: 'WRC' },
    { id: 'erc',         nom: "Championnat d'Europe",  court: 'ERC' },
    { id: 'fr-asphalte', nom: 'France Asphalte',       court: 'France Asphalte' },
    { id: 'fr-terre',    nom: 'France Terre',          court: 'France Terre' },
  ];
  // Clé du championnat d'un rallye. Les anciens rallyes avaient un texte libre (« WRC 2026 ») :
  // on le reconnaît ; à défaut, Championnat du monde.
  function champDe(r) {
    const t = String((r && r.championnat) || '').trim().toLowerCase();
    if (CHAMPS.some(c => c.id === t)) return t;
    if (/terre/.test(t)) return 'fr-terre';
    if (/asphalte|bitume/.test(t)) return 'fr-asphalte';
    if (/\berc\b|europe/.test(t)) return 'erc';
    return 'wrc';
  }
  // Saison = année du rallye
  function saisonDe(r) {
    const s = String(r.debut || r.cloture || '').slice(0, 4);
    if (/^\d{4}$/.test(s)) return +s;
    const m = String(r.dates || '').match(/(20\d\d)/);
    return m ? +m[1] : new Date().getFullYear();
  }
  function infoChamp(id) { return CHAMPS.find(c => c.id === id) || CHAMPS[0]; }

  function vueRallye(r, now) {
    const sp = r.speciales || [];
    const courues = sp.map((s, i) => E.speciqleCourue(r, i));
    return {
      id: r.id, nom: r.nom, dates: r.dates, lieu: r.lieu, surface: r.surface,
      championnat: r.championnat, champ: champDe(r), champNom: infoChamp(champDe(r)).court, saison: saisonDe(r),
      classes: r.classes || {},
      etat: etatDe(r, now), pret: E.pret(r),
      cloture: r.cloture, ouvert: E.ecurieOuverte(r, now),
      speciales: sp.map((s, i) => ({
        code: s.code, nom: s.nom, km: s.km, depart: s.depart,
        courue: courues[i],
        annulee: courues[i] && E.specialeAnnulee(r, s.code),
        partie: s.depart ? now >= Date.parse(s.depart) : courues[i],
      })),
      engages: (r.engages || []).map(e => ({
        id: e.id, pilote: e.pilote, copilote: e.copilote, classe: e.classe,
        modele: e.modele, cout: e.cout, estim: !!e.estim,
      })),
      voitures: (r.voitures || []).map(v => ({
        modele: v.modele, classes: v.classes, cout: v.cout,
        n: (r.engages || []).filter(e => e.modele === v.modele).length,
      })),
      budget: E.BUDGET, maxJokers: E.MAX_JOKERS,
    };
  }

  // ── ROUTES ──────────────────────────────────────────────────────────────────

  // Le rallye du week-end (public, pas besoin d'être connecté)
  app.get('/api/crr/rallye', (req, res) => {
    const now = Date.now();
    const r = req.query.rallye ? trouverRallye(req.query.rallye) : rallyeCourant();
    // Calendrier vide : aucun rallye à montrer (la page affiche un message d'attente)
    if (!r) return res.json({ ok: true, rallye: null, calendrier: [] });
    const calendrier = tousRallyes().filter(x => !x.brouillon).map(x => ({
      id: x.id, nom: x.nom, dates: x.dates, lieu: x.lieu, surface: x.surface,
      championnat: x.championnat, champ: champDe(x), champNom: infoChamp(champDe(x)).court, saison: saisonDe(x),
      etat: etatDe(x, now),
      engages: (x.engages || []).length,
      speciales: (x.speciales || []).length,
      courues: (x.speciales || []).filter((s, i) => E.speciqleCourue(x, i)).length,
    }));
    res.json({ ok: true, rallye: vueRallye(r, now), calendrier });
  });

  // Mon écurie + mes jokers sur ce rallye
  app.get('/api/crr/moi', async (req, res) => {
    const user = tokenFrom(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Session expirée — reconnecte-toi.' });
    try {
      const r = trouverRallye(req.query.rallye);
      if (!r) return res.json({ ok: true, ecurie: null, jokers: [], course: null });
      const ec = await getEcurie(r.id, user);
      const jk = await getJokers(r.id, user);
      let course = null;
      if (ec) course = E.calculerRallye(r, ec, jk);
      // jokers rendus parce que leur spéciale a été annulée (pour prévenir le joueur)
      const an = ssAnnulees(r.id);
      const rendus = an.length ? (await jokersBruts(r.id, user)).filter(j => an.includes(j.ss)).map(j => ({ joker: j.joker, ss: j.ss })) : [];
      res.json({ ok: true, ecurie: ec, jokers: jk, rendus, course });
    } catch (e) {
      console.error('GET /api/crr/moi', e.message);
      res.status(500).json({ ok: false, error: 'Indisponible pour le moment.' });
    }
  });

  // Composer / modifier son écurie (fermé au départ de l'ES1)
  app.post('/api/crr/ecurie', async (req, res) => {
    const user = tokenFrom(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Session expirée — reconnecte-toi.' });
    if (!rateLimit('crr:ec:' + user, 30, 3600000))
      return res.status(429).json({ ok: false, error: 'Trop de modifications. Réessaie plus tard.' });

    const b = req.body || {};
    const r = trouverRallye(b.rallye);
    if (!r) return res.status(404).json({ ok: false, error: 'Aucun rallye au calendrier.' });
    if (!E.pret(r))
      return res.status(403).json({ ok: false, error: 'Les engagés de ce rallye ne sont pas encore publiés.' });
    if (!E.ecurieOuverte(r, Date.now()))
      return res.status(403).json({ ok: false, error: 'Les écuries sont closes : le rallye est parti.' });

    const equipages = Array.isArray(b.equipages) ? b.equipages.map(String) : [];
    const voiture = typeof b.voiture === 'string' ? b.voiture : '';
    const v = E.validerEcurie(r, equipages, voiture);
    if (!v.ok) return res.status(400).json({ ok: false, error: v.error });

    try {
      // on préserve le joker rallye déjà posé, sauf s'il ne cible plus l'écurie
      const ancienne = await getEcurie(r.id, user);
      let jokerRallye = ancienne ? ancienne.jokerRallye : null;
      if (jokerRallye) {
        // la voiture n'est plus une cible possible : un ancien joker sur la voiture est retiré
        const cibleOk = jokerRallye.cible !== 'voiture' && equipages.includes(jokerRallye.cible);
        // Talent caché : la cible doit toujours coûter 10
        let coutOk = true;
        if (jokerRallye.joker === 'talent') {
          const cc = jokerRallye.cible === 'voiture'
            ? ((r.voitures || []).find(x => x.modele === voiture) || {}).cout
            : ((r.engages || []).find(x => x.id === jokerRallye.cible) || {}).cout;
          coutOk = cc === 10;
        }
        if (!cibleOk || !coutOk) jokerRallye = null;   // la cible a disparu : on retire le joker
      }
      const jokerRallyeRetire = !!(ancienne && ancienne.jokerRallye && !jokerRallye);
      await setEcurie(r.id, { user, equipages, voiture, cout: v.cout, jokerRallye });
      const jokersRetires = ancienne ? await retirerJokersHorsEcurie(r.id, user, equipages) : 0;
      res.json({ ok: true, cout: v.cout, jokerRallye, jokerRallyeRetire, jokersRetires });
    } catch (e) {
      console.error('POST /api/crr/ecurie', e.message);
      res.status(500).json({ ok: false, error: 'Enregistrement impossible.' });
    }
  });

  // Poser ou retirer le JOKER RALLYE (0 ou 1 par écurie, avant l'ES1)
  //   body { rallye, joker, cible }  cible = id d'un des 3 équipages (jamais la voiture)
  //   joker vide ou 'aucun' => retire le joker rallye
  app.post('/api/crr/joker-rallye', async (req, res) => {
    const user = tokenFrom(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Session expirée — reconnecte-toi.' });
    if (!rateLimit('crr:jr:' + user, 40, 3600000))
      return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie plus tard.' });

    const b = req.body || {};
    const r = trouverRallye(b.rallye);
    if (!r) return res.status(404).json({ ok: false, error: 'Aucun rallye au calendrier.' });
    try {
      const ec = await getEcurie(r.id, user);
      if (!ec) return res.status(400).json({ ok: false, error: 'Compose d\'abord ton écurie.' });
      if (!E.ecurieOuverte(r, Date.now()))
        return res.status(403).json({ ok: false, error: 'Le rallye a commencé : le joker rallye est verrouillé.' });

      const joker = String(b.joker || '').trim();
      // retrait
      if (!joker || joker === 'aucun') {
        ec.jokerRallye = null;
        await setEcurie(r.id, ec);
        return res.json({ ok: true, jokerRallye: null });
      }
      const cible = String(b.cible || '');
      const v = E.validerJokerRallye(r, ec, joker, cible, Date.now());
      if (!v.ok) return res.status(400).json({ ok: false, error: v.error });

      ec.jokerRallye = { joker, cible };
      await setEcurie(r.id, ec);
      res.json({ ok: true, jokerRallye: ec.jokerRallye });
    } catch (e) {
      console.error('POST /api/crr/joker-rallye', e.message);
      res.status(500).json({ ok: false, error: 'Enregistrement impossible.' });
    }
  });

  // Poser un joker (1 joker + 1 spéciale à venir + 1 équipage de mon écurie)
  app.post('/api/crr/joker', async (req, res) => {
    const user = tokenFrom(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Session expirée — reconnecte-toi.' });
    if (!rateLimit('crr:jk:' + user, 40, 3600000))
      return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie plus tard.' });

    const b = req.body || {};
    const r = trouverRallye(b.rallye);
    if (!r) return res.status(404).json({ ok: false, error: 'Aucun rallye au calendrier.' });
    try {
      const ec = await getEcurie(r.id, user);
      if (!ec) return res.status(400).json({ ok: false, error: 'Compose d\'abord ton écurie.' });
      const poses = await getJokers(r.id, user);
      const v = E.validerJoker(r, ec, poses, String(b.joker), String(b.ss), String(b.equipage), Date.now());
      if (!v.ok) return res.status(400).json({ ok: false, error: v.error });

      await addJoker(r.id, user, { joker: String(b.joker), ss: String(b.ss), equipage: String(b.equipage) });
      res.json({ ok: true, jokers: await getJokers(r.id, user) });
    } catch (e) {
      console.error('POST /api/crr/joker', e.message);
      res.status(500).json({ ok: false, error: 'Enregistrement impossible.' });
    }
  });

  // Classement du rallye : général + par spéciale. Tout est recalculé ici.
  app.get('/api/crr/classement', async (req, res) => {
    try {
      const r = trouverRallye(req.query.rallye);
      if (!r || !E.pret(r)) return res.json({ ok: true, general: [], parSpeciale: {}, generalParSS: {}, joueurs: 0 });
      const ecuries = await visiblesPour(tokenFrom(req), await getEcuries(r.id), x => x.user);
      const jokers = await getTousJokers(r.id);
      if (!ecuries.length) return res.json({ ok: true, general: [], parSpeciale: {}, generalParSS: {}, joueurs: 0 });

      const general = E.classement(r, ecuries, jokers);
      general.forEach(l => { l.points = E.points(l.rang, general.length); });

      // Les compositions ne sont révélées qu'une fois les écuries closes :
      // sinon les derniers à composer pourraient copier les meilleurs.
      const revele = !E.ecurieOuverte(r, Date.now());

      // classement de chaque spéciale courue (les temps DE la spéciale)
      const parSpeciale = {};
      (r.speciales || []).forEach((s, i) => {
        if (!E.speciqleCourue(r, i)) return;
        const lignes = ecuries.map(ec => {
          const c = E.calculerSpeciale(r, ec, jokers[ec.user] || [], i);
          const l = { user: ec.user, temps: c.temps, delta: c.delta };
          if (revele) {
            l.detail = c.detail.map(d => ({
              pilote: d.pilote, classe: d.classe, engages: d.engages,
              res: d.res, brut: d.brut, bmJk: d.bmJk, bm: d.bm, joker: d.joker, jokerRallye: d.jokerRallye,
            }));
            l.voiture = c.voiture;
          }
          return l;
        }).sort((a, b) => a.temps - b.temps);
        const meilleur = lignes.length ? lignes[0].temps : 0;
        lignes.forEach((l, k) => { l.rang = k + 1; l.ecart = E.r1(l.temps - meilleur); });
        parSpeciale[s.code] = lignes;
      });

      // composition de chaque écurie (révélée après clôture)
      const compos = {};
      if (revele) {
        ecuries.forEach(ec => {
          compos[ec.user] = {
            equipages: ec.equipages.map(id => {
              const e = (r.engages || []).find(x => x.id === id);
              return e ? { id: e.id, pilote: e.pilote, classe: e.classe, cout: e.cout } : { id };
            }),
            voiture: ec.voiture,
            cout: ec.cout,
            jokers: (jokers[ec.user] || []).map(j => ({ joker: j.joker, ss: j.ss, equipage: j.equipage })),
            jokerRallye: ec.jokerRallye || null,
          };
        });
      }

      // classement GÉNÉRAL à l'issue de chaque spéciale, avec évolution des places
      const generalParSS = E.generalParSpeciale(r, ecuries, jokers);

      res.json({ ok: true, general, parSpeciale, generalParSS, compos, revele,
                 joueurs: general.length });
    } catch (e) {
      console.error('GET /api/crr/classement', e.message);
      res.status(500).json({ ok: false, error: 'Classement indisponible.' });
    }
  });

  // Championnat : points cumulés sur tous les rallyes déjà courus
  // Rallye fini pour le championnat : toutes les spéciales (classement final compris) sont saisies,
  // ou le rallye est clôturé (case « Rallye terminé » de l'admin, ou rallye suivant lancé).
  function rallyeFini(r, now) {
    const nb = (r.speciales || []).length;
    const courues = (r.speciales || []).filter((s, i) => E.speciqleCourue(r, i)).length;
    return (nb > 0 && courues >= nb) || etatDe(r, now) === 'termine';
  }

  app.get('/api/crr/championnat', async (req, res) => {
    try {
      const now = Date.now();
      const total = {};
      const done = [];
      const liste = tousRallyes().filter(r => !r.brouillon);
      // championnat demandé, sinon celui du rallye courant
      let champ = String(req.query.champ || ''), saison = parseInt(req.query.saison, 10);
      if (!CHAMPS.some(c => c.id === champ) || !saison) {
        // par défaut : le championnat du dernier rallye TERMINÉ (celui qui vient de compter),
        // sinon celui du rallye courant
        const joues = liste.filter(r => E.pret(r) && rallyeFini(r, now));
        const rc = joues.length ? joues[joues.length - 1] : rallyeCourant();
        champ = rc ? champDe(rc) : 'wrc';
        saison = rc ? saisonDe(rc) : new Date().getFullYear();
      }
      // tous les championnats qui ont au moins un rallye au calendrier (pour les pastilles)
      const vus = {};
      for (const r of liste) {
        const k = champDe(r) + '|' + saisonDe(r);
        vus[k] = vus[k] || { champ: champDe(r), saison: saisonDe(r), rallyes: 0 };
        vus[k].rallyes++;
      }
      const ordre = CHAMPS.map(c => c.id);
      const championnats = Object.values(vus)
        .map(c => Object.assign(c, { nom: infoChamp(c.champ).nom, court: infoChamp(c.champ).court }))
        .sort((a, b) => b.saison - a.saison || ordre.indexOf(a.champ) - ordre.indexOf(b.champ));
      const enCours = [];
      for (const r of liste) {
        if (champDe(r) !== champ || saisonDe(r) !== saison) continue;
        if (!E.pret(r)) continue;
        const nbCourues = r.speciales.filter((s, i) => E.speciqleCourue(r, i)).length;
        if (!nbCourues) continue;
        // Un rallye ne compte au championnat qu'une fois TERMINÉ : pendant la course,
        // le classement du championnat ne bouge pas.
        if (!rallyeFini(r, now)) {
          enCours.push({ id: r.id, nom: r.nom, courues: nbCourues, speciales: r.speciales.length });
          continue;
        }
        const ecuries = await visiblesPour(tokenFrom(req), await getEcuries(r.id), x => x.user);
        if (!ecuries.length) continue;
        const jokers = await getTousJokers(r.id);
        const cl = E.classement(r, ecuries, jokers);
        // classement de CE rallye, avec points
        const lignes = cl.map(l => {
          const p = E.points(l.rang, cl.length);
          total[l.user] = (total[l.user] || 0) + p;
          return { rang: l.rang, user: l.user, total: l.total, points: p };
        });
        done.push({
          id: r.id, nom: r.nom, dates: r.dates, surface: r.surface,
          joueurs: cl.length,
          courues: nbCourues, speciales: r.speciales.length,
          termine: true,
          classement: lignes,
        });
      }
      const classement = Object.keys(total)
        .map(u => ({ user: u, points: total[u] }))
        .sort((a, b) => b.points - a.points);
      classement.forEach((l, i) => { l.rang = i + 1; });
      res.json({ ok: true, classement, rallyes: done, provisoire: false, enCours,
                 champ, saison, nom: infoChamp(champ).nom, court: infoChamp(champ).court, championnats });
    } catch (e) {
      console.error('GET /api/crr/championnat', e.message);
      res.status(500).json({ ok: false, error: 'Championnat indisponible.' });
    }
  });

  console.log('CRR — routes montées (/api/crr/*)');

  // ══════════════════════════════════════════════════════════════════════════
  //  ADMINISTRATION — saisie des résultats sans commit
  //  Réservé au compte défini par CRR_ADMIN (défaut : zezeben).
  // ══════════════════════════════════════════════════════════════════════════

  // Analyse un collage "46:3, 3:1, 86:Ab" → { '46':3, '3':1, '86':'Ab' } + erreurs
  function estAnnulation(texte) { return /^\s*annul[ée]e?\s*$/i.test(String(texte || '').normalize('NFC')); }
  function analyser(texte, rallye, ssCode) {
    const out = {}, erreurs = [], vus = new Set();
    // « Annulée » : temps forfaitaire pour tous, sauf ceux qui sont déjà hors course (ils le restent)
    if (estAnnulation(texte)) {
      const plein = tousRallyes().find(x => x.id === rallye.id) || rallye;   // avec les résultats déjà saisis
      const i = (rallye.speciales || []).findIndex(s => s.code === ssCode);
      (rallye.engages || []).forEach(e => {
        const avant = i > 0 ? ((plein.resultats || {})[e.id] || {})[rallye.speciales[i - 1].code] : null;
        out[String(e.id)] = (avant === 'Ab' || avant === 'Fo') && E.horsCourse(plein, e.id, i - 1) ? avant : 'Tf';
      });
      return { positions: out, erreurs };
    }
    const ids = new Set((rallye.engages || []).map(e => String(e.id)));
    const morceaux = String(texte || '')
      .split(/[,;\n\r]+/).map(x => x.trim()).filter(Boolean);

    for (const m of morceaux) {
      const p = m.split(':');
      if (p.length !== 2) { erreurs.push(`« ${m} » : format attendu numéro:position`); continue; }
      const id = p[0].trim().replace(/^#/, '');
      const v = p[1].trim();
      if (!ids.has(id)) { erreurs.push(`« ${id} » : numéro inconnu dans les engagés`); continue; }
      if (vus.has(id)) { erreurs.push(`« ${id} » : saisi deux fois`); continue; }
      vus.add(id);

      if (/^(ab|abandon)$/i.test(v)) { out[id] = 'Ab'; continue; }
      if (/^(tf|forfaitaire)$/i.test(v)) { out[id] = 'Tf'; continue; }
      if (/^(fo|forfait)$/i.test(v)) { out[id] = 'Fo'; continue; }
      const n = parseInt(v, 10);
      if (!isFinite(n) || n < 1) { erreurs.push(`« ${m} » : position invalide (${v})`); continue; }
      const eng = (rallye.engages || []).find(e => String(e.id) === id);
      const nbClasse = (rallye.classes || {})[eng.classe] || 0;
      if (n > nbClasse) erreurs.push(`« ${id} » : position ${n} > ${nbClasse} engagés en ${eng.classe}`);
      out[id] = n;
    }
    return { positions: out, erreurs };
  }

  // Contrôle de complétude : chaque classe est-elle entièrement saisie ?
  function controler(rallye, positions) {
    const parClasse = {};
    for (const e of (rallye.engages || [])) {
      const c = e.classe;
      parClasse[c] = parClasse[c] || { total: 0, saisis: 0, manquants: [] };
      parClasse[c].total++;
      if (positions[String(e.id)] != null) parClasse[c].saisis++;
      else parClasse[c].manquants.push(String(e.id));
    }
    return Object.keys(parClasse).map(c => ({
      classe: c, total: parClasse[c].total, saisis: parClasse[c].saisis,
      manquants: parClasse[c].manquants,
      complet: parClasse[c].saisis === parClasse[c].total,
    }));
  }

  // Qui suis-je ? (le client sait s'il doit afficher le lien admin)
  app.get('/api/crr/admin/moi', (req, res) => {
    res.json({ ok: true, admin: !!estAdmin(req) });
  });

  // Liste des rallyes + état de saisie de chaque spéciale
  app.get('/api/crr/admin/rallyes', (req, res) => {
    if (!estAdmin(req)) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const now = Date.now();
    res.json({ ok: true, rallyes: tousRallyes().map(r => ({
      id: r.id, nom: r.nom, dates: r.dates, etat: etatDe(r, now),
      engages: (r.engages || []).length,
      classes: r.classes || {},
      equipages: (r.engages || []).map(e => ({ id: String(e.id), pilote: e.pilote, classe: e.classe })),
      speciales: (r.speciales || []).map((sp, i) => ({
        code: sp.code, nom: sp.nom, depart: sp.depart,
        vainqueur: (r.vainqueurs || {})[sp.code] != null ? r.vainqueurs[sp.code] : null,
        saisie: E.speciqleCourue(r, i),
        source: (store.resultats[r.id] &&
                 Object.values(store.resultats[r.id]).some(x => x[sp.code] != null)) ? 'base' : 'fichier',
      })),
    })) });
  });

  // Aperçu AVANT enregistrement : ce que la saisie donnerait + contrôles
  app.post('/api/crr/admin/apercu', (req, res) => {
    if (!estAdmin(req)) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const { rallye: rid, ss, texte } = req.body || {};
    const r = baseRallyes().find(x => x.id === rid);
    if (!r) return res.status(400).json({ ok: false, error: 'Rallye inconnu.' });
    const sp = (r.speciales || []).find(x => x.code === ss);
    if (!sp) return res.status(400).json({ ok: false, error: 'Spéciale inconnue.' });

    const { positions, erreurs } = analyser(texte, r, ss);
    const classes = controler(r, positions);
    const lignes = Object.keys(positions).map(id => {
      const e = (r.engages || []).find(x => String(x.id) === id);
      return { id, pilote: e ? e.pilote : '?', classe: e ? e.classe : '?', valeur: positions[id] };
    }).sort((a, b) => a.classe.localeCompare(b.classe) ||
                      (typeof a.valeur === 'number' ? a.valeur : 999) -
                      (typeof b.valeur === 'number' ? b.valeur : 999));
    res.json({ ok: true, rallye: r.nom, speciale: sp.code + ' — ' + sp.nom,
               total: lignes.length, lignes, classes, erreurs });
  });

  // Enregistrement d'une spéciale
  app.post('/api/crr/admin/saisir', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const { rallye: rid, ss, texte, force } = req.body || {};
    const r = baseRallyes().find(x => x.id === rid);
    if (!r) return res.status(400).json({ ok: false, error: 'Rallye inconnu.' });
    const sp = (r.speciales || []).find(x => x.code === ss);
    if (!sp) return res.status(400).json({ ok: false, error: 'Spéciale inconnue.' });

    const { positions, erreurs } = analyser(texte, r, ss);
    if (erreurs.length && !force) return res.status(400).json({ ok: false, error: erreurs.join(' · '), erreurs });
    if (!Object.keys(positions).length) return res.status(400).json({ ok: false, error: 'Aucune position lisible.' });

    // Sécurité : ne pas enregistrer une spéciale qui n'est pas encore partie.
    // (Une spéciale annulée d'avance peut l'être : plus personne n'y posera de joker pour rien.)
    if (sp.depart && Date.now() < Date.parse(sp.depart) && !force && !estAnnulation(texte)) {
      return res.status(400).json({ ok: false,
        error: 'Cette spéciale n\'est pas encore partie. Enregistrer maintenant verrouillerait les jokers trop tôt.' });
    }

    store.resultats[rid] = store.resultats[rid] || {};
    for (const id of Object.keys(positions)) {
      store.resultats[rid][id] = Object.assign({}, store.resultats[rid][id] || {});
      store.resultats[rid][id][ss] = positions[id];
    }
    saveFile();
    await sauverResultatsDb(rid);
    console.log(`CRR admin — ${admin} a saisi ${ss} de ${rid} (${Object.keys(positions).length} équipages)`);
    res.json({ ok: true, enregistres: Object.keys(positions).length, erreurs });
  });

  // Meilleur temps réel d'une spéciale (scratch) = temps de base de la spéciale dans le jeu.
  // Formats acceptés : 6:08.1 · 1:06:08.1 · 368.1 (virgule ou point). Vide = retour au calcul km × 36 s.
  function lireTemps(txt) {
    const s = String(txt || '').trim().replace(',', '.');
    if (!s) return null;
    const m = s.match(/^(?:(\d+):)?(?:(\d{1,2}):)?(\d{1,2}(?:\.\d+)?)$/);
    if (!m) return NaN;
    let h = 0, mi = 0, se = parseFloat(m[3]);
    if (m[1] != null && m[2] != null) { h = +m[1]; mi = +m[2]; }
    else if (m[1] != null) { mi = +m[1]; }
    if (se >= 60 && (m[1] != null)) return NaN;
    return Math.round((h * 3600 + mi * 60 + se) * 10) / 10;
  }
  app.post('/api/crr/admin/vainqueur', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const { rallye: rid, ss, temps } = req.body || {};
    const r = store.rallyes[rid] || RALLYES.find(x => x.id === rid);
    if (!r) return res.status(400).json({ ok: false, error: 'Rallye inconnu.' });
    if (!(r.speciales || []).some(x => x.code === ss)) return res.status(400).json({ ok: false, error: 'Spéciale inconnue.' });
    const sec = lireTemps(temps);
    if (Number.isNaN(sec) || (sec != null && sec <= 0))
      return res.status(400).json({ ok: false, error: 'Temps illisible. Exemple : 6:08.1 ou 1:06:08.1' });
    // un rallye du fichier est d'abord copié dans les rallyes admin (comme pour les spéciales)
    if (!store.rallyes[rid]) store.rallyes[rid] = Object.assign({}, r);
    const cible = store.rallyes[rid];
    cible.vainqueurs = Object.assign({}, cible.vainqueurs || {});
    if (sec == null) delete cible.vainqueurs[ss]; else cible.vainqueurs[ss] = sec;
    saveFile(); await sauverRallyesDb();
    console.log(`CRR admin — ${admin} : meilleur temps ${ss} de ${rid} = ${sec == null ? '(effacé)' : sec + ' s'}`);
    res.json({ ok: true, ss, vainqueur: sec });
  });

  // Effacer une spéciale saisie (pour corriger)
  app.post('/api/crr/admin/effacer', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const { rallye: rid, ss } = req.body || {};
    if (!store.resultats[rid]) return res.json({ ok: true, efface: 0 });
    let n = 0;
    for (const id of Object.keys(store.resultats[rid])) {
      if (store.resultats[rid][id][ss] != null) { delete store.resultats[rid][id][ss]; n++; }
      if (!Object.keys(store.resultats[rid][id]).length) delete store.resultats[rid][id];
    }
    // la complétion n'est plus valable
    delete store.completions[rid];
    saveFile();
    await sauverResultatsDb(rid);
    console.log(`CRR admin — ${admin} a effacé ${ss} de ${rid}`);
    res.json({ ok: true, efface: n });
  });

  // Export de la saison (sauvegarde téléchargeable)
  app.get('/api/crr/admin/export', (req, res) => {
    if (!estAdmin(req)) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const data = {
      exporte: new Date().toISOString(),
      rallyes: store.rallyes,
      resultats: store.resultats,
      ecuries: store.ecuries,
      jokers: store.jokers,
      completions: store.completions,
    };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition',
      'attachment; filename="crr-saison-' + new Date().toISOString().slice(0, 10) + '.json"');
    res.send(JSON.stringify(data, null, 2));
  });


  // ══════════════════════════════════════════════════════════════════════════
  //  ADMIN — Calendrier et spéciales
  // ══════════════════════════════════════════════════════════════════════════

  async function sauverRallyesDb() {
    if (!pg()) return;
    try {
      await pool.query(
        `INSERT INTO crr_config (cle, data, maj) VALUES ('rallyes',$1,NOW())
         ON CONFLICT (cle) DO UPDATE SET data=$1, maj=NOW()`,
        [JSON.stringify(store.rallyes)]);
    } catch (e) { console.error('CRR sauvegarde rallyes:', e.message); }
  }
  async function chargerRallyesDb() {
    // Appelé dès que nos tables sont prêtes, souvent AVANT que server.js ne déclare la base prête :
    // on ne passe donc pas par pg(), sinon rien n'était chargé.
    if (!pool || !tablesPretes) return;
    try {
      const { rows } = await pool.query(`SELECT data FROM crr_config WHERE cle='rallyes'`);
      if (rows.length) {
        store.rallyes = JSON.parse(rows[0].data) || {};
        console.log(`CRR — ${Object.keys(store.rallyes).length} rallye(s) chargé(s) depuis Postgres`);
      }
    } catch (e) { console.error('CRR chargement rallyes:', e.message); }
  }

  // Identifiant technique à partir d'un nom : "Rallye de Catalogne" -> "rallye-de-catalogne"
  function slug(txt) {
    return String(txt || '').toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  }

  // Liste complète pour l'édition (rallyes fichier + admin, avec leur origine)
  app.get('/api/crr/admin/calendrier', (req, res) => {
    if (!estAdmin(req)) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const now = Date.now();
    const dansFichier = new Set(RALLYES.map(r => r.id));
    res.json({ ok: true, rallyes: baseRallyes().map(r => ({
      id: r.id, nom: r.nom, dates: r.dates, debut: r.debut, surface: r.surface,
      championnat: r.championnat, cloture: r.cloture, brouillon: !!r.brouillon,
      termine: !!r.termine,
      origine: store.rallyes[r.id] ? (dansFichier.has(r.id) ? 'admin (remplace le fichier)' : 'admin')
                                   : 'fichier',
      modifiable: !!store.rallyes[r.id] || !dansFichier.has(r.id),
      etat: etatDe(avecResultats(r), now),
      engages: (r.engages || []).length,
      listeEngages: (r.engages || []).map(e => ({
        id: e.id, pilote: e.pilote, copilote: e.copilote || '',
        classe: e.classe, modele: e.modele, cout: e.cout,
      })),
      voitures: (r.voitures || []).map(v => ({ modele: v.modele, cout: v.cout })),
      speciales: (r.speciales || []).map(sp => ({
        code: sp.code, nom: sp.nom, km: sp.km, base: sp.base, depart: sp.depart,
      })),
    })) });
  });

  // Créer ou modifier un rallye (calendrier)
  app.post('/api/crr/admin/rallye', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const b = req.body || {};
    const nom = String(b.nom || '').trim();
    if (!nom) return res.status(400).json({ ok: false, error: 'Le nom du rallye est obligatoire.' });

    const id = String(b.id || '').trim() || slug(nom);
    if (!id) return res.status(400).json({ ok: false, error: 'Identifiant invalide.' });

    // on part de l'existant (admin, sinon fichier) pour ne rien perdre
    const existant = store.rallyes[id] || RALLYES.find(r => r.id === id) || null;
    const r = Object.assign({}, existant || {}, {
      id, nom,
      dates: String(b.dates || '').trim(),
      debut: String(b.debut || '').trim() || undefined,
      surface: String(b.surface || '').trim(),
      championnat: String(b.championnat || '').trim(),
      cloture: String(b.cloture || '').trim() || undefined,
      brouillon: !!b.brouillon,
      termine: !!b.termine,             // clôture manuelle (case « Rallye terminé »)
    });
    // structures obligatoires
    r.speciales = existant && existant.speciales ? existant.speciales : [];
    r.engages   = existant && existant.engages   ? existant.engages   : [];
    r.classes   = existant && existant.classes   ? existant.classes   : {};
    r.voitures  = existant && existant.voitures  ? existant.voitures  : [];
    r.resultats = existant && existant.resultats ? existant.resultats : {};

    store.rallyes[id] = r;
    saveFile(); await sauverRallyesDb();
    console.log(`CRR admin — ${admin} a enregistré le rallye ${id}`);
    res.json({ ok: true, id, cree: !existant });
  });

  // Supprimer un rallye créé en admin
  app.post('/api/crr/admin/rallye/supprimer', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const id = String((req.body || {}).id || '');
    if (!store.rallyes[id]) return res.status(400).json({ ok: false, error: 'Ce rallye ne vient pas de la page admin (il est dans le fichier).' });
    delete store.rallyes[id];
    delete store.resultats[id];
    delete store.completions[id];
    saveFile(); await sauverRallyesDb(); await sauverResultatsDb(id);
    console.log(`CRR admin — ${admin} a supprimé le rallye ${id}`);
    res.json({ ok: true });
  });

  // Enregistrer la LISTE DES SPÉCIALES d'un rallye (collage en colonnes)
  // Format d'une ligne : CODE  NOM  KM  [JJ/MM/AAAA HH:MM]
  app.post('/api/crr/admin/speciales', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const { id, texte, offset } = req.body || {};
    const r = store.rallyes[id] || RALLYES.find(x => x.id === id);
    if (!r) return res.status(400).json({ ok: false, error: 'Rallye inconnu.' });

    const { speciales, erreurs } = analyserSpeciales(texte, offset);
    if (!speciales.length) return res.status(400).json({ ok: false, error: 'Aucune spéciale lisible.', erreurs });

    const copie = Object.assign({}, store.rallyes[id] || r);
    copie.speciales = speciales;
    copie.id = id;
    if (!copie.engages) copie.engages = r.engages || [];
    if (!copie.classes) copie.classes = r.classes || {};
    if (!copie.voitures) copie.voitures = r.voitures || [];
    if (!copie.resultats) copie.resultats = r.resultats || {};
    // la clôture par défaut = départ de l'ES1
    if (!copie.cloture && speciales[0] && speciales[0].depart) copie.cloture = speciales[0].depart;

    store.rallyes[id] = copie;
    saveFile(); await sauverRallyesDb();
    console.log(`CRR admin — ${admin} a enregistré ${speciales.length} spéciales pour ${id}`);
    res.json({ ok: true, total: speciales.length, speciales, erreurs });
  });

  // Aperçu des spéciales avant enregistrement
  app.post('/api/crr/admin/speciales/apercu', (req, res) => {
    if (!estAdmin(req)) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const { texte, offset } = req.body || {};
    const { speciales, erreurs } = analyserSpeciales(texte, offset);
    res.json({ ok: true, total: speciales.length, speciales, erreurs });
  });

  // Analyse le collage des spéciales.
  // Colonnes séparées par TABULATION ou point-virgule :
  //   ES1 ; La Trona 1 ; 21.26 ; 14/07/2026 08:05
  // Le temps de base est calculé : km x 36 s (convention du jeu).
  function analyserSpeciales(texte, offset) {
    const speciales = [], erreurs = [], codes = new Set();
    const off = String(offset || '+02:00');
    const lignes = String(texte || '').split(/[\n\r]+/).map(x => x.trim()).filter(Boolean);

    for (const ligne of lignes) {
      const p = ligne.split(/\t|;/).map(x => x.trim()).filter(x => x !== '');
      if (p.length < 3) { erreurs.push(`« ${ligne} » : il faut au moins CODE, NOM et KM`); continue; }
      const code = p[0].toUpperCase().replace(/\s+/g, '');
      if (codes.has(code)) { erreurs.push(`« ${code} » : code en double`); continue; }
      const nom = p[1];
      const km = parseFloat(String(p[2]).replace(',', '.'));
      if (!isFinite(km) || km <= 0) { erreurs.push(`« ${code} » : distance invalide (${p[2]})`); continue; }

      let depart;
      if (p[3]) {
        const m = String(p[3]).match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\s+(\d{1,2}):(\d{2})/);
        if (m) {
          const [, j, mo, an, h, mi] = m;
          depart = `${an}-${String(mo).padStart(2,'0')}-${String(j).padStart(2,'0')}` +
                   `T${String(h).padStart(2,'0')}:${mi}:00${off}`;
          if (isNaN(Date.parse(depart))) { erreurs.push(`« ${code} » : horaire illisible (${p[3]})`); depart = undefined; }
        } else {
          erreurs.push(`« ${code} » : horaire attendu JJ/MM/AAAA HH:MM (reçu « ${p[3]} »)`);
        }
      }
      codes.add(code);
      speciales.push({ code, nom, km: Math.round(km * 100) / 100,
                       base: Math.round(km * 36 * 10) / 10, depart });
    }
    return { speciales, erreurs };
  }


  // ══════════════════════════════════════════════════════════════════════════
  //  ADMIN — Liste des engagés (et voitures déduites)
  // ══════════════════════════════════════════════════════════════════════════

  // Analyse le collage des engagés. Colonnes séparées par TABULATION ou ';' :
  //   NUMÉRO ; PILOTE ; COPILOTE ; CLASSE ; MODÈLE ; COÛT
  // Le copilote et le coût peuvent manquer (coût = 10 par défaut).
  function analyserEngages(texte) {
    const engages = [], erreurs = [], vus = new Set();
    const lignes = String(texte || '').split(/[\n\r]+/).map(x => x.trim()).filter(Boolean);

    for (const ligne of lignes) {
      const p = ligne.split(/\t|;/).map(x => x.trim());
      // on retire les colonnes vides en fin de ligne seulement
      while (p.length && p[p.length - 1] === '') p.pop();
      if (p.length < 4) { erreurs.push(`« ${ligne} » : il faut au moins NUMÉRO, PILOTE, CLASSE et MODÈLE`); continue; }

      const id = String(p[0]).replace(/^#/, '').trim();
      if (!id) { erreurs.push(`« ${ligne} » : numéro manquant`); continue; }
      if (vus.has(id)) { erreurs.push(`« ${id} » : numéro en double`); continue; }

      let pilote, copilote, classe, modele, cout;
      if (p.length >= 6) {          // n° / pilote / copilote / classe / modèle / coût
        pilote = p[1]; copilote = p[2]; classe = p[3]; modele = p[4]; cout = p[5];
      } else if (p.length === 5) {  // sans copilote OU sans coût : on devine
        // si la dernière colonne est un nombre, c'est le coût (donc pas de copilote)
        if (/^\d+$/.test(p[4])) { pilote = p[1]; copilote = ''; classe = p[2]; modele = p[3]; cout = p[4]; }
        else { pilote = p[1]; copilote = p[2]; classe = p[3]; modele = p[4]; cout = ''; }
      } else {                      // 4 colonnes : n° / pilote / classe / modèle
        pilote = p[1]; copilote = ''; classe = p[2]; modele = p[3]; cout = '';
      }

      if (!pilote) { erreurs.push(`« ${id} » : pilote manquant`); continue; }
      if (!classe) { erreurs.push(`« ${id} » : classe manquante`); continue; }
      if (!modele) { erreurs.push(`« ${id} » : modèle de voiture manquant`); continue; }

      let c = parseInt(cout, 10);
      if (!isFinite(c) || c <= 0) c = 10;
      if ([10, 20, 30, 40].indexOf(c) === -1) {
        erreurs.push(`« ${id} » : coût ${cout} inhabituel (attendu 10, 20, 30 ou 40)`);
      }

      vus.add(id);
      engages.push({ id, pilote, copilote, classe: classe.toUpperCase(), modele, cout: c });
    }

    // Nombre d'engagés par classe : c'est lui qui pilote la grille de bonus/malus.
    const classes = {};
    for (const e of engages) classes[e.classe] = (classes[e.classe] || 0) + 1;

    // Voitures déduites des engagés : un modèle = une voiture.
    // Coût proposé = le plus élevé parmi les équipages qui la pilotent.
    const parModele = {};
    for (const e of engages) {
      parModele[e.modele] = parModele[e.modele] || { modele: e.modele, classes: [], n: 0, cout: 10 };
      const v = parModele[e.modele];
      v.n++;
      if (v.classes.indexOf(e.classe) === -1) v.classes.push(e.classe);
      if (e.cout > v.cout) v.cout = e.cout;
    }
    const voitures = Object.keys(parModele).map(m => parModele[m])
      .sort((a, b) => b.n - a.n || a.modele.localeCompare(b.modele));

    return { engages, classes, voitures, erreurs };
  }

  // Aperçu avant enregistrement
  app.post('/api/crr/admin/engages/apercu', (req, res) => {
    if (!estAdmin(req)) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const r = analyserEngages((req.body || {}).texte);
    res.json({ ok: true, total: r.engages.length, engages: r.engages,
               classes: r.classes, voitures: r.voitures, erreurs: r.erreurs });
  });

  // Enregistrement des engagés (+ coûts des voitures ajustés dans la page)
  app.post('/api/crr/admin/engages', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const { id, texte, couts } = req.body || {};
    const base = store.rallyes[id] || RALLYES.find(x => x.id === id);
    if (!base) return res.status(400).json({ ok: false, error: 'Rallye inconnu.' });

    const a = analyserEngages(texte);
    if (!a.engages.length) return res.status(400).json({ ok: false, error: 'Aucun équipage lisible.', erreurs: a.erreurs });

    // coûts de voiture ajustés depuis la page (facultatif)
    if (couts && typeof couts === 'object') {
      for (const v of a.voitures) if (couts[v.modele] != null) {
        const c = parseInt(couts[v.modele], 10);
        if (isFinite(c) && c > 0) v.cout = c;
      }
    }

    const copie = Object.assign({}, store.rallyes[id] || base);
    copie.id = id;
    copie.engages = a.engages;
    copie.classes = a.classes;
    copie.voitures = a.voitures.map(v => ({ modele: v.modele, classes: v.classes, cout: v.cout }));
    if (!copie.speciales) copie.speciales = base.speciales || [];
    if (!copie.resultats) copie.resultats = base.resultats || {};

    store.rallyes[id] = copie;
    saveFile(); await sauverRallyesDb();
    console.log(`CRR admin — ${admin} a enregistré ${a.engages.length} engagés pour ${id}`);
    res.json({ ok: true, total: a.engages.length,
               classes: a.classes, voitures: copie.voitures, erreurs: a.erreurs });
  });


  // ══════════════════════════════════════════════════════════════════════════
  //  ADMIN — Remise à zéro (irréversible)
  // ══════════════════════════════════════════════════════════════════════════
  // Protégée par un mot de confirmation à taper : "EFFACER".
  // 'quoi' : 'ecuries' | 'resultats' | 'rallyes' | 'tout'
  app.post('/api/crr/admin/reset', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const { quoi, confirmation } = req.body || {};
    if (String(confirmation || '').trim().toUpperCase() !== 'EFFACER') {
      return res.status(400).json({ ok: false, error: 'Confirmation incorrecte : tape EFFACER pour valider.' });
    }
    const choix = ['ecuries', 'resultats', 'rallyes', 'tout'];
    if (choix.indexOf(quoi) === -1) return res.status(400).json({ ok: false, error: 'Élément à effacer inconnu.' });

    const bilan = {};
    const tout = quoi === 'tout';

    // 1) Écuries et jokers des joueurs
    if (tout || quoi === 'ecuries') {
      bilan.ecuries = Object.keys(store.ecuries).length;
      bilan.jokers = Object.keys(store.jokers).length;
      store.ecuries = {}; store.jokers = {};
      if (pg()) {
        try { await pool.query('DELETE FROM crr_ecuries'); await pool.query('DELETE FROM crr_jokers'); }
        catch (e) { console.error('CRR reset écuries:', e.message); }
      }
    }

    // 2) Résultats saisis en admin (ceux du fichier crr-rallyes.js ne bougent pas)
    if (tout || quoi === 'resultats') {
      bilan.resultats = Object.keys(store.resultats).length;
      store.resultats = {}; store.completions = {};
      if (pg()) {
        try { await pool.query('DELETE FROM crr_resultats'); }
        catch (e) { console.error('CRR reset résultats:', e.message); }
      }
    }

    // 3) Rallyes créés en admin (calendrier, spéciales, engagés)
    if (tout || quoi === 'rallyes') {
      bilan.rallyes = Object.keys(store.rallyes).length;
      store.rallyes = {};
      if (pg()) {
        try { await pool.query(`DELETE FROM crr_config WHERE cle='rallyes'`); }
        catch (e) { console.error('CRR reset rallyes:', e.message); }
      }
    }

    saveFile();
    console.log(`CRR admin — ${admin} a effacé : ${quoi} ${JSON.stringify(bilan)}`);
    res.json({ ok: true, quoi, bilan,
      note: 'Les rallyes écrits dans crr-rallyes.js ne sont pas touchés : seul un commit peut les modifier.' });
  });

  // ══════════════════════════════════════════════════════════════════════════
  //  ADMIN — BOTS DE TEST
  //  Remplit un rallye avec de faux joueurs pour tester les classements.
  //  Un bot n'est PAS un compte : c'est seulement une écurie (+ jokers) au nom
  //  « Bot·NN ». Le point « · » est interdit dans les pseudos des vrais joueurs,
  //  donc aucun risque de collision. Les bots n'apparaissent ni dans les comptes,
  //  ni dans les statistiques, ni dans la liste des joueurs.
  // ══════════════════════════════════════════════════════════════════════════
  const BOT_PREFIXE = 'Bot·';
  const estBot = u => String(u || '').startsWith(BOT_PREFIXE);
  const hasard = n => Math.floor(Math.random() * n);
  const auHasard = arr => arr[hasard(arr.length)];
  function melanger(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = hasard(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }

  // Signature des CHOIX COMPLETS d'un joueur : composition + joker rallye + jokers de spéciale.
  // Deux bots peuvent avoir la même composition, mais jamais exactement les mêmes choix.
  function signature(ec, jokers) {
    const compo = ec.equipages.map(String).sort().join(',') + '|' + ec.voiture;
    const jr = ec.jokerRallye ? ec.jokerRallye.joker + ':' + ec.jokerRallye.cible : '-';
    const js = (jokers || []).map(j => j.joker + '@' + j.ss + '@' + j.equipage).sort().join(',') || '-';
    return compo + '|' + jr + '|' + js;
  }

  // Tire une écurie VALIDE au hasard (3 classes différentes, budget respecté).
  function ecurieAuHasard(r) {
    const engages = (r.engages || []).filter(e => e.selectionnable !== false);
    const voitures = (r.voitures || []).filter(v => v.selectionnable !== false);
    const parClasse = {};
    engages.forEach(e => { (parClasse[e.classe] = parClasse[e.classe] || []).push(e); });
    const classes = Object.keys(parClasse);
    if (classes.length < E.NB_EQUIPAGES || !voitures.length) return null;
    for (let essai = 0; essai < 5000; essai++) {
      const cl = melanger(classes).slice(0, E.NB_EQUIPAGES);
      const equipages = cl.map(c => String(auHasard(parClasse[c]).id));
      const voiture = auHasard(voitures).modele;
      const v = E.validerEcurie(r, equipages, voiture);
      if (v.ok) return { equipages, voiture, cout: v.cout };
    }
    return null;
  }

  // Joker rallye au hasard (6 fois sur 10), en respectant la règle Talent caché.
  function jokerRallyeAuHasard(r, ec) {
    if (Math.random() >= 0.6) return null;
    const cibles = ec.equipages.slice();   // jamais la voiture
    for (let essai = 0; essai < 20; essai++) {
      const joker = auHasard(E.JOKERS_RALLYE), cible = auHasard(cibles);
      let cout;
      if (cible === 'voiture') cout = ((r.voitures || []).find(x => x.modele === ec.voiture) || {}).cout;
      else cout = ((r.engages || []).find(x => String(x.id) === cible) || {}).cout;
      if (joker === 'talent' && cout !== 10) continue;
      return { joker, cible };
    }
    return null;
  }

  // 0 à 3 jokers de spéciale, chacun différent, sur des spéciales pas encore courues
  // (s'il n'en reste aucune, sur n'importe quelle spéciale).
  function jokersSpecialeAuHasard(r, ec) {
    const sp = r.speciales || [];
    let codes = sp.filter((s, i) => !E.speciqleCourue(r, i)).map(s => s.code);
    if (!codes.length) codes = sp.map(s => s.code);
    if (!codes.length) return [];
    const nb = hasard(E.MAX_JOKERS + 1);
    const types = melanger(E.JOKERS).slice(0, nb);
    const pris = new Set(), out = [];
    for (const joker of types) {
      for (let essai = 0; essai < 20; essai++) {
        const ss = auHasard(codes), equipage = auHasard(ec.equipages);
        if (pris.has(ss + '|' + equipage)) continue;
        pris.add(ss + '|' + equipage);
        out.push({ joker, ss, equipage });
        break;
      }
    }
    return out;
  }

  async function nomsBots(rallyeId) {
    return (await getEcuries(rallyeId)).map(ec => ec.user).filter(estBot);
  }

  // Combien de bots sur ce rallye ?
  app.get('/api/crr/admin/bots', async (req, res) => {
    if (!estAdmin(req)) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const r = baseRallyes().find(x => x.id === req.query.rallye);
    if (!r) return res.status(400).json({ ok: false, error: 'Rallye inconnu.' });
    try {
      const ecuries = await getEcuries(r.id);
      const bots = ecuries.filter(ec => estBot(ec.user)).length;
      res.json({ ok: true, bots, joueurs: ecuries.length - bots });
    } catch (e) {
      res.status(500).json({ ok: false, error: 'Lecture impossible.' });
    }
  });

  // Générer N bots sur un rallye. body { rallye, nombre, jokers }
  // Ignore volontairement la clôture des écuries : on peut en ajouter même
  // sur un rallye déjà parti, pour tester.
  app.post('/api/crr/admin/bots', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const b = req.body || {};
    const base = baseRallyes().find(x => x.id === b.rallye);
    if (!base) return res.status(400).json({ ok: false, error: 'Rallye inconnu.' });
    const r = avecResultats(base);
    if (!E.pret(r))
      return res.status(400).json({ ok: false, error: 'Ce rallye n\'a pas encore ses spéciales et ses engagés.' });
    const nombre = Math.max(1, Math.min(100, parseInt(b.nombre, 10) || 0));
    const avecJokers = b.jokers !== false;

    try {
      // choix déjà pris sur ce rallye (bots et vrais joueurs) : un bot ne copie personne
      const ecuriesRallye = await getEcuries(r.id);
      const jokersRallye = await getTousJokers(r.id);
      const prises = new Set(ecuriesRallye.map(ec => signature(ec, jokersRallye[ec.user])));
      // numérotation à la suite des bots déjà présents
      const existants = ecuriesRallye.map(ec => ec.user).filter(estBot);
      let num = existants.reduce((m, u) => Math.max(m, parseInt(u.slice(BOT_PREFIXE.length), 10) || 0), 0);
      let crees = 0;
      for (let i = 0; i < nombre; i++) {
        // on tire des choix complets jusqu'à en trouver qui ne copient personne
        let ec = null, jks = [];
        for (let essai = 0; essai < 300; essai++) {
          const c = ecurieAuHasard(r);
          if (!c) break;                                   // aucune écurie valide possible
          c.jokerRallye = avecJokers ? jokerRallyeAuHasard(r, c) : null;
          const j = avecJokers ? jokersSpecialeAuHasard(r, c) : [];
          const sig = signature(c, j);
          if (prises.has(sig)) continue;
          prises.add(sig); ec = c; jks = j; break;
        }
        if (!ec) {
          if (!crees) return res.status(400).json({ ok: false,
            error: 'Impossible de créer un bot aux choix différents des autres '
                 + '(il faut au moins 3 classes et un budget suffisant ; toutes les combinaisons sont peut-être déjà prises).' });
          break;
        }
        num++;
        const user = BOT_PREFIXE + String(num).padStart(2, '0');
        ec.user = user;
        await setEcurie(r.id, ec);
        for (const jk of jks) await addJoker(r.id, user, jk);
        crees++;
      }
      console.log(`CRR admin — ${admin} a généré ${crees} bot(s) sur ${r.id}`);
      const total = (await nomsBots(r.id)).length;
      const note = crees < nombre
        ? `Seulement ${crees} bot(s) sur ${nombre} : plus aucune combinaison de choix différente possible sur ce rallye.`
        : '';
      res.json({ ok: true, crees, total, note });
    } catch (e) {
      console.error('POST /api/crr/admin/bots', e.message);
      res.status(500).json({ ok: false, error: 'Génération impossible.' });
    }
  });

  // Supprimer les bots. body { rallye } — rallye vide = tous les rallyes.
  // Ne touche JAMAIS aux écuries des vrais joueurs.
  app.post('/api/crr/admin/bots/supprimer', async (req, res) => {
    const admin = estAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: 'Accès réservé.' });
    const rid = String((req.body || {}).rallye || '');
    const motif = BOT_PREFIXE + '%';
    try {
      let n = 0;
      if (pg()) {
        const q = rid
          ? await pool.query('DELETE FROM crr_ecuries WHERE rallye=$1 AND joueur LIKE $2', [rid, motif])
          : await pool.query('DELETE FROM crr_ecuries WHERE joueur LIKE $1', [motif]);
        n = q.rowCount;
        if (rid) await pool.query('DELETE FROM crr_jokers WHERE rallye=$1 AND joueur LIKE $2', [rid, motif]);
        else await pool.query('DELETE FROM crr_jokers WHERE joueur LIKE $1', [motif]);
      }
      let modifie = false;
      for (const k of Object.keys(store.ecuries)) {
        const [r, u] = k.split('|');
        if (estBot(u) && (!rid || r === rid)) { delete store.ecuries[k]; modifie = true; if (!pg()) n++; }
      }
      for (const k of Object.keys(store.jokers)) {
        const [r, u] = k.split('|');
        if (estBot(u) && (!rid || r === rid)) { delete store.jokers[k]; modifie = true; }
      }
      if (modifie) saveFile();
      console.log(`CRR admin — ${admin} a supprimé ${n} bot(s) ${rid ? 'sur ' + rid : 'partout'}`);
      res.json({ ok: true, supprimes: n });
    } catch (e) {
      console.error('POST /api/crr/admin/bots/supprimer', e.message);
      res.status(500).json({ ok: false, error: 'Suppression impossible.' });
    }
  });

  // ── STATISTIQUES ─────────────────────────────────────────────────────────────
  // Écriture : appelée par les jeux à chaque draft validé et à chaque saison finie.
  // Best-effort : ne bloque jamais le joueur, même sans base ou en cas d'erreur.
  app.post('/api/stats/evenement', async (req, res) => {
    try {
      const b = req.body || {};
      const type = (b.type === 'draft' || b.type === 'fin') ? b.type : null;
      if (!type) return res.status(400).json({ ok: false, error: 'type invalide' });
      const jeu = (typeof b.jeu === 'string' && b.jeu.trim())
        ? b.jeu.trim().toLowerCase().slice(0, 40) : 'course-au-titre';
      const u = tokenFrom(req);
      const joueur = u ? String(u).trim().toLowerCase().slice(0, 40) : null;
      if (pool && tablesPretes) {
        await pool.query(
          'INSERT INTO stats_evenements (jeu,type,joueur,ts) VALUES ($1,$2,$3,$4)',
          [jeu, type, joueur, Date.now()]
        );
      }
      res.json({ ok: true });
    } catch (e) {
      res.json({ ok: true }); // non-critique : on ne gêne jamais le jeu
    }
  });

  // Lecture : réservée à l'administrateur. Alimente la section Statistiques.
  app.get('/api/stats/admin', async (req, res) => {
    if (!estAdmin(req)) return res.status(403).json({ ok: false, error: 'Accès refusé' });
    try {
      let comptes = 0, jouees = 0, finies = 0, uniqJoue = 0, uniqFini = 0;
      if (pool) {
        try { comptes = (await pool.query('SELECT COUNT(*)::int AS n FROM accounts')).rows[0].n; }
        catch (e) { /* table accounts indisponible */ }
        if (tablesPretes) {
          const q = await pool.query(
            `SELECT
               COUNT(*) FILTER (WHERE type='draft')::int               AS jouees,
               COUNT(*) FILTER (WHERE type='fin')::int                 AS finies,
               COUNT(DISTINCT joueur) FILTER (WHERE type='draft')::int AS uniq_joue,
               COUNT(DISTINCT joueur) FILTER (WHERE type='fin')::int   AS uniq_fini
             FROM stats_evenements WHERE jeu=$1`,
            ['course-au-titre']
          );
          const r = q.rows[0];
          jouees = r.jouees; finies = r.finies; uniqJoue = r.uniq_joue; uniqFini = r.uniq_fini;
        }
      }
      res.json({ ok: true, general: { comptes }, courseAuTitre: { jouees, finies, uniqJoue, uniqFini } });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // ── Liste des joueurs (onglet « Joueurs » de l'administration) ────────────
  // Pseudo, e-mail, statut de vérification et date d'inscription. Réservé à l'admin.
  app.get('/api/admin/joueurs', async (req, res) => {
    if (!estAdmin(req)) return res.status(403).json({ ok: false, error: 'Accès refusé' });
    if (!pool) return res.json({ ok: true, joueurs: [] });
    try {
      const q = await pool.query(
        'SELECT name, email, email_verifie, created FROM accounts ORDER BY created DESC');
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, joueurs: q.rows.map(r => ({
        pseudo: r.name, email: r.email || '', verifie: !!r.email_verifie,
        inscrit: r.created ? Number(r.created) : null })) });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // ── RGPD : export et effacement des données Course au Titre d'un joueur ────
  // Appelés par /api/me/export et /api/me/delete (server.js). Comparaison sans
  // tenir compte de la casse : le pseudo est unique quelle que soit la casse.
  const memeJoueur = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

  async function exporterJoueur(user) {
    const ecuries = [], jokers = [];
    if (pg()) {
      const e = await pool.query(
        'SELECT rallye,equipages,voiture,cout,cree,joker_rallye FROM crr_ecuries WHERE LOWER(joueur)=LOWER($1) ORDER BY cree ASC', [user]);
      e.rows.forEach(r => ecuries.push({
        rallye: r.rallye, equipages: r.equipages, voiture: r.voiture, cout: r.cout,
        joker_rallye: r.joker_rallye ? JSON.parse(r.joker_rallye) : null,
        enregistree_le: r.cree ? new Date(Number(r.cree)).toISOString() : null }));
      const j = await pool.query(
        'SELECT rallye,joker,ss,equipage,pose FROM crr_jokers WHERE LOWER(joueur)=LOWER($1) ORDER BY pose ASC', [user]);
      j.rows.forEach(r => jokers.push({ rallye: r.rallye, joker: r.joker, speciale: r.ss, equipage: r.equipage,
        pose_le: r.pose ? new Date(Number(r.pose)).toISOString() : null }));
    } else {
      for (const k in store.ecuries) {
        const [rallye, u] = k.split('|');
        if (!memeJoueur(u, user)) continue;
        const ec = store.ecuries[k];
        ecuries.push({ rallye, equipages: ec.equipages, voiture: ec.voiture, cout: ec.cout, joker_rallye: ec.jokerRallye || null });
      }
      for (const k in store.jokers) {
        const [rallye, u] = k.split('|');
        if (!memeJoueur(u, user)) continue;
        (store.jokers[k] || []).forEach(jk => jokers.push({ rallye, joker: jk.joker, speciale: jk.ss, equipage: jk.equipage }));
      }
    }
    let parties = [];
    if (pool && tablesPretes) {
      try {
        const s = await pool.query(
          'SELECT jeu,type,ts FROM stats_evenements WHERE joueur=LOWER($1) ORDER BY ts ASC', [String(user).trim()]);
        parties = s.rows.map(r => ({ jeu: r.jeu, evenement: r.type === 'fin' ? 'partie terminée' : 'partie commencée',
          le: new Date(Number(r.ts)).toISOString() }));
      } catch (e) { /* non bloquant */ }
    }
    return { ecuries, jokers, historique_parties: parties };
  }

  async function supprimerJoueur(user) {
    if (pool && tablesPretes) {
      await pool.query('DELETE FROM crr_ecuries WHERE LOWER(joueur)=LOWER($1)', [user]);
      await pool.query('DELETE FROM crr_jokers WHERE LOWER(joueur)=LOWER($1)', [user]);
      await pool.query('DELETE FROM stats_evenements WHERE joueur=LOWER($1)', [String(user).trim()]);
    }
    let modifie = false;
    for (const k of Object.keys(store.ecuries)) if (memeJoueur(k.split('|')[1], user)) { delete store.ecuries[k]; modifie = true; }
    for (const k of Object.keys(store.jokers))  if (memeJoueur(k.split('|')[1], user)) { delete store.jokers[k];  modifie = true; }
    if (modifie) saveFile();
  }

  return { exporterJoueur, supprimerJoueur };
};
