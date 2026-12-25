const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mailer = require('./mailer.js');
const { RALLYES, DATA, construireSoloData } = require('./wrc-data.js');
const SOLO_DATA_JS = construireSoloData(); // notes par saison, pour cat-routes.js (source unique : wrc-data.js)
// Moteur du contre-la-montre (pour recalculer les temps côté serveur = anti-triche)
let RECORD = null;
try { RECORD = require('./record-data.js'); }
catch (e) { console.error('record-data.js manquant → anti-triche inactif :', e.message); }

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
// Les notes ne sortent jamais du serveur : la page de Temps Scratch ne reçoit que les noms, les
// kilomètres et les surfaces ; Course au Titre n'a besoin de rien (tout passe par /api/cat).
const TS_DATA_JS = RECORD ? 'window.TS_DATA=' + JSON.stringify(RECORD.vuePublique()) + ';' : '';
app.get('/ts-data.js', (req, res) => {
  res.type('application/javascript').set('Cache-Control', 'no-cache').send(TS_DATA_JS);
});
// Ancienne adresse des notes : il n'en reste que la liste des saisons (choix des années du multijoueur)
const SAISONS_JS = 'window.SOLO_DATA=' + JSON.stringify(Object.fromEntries(Object.keys(DATA).map(a => [a, 1]))) + ';';
app.get('/solo-data.js', (req, res) => {
  res.type('application/javascript').set('Cache-Control', 'no-cache').send(SAISONS_JS);
});
// Ancien mode solo, qui calculait tout dans le navigateur : remplacé par Course au Titre
app.get('/solo.html', (req, res) => res.redirect(302, '/championnat.html'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '200kb' }));

// ─── CLASSEMENT CONTRE-LA-MONTRE (records partagés & persistants) ───────────────
// DATA_DIR pointe vers le Volume Railway (/data) s'il existe, sinon le dossier local
// (dans ce cas les records repartent à zéro à chaque redéploiement).
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : __dirname);
// URL publique du site (pour les liens dans les e-mails). Surchargée par la variable d'env PUBLIC_URL.
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://chronorallyerace.com').replace(/\/$/, '');
const RECORDS_FILE = path.join(DATA_DIR, 'records.json');
const MAX_RECORDS = 5000;
let records = [];
try {
  records = JSON.parse(fs.readFileSync(RECORDS_FILE, 'utf8'));
  if (!Array.isArray(records)) records = [];
} catch (e) { records = []; }
// Un seul temps conservé par joueur : la meilleure partie (total le plus bas).
{
  const best = {};
  for (const r of records) { if (!best[r.name] || r.total < best[r.name].total) best[r.name] = r; }
  records = Object.values(best);
}
function saveRecords() {
  try { fs.writeFileSync(RECORDS_FILE, JSON.stringify(records)); }
  catch (e) { console.error('Sauvegarde records échouée:', e.message); }
}

// ─── BASE DE DONNÉES (Postgres si disponible, sinon repli fichier) ───────────────
// Postgres évite la corruption/perte de données quand plusieurs joueurs écrivent
// en même temps — indispensable pour un jeu public.
let pool = null;
let dbReady = false;
if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /localhost|127\.0\.0\.1|\.railway\.internal/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
      max: 5,
    });
  } catch (e) {
    console.error('Module pg indisponible → repli fichier :', e.message);
    pool = null;
  }
}

async function initDb() {
  if (!pool) { console.log('Stockage : FICHIERS (pas de DATABASE_URL)'); return; }
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS accounts (
      key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      salt TEXT NOT NULL,
      hash TEXT NOT NULL,
      created BIGINT NOT NULL
    )`);
    // Question secrète (ajoutée après coup : ALTER sans risque pour les comptes existants)
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS question TEXT`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS asalt TEXT`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS ahash TEXT`);
    // E-mail + vérification + réinitialisation (ajouts sûrs pour les comptes existants)
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email TEXT`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_verifie BOOLEAN NOT NULL DEFAULT FALSE`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS vhash TEXT`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS vexp BIGINT`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS rhash TEXT`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS rexp BIGINT`);
    // Une adresse e-mail ne peut servir qu'à un seul compte (index partiel : ignore les NULL)
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS accounts_email_key ON accounts (email) WHERE email IS NOT NULL`);
    await pool.query(`CREATE TABLE IF NOT EXISTS records (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      total DOUBLE PRECISION NOT NULL,
      splits JSONB NOT NULL,
      date BIGINT NOT NULL
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS records_total_idx ON records (total ASC)`);

    // Un seul temps conservé par joueur : on garde la meilleure partie (total le plus bas).
    // 1) Effacer les doublons existants (toutes les parties d'un joueur sauf sa meilleure).
    await pool.query(`DELETE FROM records a USING records b
      WHERE a.name = b.name
        AND (b.total < a.total OR (b.total = a.total AND b.id < a.id))`);
    // 2) Contrainte d'unicité sur le nom → permet l'upsert « meilleur temps » (dbAddRecord).
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS records_name_key ON records (name)`);

    // Migration unique depuis les fichiers du Volume (ne perd rien, ne duplique pas)
    const accCount = (await pool.query('SELECT COUNT(*)::int AS n FROM accounts')).rows[0].n;
    if (accCount === 0 && Object.keys(accounts).length) {
      for (const k in accounts) {
        const a = accounts[k];
        await pool.query(
          'INSERT INTO accounts (key,name,salt,hash,created) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (key) DO NOTHING',
          [k, a.name, a.salt, a.hash, a.created || Date.now()]
        );
      }
      console.log('Migration : ' + Object.keys(accounts).length + ' compte(s) → Postgres');
    }
    const recCount = (await pool.query('SELECT COUNT(*)::int AS n FROM records')).rows[0].n;
    if (recCount === 0 && records.length) {
      for (const r of records) {
        await pool.query(
          `INSERT INTO records (name,total,splits,date) VALUES ($1,$2,$3,$4)
           ON CONFLICT (name) DO UPDATE
             SET total = EXCLUDED.total, splits = EXCLUDED.splits, date = EXCLUDED.date
           WHERE records.total > EXCLUDED.total`,
          [r.name, r.total, JSON.stringify(r.splits), r.date || Date.now()]
        );
      }
      console.log('Migration : ' + records.length + ' record(s) → Postgres');
    }
    dbReady = true;
    console.log('Stockage : POSTGRES ✔');
  } catch (e) {
    console.error('Postgres indisponible → repli fichier :', e.message);
    dbReady = false;
  }
}

