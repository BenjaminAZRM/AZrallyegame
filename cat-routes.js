// ─── COURSE AU TITRE (championnat.html) — ROUTES SERVEUR ───────────────────────
// Le serveur est seul maître de la partie : il tire les propositions de draft,
// garde les choix du joueur et simule chaque rallye avec la stratégie choisie.
// Le navigateur n'envoie que des choix (n° de carte, stratégie) : il ne peut donc
// ni choisir ses propositions ni inventer un score.
// À la fin du 10e rallye, le total de points est enregistré automatiquement.
// Classement : top 10 des joueurs par saison WRC jouée (année de la voiture, meilleur total de chacun)
// + record perso du joueur sur cette saison + rang de la partie qui vient de finir.
// Palmarès : sur chaque saison, meilleure place au championnat et meilleur total de points du joueur.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

module.exports = function mountCourseAuTitre(deps) {
  const { app, pool, isDbReady, tokenFrom, rateLimit, DATA_DIR, SOLO_DATA_JS, dbGetAccount, visiblesPour } = deps;

  // ── Données de jeu (notes comprises) : elles restent sur le serveur ──
  const bac = { window: {} };
  vm.runInNewContext(SOLO_DATA_JS, bac);
  const DATA = bac.window.SOLO_DATA;
  const RALLYES = bac.window.SOLO_RALLYES;
  const YEARS = Object.keys(DATA).map(Number);
  const PTS = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1];
  const NB_RALLYES = 10;
  // Équilibre (25 déc. 2026, simulé sur des milliers de saisons) : c'est le terrain qui décide.
  // Rallye roulant → attaquer paie ; rallye cassant → la prudence paie. Aucune stratégie
  // jouée à chaque rallye ne vaut celle qui s'adapte. À retester par simulation avant tout changement.
  const RISQUES = {
    tresPrudent:   { perf: 0.993, fib: 1.15 },
    prudent:       { perf: 1.000, fib: 1.05 },   // même rythme que les adversaires
    attaque:       { perf: 1.010, fib: 0.94 },
    grosseAttaque: { perf: 1.025, fib: 0.72 },
  };
  // Poids du terrain sur les incidents, pour tous les équipages : environ ×0,45 en Suède, ×4,4 au Kenya
  const durete = r => 1.2 * Math.exp(7 * (r.cas - 0.29));
  const RISQUE_MAX = 0.95;

  // ── Moteur (identique à l'ancien calcul fait dans le navigateur) ────────────
  const rnd = a => a[Math.floor(Math.random() * a.length)];
  function rndN(a, n) { const c = [...a], r = []; for (let i = 0; i < n && c.length; i++) { const x = Math.floor(Math.random() * c.length); r.push(c.splice(x, 1)[0]); } return r; }
  function sc(e, r) { return (e.asp * r.asp + e.ter * r.ter + e.nei * r.nei + e.sec * r.sec + e.plu * r.plu + e.rap * r.rap + e.sin * r.sin) / 3; }
  function basePerf(d, c, v, r) { return ((sc(d, r) + sc(c, r) + sc(v, r)) / 3) * (1 + (Math.random() * .04 - .02)); }
  function teamFib(e) { const v = []; if (e.driver && typeof e.driver.fib === 'number') v.push(e.driver.fib); if (e.codr && typeof e.codr.fib === 'number') v.push(e.codr.fib); if (e.car && typeof e.car.fib === 'number') v.push(e.car.fib); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0.85; }
  function calcInc(fib, r) { const risk = Math.min(RISQUE_MAX, (1 - fib) * durete(r)), t = Math.random(); if (t > risk) return { type: 'OK', pen: 0 }; if (t > risk * .67) return { type: 'Crevaison', pen: 30 }; if (t > risk * .33) return { type: 'Panne', pen: 60 }; return { type: 'Abandon', pen: Infinity }; }
  function coS(d) { if (!d) return { asp: 80, ter: 80, nei: 80, sec: 80, plu: 80, rap: 80, sin: 80, fib: 0.85, nom: '' }; return { asp: d.casp || 80, ter: d.cter || 80, nei: d.cnei || 80, sec: d.csec || 80, plu: d.cplu || 80, rap: d.crap || 80, sin: d.csin || 80, fib: d.cfib || 0.85, nom: d.cop || '' }; }

  // Tour 0 = 3 pilotes, tour 1 = 3 copilotes, tour 2 = 3 voitures (tirées dans toute l'histoire du WRC)
  function propositions(round) {
    const type = round === 0 ? 'driver' : round === 1 ? 'codr' : 'car';
    const offers = [], seen = new Set();
    let guard = 0;
    while (offers.length < 3 && guard < 300) {
      guard++;
      const yr = rnd(YEARS);
      if (type === 'driver') {
        const row = rnd(DATA[yr].drivers);
        if (seen.has('d|' + row.nom)) continue; seen.add('d|' + row.nom);
        offers.push({ type, nom: row.nom, annee: yr, item: row });
      } else if (type === 'codr') {
        const row = rnd(DATA[yr].drivers);
        if (!row.cop || seen.has('c|' + row.cop)) continue; seen.add('c|' + row.cop);
        offers.push({ type, nom: row.cop, annee: yr, item: row });
      } else {
        const row = rnd(DATA[yr].cars);
        if (seen.has('v|' + yr + '|' + row.nom)) continue; seen.add('v|' + yr + '|' + row.nom);
        offers.push({ type, nom: row.nom, annee: yr, item: row });
      }
    }
    return offers;
  }

  // Concurrents de la saison (année de la voiture) : fixés une fois pour toute la saison
  function concurrents(annee) {
    const yd = DATA[annee];
    const carMap = {}; yd.cars.forEach(c => { carMap[c.nom] = c; });
    return yd.drivers.map(d => ({ nom: d.nom, voiture: (d.voiture && carMap[d.voiture]) ? d.voiture : rnd(yd.cars).nom }));
  }

  // Simule UN rallye avec la stratégie choisie par le joueur pour ce rallye
  function simulerRallye(p, num, risque) {
    const annee = p.sel.carYear, yd = DATA[annee];
    const carMap = {}; yd.cars.forEach(c => { carMap[c.nom] = c; });
    const drvMap = {}; yd.drivers.forEach(d => { drvMap[d.nom] = d; });
    const r = RALLYES[p.rallyes[num]];
    const rm = RISQUES[risque];
    const joueur = { id: 'JOUEUR', nom: p.sel.driver.nom, cop: p.sel.codr.nom || '', driver: p.sel.driver, codr: p.sel.codr, car: p.sel.car, isP: true, riskPerfMod: rm.perf, riskFibMod: rm.fib };
    const rivaux = p.rivaux.map(x => { const d = drvMap[x.nom]; return { id: d.nom, nom: d.nom, cop: d.cop, driver: d, codr: coS(d), car: carMap[x.voiture] }; });
    const comp = [joueur, ...rivaux].map(e => {
      const perf = basePerf(e.driver, e.codr, e.car, r) * (e.riskPerfMod || 1);
      const inc = calcInc(Math.min(0.99, teamFib(e) * (e.riskFibMod || 1)), r);
      return { e, p: perf, inc, isDNF: inc.type === 'Abandon' };
    });
    let fin = comp.filter(x => !x.isDNF), dnf = comp.filter(x => x.isDNF);
    // Si tout le monde abandonne, on ressuscite le meilleur performeur
    if (fin.length === 0) { const best = comp.reduce((a, b) => a.p > b.p ? a : b); best.isDNF = false; best.inc = { type: 'OK', pen: 0 }; fin = [best]; dnf = comp.filter(x => x !== best); }
    const best = Math.max(...fin.map(x => x.p));
    fin.forEach(x => { x.tempsFinal = (best - x.p) * 10 + x.inc.pen; });
    fin.sort((a, b) => a.tempsFinal - b.tempsFinal);
    // Version allégée envoyée au navigateur (gap null = abandon)
    return [...fin, ...dnf].map((x, i) => ({
      id: x.e.id, nom: x.e.nom, cop: x.e.cop, isP: !!x.e.isP,
      driver: { nom: x.e.driver.nom }, car: { nom: x.e.car.nom },
      inc: { type: x.inc.type }, isDNF: x.isDNF,
      gap: x.isDNF ? null : x.tempsFinal, pts: x.isDNF ? 0 : (PTS[i] || 0), rank: i + 1,
    }));
  }

  // Point fort et point faible de l'équipage (moyenne pilote / copilote / voiture), sans les notes
  const CLES = ['asp', 'ter', 'nei', 'sec', 'plu', 'rap', 'sin'];
  function force(p) {
    if (!p.sel.driver || !p.sel.codr || !p.sel.car) return null;
    const m = k => Math.round(((Number(p.sel.driver[k]) || 80) + (Number(p.sel.codr[k]) || 80) + (Number(p.sel.car[k]) || 80)) / 3);
    let fort = CLES[0], faible = CLES[0];
    CLES.forEach(k => { if (m(k) > m(fort)) fort = k; if (m(k) < m(faible)) faible = k; });
    return { fort, faible };
  }

  // Ce que le navigateur reçoit de l'état du draft : des noms, jamais les notes ni les profils
  function vueDraft(p) {
    const sel = {};
    if (p.sel.driver) { sel.driver = { nom: p.sel.driver.nom }; sel.driverYear = p.sel.driverYear; }
    if (p.sel.codrRow) { sel.codr = { nom: p.sel.codrRow.cop }; sel.codrYear = p.sel.codrYear; }
    if (p.sel.car) { sel.car = { nom: p.sel.car.nom }; sel.carYear = p.sel.carYear; }
    return {
      ok: true, partieId: p.id, round: p.round, rerollUsed: p.rerollUsed,
      hist: p.hist || null, // tours déjà joués (cartes proposées + carte choisie)
      offers: (p.offers || []).map(o => ({ type: o.type, nom: o.nom, annee: o.annee })),
      sel,
      force: force(p),
      rallyes: p.rallyes ? p.rallyes.map(i => ({ name: RALLYES[i].name, surface: RALLYES[i].surface })) : null,
    };
  }

  // Résultat du rallye n° num déjà couru (null s'il n'est pas conservé)
  const couru = (p, num) => (p.resultats && p.resultats[num]) || null;
  // Points au championnat après le rallye n° num
  function champApres(p, num) {
    const champ = {};
    for (let i = 0; i <= num; i++) p.resultats[i].forEach(e => { champ[e.id] = (champ[e.id] || 0) + e.pts; });
    return champ;
  }
  // Tout ce qu'il faut au navigateur pour reprendre la partie après un rechargement.
  // null si elle ne peut pas être reprise (ex. commencée avant l'ajout de la reprise).
  function vueReprise(p) {
    if (!p) return null;
    if (p.round <= 2) return p.offers && p.offers.length ? vueDraft(p) : null;
    if (!p.rallyes || !DATA[p.sel.carYear] || p.rallyes.some(i => !RALLYES[i])) return null;
    const courus = [];
    for (let i = 0; i < p.next; i++) { const r = couru(p, i); if (!r) return null; courus.push(r); }
    return { ...vueDraft(p), courus, champ: p.champ, fini: !!p.fini, resultatId: p.resultatId || null };
  }
  // Le navigateur joue-t-il une partie remplacée depuis (autre onglet, autre appareil) ?
  const perimee = (p, b) => !!(p && b && b.partieId && b.partieId !== p.id);
  const MSG_PERIMEE = 'Une nouvelle partie a été lancée ailleurs. Recharge la page pour la reprendre.';

  // ── Stockage : Postgres si dispo, sinon fichier sur le disque ───────────────
  const FILE = path.join(DATA_DIR, 'course-au-titre.json');
  let store = { parties: {}, resultats: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && typeof raw === 'object') store = { parties: raw.parties || {}, resultats: raw.resultats || [] };
  } catch (e) { /* premier lancement */ }
  function saveFile() {
    try { fs.writeFileSync(FILE, JSON.stringify(store)); }
    catch (e) { console.error('Course au Titre — sauvegarde fichier échouée:', e.message); }
  }

  let tablesPretes = false;
  async function initTables(essai) {
    essai = essai || 1;
    if (!pool) { console.log('Course au Titre — stockage : FICHIER (pas de Postgres)'); return; }
    try {
      // Partie en cours : une seule par joueur (un nouveau draft remplace l'ancienne)
      await pool.query(`CREATE TABLE IF NOT EXISTS cat_parties (
        joueur_key TEXT PRIMARY KEY,
        etat       JSONB NOT NULL,
        maj        BIGINT NOT NULL
      )`);
      // Championnats terminés (total de points à la fin de la saison)
      await pool.query(`CREATE TABLE IF NOT EXISTS cat_resultats (
        id         BIGSERIAL PRIMARY KEY,
        joueur_key TEXT NOT NULL,
        joueur     TEXT NOT NULL,
        saison     INT NOT NULL,
        pts        INT NOT NULL,
        rang       INT NOT NULL,
        equipage   JSONB NOT NULL,
        date       BIGINT NOT NULL
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS cat_resultats_saison_pts ON cat_resultats (saison, pts DESC, date ASC)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS cat_resultats_joueur ON cat_resultats (joueur_key, saison)`);
      tablesPretes = true;
      console.log('Course au Titre — stockage : POSTGRES ✔');
    } catch (e) {
      if (essai < 5) setTimeout(() => initTables(essai + 1), 3000);
      else console.error('Course au Titre — tables indisponibles → repli fichier :', e.message);
    }
  }
  initTables();
  function pg() { return !!pool && tablesPretes && isDbReady(); }

  async function lirePartie(key) {
    if (pg()) { const r = await pool.query('SELECT etat FROM cat_parties WHERE joueur_key=$1', [key]); return r.rows[0] ? r.rows[0].etat : null; }
    return store.parties[key] || null;
  }
  async function ecrirePartie(key, p) {
    if (pg()) {
      await pool.query(`INSERT INTO cat_parties (joueur_key,etat,maj) VALUES ($1,$2,$3)
        ON CONFLICT (joueur_key) DO UPDATE SET etat=EXCLUDED.etat, maj=EXCLUDED.maj`, [key, JSON.stringify(p), Date.now()]);
      return;
    }
    p.maj = Date.now(); store.parties[key] = p; saveFile();
  }
  async function effacerPartie(key) {
    if (pg()) { await pool.query('DELETE FROM cat_parties WHERE joueur_key=$1', [key]); return; }
    delete store.parties[key]; saveFile();
  }
  async function ajouterResultat(res) {
    if (pg()) {
      const r = await pool.query(`INSERT INTO cat_resultats (joueur_key,joueur,saison,pts,rang,equipage,date)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [res.joueur_key, res.joueur, res.saison, res.pts, res.rang, JSON.stringify(res.equipage), res.date]);
      return String(r.rows[0].id);
    }
    const id = String(store.resultats.reduce((m, x) => Math.max(m, Number(x.id)), 0) + 1);
    store.resultats.push({ id, ...res }); saveFile();
    return id;
  }
  async function resultatsSaison(saison) {
    if (pg()) {
      const r = await pool.query('SELECT id,joueur_key,joueur,pts,date FROM cat_resultats WHERE saison=$1', [saison]);
      return r.rows.map(x => ({ id: String(x.id), joueur_key: x.joueur_key, joueur: x.joueur, pts: x.pts, date: Number(x.date) }));
    }
    return store.resultats.filter(x => x.saison === saison);
  }

  // Tous les championnats terminés d'un joueur (saison, points, place au championnat)
  async function resultatsJoueur(key) {
    if (pg()) {
      const r = await pool.query('SELECT saison, pts, rang FROM cat_resultats WHERE joueur_key=$1', [key]);
      return r.rows.map(x => ({ saison: Number(x.saison), pts: Number(x.pts), rang: Number(x.rang) }));
    }
    return store.resultats.filter(x => x.joueur_key === key).map(x => ({ saison: Number(x.saison), pts: x.pts, rang: x.rang }));
  }

  // Ménage : parties abandonnées depuis plus de 7 jours
  setInterval(async () => {
    const limite = Date.now() - 7 * 24 * 3600000;
    try {
      if (pg()) await pool.query('DELETE FROM cat_parties WHERE maj < $1', [limite]);
      else { let m = false; for (const k in store.parties) if ((store.parties[k].maj || 0) < limite) { delete store.parties[k]; m = true; } if (m) saveFile(); }
    } catch (e) { /* non bloquant */ }
  }, 6 * 3600000).unref();

  // Un seul traitement à la fois par joueur (évite les doubles clics)
  const verrous = new Map();
  async function avecVerrou(key, fn) {
    const prec = verrous.get(key) || Promise.resolve();
    let liberer; const ici = new Promise(r => { liberer = r; });
    const chaine = prec.then(() => ici);
    verrous.set(key, chaine);
    await prec;
    try { return await fn(); }
    finally { liberer(); if (verrous.get(key) === chaine) verrous.delete(key); }
  }

  // ── Classement d'une saison (top 10 + record perso + rang de la partie) ──────
  // Une seule ligne par joueur : son meilleur total sur la saison.
  // Égalité de points : le premier à avoir réalisé le score passe devant.
  async function classement(saison, key, partieId) {
    const tous = await visiblesPour(key, await resultatsSaison(saison), x => x.joueur_key);
    tous.sort((a, b) => b.pts - a.pts || a.date - b.date || Number(a.id) - Number(b.id));
    // Meilleur championnat de chaque joueur (le premier rencontré, la liste étant triée)
    const vus = new Set(), meilleurs = [];
    tous.forEach(x => { if (!vus.has(x.joueur_key)) { vus.add(x.joueur_key); meilleurs.push(x); } });
    const top = meilleurs.slice(0, 10).map(x => ({ pseudo: x.joueur, pts: x.pts, moi: x.joueur_key === key, cettePartie: !!partieId && x.id === partieId }));
    let perso = null, partie = null;
    const mien = meilleurs.find(x => x.joueur_key === key);
    if (mien) {
      const rang = 1 + meilleurs.filter(x => x.pts > mien.pts).length;
      let nouveau = false;
      const cette = partieId ? tous.find(x => x.id === partieId && x.joueur_key === key) : null;
      if (cette) {
        // Rang de CETTE partie parmi TOUTES les parties terminées sur la saison (tous joueurs, les siennes comprises)
        partie = { pts: cette.pts, rang: 1 + tous.filter(x => x.pts > cette.pts).length, nbParties: tous.length };
        // Nouveau record si cette partie dépasse strictement toutes les précédentes du joueur sur la saison
        const avant = tous.filter(x => x.joueur_key === key && Number(x.id) < Number(cette.id));
        nouveau = cette.pts === mien.pts && avant.every(x => x.pts < cette.pts);
      }
      perso = { pts: mien.pts, rang, nbJoueurs: meilleurs.length, nouveau };
    }
    return { ok: true, saison, top, perso, partie };
  }

  // ── Palmarès du joueur : toutes les saisons, de la plus récente à la plus ancienne ──
  // Pour chaque saison, deux records indépendants sur l'ensemble de ses championnats terminés :
  // sa meilleure place au championnat et son meilleur total de points (pas forcément la même partie).
  // Saison jamais terminée : pts = null.
  async function palmares(key) {
    const meilleur = {};
    (await resultatsJoueur(key)).forEach(x => {
      const m = meilleur[x.saison];
      if (!m) meilleur[x.saison] = { pts: x.pts, rang: x.rang };
      else { if (x.pts > m.pts) m.pts = x.pts; if (x.rang < m.rang) m.rang = x.rang; }
    });
    const saisons = YEARS.slice().sort((a, b) => b - a).map(saison => {
      const m = meilleur[saison];
      return m ? { saison, pts: m.pts, rang: m.rang } : { saison, pts: null, rang: null };
    });
    return { ok: true, saisons };
  }

  // ── Garde-fous communs ──────────────────────────────────────────────────────
  // Visiteur sans compte : sa partie est rangée sous un identifiant tiré au hasard, gardé par son navigateur.
  // Son résultat n'est enregistré que s'il se connecte ou s'inscrit (route /api/cat/adopter).
  // (un pseudo ne peut pas contenir « : », donc aucune confusion possible avec un joueur)
  const cleVisiteur = id => (/^[a-f0-9]{32}$/.test(String(id || '')) ? 'visiteur:' + id : null);
  async function joueurAutorise(req, res, creerVisiteur) {
    const user = tokenFrom(req);
    if (!user && !String(req.headers.authorization || '').trim()) {
      let id = String(req.headers['x-visiteur'] || ''), key = cleVisiteur(id);
      if (!key && creerVisiteur) {
        if (!rateLimit('catvisiteur:' + req.ip, 200, 3600000)) { res.status(429).json({ ok: false, error: 'Trop de parties lancées depuis ce réseau. Réessaie plus tard.' }); return null; }
        id = crypto.randomBytes(16).toString('hex'); key = cleVisiteur(id);
      }
      if (key) {
        if (!rateLimit('cat:' + key, 400, 3600000)) { res.status(429).json({ ok: false, error: 'Trop de requêtes. Réessaie plus tard.' }); return null; }
        return { user: null, key, visiteur: id };
      }
    }
    if (!user) { res.status(401).json({ ok: false, error: 'Session expirée. Reconnecte-toi.' }); return null; }
    const key = String(user).trim().toLowerCase();
    if (!rateLimit('cat:' + key, 400, 3600000)) { res.status(429).json({ ok: false, error: 'Trop de requêtes. Réessaie plus tard.' }); return null; }
    try {
      const acc = await dbGetAccount(key);
      return { user: acc && acc.name ? acc.name : String(user), key };
    } catch (e) { return { user: String(user), key }; }
  }
  const erreur = (res, code, msg) => res.status(code).json({ ok: false, error: msg });

  // Enregistre une saison terminée au nom du joueur et renvoie l'identifiant du résultat
  async function enregistrerSaison(p, J) {
    const ordre = Object.entries(p.champ).sort((a, b) => b[1] - a[1]);
    const rang = ordre.findIndex(([id]) => id === 'JOUEUR') + 1;
    return ajouterResultat({
      joueur_key: J.key, joueur: J.user, saison: p.sel.carYear, pts: p.champ.JOUEUR || 0, rang,
      equipage: { pilote: p.sel.driver.nom, pilote_saison: p.sel.driverYear, copilote: p.sel.codr.nom, copilote_saison: p.sel.codrYear, voiture: p.sel.car.nom, voiture_saison: p.sel.carYear },
      date: Date.now(),
    });
  }

  // ── Routes ──────────────────────────────────────────────────────────────────
  // 1) Début du draft : nouvelle partie (remplace une partie non terminée)
  app.post('/api/cat/draft/debut', async (req, res) => {
    const J = await joueurAutorise(req, res, true); if (!J) return;
    if (!rateLimit('catdebut:' + J.key, 120, 3600000)) return erreur(res, 429, 'Trop de parties lancées. Réessaie plus tard.');
    try {
      await avecVerrou(J.key, async () => {
        const p = { id: crypto.randomBytes(8).toString('hex'), round: 0, rerollUsed: false, offers: propositions(0), hist: [], sel: {}, cree: Date.now() };
        await ecrirePartie(J.key, p);
        res.json(J.visiteur ? { ...vueDraft(p), visiteur: J.visiteur } : vueDraft(p));
      });
    } catch (e) { console.error('POST /api/cat/draft/debut', e.message); erreur(res, 500, 'Serveur indisponible. Réessaie.'); }
  });

  // 1 bis) Partie en cours du joueur, pour la reprendre (partie = null s'il n'y en a pas)
  app.get('/api/cat/partie', async (req, res) => {
    const J = await joueurAutorise(req, res); if (!J) return;
    try { res.set('Cache-Control', 'no-store').json({ ok: true, partie: vueReprise(await lirePartie(J.key)) }); }
    catch (e) { console.error('GET /api/cat/partie', e.message); erreur(res, 500, 'Serveur indisponible. Réessaie.'); }
  });

  // 1 ter) Un visiteur vient de se connecter : sa partie passe sur son compte.
  //    Saison terminée : le résultat est enregistré. Saison en cours : elle remplace celle du compte
  //    seulement si elle est au moins aussi avancée.
  app.post('/api/cat/adopter', async (req, res) => {
    if (!tokenFrom(req)) return erreur(res, 401, 'Session expirée. Reconnecte-toi.');
    const J = await joueurAutorise(req, res); if (!J) return;
    const vk = cleVisiteur((req.body || {}).visiteur), finie = !!(req.body || {}).finie;
    if (!vk) return erreur(res, 400, 'Partie inconnue.');
    try {
      await avecVerrou(vk, () => avecVerrou(J.key, async () => {
        const v = await lirePartie(vk);
        if (!v) return res.json({ ok: true, enregistre: false });
        if (v.fini && !finie) { await effacerPartie(vk); return res.json({ ok: true, enregistre: false }); } // résultat laissé de côté par le visiteur
        const avance = x => (x && !x.fini ? x.round + (x.next || 0) : -1);
        const mienne = await lirePartie(J.key);
        if (v.fini) v.resultatId = await enregistrerSaison(v, J);
        const remplace = v.fini ? avance(mienne) < 0 : avance(v) >= avance(mienne);
        await effacerPartie(vk);                     // une partie ne passe qu'une fois sur un compte
        if (remplace) await ecrirePartie(J.key, v);
        res.json({ ok: true, enregistre: !!v.fini, reprise: remplace });
      }));
    } catch (e) { console.error('POST /api/cat/adopter', e.message); erreur(res, 500, 'Enregistrement impossible pour le moment. Réessaie.'); }
  });

  // 2) Relance des propositions (une seule fois par partie)
  app.post('/api/cat/draft/relance', async (req, res) => {
    const J = await joueurAutorise(req, res); if (!J) return;
    try {
      await avecVerrou(J.key, async () => {
        const p = await lirePartie(J.key);
        if (perimee(p, req.body)) return erreur(res, 409, MSG_PERIMEE);
        if (!p || p.round > 2) return erreur(res, 409, 'Aucun draft en cours.');
        // Relance déjà faite pour cette partie (réponse perdue en route) : on renvoie l'état réel
        if (p.rerollUsed && (req.body || {}).partieId) return res.json(vueDraft(p));
        if (p.rerollUsed) return erreur(res, 409, 'Relance déjà utilisée.');
        p.rerollUsed = true; p.offers = propositions(p.round);
        await ecrirePartie(J.key, p);
        res.json(vueDraft(p));
      });
    } catch (e) { console.error('POST /api/cat/draft/relance', e.message); erreur(res, 500, 'Serveur indisponible. Réessaie.'); }
  });

  // 3) Choix d'une des 3 cartes ; au 3e choix, la saison est tirée (10 rallyes + concurrents)
  app.post('/api/cat/draft/choix', async (req, res) => {
    const J = await joueurAutorise(req, res); if (!J) return;
    const idx = Number((req.body || {}).idx);
    try {
      await avecVerrou(J.key, async () => {
        const p = await lirePartie(J.key);
        if (perimee(p, req.body)) return erreur(res, 409, MSG_PERIMEE);
        // Choix déjà pris en compte (réponse perdue en route) : on renvoie l'état réel, sans rejouer le choix
        const tour = (req.body || {}).tour;
        if (p && Number.isInteger(tour) && tour < p.round) return res.json(vueDraft(p));
        if (!p || p.round > 2) return erreur(res, 409, 'Aucun draft en cours.');
        const o = Number.isInteger(idx) ? p.offers[idx] : null;
        if (!o) return erreur(res, 400, 'Choix invalide.');
        if (o.type === 'driver') { p.sel.driver = o.item; p.sel.driverYear = o.annee; }
        else if (o.type === 'codr') { p.sel.codrRow = o.item; p.sel.codr = coS(o.item); p.sel.codrYear = o.annee; }
        else { p.sel.car = o.item; p.sel.carYear = o.annee; }
        if (!p.hist) p.hist = [];
        p.hist[p.round] = { offers: p.offers.map(x => ({ type: x.type, nom: x.nom, annee: x.annee })), idx };
        p.round++;
        if (p.round <= 2) p.offers = propositions(p.round);
        else {
          p.offers = [];
          p.rallyes = rndN(RALLYES.map((_, i) => i), NB_RALLYES);
          p.rivaux = concurrents(p.sel.carYear);
          p.next = 0; p.champ = {}; p.resultats = [];
        }
        await ecrirePartie(J.key, p);
        res.json(vueDraft(p));
      });
    } catch (e) { console.error('POST /api/cat/draft/choix', e.message); erreur(res, 500, 'Serveur indisponible. Réessaie.'); }
  });

  // 4) Lancer le rallye n° num (dans l'ordre) avec la stratégie choisie.
  //    Au 10e rallye, le championnat est enregistré et l'identifiant du résultat renvoyé.
  app.post('/api/cat/rallye', async (req, res) => {
    const J = await joueurAutorise(req, res); if (!J) return;
    const b = req.body || {};
    const num = Number(b.num), risque = String(b.risque || '');
    if (!RISQUES[risque]) return erreur(res, 400, 'Stratégie invalide.');
    try {
      await avecVerrou(J.key, async () => {
        const p = await lirePartie(J.key);
        if (perimee(p, b)) return erreur(res, 409, MSG_PERIMEE);
        // Rallye déjà couru (réponse perdue en route) : on renvoie le même résultat, sans le rejouer
        if (p && p.rallyes && Number.isInteger(num) && num >= 0 && num < p.next && p.resultats && !p.resultats.slice(0, num + 1).includes(null) && couru(p, num)) {
          const deja = { ok: true, num, sorted: couru(p, num), champ: champApres(p, num) };
          if (num === NB_RALLYES - 1) { deja.fini = true; if (p.resultatId) deja.resultatId = p.resultatId; }
          return res.json(deja);
        }
        if (!p || !p.rallyes || p.fini) return erreur(res, 409, 'Aucune saison en cours.');
        if (num !== p.next) return erreur(res, 409, 'Ce rallye n\'est pas le prochain au programme.');
        const sorted = simulerRallye(p, num, risque);
        sorted.forEach(e => { p.champ[e.id] = (p.champ[e.id] || 0) + e.pts; });
        if (!p.resultats) p.resultats = [];
        p.resultats[num] = sorted; // conservé pour pouvoir reprendre la saison
        p.next++;
        const out = { ok: true, num, sorted, champ: p.champ };
        if (p.next >= NB_RALLYES) {
          p.fini = true;
          out.fini = true;
          if (!J.visiteur) out.resultatId = p.resultatId = await enregistrerSaison(p, J);
        }
        await ecrirePartie(J.key, p);
        res.json(out);
      });
    } catch (e) { console.error('POST /api/cat/rallye', e.message); erreur(res, 500, 'Serveur indisponible. Réessaie.'); }
  });

  // 5) Classement d'une saison : top 10 + record perso + rang de la partie (+ marque « cette partie »)
  app.get('/api/cat/classement', async (req, res) => {
    const J = await joueurAutorise(req, res); if (!J) return;
    const saison = Number(req.query.saison);
    if (!DATA[saison]) return erreur(res, 400, 'Saison inconnue.');
    const partieId = /^\d+$/.test(String(req.query.partie || '')) ? String(req.query.partie) : null;
    try {
      const c = await classement(saison, J.key, partieId);
      if (J.visiteur) { // la place qu'aurait sa partie, s'il l'enregistrait
        const v = await lirePartie(J.key);
        if (v && v.fini && v.sel.carYear === saison) {
          const tous = await visiblesPour(null, await resultatsSaison(saison), x => x.joueur_key), pts = v.champ.JOUEUR || 0;
          c.partie = { pts, rang: 1 + tous.filter(x => x.pts > pts).length, nbParties: tous.length + 1 };
        }
      }
      res.json(c);
    }
    catch (e) { console.error('GET /api/cat/classement', e.message); erreur(res, 500, 'Classement indisponible.'); }
  });

  // 6) Palmarès du joueur connecté : son meilleur résultat sur chaque saison
  app.get('/api/cat/palmares', async (req, res) => {
    const J = await joueurAutorise(req, res); if (!J) return;
    if (J.visiteur) return erreur(res, 401, 'Connecte-toi pour voir ton palmarès.');
    try { res.json(await palmares(J.key)); }
    catch (e) { console.error('GET /api/cat/palmares', e.message); erreur(res, 500, 'Palmarès indisponible.'); }
  });

  // ── RGPD : export et effacement (appelés par server.js) ─────────────────────
  async function exporterJoueur(user) {
    const key = String(user || '').trim().toLowerCase();
    let lignes;
    if (pg()) {
      const r = await pool.query('SELECT saison,pts,rang,equipage,date FROM cat_resultats WHERE joueur_key=$1 ORDER BY date ASC', [key]);
      lignes = r.rows.map(x => ({ saison: x.saison, pts: x.pts, rang: x.rang, equipage: x.equipage, date: Number(x.date) }));
    } else {
      lignes = store.resultats.filter(x => x.joueur_key === key);
    }
    return lignes.map(x => ({ saison: x.saison, points: x.pts, place_au_championnat: x.rang, equipage: x.equipage,
      termine_le: new Date(Number(x.date)).toISOString() }));
  }
  async function supprimerJoueur(user) {
    const key = String(user || '').trim().toLowerCase();
    if (pool && tablesPretes) {
      await pool.query('DELETE FROM cat_resultats WHERE joueur_key=$1', [key]);
      await pool.query('DELETE FROM cat_parties WHERE joueur_key=$1', [key]);
    }
    const avant = store.resultats.length + Object.keys(store.parties).length;
    store.resultats = store.resultats.filter(x => x.joueur_key !== key);
    delete store.parties[key];
    if (store.resultats.length + Object.keys(store.parties).length !== avant) saveFile();
  }

  return { exporterJoueur, supprimerJoueur };
};
