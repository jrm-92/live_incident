// Relais PRIM pour Live Incident (Cloudflare Worker)
// Garde la clé PRIM secrète (variable PRIM_KEY) et renvoie, pour une ligne de métro,
// les prochains passages de chaque station, sous une forme allégée.
// Appel : https://<votre-relais>.workers.dev/?ligne=9
//
// Diffusion en direct (lien de consultation) — nécessite un espace KV relié sous le nom DIFFUSIONS :
//   POST   /diffusion            crée une diffusion  -> { id, cle }   (en-tête X-Equipe obligatoire si EQUIPE_CODE est configuré)
//   GET    /diffusion/<id>       lit la diffusion    -> { maj, fin, visuel }
//   PUT    /diffusion/<id>       met à jour (en-tête X-Cle obligatoire)
//   DELETE /diffusion/<id>       termine la diffusion (en-tête X-Cle obligatoire)
//   (PUT et DELETE acceptent aussi l'en-tête X-Equipe = code équipe, secret EQUIPE_CODE : modifier / arrêter n'importe quelle diffusion)
//   GET    /equipe               vérifie le code équipe (en-tête X-Equipe) -> { ok: true }
//   GET    /direct               incidents en cours sur chaque ligne -> { lignes: { "9": { id, maj, titre, n, items:[{ id, maj, titre }] } } }
//   GET    /direct/<ligne>       diffusions en cours sur une ligne   -> { id, maj, visuel, incidents:[{ id, maj, visuel }] } ou { aucun: true }
//   GET    /alternative?ligne=9&de=<station>&a=<station>   itinéraires de remplacement sans la ligne coupée
//   GET    /infotrafic           perturbations officielles en cours (hors ascenseurs) -> { ts, lignes: { "9": [ { titre, texte, effet, gravite, couleur, debut, fin } ] } }