// Accès unifiés (Postgres si prêt, sinon fichiers)
async function dbGetRecords() {
  if (dbReady) {
    const r = await pool.query('SELECT name,total,splits,date FROM records ORDER BY total ASC LIMIT 5000');
    return r.rows.map(x => ({ name: x.name, total: Number(x.total), splits: x.splits, date: Number(x.date) }));
  }
  return records;
}
// Comptes dont l'adresse e-mail reste à vérifier (les anciens comptes sans adresse n'en font pas partie).
// Règle commune aux trois jeux : ils jouent et enregistrent leurs résultats, mais eux seuls se voient
// dans les classements tant que l'adresse n'est pas vérifiée.
async function comptesNonVerifies() {
  if (dbReady) {
    const r = await pool.query("SELECT key FROM accounts WHERE email IS NOT NULL AND email <> '' AND NOT email_verifie");
    return new Set(r.rows.map(x => x.key));
  }
  return new Set(Object.keys(accounts).filter(k => accounts[k].email && !accounts[k].email_verifie));
}
// Garde les lignes qui peuvent être montrées à ce lecteur. nomDe(ligne) = pseudo de la ligne.
async function visiblesPour(lecteur, lignes, nomDe) {
  let caches;
  try { caches = await comptesNonVerifies(); }
  catch (e) { console.error('comptes non vérifiés', e.message); return lignes; }
  const norme = n => String(n || '').trim().toLowerCase(), moi = norme(lecteur);
  return lignes.filter(l => { const k = norme(nomDe(l)); return k === moi || !caches.has(k); });
}
async function dbAddRecord(rec) {
  // On ne conserve que le meilleur temps final de chaque joueur.
  if (dbReady) {
    await pool.query(
      `INSERT INTO records (name,total,splits,date) VALUES ($1,$2,$3,$4)
       ON CONFLICT (name) DO UPDATE
         SET total = EXCLUDED.total, splits = EXCLUDED.splits, date = EXCLUDED.date
       WHERE records.total > EXCLUDED.total`,
      [rec.name, rec.total, JSON.stringify(rec.splits), rec.date]);
    return;
  }
  const ex = records.find(r => r.name === rec.name);
  if (ex) {
    if (rec.total < ex.total) { ex.total = rec.total; ex.splits = rec.splits; ex.date = rec.date; }
  } else {
    records.push(rec);
    if (records.length > MAX_RECORDS) records = records.slice(records.length - MAX_RECORDS);
  }
  saveRecords();
}
async function dbGetAccount(key) {
  if (dbReady) {
    const r = await pool.query('SELECT name,salt,hash,question,asalt,ahash,created,email,email_verifie,vhash,vexp,rhash,rexp FROM accounts WHERE key=$1', [key]);
    return r.rows[0] || null;
  }
  return accounts[key] || null;
}
async function dbAddAccount(key, acc) {
  if (dbReady) {
    const exists = await pool.query('SELECT 1 FROM accounts WHERE key=$1', [key]);
    if (exists.rowCount > 0) return false;
    await pool.query(
      'INSERT INTO accounts (key,name,salt,hash,question,asalt,ahash,created,email,email_verifie,vhash,vexp) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (key) DO NOTHING',
      [key, acc.name, acc.salt, acc.hash, acc.question || null, acc.asalt || null, acc.ahash || null, acc.created, acc.email || null, acc.email_verifie || false, acc.vhash || null, acc.vexp || null]
    );
    const check = await pool.query('SELECT hash FROM accounts WHERE key=$1', [key]);
    return check.rowCount > 0 && check.rows[0].hash === acc.hash;
  }
  if (accounts[key]) return false;
  accounts[key] = acc;
  saveAccounts();
  return true;
}
async function dbUpdateCode(key, salt, hash) {
  if (dbReady) { await pool.query('UPDATE accounts SET salt=$1, hash=$2 WHERE key=$3', [salt, hash, key]); return; }
  if (accounts[key]) { accounts[key].salt = salt; accounts[key].hash = hash; saveAccounts(); }
}
// Retrouver un compte par son adresse e-mail (connexion par e-mail, reset)
async function dbGetAccountByEmail(email) {
  if (!email) return null;
  if (dbReady) {
    const r = await pool.query('SELECT key,name,salt,hash,email,email_verifie,created FROM accounts WHERE email=$1', [email]);
    return r.rows[0] || null;
  }
  for (const k in accounts) { if (accounts[k].email && normEmail(accounts[k].email) === email) return Object.assign({ key: k }, accounts[k]); }
  return null;
}
// Poser un jeton de vérification d'e-mail
async function dbSetVerifToken(key, vhash, vexp) {
  if (dbReady) { await pool.query('UPDATE accounts SET vhash=$1, vexp=$2 WHERE key=$3', [vhash, vexp, key]); return; }
  if (accounts[key]) { accounts[key].vhash = vhash; accounts[key].vexp = vexp; saveAccounts(); }
}
// Valider un e-mail à partir du jeton (haché) reçu dans le lien
async function dbVerifyByToken(vhash) {
  const now = Date.now();
  if (dbReady) {
    const r = await pool.query('SELECT key,name FROM accounts WHERE vhash=$1 AND vexp>$2', [vhash, now]);
    if (!r.rows[0]) return null;
    await pool.query('UPDATE accounts SET email_verifie=TRUE, vhash=NULL, vexp=NULL WHERE key=$1', [r.rows[0].key]);
    return r.rows[0];
  }
  for (const k in accounts) { const a = accounts[k]; if (a.vhash === vhash && a.vexp > now) { a.email_verifie = true; a.vhash = null; a.vexp = null; saveAccounts(); return { key: k, name: a.name }; } }
  return null;
}
// Poser un jeton de réinitialisation de mot de passe
async function dbSetResetToken(key, rhash, rexp) {
  if (dbReady) { await pool.query('UPDATE accounts SET rhash=$1, rexp=$2 WHERE key=$3', [rhash, rexp, key]); return; }
  if (accounts[key]) { accounts[key].rhash = rhash; accounts[key].rexp = rexp; saveAccounts(); }
}
// Appliquer un nouveau mot de passe via le jeton (haché). Le lien reçu prouve la possession de l'e-mail → on valide l'e-mail au passage.
async function dbResetByToken(rhash, salt, hash) {
  const now = Date.now();
  if (dbReady) {
    const r = await pool.query('SELECT key,name FROM accounts WHERE rhash=$1 AND rexp>$2', [rhash, now]);
    if (!r.rows[0]) return null;
    await pool.query('UPDATE accounts SET salt=$1, hash=$2, rhash=NULL, rexp=NULL, email_verifie=TRUE WHERE key=$3', [salt, hash, r.rows[0].key]);
    return r.rows[0];
  }
  for (const k in accounts) { const a = accounts[k]; if (a.rhash === rhash && a.rexp > now) { a.salt = salt; a.hash = hash; a.rhash = null; a.rexp = null; a.email_verifie = true; saveAccounts(); return { key: k, name: a.name }; } }
  return null;
}
// Ajouter/mettre à jour l'e-mail d'un compte (renvoie false si déjà pris par un autre compte)
async function dbSetEmail(key, email) {
  const existing = await dbGetAccountByEmail(email);
  if (existing && String(existing.key || '').toLowerCase() !== key) return false;
  if (dbReady) { await pool.query('UPDATE accounts SET email=$1, email_verifie=FALSE WHERE key=$2', [email, key]); return true; }
  if (accounts[key]) { accounts[key].email = email; accounts[key].email_verifie = false; saveAccounts(); return true; }
  return false;
}
// RGPD : supprimer un compte et tous ses scores (contre-la-montre + Course au Titre)
let crrRgpd = null; // renseigné au montage de crr-routes.js (plus bas)
let catRgpd = null; // renseigné au montage de cat-routes.js (championnats de championnat.html)
async function dbDeleteAccount(key, name) {
  if (crrRgpd) await crrRgpd.supprimerJoueur(name);
  if (catRgpd) await catRgpd.supprimerJoueur(name);
  if (dbReady) {
    await pool.query('DELETE FROM records WHERE name=$1', [name]);
    await pool.query('DELETE FROM accounts WHERE key=$1', [key]);
    return;
  }
  delete accounts[key]; saveAccounts();
  records = records.filter(r => r.name !== name); saveRecords();
}
// RGPD : récupérer toutes les données d'un joueur
async function dbExportUser(key, name) {
  const acc = await dbGetAccount(key);
  let mine = [];
  if (dbReady) {
    const r = await pool.query('SELECT total,splits,date FROM records WHERE name=$1 ORDER BY date ASC', [name]);
    mine = r.rows.map(x => ({ total: Number(x.total), splits: x.splits, date: Number(x.date) }));
  } else {
    mine = records.filter(r => r.name === name).map(r => ({ total: r.total, splits: r.splits, date: r.date }));
  }
  let courseAuTitre = null;
  if (crrRgpd) {
    try { courseAuTitre = await crrRgpd.exporterJoueur(name); }
    catch (e) { console.error('export CRR:', e.message); }
  }
  let championnats = [];
  if (catRgpd) {
    try { championnats = await catRgpd.exporterJoueur(name); }
    catch (e) { console.error('export championnats:', e.message); }
  }
  return {
    compte: {
      identifiant: acc ? acc.name : name,
      email: acc && acc.email ? acc.email : null,
      email_verifie: !!(acc && acc.email_verifie),
      question_secrete: acc && acc.question ? acc.question : null,
      compte_cree_le: acc && acc.created ? new Date(Number(acc.created)).toISOString() : null,
      note: "Le mot de passe et la réponse secrète ne sont pas exportables : ils sont chiffrés et illisibles, y compris par l'administrateur."
    },
    parties_contre_la_montre: mine,
    course_au_titre: courseAuTitre,
    championnats_termines: championnats
  };
}

