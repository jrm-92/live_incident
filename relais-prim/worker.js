// Relais PRIM pour Live Incident (Cloudflare Worker)
// Garde la clé PRIM secrète (variable PRIM_KEY) et renvoie, pour une ligne de métro,
// les prochains passages de chaque station, sous une forme allégée.
// Appel : https://<votre-relais>.workers.dev/?ligne=9
//
// Diffusion en direct (lien de consultation) — nécessite un espace KV relié sous le nom DIFFUSIONS :
//   POST   /diffusion            crée une diffusion  -> { id, cle }
//   GET    /diffusion/<id>       lit la diffusion    -> { maj, fin, visuel }
//   PUT    /diffusion/<id>       met à jour (en-tête X-Cle obligatoire)
//   DELETE /diffusion/<id>       termine la diffusion (en-tête X-Cle obligatoire)
//   GET    /direct               incident en cours sur chaque ligne -> { lignes: { "9": { id, maj, titre } } }
//   GET    /direct/<ligne>       diffusion en cours sur une ligne   -> { id, maj, visuel } ou { aucun: true }
//   GET    /infotrafic           perturbations officielles en cours (hors ascenseurs) -> { ts, lignes: { "9": [ { titre, texte, effet, gravite, couleur, debut, fin } ] } }

const LIGNES = {
  "1": "C01371", "2": "C01372", "3": "C01373", "3bis": "C01386", "4": "C01374",
  "5": "C01375", "6": "C01376", "7": "C01377", "7bis": "C01387", "8": "C01378",
  "9": "C01379", "10": "C01380", "11": "C01381", "12": "C01382", "13": "C01383", "14": "C01384"
};
// Sites autorisés à interroger le relais
const ORIGINES = ["https://jrm-92.github.io", "http://localhost:8765"];
const DUREE_CACHE = 20000; // 20 s : limite le nombre d'appels à PRIM
const cache = new Map();
const TAILLE_MAX = 4 * 1024 * 1024; // 4 Mo par visuel
const DUREE_DIFFUSION = 60 * 60 * 24 * 30; // une diffusion est effacée après 30 jours sans mise à jour
const aleatoire = n => { const a = "abcdefghjkmnpqrstuvwxyz23456789", b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map(x => a[x % a.length]).join(""); };

// la dernière diffusion mise à jour d'une ligne devient « l'incident en cours » de cette ligne
const titreCourt = v => String(v.titre || "").split("\n").map(x => x.trim()).filter(Boolean).slice(0, 2).join(" · ").slice(0, 160);
// récapitulatif des incidents en cours, une seule fiche (plus rapide à jour qu'une liste de clés)
async function index(env, modif) {
  let idx = {}; try { idx = JSON.parse((await env.DIFFUSIONS.get("index")) || "{}"); } catch (e) { idx = {}; }
  if (modif) { modif(idx); await env.DIFFUSIONS.put("index", JSON.stringify(idx)); }
  return idx;
}
async function pointer(env, id, rec) {
  const l = rec.visuel && rec.visuel.lineId;
  if (!l || !/^[0-9a-z]{1,6}$/i.test(l)) return;
  await env.DIFFUSIONS.put("ligne:" + l, id, { expirationTtl: DUREE_DIFFUSION });
  await index(env, idx => {
    for (const k in idx) if (idx[k].id === id && k !== l) delete idx[k]; // la diffusion a changé de ligne
    idx[l] = { id, maj: rec.maj, titre: titreCourt(rec.visuel) };
  });
}
async function direct(env, json, ligne) {
  if (!env.DIFFUSIONS) return json({ erreur: "Stockage DIFFUSIONS non relié au relais" }, 500);
  if (!ligne) {
    const idx = await index(env), lim = Date.now() - DUREE_DIFFUSION * 1000;
    for (const k in idx) if (!idx[k] || idx[k].maj < lim) delete idx[k];
    return json({ lignes: idx });
  }
  if (!/^[0-9a-z]{1,6}$/i.test(ligne)) return json({ erreur: "Ligne inconnue" }, 400);
  const id = await env.DIFFUSIONS.get("ligne:" + ligne);
  if (!id) return json({ aucun: true });
  const brut = await env.DIFFUSIONS.get("d:" + id);
  const rec = brut ? JSON.parse(brut) : null;
  if (!rec || rec.fin || !rec.visuel || rec.visuel.lineId !== ligne) {
    await env.DIFFUSIONS.delete("ligne:" + ligne);
    await index(env, x => { if (x[ligne] && x[ligne].id === id) delete x[ligne]; });
    return json({ aucun: true });
  }
  return json({ id, maj: rec.maj, fin: false, visuel: rec.visuel });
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
  if (req.headers.get("X-Cle") !== rec.cle) return json({ erreur: "Clé de diffusion incorrecte" }, 403);
  if (req.method === "PUT") {
    try { rec.visuel = await lireCorps(); } catch (e) { return json({ erreur: e.message }, 400); }
    rec.maj = Date.now(); rec.fin = false;
  } else if (req.method === "DELETE") {
    const l = rec.visuel && rec.visuel.lineId;
    if (l && (await env.DIFFUSIONS.get("ligne:" + l)) === id) await env.DIFFUSIONS.delete("ligne:" + l);
    await index(env, x => { for (const k in x) if (x[k].id === id) delete x[k]; });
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
      "Access-Control-Allow-Headers": "Content-Type, X-Cle",
      "Vary": "Origin"
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const json = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    const url = new URL(req.url);
    if (url.pathname.startsWith("/diffusion")) return diffusion(req, env, json, url.pathname.replace(/\/$/, ""));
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