const LIGNES = {
  "1": "C01371", "2": "C01372", "3": "C01373", "3bis": "C01386", "4": "C01374",
  "5": "C01375", "6": "C01376", "7": "C01377", "7bis": "C01387", "8": "C01378",
  "9": "C01379", "10": "C01380", "11": "C01381", "12": "C01382", "13": "C01383", "14": "C01384"
};
// Sites autorisés à interroger le relais
const ORIGINES = ["https://live-incident.github.io", "https://jrm-92.github.io", "http://localhost:8765"];
const DUREE_CACHE = 20000; // 20 s : limite le nombre d'appels à PRIM
const cache = new Map();
const TAILLE_MAX = 4 * 1024 * 1024; // 4 Mo par visuel
const DUREE_DIFFUSION = 60 * 60 * 24 * 30; // une diffusion est effacée après 30 jours sans mise à jour
// code équipe : comparaison à temps constant (le code est un secret du relais, variable EQUIPE_CODE)
function equipeOk(env, req) {
  const a = String(env.EQUIPE_CODE || ""), b = String(req.headers.get("X-Equipe") || "");
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const aleatoire = n => { const a = "abcdefghjkmnpqrstuvwxyz23456789", b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map(x => a[x % a.length]).join(""); };

// une ligne peut avoir plusieurs incidents diffusés en même temps : « ligne:<l> » = liste d'identifiants (ordre d'arrivée)
const titreCourt = v => String(v.titre || "").split("\n").map(x => x.trim()).filter(Boolean).slice(0, 2).join(" · ").slice(0, 160);
// récapitulatif des incidents en cours, une seule fiche (plus rapide à jour qu'une liste de clés)
async function index(env, modif) {
  let idx = {}; try { idx = JSON.parse((await env.DIFFUSIONS.get("index")) || "{}"); } catch (e) { idx = {}; }
  if (modif) { modif(idx); await env.DIFFUSIONS.put("index", JSON.stringify(idx)); }
  return idx;
}
async function idsLigne(env, l) {
  const v = await env.DIFFUSIONS.get("ligne:" + l);
  if (!v) return [];
  if (v.charAt(0) === "[") { try { return JSON.parse(v).filter(x => typeof x === "string"); } catch (e) { return []; } }
  return [v]; // ancien format : un seul identifiant
}
async function ecrireLigne(env, l, ids) {
  if (ids.length) await env.DIFFUSIONS.put("ligne:" + l, JSON.stringify(ids), { expirationTtl: DUREE_DIFFUSION });
  else await env.DIFFUSIONS.delete("ligne:" + l);
}
// fiche d'une ligne dans le récapitulatif : le plus récent en tête (id, maj, titre) + nombre et liste
function ficheLigne(items) {
  if (!items.length) return null;
  const r = items.slice().sort((a, b) => b.maj - a.maj)[0];
  return { id: r.id, maj: r.maj, titre: r.titre, n: items.length, items };
}
const itemsDe = f => f ? (Array.isArray(f.items) ? f.items : [{ id: f.id, maj: f.maj, titre: f.titre }]) : [];
async function pointer(env, id, rec) {
  const l = rec.visuel && rec.visuel.lineId;
  if (!l || !/^[0-9a-z]{1,6}$/i.test(l)) return;
  const ids = await idsLigne(env, l);
  if (!ids.includes(id)) { ids.push(id); await ecrireLigne(env, l, ids); }
  else await env.DIFFUSIONS.put("ligne:" + l, JSON.stringify(ids), { expirationTtl: DUREE_DIFFUSION });
  const ailleurs = [];
  await index(env, idx => {
    for (const k in idx) if (k !== l && itemsDe(idx[k]).some(x => x.id === id)) { // la diffusion a changé de ligne
      ailleurs.push(k); const f = ficheLigne(itemsDe(idx[k]).filter(x => x.id !== id)); if (f) idx[k] = f; else delete idx[k]; }
    const items = itemsDe(idx[l]).filter(x => x.id !== id && ids.includes(x.id));
    items.push({ id, maj: rec.maj, titre: titreCourt(rec.visuel) });
    items.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    idx[l] = ficheLigne(items);
  });
  for (const k of ailleurs) await ecrireLigne(env, k, (await idsLigne(env, k)).filter(x => x !== id));
}
// retire une diffusion de sa ligne (arrêt, ou diffusion terminée / expirée)
async function retirer(env, l, id) {
  await ecrireLigne(env, l, (await idsLigne(env, l)).filter(x => x !== id));
  await index(env, idx => { for (const k in idx) if (itemsDe(idx[k]).some(x => x.id === id)) { const f = ficheLigne(itemsDe(idx[k]).filter(x => x.id !== id)); if (f) idx[k] = f; else delete idx[k]; } });
}
async function direct(env, json, ligne) {
  if (!env.DIFFUSIONS) return json({ erreur: "Stockage DIFFUSIONS non relié au relais" }, 500);
  if (!ligne) {
    const idx = await index(env), lim = Date.now() - DUREE_DIFFUSION * 1000;
    for (const k in idx) if (!idx[k] || idx[k].maj < lim) delete idx[k];
    return json({ lignes: idx });
  }
  if (!/^[0-9a-z]{1,6}$/i.test(ligne)) return json({ erreur: "Ligne inconnue" }, 400);
  const ids = await idsLigne(env, ligne), incidents = [];
  for (const id of ids) {
    const brut = await env.DIFFUSIONS.get("d:" + id);
    const rec = brut ? JSON.parse(brut) : null;
    if (!rec || rec.fin || !rec.visuel || rec.visuel.lineId !== ligne) { await retirer(env, ligne, id); continue; }
    incidents.push({ id, maj: rec.maj, visuel: rec.visuel });
  }
  if (!incidents.length) return json({ aucun: true });
  // « id / maj / visuel » : le plus récent (compatibilité) ; « incidents » : tous, dans l'ordre d'arrivée
  const r = incidents.slice().sort((a, b) => b.maj - a.maj)[0];
  return json({ id: r.id, maj: r.maj, fin: false, visuel: r.visuel, incidents });
}

// ── Info trafic officielle (API Messages Info Trafic / Navitia), toutes les lignes de métro en un appel ──
const CODES_PRIM = { "3B": "3bis", "7B": "7bis" };
let cacheInfo = null;
const sansHtml = t => String(t || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/[ \t\u2006\u00a0]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
async function infotrafic(env, json) {
  if (cacheInfo && Date.now() - cacheInfo.t < 60000) return json(cacheInfo.d);
  const r = await fetch("https://prim.iledefrance-mobilites.fr/marketplace/v2/navitia/line_reports/physical_modes/physical_mode:Metro/line_reports?disable_geojson=true&count=100", { headers: { apikey: env.PRIM_KEY } });
  if (!r.ok) return json({ erreur: "PRIM a répondu " + r.status }, 502);
  const d = await r.json();
  // perturbations par identifiant
  const parId = {};
  for (const x of d.disruptions || []) {
    if (x.status !== "active") continue;
    const msgs = x.messages || [];
    if (msgs.some(m => /ascenseur/i.test((m.text || "") + " " + ((m.channel || {}).name || "")))) continue;
    const canal = n => (msgs.find(m => ((m.channel || {}).name || "").toLowerCase() === n) || {}).text;
    const titre = sansHtml(canal("titre") || x.cause || "Perturbation");
    const texte = sansHtml(canal("moteur") || canal("web") || (msgs[0] || {}).text || "");
    const per = (x.application_periods || [])[0] || {};
    const sev = x.severity || {};
    parId[x.id] = { titre, texte, effet: sev.effect || "", gravite: sev.name || "", couleur: sev.color || "", debut: per.begin || "", fin: per.end || "", maj: x.updated_at || "" };
  }
  // rattachement aux lignes (liens « disruption » de la ligne et de ses objets)
  const lignes = {};
  const liens = o => (o && o.links || []).filter(l => l.type === "disruption").map(l => l.id);
  for (const lr of d.line_reports || []) {
    const code = (lr.line || {}).code; if (!code) continue;
    const id = CODES_PRIM[code] || code;
    const ids = new Set(liens(lr.line));
    for (const po of lr.pt_objects || []) { liens(po[po.embedded_type]).forEach(i => ids.add(i)); liens(po).forEach(i => ids.add(i)); }
    const vus = new Set(), liste = [];
    for (const i of ids) { const p = parId[i]; if (!p) continue; const k = p.titre + "|" + p.texte; if (vus.has(k)) continue; vus.add(k); liste.push(p); }
    if (liste.length) lignes[id] = liste;
  }
  const out = { ts: Date.now(), lignes };
  cacheInfo = { t: Date.now(), d: out };
  return json(out);
}

// ── Solutions alternatives (API Calculateur / Navitia : recherche d'itinéraires en évitant la ligne coupée) ──
const cacheAlt = new Map();
const NAV = "https://prim.iledefrance-mobilites.fr/marketplace/v2/navitia";
async function navitia(env, chemin, params) {
  const u = new URL(NAV + chemin);
  for (const [k, v] of params) u.searchParams.append(k, v);
  const r = await fetch(u, { headers: { apikey: env.PRIM_KEY } });
  if (!r.ok) throw new Error("PRIM a répondu " + r.status);
  return r.json();
}
// station de la ligne coupée la plus proche du nom de l'outil (mots en commun), sinon recherche générale
const motsDe = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\([^)]*\)/g, " ").split(/[^a-z0-9]+/).filter(w => w.length > 1 && !["de", "la", "le", "les", "du", "des", "et"].includes(w));
const cacheZones = new Map();
async function zonesLigne(env, code) {
  const c = cacheZones.get(code); if (c && Date.now() - c.t < 86400000) return c.z;
  const d = await navitia(env, "/lines/line:IDFM:" + code + "/stop_areas", [["count", "200"]]);
  const z = (d.stop_areas || []).map(o => ({ id: o.id, nom: o.name, mots: motsDe(o.name) }));
  cacheZones.set(code, { t: Date.now(), z }); return z;
}
async function zoneArret(env, nom, code) {
  const m = motsDe(nom); let best = null, score = 0;
  for (const z of await zonesLigne(env, code)) {
    const commun = m.filter(w => z.mots.includes(w)).length;
    const sc = commun * 10 - Math.abs(z.mots.length - m.length);
    if (commun && sc > score) { score = sc; best = z; }
  }
  if (best) return { id: best.id, nom: best.nom };
  const d = await navitia(env, "/pt_objects", [["q", String(nom).replace(/[–—]/g, "-")], ["type[]", "stop_area"], ["count", "5"]]);
  const o = (d.pt_objects || [])[0];
  if (o) return { id: o.id, nom: o.name };
  throw new Error("Station introuvable : " + nom);
}
const propre = n => String(n || "").replace(/\s*\([^)]*\)\s*$/, "");
async function alternative(env, json, url) {
  const ligne = url.searchParams.get("ligne"), de = url.searchParams.get("de"), a = url.searchParams.get("a");
  const code = LIGNES[ligne];
  if (!code || !de || !a) return json({ erreur: "Paramètres attendus : ligne, de, a" }, 400);
  const k = ligne + "|" + de + "|" + a, c = cacheAlt.get(k);
  if (c && Date.now() - c.t < 120000) return json(c.d);
  try {
    const [A, B] = await Promise.all([zoneArret(env, de, code), zoneArret(env, a, code)]);
    const d = await navitia(env, "/journeys", [["from", A.id], ["to", B.id], ["forbidden_uris[]", "line:IDFM:" + code], ["count", "5"], ["max_nb_transfers", "2"], ["data_freshness", "realtime"]]);
    const vus = new Set(), sols = [];
    for (const j of d.journeys || []) {
      const etapes = [];let marche = 0;
      for (const s of j.sections || []) {
        if (s.type === "public_transport") {
          const di = s.display_informations || {};
          etapes.push({ mode: di.commercial_mode || di.physical_mode || "", code: di.code || "", couleur: di.color ? "#" + di.color : "", depuis: propre(s.from && s.from.name), vers: propre(s.to && s.to.name), direction: propre(di.direction) });
        } else if (s.type === "street_network" || s.type === "transfer") marche += Math.round((s.duration || 0) / 60);
      }
      const duree = Math.round((j.duration || 0) / 60);
      if (!etapes.length && duree > 25) continue; // à pied : seulement si c'est court
      if (etapes.length && marche > 15) continue;  // trop de marche
      const cle = etapes.map(e => e.mode + e.code).join(">") || "pied";
      if (vus.has(cle)) continue; vus.add(cle);
      sols.push({ duree, marche, etapes });
    }
    const out = { de: propre(A.nom), a: propre(B.nom), solutions: sols.slice(0, 4) };
    cacheAlt.set(k, { t: Date.now(), d: out });
    return json(out);
  } catch (e) { return json({ erreur: e.message }, 502); }
}