// ─── SÉCURITÉ : jetons de session signés + limitation anti-attaque ───────────────
app.set('trust proxy', 1); // Railway est derrière un proxy → pour lire la vraie IP

// Secret de signature, stable (env var, sinon fichier persistant sur le Volume)
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');
let TOKEN_SECRET = process.env.TOKEN_SECRET || '';
if (!TOKEN_SECRET) {
  try { TOKEN_SECRET = fs.readFileSync(SECRET_FILE, 'utf8').trim(); } catch (e) {}
  if (!TOKEN_SECRET) {
    TOKEN_SECRET = crypto.randomBytes(48).toString('hex');
    try { fs.writeFileSync(SECRET_FILE, TOKEN_SECRET); } catch (e) { console.error('Écriture secret échouée:', e.message); }
  }
}
const TOKEN_TTL = 30 * 24 * 3600 * 1000; // 30 jours
function b64u(buf){ return Buffer.from(buf).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); }
function signToken(username){
  const payload = b64u(JSON.stringify({ u: username, exp: Date.now() + TOKEN_TTL }));
  const sig = b64u(crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest());
  return payload + '.' + sig;
}
function verifyToken(token){
  if (typeof token !== 'string' || token.indexOf('.') < 0) return null;
  const parts = token.split('.');
  const payload = parts[0], sig = parts[1] || '';
  const expected = b64u(crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest());
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload.replace(/-/g,'+').replace(/_/g,'/'), 'base64').toString()); } catch (e) { return null; }
  if (!data || !data.u || !data.exp || Date.now() > data.exp) return null;
  return data.u;
}
function tokenFrom(req){ return verifyToken(String(req.headers.authorization || '').replace(/^Bearer /, '')); }

// Limiteur de débit en mémoire (par clé : IP, compte…)
const rl = {};
function rateLimit(key, max, windowMs){
  const now = Date.now();
  const arr = (rl[key] || []).filter(t => now - t < windowMs);
  arr.push(now);
  rl[key] = arr;
  return arr.length <= max;
}
// Nombre de passages déjà comptés pour une clé, sans en ajouter un
function dejaComptes(key, windowMs){
  const now = Date.now();
  return (rl[key] || []).filter(t => now - t < windowMs).length;
}
setInterval(() => { const now = Date.now(); for (const k in rl){ rl[k] = rl[k].filter(t => now - t < 3600000); if (!rl[k].length) delete rl[k]; } }, 3600000).unref();

// Blocage temporaire d'un compte après trop d'échecs de connexion
const failedLogins = {};
function noteLoginFail(key){
  const f = failedLogins[key] || { count: 0, until: 0 };
  f.count++;
  if (f.count >= 5) { f.until = Date.now() + 15 * 60000; f.count = 0; }
  failedLogins[key] = f;
}

// Tous les essais déjà enregistrés (le jeu s'en sert pour classer le joueur)
app.get('/api/records', async (req, res) => {
  try { res.json(await visiblesPour(tokenFrom(req), await dbGetRecords(), r => r.name)); }
  catch (e) { console.error('GET /api/records', e.message); res.json(records); }
});

// Enregistre un nouvel essai terminé (identité vérifiée + temps RECALCULÉ par le serveur)
// Pendant la partie : la jauge de risque de l'équipage choisi, puis le temps de la spéciale.
// Limite par joueur (ou par réseau sans compte) : large pour jouer, trop courte pour chercher
// la meilleure combinaison en essayant tout avec un robot.
function limiteTs(req, quoi, joueur, reseau) {
  const u = tokenFrom(req);
  return u ? rateLimit(quoi + ':' + u, joueur, 3600000) : rateLimit(quoi + ':ip:' + req.ip, reseau, 3600000);
}
app.get('/api/ts/jauge', (req, res) => {
  if (!RECORD) return res.status(500).json({ ok: false, error: 'Moteur indisponible.' });
  const st = RECORD.DATA.stages[parseInt(req.query.i, 10)], crew = RECORD.DATA.crews[parseInt(req.query.equipage, 10)];
  if (!st || !crew) return res.status(400).json({ ok: false, error: 'Choix invalide.' });
  if (!limiteTs(req, 'tsj', 400, 2000)) return res.status(429).json({ ok: false, error: 'Trop de demandes. Réessaie plus tard.' });
  res.json({ ok: true, jauge: RECORD.jauge(st, crew) });
});
app.post('/api/ts/speciale', (req, res) => {
  if (!RECORD) return res.status(500).json({ ok: false, error: 'Moteur indisponible.' });
  const b = req.body || {};
  const c = Number.isInteger(b.i) ? RECORD.chrono(b.i, b) : null;
  if (!c) return res.status(400).json({ ok: false, error: 'Choix invalides.' });
  if (!limiteTs(req, 'tss', 150, 1000)) return res.status(429).json({ ok: false, error: 'Trop de spéciales en une heure. Réessaie plus tard.' });
  res.json({ ok: true, temps: c.temps, tier: c.tier });
});

// Le client envoie ses CHOIX, pas son temps : le serveur recalcule tout et ignore
// les valeurs annoncées. Un temps truqué est donc impossible à enregistrer.
app.post('/api/records', async (req, res) => {
  const user = tokenFrom(req);
  if (!user) return res.status(401).json({ ok: false, error: 'Session expirée — reconnecte-toi.' });
  if (!rateLimit('rec:' + user, 30, 3600000)) return res.status(429).json({ ok: false, error: 'Trop d’envois, réessaie plus tard.' });

  const picks = (req.body || {}).picks;
  const S = RECORD;
  if (!S) return res.status(500).json({ ok: false, error: 'Moteur indisponible.' });
  if (!Array.isArray(picks) || picks.length !== S.DATA.stages.length) {
    return res.status(400).json({ ok: false, error: 'Partie incomplète.' });
  }

  const usedCrews = new Set(), usedCars = new Set();
  const splits = [];
  const TYRES = ['tendre', 'medium', 'dur'];
  try {
    for (let i = 0; i < picks.length; i++) {
      const p = picks[i] || {};
      const crew = S.DATA.crews[p.crewIdx];
      const car = S.DATA.cars[p.carIdx];
      const st = S.DATA.stages[i];
      // Règles du jeu : équipage et voiture uniques, curseurs dans les bornes
      if (!crew || !car || !TYRES.includes(p.tyre)) return res.status(400).json({ ok: false, error: 'Choix invalides.' });
      if (usedCrews.has(crew.nom) || usedCars.has(p.carIdx)) return res.status(400).json({ ok: false, error: 'Équipage ou voiture réutilisé.' });
      const rythme = Number(p.rythme), sRap = Number(p.setupRap), sBos = Number(p.setupBos);
      if (![rythme, sRap, sBos].every(v => isFinite(v) && v >= 0 && v <= 100)) {
        return res.status(400).json({ ok: false, error: 'Réglages hors bornes.' });
      }
      usedCrews.add(crew.nom); usedCars.add(p.carIdx);
      const c = S.computeStage(st, crew, car, p.tyre, rythme, sRap, sBos);
      splits.push(c.baseTime + S.tierOf(c.accPts).pen); // temps recalculé par le serveur
    }
  } catch (e) {
    return res.status(400).json({ ok: false, error: 'Partie invalide.' });
  }

  const total = splits.reduce((a, b) => a + b, 0);
  try {
    await dbAddRecord({ name: user, total, splits, date: Date.now() });
    res.json({ ok: true, total, splits });
  } catch (e) {
    console.error('POST /api/records', e.message);
    res.status(500).json({ ok: false, error: 'Enregistrement impossible.' });
  }
});

