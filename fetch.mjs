// Haalt nieuwe/gewijzigde uitspraken op via Open Data van de Rechtspraak en filtert met instellingen.txt
import { readFileSync, writeFileSync, existsSync } from "node:fs";
const BASIS = "https://data.rechtspraak.nl/uitspraken";
const meldingen = [];

function leesInstellingen() {
  const alg = { bewaar: 180, terug: 14, vanaf: null, hoofdletters: true }, blokken = [];
  let huidig = null;
  readFileSync("instellingen.txt", "utf8").split(/\r?\n/).forEach((r, i) => {
    const t = r.trim();
    if (!t || t.startsWith("#")) return;
    const kop = t.match(/^\[(.+)\]$/);
    if (kop) {
      const m = kop[1].trim().match(/^(algemeen|gemeente|onderwerp)\s*(.*)$/i);
      if (!m) { meldingen.push(`instellingen.txt regel ${i + 1}: onbekende kop "${t}"`); huidig = null; return; }
      huidig = { soort: m[1].toLowerCase(), naam: m[2].trim() || m[1], woorden: [], niet: [], zonderGemeente: false };
      if (huidig.soort !== "algemeen") blokken.push(huidig);
      return;
    }
    const kv = t.match(/^([^:]+):\s*(.*)$/);
    if (!huidig || !kv) { meldingen.push(`instellingen.txt regel ${i + 1}: niet begrepen: "${t}"`); return; }
    const k = kv[1].trim().toLowerCase(), w = kv[2].trim();
    const lijst = w.split(",").map((s) => s.trim()).filter(Boolean);
    if (huidig.soort === "algemeen" && k === "bewaar dagen") alg.bewaar = +w || 180;
    else if (huidig.soort === "algemeen" && k === "eerste keer terugkijken dagen") alg.terug = +w || 14;
    else if (huidig.soort === "algemeen" && k === "eerste keer vanaf datum") {
      if (/^\d{4}-\d{2}-\d{2}$/.test(w)) alg.vanaf = w; else meldingen.push(`instellingen.txt regel ${i + 1}: datum moet er zo uitzien: 2026-12-22`);
    }
    else if (huidig.soort === "algemeen" && k === "hoofdletters") alg.hoofdletters = !/^(nee|no|false)$/i.test(w);
    else if (huidig.soort !== "algemeen" && (k === "plaatsen" || k === "woorden")) huidig.woorden.push(...lijst);
    else if (huidig.soort !== "algemeen" && k === "niet") huidig.niet.push(...lijst);
    else if (huidig.soort === "onderwerp" && k === "ook zonder gemeente") huidig.zonderGemeente = /^(ja|yes|true)$/i.test(w);
    else meldingen.push(`instellingen.txt regel ${i + 1}: onbekende instelling "${kv[1].trim()}"`);
  });
  const esc = (s) => s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const maakRe = (w) => {
    const kern = alg.hoofdletters ? `(?:${esc(w)}|${esc(w.toUpperCase())})` : esc(w);
    return new RegExp("(?<![\\p{L}\\p{N}])" + kern + "(?![\\p{L}\\p{N}])", alg.hoofdletters ? "u" : "iu");
  };
  blokken.forEach((b) => { b.res = b.woorden.map(maakRe); b.nietRes = b.niet.map(maakRe); });
  return { alg, blokken };
}

const { alg, blokken } = leesInstellingen();
if (!blokken.some((b) => b.soort === "gemeente" && b.woorden.length)) meldingen.push("instellingen.txt: geen enkele gemeente met plaatsen gevonden");
const data = existsSync("data.json") ? JSON.parse(readFileSync("data.json", "utf8")) : { items: [], lastRun: null };
const nu = new Date();
const terug = +process.env.TERUG_DAGEN || 0;
const sinds = terug ? new Date(nu - terug * 864e5)
  : data.lastRun ? new Date(new Date(data.lastRun) - 12 * 3600e3) : alg.vanaf ? new Date(alg.vanaf + "T00:00:00Z") : new Date(nu - alg.terug * 864e5);