async function diffusion(req, env, json, chemin) {
  if (!env.DIFFUSIONS) return json({ erreur: "Stockage DIFFUSIONS non relié au relais" }, 500);
  const m = chemin.match(/^\/diffusion(?:\/([a-z0-9]{6,20}))?$/);
  if (!m) return json({ erreur: "Adresse inconnue" }, 404);
  const id = m[1];
  const ecriture = req.method !== "GET";
  if (ecriture && !ORIGINES.includes(req.headers.get("Origin") || "")) return json({ erreur: "Origine non autorisée" }, 403);
  const lireCorps = async () => {
    const t = await req.text();
    if (t.length > TAILLE_MAX) throw new Error("Visuel trop lourd (images importées ?)");
    const o = JSON.parse(t);
    if (!o || typeof o !== "object" || !o.visuel) throw new Error("Contenu invalide");
    return o.visuel;
  };
  if (!id) {
    if (req.method !== "POST") return json({ erreur: "Méthode non autorisée" }, 405);
    // outil réservé aux personnes connectées : créer une diffusion demande le code équipe (s'il est configuré)
    if (env.EQUIPE_CODE && !equipeOk(env, req)) return json({ erreur: "Connexion requise (code équipe)" }, 403);
    let visuel; try { visuel = await lireCorps(); } catch (e) { return json({ erreur: e.message }, 400); }
    const nid = aleatoire(10), cle = aleatoire(24);
    const rec = { cle, maj: Date.now(), fin: false, visuel };
    await env.DIFFUSIONS.put("d:" + nid, JSON.stringify(rec), { expirationTtl: DUREE_DIFFUSION });
    await pointer(env, nid, rec);
    return json({ id: nid, cle });
  }
  const brut = await env.DIFFUSIONS.get("d:" + id);
  if (!brut) return json({ erreur: "Diffusion introuvable" }, 404);
  const rec = JSON.parse(brut);
  if (req.method === "GET") return json({ maj: rec.maj, fin: rec.fin, visuel: rec.fin ? null : rec.visuel });
  if (req.headers.get("X-Cle") !== rec.cle && !equipeOk(env, req)) return json({ erreur: "Clé de diffusion incorrecte" }, 403);
  if (req.method === "PUT") {
    try { rec.visuel = await lireCorps(); } catch (e) { return json({ erreur: e.message }, 400); }
    rec.maj = Date.now(); rec.fin = false;
  } else if (req.method === "DELETE") {
    const l = rec.visuel && rec.visuel.lineId;
    if (l) await retirer(env, l, id);
    else await index(env, x => { for (const k in x) if (itemsDe(x[k]).some(y => y.id === id)) delete x[k]; });
    rec.fin = true; rec.maj = Date.now(); rec.visuel = null;
  }
  else return json({ erreur: "Méthode non autorisée" }, 405);
  await env.DIFFUSIONS.put("d:" + id, JSON.stringify(rec), { expirationTtl: DUREE_DIFFUSION });
  if (req.method === "PUT") await pointer(env, id, rec);
  return json({ ok: true, maj: rec.maj });
}