// ─── COMPTES JOUEURS (inscription / connexion) ──────────────────────────────────
// Chaque joueur crée son propre compte. Les codes sont chiffrés (scrypt + sel),
// jamais stockés en clair. Fichier persistant sur le Volume (comme les records).
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
let accounts = {};
try {
  accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
  if (!accounts || typeof accounts !== 'object') accounts = {};
} catch (e) { accounts = {}; }
function saveAccounts() {
  try { fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts)); }
  catch (e) { console.error('Sauvegarde comptes échouée:', e.message); }
}
function hashCode(code, salt) {
  return crypto.scryptSync(String(code), salt, 64).toString('hex');
}
// Jetons de vérification / réinitialisation : aléatoire envoyé par mail, haché en base
function randToken() { return crypto.randomBytes(32).toString('hex'); }
function hashToken(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }
function normEmail(e) { return String(e == null ? '' : e).trim().toLowerCase(); }
function emailValide(e) { return e.length <= 180 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); }
// Réponse secrète : on ignore casse, accents et espaces superflus (sinon trop fragile)
function normAnswer(a) {
  return String(a).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
}

// Créer un compte (e-mail + pseudo + mot de passe). Un mail de vérification est envoyé.
// Limites par adresse réseau et par heure. Une même adresse peut être partagée par beaucoup de
// joueurs (4G/5G, Wi-Fi d'un parc d'assistance) : seuls les comptes réellement créés comptent dans
// la première ; la seconde, large, ne sert qu'à arrêter un robot.
const MAX_COMPTES_HEURE = 30;
const MAX_ESSAIS_INSCRIPTION_HEURE = 150;
app.post('/api/register', async (req, res) => {
  if (dejaComptes('reg:' + req.ip, 3600000) >= MAX_COMPTES_HEURE || !rateLimit('regessai:' + req.ip, MAX_ESSAIS_INSCRIPTION_HEURE, 3600000)) {
    return res.status(429).json({ ok: false, error: 'Trop d’inscriptions depuis ce réseau. Réessaie dans une heure ou change de réseau (Wi-Fi ou 4G/5G).' });
  }
  const b = req.body || {};
  const username = (typeof b.username === 'string' ? b.username : '').trim().slice(0, 20);
  const email = normEmail(b.email);
  const code = typeof b.code === 'string' ? b.code : '';
  if (username.length < 3 || !/^[\p{L}0-9 _-]+$/u.test(username)) {
    return res.status(400).json({ ok: false, error: 'Pseudo invalide (3 à 20 caractères : lettres, chiffres, espace, - ou _).' });
  }
  if (!emailValide(email)) {
    return res.status(400).json({ ok: false, error: 'Adresse e-mail invalide.' });
  }
  if (code.length < 6 || code.length > 128) {
    return res.status(400).json({ ok: false, error: 'Mot de passe invalide (6 caractères minimum).' });
  }
  const key = username.toLowerCase();
  try {
    if (await dbGetAccountByEmail(email)) {
      return res.status(409).json({ ok: false, error: 'Cette adresse e-mail est déjà utilisée.' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const vtoken = randToken();
    const created = await dbAddAccount(key, {
      name: username, salt, hash: hashCode(code, salt),
      email, email_verifie: false,
      vhash: hashToken(vtoken), vexp: Date.now() + 24 * 3600000,
      created: Date.now()
    });
    if (!created) return res.status(409).json({ ok: false, error: 'Ce pseudo est déjà pris.' });
    rateLimit('reg:' + req.ip, MAX_COMPTES_HEURE, 3600000); // compte créé : on le décompte
    mailer.envoyerVerification(email, PUBLIC_URL + '/verifier.html?token=' + vtoken)
      .catch(e => console.error('mail vérif (register):', e.message));
    res.json({ ok: true, username, email_verifie: false, token: signToken(username) });
  } catch (e) {
    console.error('POST /api/register', e.message);
    res.status(500).json({ ok: false, error: 'Création impossible pour le moment.' });
  }
});

// Récupération de code oublié — étape 1 : quelle est la question secrète ?
app.post('/api/recover/question', async (req, res) => {
  if (!rateLimit('rq:' + req.ip, 20, 900000)) return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie plus tard.' });
  const username = (typeof (req.body || {}).username === 'string' ? req.body.username : '').trim();
  try {
    const acc = await dbGetAccount(username.toLowerCase());
    if (!acc || !acc.question) return res.status(404).json({ ok: false, error: 'Aucune question secrète pour cet identifiant.' });
    res.json({ ok: true, question: acc.question });
  } catch (e) { res.status(500).json({ ok: false, error: 'Indisponible pour le moment.' }); }
});

// Récupération — étape 2 : bonne réponse → nouveau code
app.post('/api/recover/reset', async (req, res) => {
  const b = req.body || {};
  const username = (typeof b.username === 'string' ? b.username : '').trim();
  const answer = (typeof b.answer === 'string' ? b.answer : '').trim();
  const newCode = typeof b.newCode === 'string' ? b.newCode : '';
  const key = username.toLowerCase();
  if (!rateLimit('rr:' + req.ip, 10, 900000) || !rateLimit('rr:' + key, 5, 900000)) {
    return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie plus tard.' });
  }
  if (newCode.length < 6 || newCode.length > 128) {
    return res.status(400).json({ ok: false, error: 'Nouveau code invalide (6 caractères minimum).' });
  }
  try {
    const acc = await dbGetAccount(key);
    if (!acc || !acc.ahash) return res.status(401).json({ ok: false, error: 'Réponse incorrecte.' });
    const h = hashCode(normAnswer(answer), acc.asalt);
    const ok = h.length === acc.ahash.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(acc.ahash));
    if (!ok) return res.status(401).json({ ok: false, error: 'Réponse incorrecte.' });
    const salt = crypto.randomBytes(16).toString('hex');
    await dbUpdateCode(key, salt, hashCode(newCode, salt));
    delete failedLogins[key];
    res.json({ ok: true, username: acc.name, token: signToken(acc.name) });
  } catch (e) {
    console.error('POST /api/recover/reset', e.message);
    res.status(500).json({ ok: false, error: 'Indisponible pour le moment.' });
  }
});

// Se connecter — par e-mail OU par pseudo (champ `identifier`; `username` accepté pour compat)
// Par adresse réseau et par quart d'heure : seuls les échecs comptent dans la première limite (une même
// adresse peut être partagée par beaucoup de joueurs) ; la seconde, large, arrête un robot.
const MAX_ECHECS_CONNEXION = 40;
const MAX_ESSAIS_CONNEXION = 300;
app.post('/api/login', async (req, res) => {
  const echecReseau = () => rateLimit('login:' + req.ip, MAX_ECHECS_CONNEXION, 900000);
  if (dejaComptes('login:' + req.ip, 900000) >= MAX_ECHECS_CONNEXION || !rateLimit('loginessai:' + req.ip, MAX_ESSAIS_CONNEXION, 900000)) {
    return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie dans quelques minutes.' });
  }
  const b = req.body || {};
  const ident = (typeof b.identifier === 'string' ? b.identifier : (typeof b.username === 'string' ? b.username : '')).trim();
  const code = typeof b.code === 'string' ? b.code : '';
  try {
    let acc = null, key = null;
    if (ident.indexOf('@') >= 0) {
      acc = await dbGetAccountByEmail(normEmail(ident));
      if (acc) key = acc.key || (acc.name ? acc.name.toLowerCase() : null);
    } else {
      key = ident.toLowerCase();
      acc = await dbGetAccount(key);
    }
    const lock = key ? failedLogins[key] : null;
    if (lock && lock.until > Date.now()) {
      return res.status(429).json({ ok: false, error: 'Compte temporairement bloqué (trop d’essais). Réessaie plus tard.' });
    }
    // Message générique (on ne révèle pas si l'identifiant existe)
    if (!acc) { echecReseau(); if (key) noteLoginFail(key); return res.status(401).json({ ok: false, error: 'Identifiant ou mot de passe incorrect.' }); }
    const h = hashCode(code, acc.salt);
    const ok = h.length === acc.hash.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(acc.hash));
    if (!ok) { echecReseau(); noteLoginFail(key); return res.status(401).json({ ok: false, error: 'Identifiant ou mot de passe incorrect.' }); }
    delete failedLogins[key];
    res.json({ ok: true, username: acc.name, aEmail: !!acc.email, email_verifie: !!acc.email_verifie, token: signToken(acc.name) });
  } catch (e) {
    console.error('POST /api/login', e.message);
    res.status(500).json({ ok: false, error: 'Connexion impossible pour le moment.' });
  }
});

// Vérifier une session (jeton) + état de l'e-mail (pour le bandeau et l'écran "ajoute ton e-mail")
app.get('/api/me', async (req, res) => {
  const user = tokenFrom(req);
  if (!user) return res.status(401).json({ ok: false });
  try {
    const acc = await dbGetAccount(user.toLowerCase());
    res.json({ ok: true, username: user,
      email: acc && acc.email ? acc.email : null,
      aEmail: !!(acc && acc.email),
      email_verifie: !!(acc && acc.email_verifie) });
  } catch (e) {
    res.json({ ok: true, username: user });
  }
});

// Vérifier l'e-mail à partir du jeton reçu dans le lien (appelé par verifier.html)
app.post('/api/verify', async (req, res) => {
  if (!rateLimit('vf:' + req.ip, 30, 900000)) return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie plus tard.' });
  const token = typeof (req.body || {}).token === 'string' ? req.body.token : '';
  if (token.length < 20) return res.status(400).json({ ok: false, error: 'Lien invalide.' });
  try {
    const r = await dbVerifyByToken(hashToken(token));
    if (!r) return res.status(400).json({ ok: false, error: 'Lien invalide ou expiré. Reconnecte-toi pour en recevoir un nouveau.' });
    res.json({ ok: true, username: r.name });
  } catch (e) {
    console.error('POST /api/verify', e.message);
    res.status(500).json({ ok: false, error: 'Indisponible pour le moment.' });
  }
});

// Renvoyer le lien de vérification (utilisateur connecté, e-mail non encore vérifié)
app.post('/api/verify/resend', async (req, res) => {
  const user = tokenFrom(req);
  if (!user) return res.status(401).json({ ok: false, error: 'Session expirée.' });
  const key = user.toLowerCase();
  if (!rateLimit('vr:' + key, 3, 900000)) return res.status(429).json({ ok: false, error: 'Un lien vient d’être envoyé. Patiente quelques minutes.' });
  try {
    const acc = await dbGetAccount(key);
    if (!acc || !acc.email) return res.status(400).json({ ok: false, error: 'Aucune adresse e-mail sur ce compte.' });
    if (acc.email_verifie) return res.json({ ok: true, deja: true });
    const vtoken = randToken();
    await dbSetVerifToken(key, hashToken(vtoken), Date.now() + 24 * 3600000);
    mailer.envoyerVerification(acc.email, PUBLIC_URL + '/verifier.html?token=' + vtoken)
      .catch(e => console.error('mail vérif (resend):', e.message));
    res.json({ ok: true });
  } catch (e) {
    console.error('POST /api/verify/resend', e.message);
    res.status(500).json({ ok: false, error: 'Indisponible pour le moment.' });
  }
});

// Ajouter une adresse e-mail à un compte existant qui n'en a pas (ex. comptes créés avant l'e-mail, dont l'admin)
app.post('/api/me/email', async (req, res) => {
  const user = tokenFrom(req);
  if (!user) return res.status(401).json({ ok: false, error: 'Session expirée.' });
  const key = user.toLowerCase();
  if (!rateLimit('em:' + key, 8, 3600000)) return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie plus tard.' });
  const email = normEmail((req.body || {}).email);
  if (!emailValide(email)) return res.status(400).json({ ok: false, error: 'Adresse e-mail invalide.' });
  try {
    const set = await dbSetEmail(key, email);
    if (!set) return res.status(409).json({ ok: false, error: 'Cette adresse e-mail est déjà utilisée.' });
    const vtoken = randToken();
    await dbSetVerifToken(key, hashToken(vtoken), Date.now() + 24 * 3600000);
    mailer.envoyerVerification(email, PUBLIC_URL + '/verifier.html?token=' + vtoken)
      .catch(e => console.error('mail vérif (ajout email):', e.message));
    res.json({ ok: true });
  } catch (e) {
    console.error('POST /api/me/email', e.message);
    res.status(500).json({ ok: false, error: 'Indisponible pour le moment.' });
  }
});

// Mot de passe oublié — étape 1 : demander un lien par e-mail (réponse toujours identique)
app.post('/api/recover/request', async (req, res) => {
  if (!rateLimit('rrq:' + req.ip, 10, 900000)) return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie plus tard.' });
  const email = normEmail((req.body || {}).email);
  try {
    if (emailValide(email)) {
      const acc = await dbGetAccountByEmail(email);
      if (acc && acc.key && rateLimit('rrqk:' + acc.key, 4, 900000)) {
        const rtoken = randToken();
        await dbSetResetToken(acc.key, hashToken(rtoken), Date.now() + 3600000);
        mailer.envoyerReset(email, PUBLIC_URL + '/reinitialiser.html?token=' + rtoken)
          .catch(e => console.error('mail reset:', e.message));
      }
    }
    res.json({ ok: true }); // ne révèle pas si l'e-mail existe
  } catch (e) {
    console.error('POST /api/recover/request', e.message);
    res.json({ ok: true });
  }
});

// Mot de passe oublié — étape 2 : appliquer le nouveau mot de passe via le jeton du lien
app.post('/api/recover/apply', async (req, res) => {
  if (!rateLimit('rap:' + req.ip, 10, 900000)) return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie plus tard.' });
  const b = req.body || {};
  const token = typeof b.token === 'string' ? b.token : '';
  const newCode = typeof b.newCode === 'string' ? b.newCode : '';
  if (token.length < 20) return res.status(400).json({ ok: false, error: 'Lien invalide.' });
  if (newCode.length < 6 || newCode.length > 128) return res.status(400).json({ ok: false, error: 'Nouveau mot de passe invalide (6 caractères minimum).' });
  try {
    const salt = crypto.randomBytes(16).toString('hex');
    const r = await dbResetByToken(hashToken(token), salt, hashCode(newCode, salt));
    if (!r) return res.status(400).json({ ok: false, error: 'Lien invalide ou expiré. Redemande un lien.' });
    delete failedLogins[r.key];
    res.json({ ok: true, username: r.name, token: signToken(r.name) });
  } catch (e) {
    console.error('POST /api/recover/apply', e.message);
    res.status(500).json({ ok: false, error: 'Indisponible pour le moment.' });
  }
});

// ─── RGPD : accès et effacement des données personnelles ────────────────────────
// Export : le joueur récupère toutes ses données (droit d'accès / portabilité)
app.get('/api/me/export', async (req, res) => {
  const user = tokenFrom(req);
  if (!user) return res.status(401).json({ ok: false, error: 'Session expirée.' });
  try {
    const data = await dbExportUser(user.toLowerCase(), user);
    res.setHeader('Content-Disposition', 'attachment; filename="chronorallyerace-mes-donnees.json"');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('GET /api/me/export', e.message);
    res.status(500).json({ ok: false, error: 'Export impossible pour le moment.' });
  }
});

// Suppression : le joueur efface son compte et ses scores (droit à l'effacement).
// Le code est redemandé : on ne supprime pas un compte sur simple possession du jeton.
app.post('/api/me/delete', async (req, res) => {
  const user = tokenFrom(req);
  if (!user) return res.status(401).json({ ok: false, error: 'Session expirée.' });
  const code = typeof (req.body || {}).code === 'string' ? req.body.code : '';
  const key = user.toLowerCase();
  if (!rateLimit('del:' + key, 5, 900000)) return res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessaie plus tard.' });
  try {
    const acc = await dbGetAccount(key);
    if (!acc) return res.status(404).json({ ok: false, error: 'Compte introuvable.' });
    const h = hashCode(code, acc.salt);
    const ok = h.length === acc.hash.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(acc.hash));
    if (!ok) return res.status(401).json({ ok: false, error: 'Code incorrect.' });
    await dbDeleteAccount(key, acc.name);
    res.json({ ok: true });
  } catch (e) {
    console.error('POST /api/me/delete', e.message);
    res.status(500).json({ ok: false, error: 'Suppression impossible pour le moment.' });
  }
});