const pauze = (ms) => new Promise((r) => setTimeout(r, ms));
async function haal(url, pogingen = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "uitspraken-monitor/1.0" } });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.text();
    } catch (e) { if (i >= pogingen) throw e; await pauze(3000 * i); }
  }
}
const schoon = (s) => s.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/\s+/g, " ").trim();
const veld = (xml, naam) => {
  const m = xml.match(new RegExp(`<(?:\\w+:)?${naam}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${naam}>`));
  return m ? schoon(m[1]) : "";
};
const netjes = (s) => (s.startsWith("http") ? decodeURIComponent(s.split("/").pop()).replace(/_/g, " ") : s);

async function lijst() {
  const uit = [];
  for (let van = 0; ; van += 1000) {
    const xml = await haal(`${BASIS}/zoeken?modified=${sinds.toISOString().slice(0, 19)}&return=DOC&max=1000&from=${van}`);
    const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => m[1]);
    entries.forEach((e) => uit.push({ ecli: veld(e, "id"), updated: veld(e, "updated") }));
    if (entries.length < 1000) return uit.filter((x) => x.ecli);
  }
}

async function beoordeel({ ecli, updated }) {
  const xml = await haal(`${BASIS}/content?id=${encodeURIComponent(ecli)}`);
  if (!xml) return null;
  const ind = veld(xml, "inhoudsindicatie");
  const body = xml.match(/<(uitspraak|conclusie)\b[\s\S]*<\/\1>/);
  const tekst = ind + " " + schoon(body ? body[0] : xml);
  const treffers = [];
  for (const b of blokken) {
    const i = b.res.findIndex((re) => re.test(tekst));
    if (i >= 0 && !b.nietRes.some((re) => re.test(tekst))) treffers.push({ b, woord: b.woorden[i], re: b.res[i] });
  }
  const gem = treffers.filter((t) => t.b.soort === "gemeente");
  if (!gem.length && !treffers.some((t) => t.b.soort === "onderwerp" && t.b.zonderGemeente)) return null;
  const x = gem[0] || treffers[0], mm = x.re.exec(tekst);
  return {
    ecli,
    gepubliceerd: (veld(xml, "issued") || updated || "").slice(0, 10),
    uitspraakdatum: veld(xml, "date"),
    instantie: netjes(veld(xml, "creator")),
    samenvatting: ind.slice(0, 450),
    fragment: "…" + tekst.slice(Math.max(0, mm.index - 150), mm.index + 250) + "…",
    termen: treffers.map((t) => t.woord),
    labels: treffers.map((t) => t.b.naam),
    link: `https://uitspraken.rechtspraak.nl/details?id=${ecli}`,
    gevonden: nu.toISOString(),
  };
}

const bekend = new Map(data.items.map((i) => [i.ecli, i]));
const docs = await lijst();
console.log(`${docs.length} uitspraken sinds ${sinds.toISOString()} gecontroleerd`);
let fouten = 0;
for (let i = 0; i < docs.length; i += 4) {
  await Promise.all(docs.slice(i, i + 4).map(async (d) => {
    try {
      const r = await beoordeel(d);
      if (r) bekend.set(d.ecli, { ...r, gevonden: bekend.get(d.ecli)?.gevonden || r.gevonden });
    } catch (e) { fouten++; console.error(d.ecli, e.message); }
  }));
  await pauze(300);
}
const grens = new Date(nu - alg.bewaar * 864e5).toISOString().slice(0, 10);
const items = [...bekend.values()].filter((i) => !i.gepubliceerd || i.gepubliceerd >= grens)
  .sort((a, b) => (b.gepubliceerd + b.gevonden).localeCompare(a.gepubliceerd + a.gevonden));
writeFileSync("data.json", JSON.stringify({
  lastRun: fouten ? data.lastRun : nu.toISOString(),
  laatsteCheck: nu.toISOString(), fouten, meldingen,
  tabs: blokken.map((b) => ({ naam: b.naam, soort: b.soort })),
  items,
}, null, 1));
console.log(`${items.length} uitspraken bewaard, ${fouten} fouten, ${meldingen.length} meldingen`);
