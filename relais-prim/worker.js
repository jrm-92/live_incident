// Relais PRIM pour Live Incident (Cloudflare Worker)
// Garde la clé PRIM secrète (variable PRIM_KEY) et renvoie, pour une ligne de métro,
// les prochains passages de chaque station, sous une forme allégée.
// Appel : https://<votre-relais>.workers.dev/?ligne=9

const LIGNES = {
  "1": "C01371", "2": "C01372", "3": "C01373", "3bis": "C01386", "4": "C01374",
  "5": "C01375", "6": "C01376", "7": "C01377", "7bis": "C01387", "8": "C01378",
  "9": "C01379", "10": "C01380", "11": "C01381", "12": "C01382", "13": "C01383", "14": "C01384"
};
// Sites autorisés à interroger le relais
const ORIGINES = ["https://jrm-92.github.io", "http://localhost:8765"];
const DUREE_CACHE = 20000; // 20 s : limite le nombre d'appels à PRIM
const cache = new Map();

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
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Vary": "Origin"
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const json = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    const ligne = new URL(req.url).searchParams.get("ligne");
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