const MAX_JOUEURS = 20;
const ANNEES_DISPO = Object.keys(DATA).map(Number).sort((a,b)=>a-b);
const PTS_WRC = [25,18,15,12,10,8,6,4,2,1];

// ─── HELPERS ──────────────────────────────────────────────────────────────────

function melanger(arr) {
  const a = [...arr];
  for (let i = a.length-1; i > 0; i--) {
    const j = Math.floor(Math.random()*(i+1));
    [a[i],a[j]] = [a[j],a[i]];
  }
  return a;
}

function tirerAuSort(arr, n) { return melanger(arr).slice(0, n); }

function genererCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random()*chars.length)];
  return rooms[code] ? genererCode() : code;
}

function newJoueur(id, nom, estHote) {
  return { id, nom, estHote, picks:{pilote:null,copilote:null,voiture:null}, relanceDisponible:true, strategie:null, aValide:false, aCliqueSuivant:false, pointsSaison:0 };
}

// ─── CALCUL PERF ──────────────────────────────────────────────────────────────



function calcInc(car, rallye, strategie) {
  let fib = car.fib;
  if (strategie === 'prudent') fib = Math.min(1, fib + 0.10);
  if (strategie === 'attaque') fib = Math.max(0, fib - 0.10);
  const risk = (1-fib) * (1+rallye.cas);
  const t = Math.random();
  if (t < risk * 0.33) return { type:'Abandon', pen:999999 };
  if (t < risk * 0.67) return { type:'Panne', pen:60 };
  if (t < risk)        return { type:'Crevaison', pen:30 };
  return { type:'OK', pen:0 };
}