export function alleger(d) {
  const sd = d.Siri.ServiceDelivery;
  const ts = Date.parse(sd.ResponseTimestamp);
  const out = {}; // station -> [[secondes, destination, sens], ...]
  for (const f of sd.EstimatedTimetableDelivery[0].EstimatedJourneyVersionFrame || []) {
    for (const v of f.EstimatedVehicleJourney || []) {
      const dest = ((v.DestinationName || [])[0] || {}).value || "";
      const sens = (v.DirectionRef || {}).value || "";
      for (const c of ((v.EstimatedCalls || {}).EstimatedCall || [])) {
        const nom = ((c.StopPointName || [])[0] || {}).value;
        const t = c.ExpectedArrivalTime || c.ExpectedDepartureTime;
        if (!nom || !t) continue;
        const s = Math.round((Date.parse(t) - ts) / 1000);
        if (s < -60 || s > 1800) continue;
        (out[nom] = out[nom] || []).push([s, dest, sens]);
      }
    }
  }
  for (const k in out) out[k].sort((a, b) => a[0] - b[0]);
  return { ts, arrets: out };
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGINES.includes(origin) ? origin : ORIGINES[0],
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Cle, X-Equipe",
      "Vary": "Origin"
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const json = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    const url = new URL(req.url);
    if (url.pathname === "/equipe") {
      if (!env.EQUIPE_CODE) return json({ erreur: "Code équipe non configuré sur le relais" }, 501);
      if (!ORIGINES.includes(origin)) return json({ erreur: "Origine non autorisée" }, 403);
      if (!equipeOk(env, req)) { await new Promise(r => setTimeout(r, 800)); return json({ erreur: "Code incorrect" }, 403); }
      return json({ ok: true });
    }
    if (url.pathname.startsWith("/diffusion")) return diffusion(req, env, json, url.pathname.replace(/\/$/, ""));
    if (url.pathname === "/alternative") {
      if (!env.PRIM_KEY) return json({ erreur: "Clé PRIM_KEY manquante dans les réglages du relais" }, 500);
      return alternative(env, json, url);
    }
    if (url.pathname === "/infotrafic") {
      if (!env.PRIM_KEY) return json({ erreur: "Clé PRIM_KEY manquante dans les réglages du relais" }, 500);
      return infotrafic(env, json);
    }
    if (url.pathname === "/direct" || url.pathname.startsWith("/direct/")) {
      if (req.method !== "GET") return json({ erreur: "Méthode non autorisée" }, 405);
      return direct(env, json, url.pathname.replace(/^\/direct\/?/, "").replace(/\/$/, ""));
    }
    const ligne = url.searchParams.get("ligne");
    const code = LIGNES[ligne];
    if (!code) return json({ erreur: "Ligne inconnue" }, 400);
    if (!env.PRIM_KEY) return json({ erreur: "Clé PRIM_KEY manquante dans les réglages du relais" }, 500);
    const c = cache.get(ligne);
    if (c && Date.now() - c.t < DUREE_CACHE) return json(c.d);
    const r = await fetch("https://prim.iledefrance-mobilites.fr/marketplace/estimated-timetable?LineRef=STIF:Line::" + code + ":", { headers: { apikey: env.PRIM_KEY } });
    if (!r.ok) return json({ erreur: "PRIM a répondu " + r.status }, 502);
    const d = { ligne, ...alleger(await r.json()) };
    cache.set(ligne, { t: Date.now(), d });
    return json(d);
  }
};
