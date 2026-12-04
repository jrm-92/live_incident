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
    await env.DIFFUSIONS.put("d:" + nid, JSON.stringify({ cle, maj: Date.now(), fin: false, visuel }), { expirationTtl: DUREE_DIFFUSION });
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
  } else if (req.method === "DELETE") { rec.fin = true; rec.maj = Date.now(); rec.visuel = null; }
  else return json({ erreur: "Méthode non autorisée" }, 405);
  await env.DIFFUSIONS.put("d:" + id, JSON.stringify(rec), { expirationTtl: DUREE_DIFFUSION });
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