function scoreObj(e, r) {
  return (e.asp||80)*r.asp + (e.ter||80)*r.ter + (e.nei||80)*r.nei +
         (e.sec||80)*r.sec + (e.plu||80)*r.plu + (e.rap||80)*r.rap + (e.sin||80)*r.sin;
}

function precalcScore(pilote, copilote, voiture, rallye) {
  // Calcule la note de base (0-100) pour cet équipage sur ce rallye
  const r = rallye;
  const somme = r.asp + r.ter + r.nei + r.sec + r.plu + r.rap + r.sin;
  const sp = scoreObj({ asp:pilote?.asp||80, ter:pilote?.ter||80, nei:pilote?.nei||80, sec:pilote?.sec||80, plu:pilote?.plu||80, rap:pilote?.rap||80, sin:pilote?.sin||80 }, r);
  const sc = scoreObj({ asp:copilote?.asp||80, ter:copilote?.ter||80, nei:copilote?.nei||80, sec:copilote?.sec||80, plu:copilote?.plu||80, rap:copilote?.rap||80, sin:copilote?.sin||80 }, r);
  const sv = scoreObj({ asp:voiture?.asp||80, ter:voiture?.ter||80, nei:voiture?.nei||80, sec:voiture?.sec||80, plu:voiture?.plu||80, rap:voiture?.rap||80, sin:voiture?.sin||80 }, r);
  return (sp + sc + sv) / (3 * somme);
}

function simulerRallye(room) {
  const rallye = room.rallyes[room.rallyeActuel];
  const idx = room.rallyeActuel;
  const resultats = [];

  // Joueurs humains
  for (const j of room.joueurs) {
    const { pilote, copilote, voiture } = j.picks;
    const inc = calcInc(voiture, rallye, j.strategie);
    if (inc.pen >= 999999) {
      resultats.push({ nom:j.nom, equipe:`${pilote.nom} / ${copilote?.nom||''}`, voiture:voiture.nom, temps:999999, points:0, incident:'Abandon', estJoueur:true, id:j.id });
      continue;
    }
    let perf = j.scoresRallyes ? j.scoresRallyes[idx] : precalcScore(pilote, copilote, voiture, rallye);

    if (j.strategie === 'prudent') perf *= 0.98;
    if (j.strategie === 'attaque') perf *= 1.02;
    perf *= (0.98 + Math.random()*0.04);
    let temps = 3600 - (perf - 85) * 10;
    if (inc.pen) temps += inc.pen;
    resultats.push({ nom:j.nom, equipe:`${pilote.nom} / ${copilote?.nom||''}`, voiture:voiture.nom, temps, points:0, incident:inc.pen?(inc.type==='Panne'?'Panne':'Crevaison'):null, estJoueur:true, id:j.id });
  }

  // Rivaux IA
  if (room.avecRivaux && room.rivaux.length > 0) {
    const nbRivaux = Math.min(20 - room.joueurs.length, room.rivaux.length);
    for (let i = 0; i < nbRivaux; i++) {
      const r = room.rivaux[i];
      const inc = calcInc({ fib: r.driver.vfib || r.driver.fib }, rallye, 'normal');
      if (inc.pen >= 999999) {
        resultats.push({ nom:r.driver.pilote, equipe:`${r.driver.pilote} / ${r.driver.copilote}`, voiture:r.driver.voiture, temps:999999, points:0, incident:'Abandon', estJoueur:false });
        continue;
      }
      const rivCop = { asp:r.driver.casp, ter:r.driver.cter, nei:r.driver.cnei, sec:r.driver.csec, plu:r.driver.cplu, rap:r.driver.crap, sin:r.driver.csin };
      const rivVoit = { asp:r.driver.vasp, ter:r.driver.vter, nei:r.driver.vnei, sec:r.driver.vsec, plu:r.driver.vplu, rap:r.driver.vrap, sin:r.driver.vsin };
      let perf = r.scoresRallyes ? r.scoresRallyes[idx] : precalcScore(r.driver, rivCop, rivVoit, rallye);
      perf *= (0.98 + Math.random()*0.04);
      let temps = 3600 - (perf - 85) * 10;
      if (inc.pen) temps += inc.pen;
      resultats.push({ nom:r.driver.pilote, equipe:`${r.driver.pilote} / ${r.driver.copilote}`, voiture:r.driver.voiture, temps, points:0, incident:inc.pen?(inc.type==='Panne'?'Panne':'Crevaison'):null, estJoueur:false });
    }
  }

  // Trier et attribuer points
  resultats.sort((a,b) => a.temps - b.temps);
  let rang = 0;
  for (const r of resultats) {
    if (r.temps >= 999999) { r.rang = 99; continue; }
    r.points = PTS_WRC[rang] || 0;
    r.rang = rang + 1;
    rang++;
  }

  // Accumuler points
  for (const r of resultats) {
    if (r.estJoueur) {
      const j = room.joueurs.find(j => j.id === r.id);
      if (j) j.pointsSaison += r.points;
    } else {
      if (!room.pointsRivaux) room.pointsRivaux = {};
      room.pointsRivaux[r.nom||r.equipe] = (room.pointsRivaux[r.nom||r.equipe]||0) + r.points;
    }
  }

  // Ordre de révélation calculé côté serveur — identique pour tous les joueurs
  const melange=[...resultats];
  for(let i=melange.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[melange[i],melange[j]]=[melange[j],melange[i]];}
  melange.forEach((r,i)=>{r.revealIndex=i;});

  return resultats;
}

function creerRivaux(annee) {
  const d = DATA[annee];
  if (!d || !d.length) return [];
  return d.map(eq => ({ driver: eq, car: { nom: eq.voiture } }));
}

function proposerItems(room, joueurId) {
  const N = room.joueurs.length;
  const roundIdx = Math.floor(room.tourIndex / N); // 0 = pilotes, 1 = copilotes, 2 = voitures
  const type = roundIdx === 0 ? 'pilote' : roundIdx === 1 ? 'copilote' : 'voiture';
  const anneesDispos = room.anneesSelectionnees.length > 0 ? room.anneesSelectionnees : ANNEES_DISPO;
  const rndAnnee = () => anneesDispos[Math.floor(Math.random()*anneesDispos.length)];
  const rndEq = (annee) => {
    const pool = DATA[annee] || DATA[ANNEES_DISPO[0]];
    return pool[Math.floor(Math.random()*pool.length)];
  };

  const proposals = [];
  const seen = new Set();
  let guard = 0;
  while (proposals.length < 3 && guard < 300) {
    guard++;
    if (type === 'pilote') {
      const annee = rndAnnee();
      const eq = rndEq(annee);
      if (!eq || seen.has('p|'+eq.pilote)) continue;
      seen.add('p|'+eq.pilote);
      proposals.push({ type:'pilote', item:{ nom:eq.pilote, asp:eq.asp, ter:eq.ter, nei:eq.nei, sec:eq.sec, plu:eq.plu, rap:eq.rap, sin:eq.sin, fib:eq.fib }, annee, disponible:true });
    } else if (type === 'copilote') {
      const annee = rndAnnee();
      const eq = rndEq(annee);
      if (!eq || !eq.copilote || seen.has('c|'+eq.copilote)) continue;
      seen.add('c|'+eq.copilote);
      proposals.push({ type:'copilote', item:{ nom:eq.copilote, asp:eq.casp, ter:eq.cter, nei:eq.cnei, sec:eq.csec, plu:eq.cplu, rap:eq.crap, sin:eq.csin, fib:eq.cfib }, annee, disponible:true });
    } else {
      // Voiture : si l'année est déjà verrouillée par le 1er joueur, on n'y propose que des voitures de cette année.
      const annee = room.anneeVerrouillee || rndAnnee();
      const pool = DATA[annee] || DATA[ANNEES_DISPO[0]];
      const voitures = [...new Set(pool.map(e => e.voiture))];
      if (!voitures.length) continue;
      const voitureNom = voitures[Math.floor(Math.random()*voitures.length)];
      if (seen.has('v|'+annee+'|'+voitureNom)) continue;
      seen.add('v|'+annee+'|'+voitureNom);
      const eqV = pool.find(e => e.voiture === voitureNom);
      proposals.push({ type:'voiture', item:{ nom:voitureNom, asp:eqV.vasp, ter:eqV.vter, nei:eqV.vnei, sec:eqV.vsec, plu:eqV.vplu, rap:eqV.vrap, sin:eqV.vsin, fib:eqV.vfib }, annee, disponible:true });
    }
  }

  return proposals;
}

// ─── ROOMS ────────────────────────────────────────────────────────────────────

const rooms = {};

// ─── SOCKET.IO ────────────────────────────────────────────────────────────────

io.on('connection', (socket) => {

  socket.on('ouvrir_room', ({ nom, avecRivaux, anneesSelectionnees, nbRallyes }) => {
    const code = genererCode();
    const anneesFiltrees = Array.isArray(anneesSelectionnees) && anneesSelectionnees.length > 0
      ? anneesSelectionnees.filter(a => ANNEES_DISPO.includes(a))
      : [...ANNEES_DISPO];
    const nbR = [1,5,10,15].includes(nbRallyes) ? nbRallyes : 10;

    rooms[code] = {
      code, hoteId:socket.id,
      anneeVerrouillee:null,
      anneesSelectionnees:anneesFiltrees,
      avecRivaux: typeof avecRivaux === 'boolean' ? avecRivaux : true,
      nbRallyes: nbR,
      phase:'lobby', tourIndex:0,
      joueurs:[], rallyes:[], rallyeActuel:0,
      rivaux:[], pointsRivaux:{},
      derniersResultats:null, propositionsCourantes:null,
    };
    rooms[code].joueurs.push(newJoueur(socket.id, (nom||'Hôte').trim().slice(0,12), true));
    socket.join(code);
    socket.emit('room_creee', { code });
    io.to(code).emit('room_update', etatPublic(rooms[code]));
  });

  socket.on('rejoindre_room', ({ code, nom }) => {
    const room = rooms[code];
    if (!room) { socket.emit('erreur', 'Room introuvable'); return; }
    if (room.phase !== 'lobby') { socket.emit('erreur', 'Partie déjà commencée'); return; }
    if (room.joueurs.length >= MAX_JOUEURS) { socket.emit('erreur', `Room pleine (max ${MAX_JOUEURS})`); return; }
    if (room.joueurs.find(j => j.id === socket.id)) return;
    room.joueurs.push(newJoueur(socket.id, (nom||'Joueur').trim().slice(0,12), false));
    socket.join(code);
    socket.emit('room_rejointe', { code });
    io.to(code).emit('room_update', etatPublic(room));
  });

  socket.on('lancer_draft', ({ code }) => {
    const room = rooms[code];
    if (!room || room.hoteId !== socket.id) return;
    if (room.joueurs.length < 2) { socket.emit('erreur', 'Il faut au moins 2 joueurs'); return; }
    room.phase = 'draft';
    room.tourIndex = 0;
    room.rallyes = tirerAuSort(RALLYES, room.nbRallyes);
    lancerTourDraft(room);
    io.to(code).emit('room_update', etatPublic(room));
  });

  socket.on('faire_pick', ({ code, index }) => {
    const room = rooms[code];
    if (!room || room.phase !== 'draft') return;
    const joueurActif = room.joueurs[room.tourIndex % room.joueurs.length];
    if (joueurActif.id !== socket.id) return;
    const prop = room.propositionsCourantes && room.propositionsCourantes[index];
    if (!prop) return;

    joueurActif.picks[prop.type] = prop.item;

    if (prop.type === 'voiture' && !room.anneeVerrouillee) {
      room.anneeVerrouillee = prop.annee;
      room.rivaux = creerRivaux(room.anneeVerrouillee);
      io.to(code).emit('annee_verrouillee', { annee:room.anneeVerrouillee, joueur:joueurActif.nom });
    }

    io.to(code).emit('pick_effectue', { joueurNom:joueurActif.nom, type:prop.type, item:{ nom:prop.item.nom }, annee:prop.annee });
    room.tourIndex++;
    const total = room.joueurs.length * 3;

    setTimeout(() => {
      if (room.tourIndex >= total) {
        room.phase = 'equipes';
        io.to(code).emit('room_update', etatPublic(room));
      } else {
        lancerTourDraft(room);
        io.to(code).emit('room_update', etatPublic(room));
      }
    }, 1800);
  });

  socket.on('utiliser_relance', ({ code }) => {
    const room = rooms[code];
    if (!room || room.phase !== 'draft') return;
    const joueurActif = room.joueurs[room.tourIndex % room.joueurs.length];
    if (joueurActif.id !== socket.id || !joueurActif.relanceDisponible) return;
    joueurActif.relanceDisponible = false;
    lancerTourDraft(room);
    io.to(code).emit('room_update', etatPublic(room));
    io.to(code).emit('relance_utilisee', { joueurNom:joueurActif.nom });
  });

  socket.on('valider_strategie', ({ code, strategie }) => {
    const room = rooms[code];
    if (!room || room.phase !== 'strategie') return;
    const j = room.joueurs.find(j => j.id === socket.id);
    if (!j || j.aValide) return;
    j.strategie = strategie;
    j.aValide = true;
    io.to(code).emit('strategie_validee', { joueurNom:j.nom });
    io.to(code).emit('room_update', etatPublic(room));
    if (room.joueurs.every(j => j.aValide)) {
      setTimeout(() => {
        room.phase = 'resultats';
        room.derniersResultats = simulerRallye(room);
        io.to(code).emit('resultats_rallye', { resultats:room.derniersResultats, rallye:sansNotes(room.rallyes[room.rallyeActuel]), rallyeNum:room.rallyeActuel+1 });
        io.to(code).emit('room_update', etatPublic(room));
      }, 800);
    }
  });

  socket.on('cliquer_suivant', ({ code }) => {
    const room = rooms[code];
    if (!room || room.phase !== 'resultats') return;
    const j = room.joueurs.find(j => j.id === socket.id);
    if (!j || j.aCliqueSuivant) return;
    j.aCliqueSuivant = true;
    io.to(code).emit('room_update', etatPublic(room));
    if (room.joueurs.every(j => j.aCliqueSuivant)) {
      room.rallyeActuel++;
      if (room.rallyeActuel >= room.rallyes.length) {
        room.phase = 'fin';
      } else {
        room.phase = 'strategie';
        room.joueurs.forEach(j => { j.strategie=null; j.aValide=false; j.aCliqueSuivant=false; });
      }
      io.to(code).emit('room_update', etatPublic(room));
    }
  });

  socket.on('lancer_saison', ({ code }) => {
    const room = rooms[code];
    if (!room || room.hoteId !== socket.id) return;

    // Précalculer les scores de base pour chaque joueur sur chaque rallye
    for (const j of room.joueurs) {
      if(j.picks.pilote && j.picks.copilote && j.picks.voiture){
        j.scoresRallyes = room.rallyes.map(rallye => precalcScore(j.picks.pilote, j.picks.copilote, j.picks.voiture, rallye));
      } else {
        j.scoresRallyes = room.rallyes.map(()=>80); // fallback si picks incomplets
      }
    }
    // Précalculer les scores pour chaque rival
    for (const r of room.rivaux) {
      const cop = { asp:r.driver.casp, ter:r.driver.cter, nei:r.driver.cnei, sec:r.driver.csec, plu:r.driver.cplu, rap:r.driver.crap, sin:r.driver.csin };
      const voit = { asp:r.driver.vasp, ter:r.driver.vter, nei:r.driver.vnei, sec:r.driver.vsec, plu:r.driver.vplu, rap:r.driver.vrap, sin:r.driver.vsin };
      r.scoresRallyes = room.rallyes.map(rallye => precalcScore(r.driver, cop, voit, rallye));
    }

    room.phase = 'strategie';
    room.joueurs.forEach(j => { j.strategie=null; j.aValide=false; j.aCliqueSuivant=false; });
    io.to(code).emit('room_update', etatPublic(room));
  });

  socket.on('disconnect', () => {
    for (const code in rooms) {
      const room = rooms[code];
      const idx = room.joueurs.findIndex(j => j.id === socket.id);
      if (idx !== -1) {
        const nom = room.joueurs[idx].nom;
        room.joueurs.splice(idx, 1);
        if (room.joueurs.length === 0) { delete rooms[code]; }
        else {
          if (room.hoteId === socket.id) room.hoteId = room.joueurs[0].id;
          io.to(code).emit('joueur_deconnecte', { nom });
          io.to(code).emit('room_update', etatPublic(room));
        }
      }
    }
  });
});

function lancerTourDraft(room) {
  const joueurActif = room.joueurs[room.tourIndex % room.joueurs.length];
  const props = proposerItems(room, joueurActif.id);
  room.propositionsCourantes = props;
  io.to(room.code).emit('nouvelles_propositions', { joueurId:joueurActif.id, joueurNom:joueurActif.nom, propositions:sansNotes(props), tourGlobal:room.tourIndex });
}

// Retire les notes (surfaces, météo, profil, fiabilité, côté cassant) de ce qui part au navigateur
const CHAMPS_SECRETS = new Set(['cas', 'scoresRallyes']);
['asp', 'ter', 'nei', 'sec', 'plu', 'rap', 'sin', 'fib'].forEach(k => ['', 'c', 'v'].forEach(p => CHAMPS_SECRETS.add(p + k)));
function sansNotes(x) { return x == null ? x : JSON.parse(JSON.stringify(x, (k, v) => CHAMPS_SECRETS.has(k) ? undefined : v)); }
function etatPublic(room) { return sansNotes(etatComplet(room)); }
function etatComplet(room) {
  return {
    code:room.code, phase:room.phase,
    anneeVerrouillee:room.anneeVerrouillee,
    anneesSelectionnees:room.anneesSelectionnees,
    avecRivaux:room.avecRivaux,
    nbRallyes:room.nbRallyes,
    tourIndex:room.tourIndex,
    hoteId:room.hoteId,
    rallyeActuel:room.rallyeActuel,
    rallyes:room.rallyes,
    joueurs:room.joueurs.map(j => ({
      id:j.id, nom:j.nom, estHote:j.estHote,
      picks:j.picks, relanceDisponible:j.relanceDisponible,
      aValide:j.aValide, aCliqueSuivant:j.aCliqueSuivant,
      pointsSaison:j.pointsSaison,
    })),
    pointsRivaux:room.pointsRivaux||{},
  };
}

crrRgpd = require('./crr-routes.js')({
  app,
  pool,
  isDbReady: () => dbReady,
  tokenFrom,
  rateLimit,
  DATA_DIR,
  visiblesPour,
});

// Course au Titre (championnat.html) : draft + simulation côté serveur, top 10 par saison
catRgpd = require('./cat-routes.js')({
  app,
  pool,
  isDbReady: () => dbReady,
  tokenFrom,
  rateLimit,
  DATA_DIR,
  SOLO_DATA_JS,
  dbGetAccount,
  visiblesPour,
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`AZrallyegame — port ${PORT}`);
  initDb();
});
