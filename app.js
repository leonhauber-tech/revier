/* Revier-App Gut Haushof – App (PWA), Version 1.4
   Rollen: leitung (alles), helfer (Maßnahmen, Prüfung, Mangel, Fotos), gast (Sitze ansehen, zum zugeteilten Stand führen).
   Technik wie der Baum-Melder: offline, Ausgang (Outbox) mit Sync, Karte/Luftbild, Kompass-Führung. */
'use strict';

/* ================= Einstellungen ================= */
const CONFIG = {
  // URL der Apps-Script-Web-App (endet auf /exec) – nach der Bereitstellung hier eintragen:
  API_URL: 'https://script.google.com/macros/s/AKfycby0z_fcahgJiiw1CI6BgOeXOnDUIqjKxmU8b7LydsMF7DcKnJyXd9AusJNorzvxH6l1/exec',
  // Startansicht der Karte (Revier) – danach merkt sich die App die letzte Ansicht.
  START: [48.9045, 12.751],
  START_ZOOM: 15,
  SYNC_INTERVALL_MS: 60000,
  // Pirsch-/Jagdwege und Grenzen aus QGIS (GeoJSON in WGS 84), liegt neben dieser Datei auf GitHub
  WEGE_DATEI: 'wege.geojson',
  // Grundstücksgrenzen (ALKIS-Flurstücke) aus QGIS, ebenfalls neben dieser Datei
  GRENZEN_DATEI: 'grenzen.geojson',
};

const BASEMAP_URL = 'https://sgx.geodatenzentrum.de/wmts_basemapde/tile/1.0.0/de_basemapde_web_raster_farbe/default/GLOBAL_WEBMERCATOR/{z}/{y}/{x}.png';
const DOP_WMS = 'https://geoservices.bayern.de/od/wms/dop/v1/dop40';
const AMPEL = { rot: '#c0392b', orange: '#e67e22', gelb: '#d4ac0d', gruen: '#2e8b3e' };
const AMPEL_TEXT = { rot: 'Gesperrt', orange: 'Mangel / Prüfung fällig', gelb: 'Maßnahme offen', gruen: 'Alles erledigt' };

/* ================= Helfer ================= */
const $ = id => document.getElementById(id);
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { } },
};
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDatum = iso => iso ? new Date(iso).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
const fmtTag = d => d ? new Date(d).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '';
const tageSeit = iso => Math.floor((Date.now() - new Date(iso).getTime()) / 864e5);
const thumb = id => `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w1000`;
const heuteISO = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
// Datum aus <input type=date> → ISO mit aktueller Uhrzeit (heute) bzw. Mittag (andere Tage)
const datumAusFeld = v => { if (!v || v === heuteISO()) return new Date().toISOString(); const d = new Date(v + 'T12:00:00'); return isNaN(d) ? new Date().toISOString() : d.toISOString(); };

const rolle = () => ls.get('rolle') || '';
const istLeitung = () => rolle() === 'leitung';
const istGast = () => rolle() === 'gast';
const meinName = () => ls.get('name') || 'ich';
const konfig = () => { try { return JSON.parse(ls.get('konfig')) || { arten: [], massnahmen: [], pruefpunkte: [] }; } catch (e) { return { arten: [], massnahmen: [], pruefpunkte: [] }; } };
const gastInfo = () => { try { return JSON.parse(ls.get('gast')) || {}; } catch (e) { return {}; } };

function toast(text, ms = 2600) {
  const t = $('toast'); t.textContent = text; t.style.display = 'block';
  clearTimeout(toast._t); toast._t = setTimeout(() => t.style.display = 'none', ms);
}

/* ================= Token ================= */
(function initToken() {
  const p = new URLSearchParams(location.search).get('t');
  if (p && p !== ls.get('token')) { ls.set('token', p); ls.set('name', ''); ls.set('rolle', ''); }
})();
function token() {
  let t = ls.get('token');
  if (!t) {
    t = (prompt('Bitte deinen persönlichen Zugangscode eingeben (steht im Link nach ?t=):') || '').trim();
    if (t) ls.set('token', t);
  }
  return t;
}

/* ================= Lokaler Speicher (IndexedDB) ================= */
const idb = (() => {
  let dbp;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('revier', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('einrichtungen', { keyPath: 'id' });
        r.result.createObjectStore('outbox', { keyPath: 'opKey' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  }
  return {
    all: s => tx(s, 'readonly', st => st.getAll()),
    get: (s, k) => tx(s, 'readonly', st => st.get(k)),
    put: (s, v) => tx(s, 'readwrite', st => st.put(v)),
    del: (s, k) => tx(s, 'readwrite', st => st.delete(k)),
    replaceAll: (s, arr) => tx(s, 'readwrite', st => { st.clear(); arr.forEach(v => st.put(v)); }),
  };
})();
const opKey = () => Date.now().toString().padStart(15, '0') + '-' + Math.random().toString(36).slice(2, 7);

/* ================= Server ================= */
class NetzFehler extends Error { }

async function api(action, data) {
  if (!CONFIG.API_URL.startsWith('https://')) throw new Error('API_URL in app.js nicht eingetragen');
  let res, text;
  // Zeitlimit, damit eine von iOS abgewürgte Anfrage den Sync nicht für immer blockiert. 40 s + 25 s pro Foto.
  const fotos = (data && data.fotos && data.fotos.length) || 0;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(240000, 40000 + fotos * 25000));
  try {
    // text/plain = "einfache" Anfrage, damit Apps Script ohne CORS-Preflight antwortet.
    res = await fetch(CONFIG.API_URL, {
      method: 'POST', redirect: 'follow', signal: ctrl.signal,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, t: token(), data }),
    });
    text = await res.text();
  } catch (e) {
    throw new NetzFehler(e.name === 'AbortError' ? 'Zeitüberschreitung' : 'offline');
  } finally { clearTimeout(timer); }
  let j;
  try { j = JSON.parse(text); } catch (e) {
    ls.set('letzterFehler', 'Backend antwortet nicht mit Daten (HTTP ' + res.status + '). Bereitstellung prüfen: Zugriff „Jeder“, neue Version ausgerollt?');
    throw new NetzFehler('Antwort unlesbar');
  }
  if (!j.ok) throw new Error(j.error || 'Serverfehler');
  return j;
}

/* ================= Synchronisation ================= */
let syncLaeuft = false, syncStart = 0;

async function sync(manuell) {
  if (syncLaeuft && Date.now() - syncStart < 600000) return;
  syncLaeuft = true; syncStart = Date.now();
  setNetz('sync');
  let fehler = 0;
  try {
    const ops = await idb.all('outbox');
    let nr = 0;
    for (const op of ops) {
      $('netz').textContent = 'sync ' + (++nr) + '/' + ops.length;
      try {
        await api(op.action, op.data);
        await idb.del('outbox', op.opKey);
      } catch (e) {
        if (e instanceof NetzFehler) throw e;
        op.fehler = e.message; fehler++;
        await idb.put('outbox', op);
      }
    }
    const j = await api('list');
    ls.set('rolle', j.rolle); ls.set('name', j.name);
    ls.set('konfig', JSON.stringify(j.konfig || {}));
    ls.set('gast', JSON.stringify(j.gast || {}));
    await mergeServer(j.items);
    setNetz(true);
    ls.set('letzterSync', new Date().toISOString());
    ls.set('letzterFehler', '');
    if (fehler) toast(fehler + ' Eintrag/Einträge vom Server abgelehnt – siehe Menü', 4000);
    else if (manuell) toast('Synchronisiert');
  } catch (e) {
    setNetz(false);
    if (e instanceof NetzFehler && e.message !== 'Antwort unlesbar') ls.set('letzterFehler', 'Letzter Versuch: ' + e.message + ' (' + fmtDatum(new Date().toISOString()) + ')');
    if (!(e instanceof NetzFehler)) toast('Sync: ' + e.message, 4000);
    else if (e.message === 'Antwort unlesbar') toast(ls.get('letzterFehler'), 6000);
    else if (manuell) toast('Kein Netz – Einträge bleiben sicher am Handy');
  } finally {
    syncLaeuft = false;
    oberflaeche();
    await zeichnen();
    if ($('seiteListe').classList.contains('offen')) liste();
    gastStart();
  }
}

// Serverstand übernehmen, noch nicht gesendete eigene Änderungen wieder darüberlegen.
async function mergeServer(items) {
  const map = {};
  items.forEach(e => map[e.id] = e);
  const lokal = {}; (await idb.all('einrichtungen')).forEach(e => lokal[e.id] = e);
  for (const op of (await idb.all('outbox')).filter(o => !o.fehler)) {
    const id = op.data.id;
    if (op.action === 'create') { if (!map[id] && lokal[id]) map[id] = lokal[id]; }
    else if (map[id]) anwenden(map[id], op.action, op.data);
  }
  await idb.replaceAll('einrichtungen', Object.values(map));
}

/** Änderung sofort lokal anwenden – spiegelt die Logik im Backend. */
function anwenden(e, action, d) {
  e.verlauf = e.verlauf || [];
  e.massnahmen = e.massnahmen || {};
  const v = { opId: d.opId, typ: action, datum: d.datum || new Date().toISOString(), von: meinName(), text: d.text || '',
    massnahmen: d.massnahmen || [], ergebnis: d.ergebnis || '', stunden: d.stunden || '', material: d.material || '', fotoLokal: d.fotos || [] };
  if (action === 'update') {
    ['name', 'art', 'baujahr', 'notiz', 'fuerGaeste', 'lat', 'lon', 'genauigkeit', 'quelle', 'fabrikat', 'seriennummer', 'schloss', 'solar'].forEach(k => { if (d[k] !== undefined) e[k] = d[k]; });
    if (d.status === 'abgebaut') e.abgebaut = true;
    v.typ = d.status === 'abgebaut' ? 'abgebaut' : 'geaendert'; v.text = d.text || 'Angaben geändert';
  }
  if (action === 'massnahme') (d.massnahmen || []).forEach(n => {
    // nachgetragene ältere Einträge ersetzen keinen neueren
    if (!e.massnahmen[n] || new Date(e.massnahmen[n].datum) < new Date(v.datum)) e.massnahmen[n] = { datum: v.datum, von: meinName() };
  });
  if (action === 'pruefung') { e.zustand = d.ergebnis; e.mangel = d.ergebnis === 'in Ordnung' ? '' : d.text; e.letztePruefung = v.datum; }
  if (action === 'mangel') { if (e.zustand !== 'gesperrt') e.zustand = d.ergebnis; e.mangel = [e.mangel, d.text].filter(Boolean).join('; '); }
  if (action === 'behoben') { e.zustand = 'in Ordnung'; e.mangel = ''; }
  if (!e.verlauf.some(x => x.opId === d.opId)) e.verlauf.push(v);
  e.pending = true;
}

/** Neuen Eintrag in den Ausgang legen, lokal anwenden und senden. */
async function eintragen(action, data, meldung, opt = {}) {
  data.opId = data.opId || uuid();
  await idb.put('outbox', { opKey: opt.key || opKey(), action, data });
  const e = await idb.get('einrichtungen', data.id);
  if (e) { anwenden(e, action, data); await idb.put('einrichtungen', e); }
  toast(meldung || 'Gespeichert ✔');
  await zeichnen();
  if (!opt.ohneSync) sync();
}

/* ================= Konfig & Status ================= */
const artInfo = art => konfig().arten.find(a => a.art === art) || { art, kuerzel: String(art || '?').slice(0, 2), pruefMonate: 0, fuerGaeste: false };
const massnahmenFuer = e => konfig().massnahmen.filter(m => !m.arten.length || m.arten.includes(e.art));

/** Intervall in Tagen oder „Kalenderjahr“ (einmal pro Jahr, ab 1. Januar wieder offen). */
const hatIntervall = m => !!(m.tage || m.jahr);
const massnahmeOffen = (m, l) => !l || (m.jahr ? new Date(l.datum).getFullYear() < new Date().getFullYear() : tageSeit(l.datum) > m.tage);

/* Wildkamera: Fabrikat, Seriennummer, Vorhängeschloss, Solarmodul; der Gurt läuft als Maßnahme mit */
const istKamera = art => /kamera/i.test(art || '');
const gurtMassnahme = art => konfig().massnahmen.find(m => /gurt/i.test(m.name) && (!m.arten.length || m.arten.includes(art)));

function naechstePruefung(e) {
  const a = artInfo(e.art);
  if (!a.pruefMonate) return null;
  if (!e.letztePruefung) return new Date(0);
  const d = new Date(e.letztePruefung), tag = d.getDate();
  d.setDate(1); d.setMonth(d.getMonth() + a.pruefMonate);
  d.setDate(Math.min(tag, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return d;
}

/** Ampel + Gründe. rot = gesperrt · orange = Mangel / UVV fällig · gelb = Maßnahme offen · grün = alles erledigt */
function status(e) {
  const gruende = [], offen = [];
  let ampel = 'gruen';
  if (e.zustand === 'gesperrt') { ampel = 'rot'; gruende.push('Gesperrt: ' + (e.mangel || '')); }
  else if (e.zustand === 'Mangel') { ampel = 'orange'; gruende.push('Mangel: ' + (e.mangel || '')); }
  const np = naechstePruefung(e);
  let pruefFaellig = false;
  if (np && np.getTime() <= Date.now()) {
    pruefFaellig = true;
    if (ampel === 'gruen') ampel = 'orange';
    gruende.push(np.getTime() === 0 ? 'UVV-Prüfung: noch nie' : 'UVV-Prüfung fällig seit ' + fmtTag(np));
  } else if (np && np.getTime() - Date.now() < 30 * 864e5) gruende.push('UVV-Prüfung bis ' + fmtTag(np));
  massnahmenFuer(e).forEach(m => {
    if (hatIntervall(m) && massnahmeOffen(m, e.massnahmen && e.massnahmen[m.name])) offen.push(m.name);
  });
  if (offen.length) { if (ampel === 'gruen') ampel = 'gelb'; gruende.push('Offen: ' + offen.join(', ')); }
  return { ampel, gruende, offen, np, pruefFaellig };
}

/* ================= Karte ================= */
const map = L.map('map', { zoomControl: false, attributionControl: false });
const gespeicherteAnsicht = (() => { try { return JSON.parse(ls.get('ansicht')); } catch (e) { return null; } })();
map.setView(gespeicherteAnsicht ? gespeicherteAnsicht.c : CONFIG.START, gespeicherteAnsicht ? gespeicherteAnsicht.z : CONFIG.START_ZOOM);
map.on('moveend', () => ls.set('ansicht', JSON.stringify({ c: [map.getCenter().lat, map.getCenter().lng], z: map.getZoom() })));

function dopUrl(x, y, z) {
  const R = 20037508.342789244, size = 2 * R / Math.pow(2, z);
  const minx = -R + x * size, maxy = R - y * size;
  return DOP_WMS + '?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=by_dop40c&STYLES=&SRS=EPSG:3857'
    + '&BBOX=' + [minx, maxy - size, minx + size, maxy].map(v => v.toFixed(2)).join(',')
    + '&WIDTH=256&HEIGHT=256&FORMAT=image/jpeg';
}
function basemapUrl(x, y, z) { return L.Util.template(BASEMAP_URL, { x, y, z }); }
const UrlLayer = L.TileLayer.extend({ getTileUrl(c) { return this.options.urlFn(c.x, c.y, c.z); } });
const layerKarte = new UrlLayer('', { urlFn: basemapUrl, maxNativeZoom: 18, maxZoom: 20 });
const layerLuftbild = new UrlLayer('', { urlFn: dopUrl, maxNativeZoom: 19, maxZoom: 20 });
(ls.get('layer') === 'karte' ? layerKarte : layerLuftbild).addTo(map);
const wegeLayer = L.geoJSON(null, {
  style: f => wegStil(f.properties || {}),
  onEachFeature: (f, l) => { const p = f.properties || {}; const t = [p.name, p.typ].filter(Boolean).join(' · '); if (t) l.bindTooltip(esc(t), { sticky: true }); },
  pointToLayer: (f, ll) => L.circleMarker(ll, { radius: 5, color: '#fff', weight: 2, fillColor: '#7f8c8d', fillOpacity: 1 }),
}).addTo(map);
const ebenen = L.control.layers({ 'Luftbild': layerLuftbild, 'Karte': layerKarte }, { 'Wege & Reviergrenze': wegeLayer }, { position: 'topright' }).addTo(map);
map.on('baselayerchange', e => ls.set('layer', e.layer === layerKarte ? 'karte' : 'luftbild'));
L.control.zoom({ position: 'bottomleft' }).addTo(map);
L.control.attribution({ prefix: false }).addAttribution('© BKG / BVV, CC BY 4.0').addTo(map);
document.querySelector('.leaflet-top.leaflet-right').style.marginTop = 'calc(env(safe-area-inset-top) + 104px)';

/** Linienstil nach Feld "typ" aus QGIS (Groß/klein egal, Teilwort reicht). */
function wegStil(p) {
  const t = String(p.typ || p.art || '').toLowerCase();
  if (t.includes('grenze')) return { color: '#ff3b30', weight: 3, dashArray: '2 7', fill: false };
  if (t.includes('pirsch')) return { color: '#f5d142', weight: 4, dashArray: '8 6' };
  if (t.includes('schneise')) return { color: '#7fdbff', weight: 3, dashArray: '4 4' };
  if (t.includes('sperr') || t.includes('ruhe')) return { color: '#ff3b30', weight: 2, fillColor: '#ff3b30', fillOpacity: .15 };
  if (t.includes('jagd') || t.includes('rücke') || t.includes('ruecke') || t.includes('weg')) return { color: '#ffffff', weight: 4 };
  return { color: '#ffa500', weight: 3 };
}

/* ================= Grundstücksgrenzen (ALKIS aus QGIS) ================= */
// grenzen.geojson liegt neben der App auf GitHub (WGS 84). Linien oder Flurstücks-Polygone, nur die Umrisse werden gezeichnet.
const grenzenLayer = L.geoJSON(null, {
  // Flurstücksgrenzen magenta, nicht festgestellte Grenze gelb gestrichelt
  style: f => (f.geometry && f.geometry.type === 'Point')
    ? { radius: 5, color: '#ffffff', weight: 1.5, fillColor: '#e0001b', fillOpacity: 1 }
    : String((f.properties || {}).typ || '').toLowerCase().includes('nicht')
    ? { color: '#ffd400', weight: 4, opacity: 1, dashArray: '6 5', fill: false }
    : { color: '#ff2bd6', weight: 2.5, opacity: .9, fill: false },
  // Grenzsteine / Grenzrohre als kleine rote Punkte
  pointToLayer: (f, ll) => L.circleMarker(ll, { radius: 5, color: '#fff', weight: 1.5, fillColor: '#e0001b', fillOpacity: 1 }),
  onEachFeature: (f, l) => {
    const p = f.properties || {};
    let t;
    if (f.geometry && f.geometry.type === 'Point') t = [p.typ || 'Grenzpunkt', p.name].filter(Boolean).join(' ');
    else {
      // eigene Datei (name) oder übliche ALKIS-Felder: Flurstückskennzeichen / -nummer, Gemarkung
      const nr = p.flstkennz || p.FLSTKENNZ || p.flurstueck || p.Flurstueck || p.flurstnr || p.FLURSTNR || p.label || '';
      const gem = p.gemarkung || p.Gemarkung || p.GEMARKUNG || '';
      t = p.name || [nr && 'Flst. ' + nr, gem].filter(Boolean).join(' · ');
    }
    if (t) l.bindTooltip(esc(t), { sticky: true });
  },
});
async function grenzenLaden(manuell) {
  try {
    const r = await fetch(CONFIG.GRENZEN_DATEI, { cache: manuell ? 'reload' : 'default' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const gj = await r.json();
    grenzenLayer.clearLayers(); grenzenLayer.addData(gj);
    if (ls.get('grenzenAus') !== '1' && !map.hasLayer(grenzenLayer)) grenzenLayer.addTo(map);
    grenzenLayer.bringToBack();
    if (manuell) toast('Grundstücksgrenzen geladen: ' + (gj.features || []).length + ' Objekte');
  } catch (e) { if (manuell) toast('Keine Grenz-Datei gefunden (' + CONFIG.GRENZEN_DATEI + ')', 4000); }
}
map.on('overlayadd', e => { if (e.layer === grenzenLayer) ls.set('grenzenAus', '0'); });
map.on('overlayremove', e => { if (e.layer === grenzenLayer) ls.set('grenzenAus', '1'); });
ebenen.addOverlay(grenzenLayer, 'Grundstücksgrenzen');

async function wegeLaden(manuell) {
  try {
    const r = await fetch(CONFIG.WEGE_DATEI, { cache: manuell ? 'reload' : 'default' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const gj = await r.json();
    wegeLayer.clearLayers(); wegeLayer.addData(gj);
    wegeLayer.bringToBack();
    if (manuell) toast('Wege geladen: ' + (gj.features || []).length + ' Objekte');
  } catch (e) { if (manuell) toast('Keine Wege-Datei gefunden (' + CONFIG.WEGE_DATEI + ')', 4000); }
}

const punktLayer = L.layerGroup().addTo(map);

async function zeichnen() {
  const alle = (await idb.all('einrichtungen')).filter(e => !e.abgebaut);
  punktLayer.clearLayers();
  alle.forEach(e => {
    if (e.lat == null || e.lon == null || !(artSichtbar(e) || e.id === treffer)) return;
    const kz = esc(artInfo(e.art).kuerzel);
    let kl;
    if (istGast()) kl = e.meinStand ? 'mk-meins' : e.zustand === 'gesperrt' ? 'mk-gesperrt' : 'mk-gast';
    else kl = 'mk-' + status(e).ampel;
    const icon = L.divIcon({ className: '', html: `<div class="mk ${kl}${e.pending ? ' mk-pending' : ''}${e.id === treffer ? ' mk-treffer' : ''}">${kz}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] });
    L.marker([e.lat, e.lon], { icon, zIndexOffset: e.id === treffer ? 2000 : e.meinStand ? 1000 : 0 })
      .bindTooltip(esc(e.name), { direction: 'top', offset: [0, -14] })
      .on('click', () => detail(e.id)).addTo(punktLayer);
  });
  const offen = (await idb.all('outbox')).length;
  $('warte').hidden = !offen;
  $('warte').textContent = offen + ' ausstehend';
  const z = $('zahlHandeln');
  const sichtbar = alle.filter(artSichtbar);
  if (z) z.textContent = istGast() ? sichtbar.length : sichtbar.filter(e => status(e).ampel !== 'gruen').length;
  anzeigeZeichnen(alle);
}

/* ================= Anzeige-Auswahl (welche Arten) ================= */
// Gemerkt werden die AUSgeblendeten Arten – neue Arten sind dadurch immer erst einmal sichtbar.
const artenAus = new Set((() => { try { return JSON.parse(ls.get('artenAus')) || []; } catch (e) { return []; } })());
let treffer = null;     // über die Suche geöffnete Einrichtung: bleibt auf der Karte hervorgehoben, auch wenn ihre Art aus ist
function artSichtbar(e) { return !!e.meinStand || !artenAus.has(e.art); }
function artenAusSetzen(arten) {
  artenAus.clear(); arten.forEach(a => artenAus.add(a));
  ls.set('artenAus', JSON.stringify([...artenAus]));
  zeichnen();
  if ($('seiteListe').classList.contains('offen')) liste();
}
/** Vorhandene Arten in der Reihenfolge des Blatts „Arten“, mit Anzahl */
function artenVorhanden(alle) {
  const zahl = {};
  alle.forEach(e => zahl[e.art] = (zahl[e.art] || 0) + 1);
  const folge = konfig().arten.map(a => a.art);
  const rang = a => folge.includes(a) ? folge.indexOf(a) : 999;
  return Object.keys(zahl).sort((a, b) => rang(a) - rang(b)).map(art => ({ art, zahl: zahl[art] }));
}
function anzeigeZeichnen(alle) {
  const arten = artenVorhanden(alle), an = arten.filter(a => !artenAus.has(a.art));
  const gefiltert = an.length < arten.length;
  $('btnAnzeige').classList.toggle('an', gefiltert);
  $('btnAnzeige').textContent = gefiltert ? `Anzeige ${an.length}/${arten.length}` : 'Anzeige';
  $('anzeigeArten').innerHTML = arten.length ? arten.map(a => `<label><input type="checkbox" value="${esc(a.art)}" ${artenAus.has(a.art) ? '' : 'checked'}><b>${esc(artInfo(a.art).kuerzel)}</b> ${esc(a.art)} <span class="meta">${a.zahl}</span></label>`).join('')
    : '<span class="meta">Noch keine Einrichtungen geladen.</span>';
  $('anzeigeArten').querySelectorAll('input').forEach(i => i.onchange = () => {
    const aus = new Set(artenAus);
    if (i.checked) aus.delete(i.value); else aus.add(i.value);
    artenAusSetzen(aus);
  });
}
$('btnAnzeige').onclick = () => { suchlisteZu(); $('anzeigePanel').hidden = !$('anzeigePanel').hidden; };
$('btnArtenAlle').onclick = () => artenAusSetzen([]);
$('btnArtenKeine').onclick = async () => artenAusSetzen(artenVorhanden((await idb.all('einrichtungen')).filter(e => !e.abgebaut)).map(a => a.art));
$('btnAnzeigeZu').onclick = () => $('anzeigePanel').hidden = true;

/* ================= Suche nach Name (oder Nr.) ================= */
// Zwei Schreibweisen, damit „Käfer“, „Kaefer“ und „kafer“ dasselbe finden
const glatt = t => String(t || '').toLowerCase().replace(/ß/g, 'ss').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const lang = t => String(t || '').normalize('NFC').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');
function passt(e, suche) {
  const text = e.name + ' ' + e.nr;
  return [glatt, lang].some(f => { const t = f(text); return f(suche).split(/\s+/).filter(Boolean).every(w => t.includes(w)); });
}
function suchlisteZu() { $('suchListe').hidden = true; }
let suchLauf = 0;
async function suchen() {
  const q = $('suche').value.trim(), lauf = ++suchLauf;
  $('btnSucheLeer').hidden = !$('suche').value;
  $('anzeigePanel').hidden = true;
  if (!q) { suchlisteZu(); if (treffer) { treffer = null; zeichnen(); } return []; }
  const alle = (await idb.all('einrichtungen')).filter(e => !e.abgebaut && passt(e, q));
  if (lauf !== suchLauf) return [];   // inzwischen weitergetippt
  const vorn = e => glatt(e.name).startsWith(glatt(q)) || lang(e.name).startsWith(lang(q)) || glatt(e.nr) === glatt(q) ? 0 : 1;
  alle.sort((a, b) => vorn(a) - vorn(b) || String(a.name).localeCompare(String(b.name), 'de', { numeric: true }));
  $('suchListe').innerHTML = !alle.length ? '<div class="meta" style="padding:12px">Nichts gefunden.</div>' : alle.map(e => {
    const farbe = istGast() ? (e.meinStand ? '#f2c94c' : e.zustand === 'gesperrt' ? AMPEL.rot : '#3b2f22') : AMPEL[status(e).ampel];
    const zusatz = [esc(e.nr), esc(e.art), e.lat == null ? 'ohne Position' : '', artSichtbar(e) ? '' : 'ausgeblendet'].filter(Boolean).join(' · ');
    return `<div class="eintrag" data-id="${esc(e.id)}"><span class="kz" style="background:${farbe};${e.meinStand ? 'color:#3b2f22' : ''}">${esc(artInfo(e.art).kuerzel)}</span>
      <div class="txt"><b>${esc(e.name)}</b><span class="meta">${zusatz}</span></div><span class="dist">${esc(entfernungText(e))}</span></div>`;
  }).join('');
  $('suchListe').querySelectorAll('.eintrag').forEach(el => el.onclick = () => trefferOeffnen(el.dataset.id));
  $('suchListe').hidden = false;
  return alle;
}
async function trefferOeffnen(id) {
  const e = await idb.get('einrichtungen', id);
  if (!e) return;
  treffer = id;
  $('suche').blur(); suchlisteZu();
  if (e.lat != null) map.setView([e.lat, e.lon], Math.max(map.getZoom(), 17));
  await zeichnen();
  detail(id);
}
$('suche').oninput = suchen;
$('suche').onfocus = () => { if ($('suche').value.trim()) suchen(); };
$('suche').onkeydown = async ev => { if (ev.key !== 'Enter') return; const l = await suchen(); if (l.length) trefferOeffnen(l[0].id); };
$('btnSucheLeer').onclick = () => { $('suche').value = ''; suchen(); };
map.on('click dragstart', () => { suchlisteZu(); $('anzeigePanel').hidden = true; });

/** Knöpfe und Legende je nach Rolle */
function oberflaeche() {
  const g = istGast();
  $('titel').textContent = g ? '🦌 ' + (gastInfo().jagd || 'Jagd') : '🦌 Revier Gut Haushof';
  $('legende').innerHTML = g
    ? '<div><span style="background:#f2c94c"></span>Dein Stand</div><div><span style="background:#3b2f22"></span>Ansitz</div><div><span style="background:#c0392b"></span>Gesperrt</div>'
    : Object.entries(AMPEL_TEXT).map(([k, t]) => `<div><span style="background:${AMPEL[k]}"></span>${t}</div>`).join('');
  let html = '';
  if (g) {
    if (gastInfo().standNr) html += '<button class="fab braun" id="fabStand">🎯 Mein Stand</button>';
    html += '<button class="fab" id="fabListe">Alle Sitze<span class="zahl" id="zahlHandeln">0</span></button>';
  } else {
    if (istLeitung()) html += '<button class="fab braun" id="fabNeu">＋ Einrichtung</button>';
    html += '<button class="fab" id="fabListe">Übersicht<span class="zahl" id="zahlHandeln">0</span></button>';
  }
  $('fabs').innerHTML = html;
  if ($('fabNeu')) $('fabNeu').onclick = () => formEinrichtung(null, null);
  if ($('fabStand')) $('fabStand').onclick = meinStandOeffnen;
  $('fabListe').onclick = () => { liste(); oeffneSeite('seiteListe'); };
}

/* ================= Eigene Position ================= */
let letztePos = null;
const posMarker = L.circleMarker([0, 0], { radius: 7, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 });
const posKreis = L.circle([0, 0], { radius: 1, color: '#1a73e8', weight: 1, fillOpacity: .12 });
let ersteZentrierung = !gespeicherteAnsicht;
let posWahl = null;     // laufende Positionswahl in einem Formular
let fuehrung = null;    // laufende Kompass-Führung

if ('geolocation' in navigator) {
  navigator.geolocation.watchPosition(p => {
    letztePos = p;
    const ll = [p.coords.latitude, p.coords.longitude];
    posMarker.setLatLng(ll).addTo(map);
    posKreis.setLatLng(ll).setRadius(p.coords.accuracy).addTo(map);
    if (ersteZentrierung) { map.setView(ll, 16); ersteZentrierung = false; }
    if (posWahl) posWahl.neuePos(p);
    if (fuehrung) fuehrungZeichnen();
  }, err => { if (posWahl && $('gpsInfo')) $('gpsInfo').textContent = 'GPS-Fehler: ' + err.message; },
  { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
}

function entfernungM(z) {
  if (!letztePos || z.lat == null) return null;
  const R = 6371000, r = Math.PI / 180;
  const la1 = letztePos.coords.latitude * r, la2 = z.lat * r, dla = la2 - la1, dlo = (z.lon - letztePos.coords.longitude) * r;
  const d = 2 * R * Math.asin(Math.sqrt(Math.sin(dla / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dlo / 2) ** 2));
  const b = (Math.atan2(Math.sin(dlo) * Math.cos(la2), Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dlo)) / r + 360) % 360;
  return { d, b };
}
const RICHT = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
const richtung = g => RICHT[Math.round(((g % 360) + 360) % 360 / 45) % 8];
const winkelText = g => `${richtung(g)} ${Math.round(((g % 360) + 360) % 360) % 360}°`;
function entfernungText(z) {
  const e = entfernungM(z);
  if (!e) return '';
  return (e.d < 1000 ? Math.round(e.d) + ' m' : (e.d / 1000).toFixed(1).replace('.', ',') + ' km') + ' ' + richtung(e.b);
}

/* ================= Seiten ================= */
function oeffneSeite(id) {
  if (id !== 'seiteFuehren' && fuehrung) fuehrungEnde();
  document.querySelectorAll('.seite').forEach(s => s.classList.toggle('offen', s.id === id));
}
function schliesseSeiten() {
  if (fuehrung) fuehrungEnde();
  document.querySelectorAll('.seite').forEach(s => s.classList.remove('offen'));
}
$('btnDetailZu').onclick = schliesseSeiten;
$('btnListeZu').onclick = schliesseSeiten;

/* ================= Fotos ================= */
const MAX_FOTOS = 5;
function verkleinern(file, max, q) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      res(c.toDataURL('image/jpeg', q));
    };
    img.onerror = rej;
    img.src = URL.createObjectURL(file);
  });
}
/** Foto-Feld: Kamera oder Galerie (mehrere), Vorschau mit ✕. Gibt das (mitwachsende) Array zurück. */
function fotoSammler(container) {
  const fotos = [];
  container.innerHTML = `
    <div class="fotoknoepfe">
      <label class="knopf sekundaer klein">📷 Kamera<input type="file" accept="image/*" capture="environment" hidden></label>
      <label class="knopf sekundaer klein">🖼 Galerie<input type="file" accept="image/*" multiple hidden></label>
    </div><div class="fotos"></div>`;
  const vorschau = container.querySelector('.fotos');
  const neu = () => {
    vorschau.innerHTML = fotos.map((u, i) => `<span class="fotobox"><img src="${u}"><button type="button" data-i="${i}" aria-label="Foto entfernen">✕</button></span>`).join('');
    vorschau.querySelectorAll('button').forEach(b => b.onclick = () => { fotos.splice(+b.dataset.i, 1); neu(); container.dispatchEvent(new Event('fotos')); });
    container.dispatchEvent(new Event('fotos'));
  };
  container.querySelectorAll('input').forEach(input => input.onchange = async ev => {
    const dateien = [...ev.target.files]; ev.target.value = '';
    for (const f of dateien) {
      if (fotos.length >= MAX_FOTOS) { toast('Maximal ' + MAX_FOTOS + ' Fotos'); break; }
      try { fotos.push(await verkleinern(f, 1600, 0.72)); } catch (err) { toast('Ein Foto konnte nicht gelesen werden'); }
    }
    neu();
  });
  return fotos;
}
const fotoGalerie = urls => urls.length ? `<div class="fotos">${urls.map(u => `<a href="${esc(u)}" target="_blank"><img src="${esc(u)}" loading="lazy"></a>`).join('')}</div>` : '';

/* ================= Formular-Rahmen ================= */
let formSpeichern = null;
function formOeffnen(html, onSpeichern, knopfText) {
  $('formInhalt').innerHTML = html;
  $('formHinweis').textContent = '';
  $('btnFormSpeichern').textContent = knopfText || 'Speichern';
  $('btnFormSpeichern').disabled = false;
  formSpeichern = onSpeichern;
  oeffneSeite('seiteForm');
  $('seiteForm').scrollTop = 0;
}
$('btnFormSpeichern').onclick = async () => {
  if (!formSpeichern) return;
  try {
    const r = await formSpeichern();
    if (r !== false) formSpeichern = null;
  } catch (e) { $('formHinweis').textContent = e.message; $('formHinweis').style.color = '#c0392b'; }
};
$('btnFormAbbrechen').onclick = () => { const z = formZurueck; posWahl = null; formSpeichern = null; z ? z() : schliesseSeiten(); };
let formZurueck = null;
const fehler = t => { throw new Error(t); };

/* ================= Positionswahl (GPS / Karte) ================= */
function positionsBlock() {
  return `<label class="feld">Position</label>
    <div class="gps" id="gpsInfo">Suche GPS … (oder auf der Karte wählen)</div>
    <div class="fotoknoepfe" style="margin-top:8px">
      <button type="button" class="knopf sekundaer klein" id="btnKarteWaehlen">🗺 Auf der Karte wählen</button>
      <button type="button" class="knopf sekundaer klein" id="btnGps">📍 Mein Standort</button>
    </div>`;
}
function positionsWahlStarten(start) {
  posWahl = {
    beste: null, manuell: null, nurAnzeige: false,
    neuePos(p) {
      if (this.manuell || this.nurAnzeige) return;
      if (!this.beste || p.coords.accuracy < this.beste.coords.accuracy) this.beste = p;
      const a = Math.round(this.beste.coords.accuracy);
      $('gpsInfo').innerHTML = `📍 Mein Standort · Genauigkeit <b class="${a <= 10 ? 'gut' : a <= 25 ? 'mittel' : 'schlecht'}">± ${a} m</b><br><span class="meta">${this.beste.coords.latitude.toFixed(6)}, ${this.beste.coords.longitude.toFixed(6)}</span>`;
    },
    setzeManuell(ll) {
      this.manuell = ll; this.nurAnzeige = false;
      $('gpsInfo').innerHTML = `🗺 Auf der Karte gesetzt<br><span class="meta">${ll.lat.toFixed(6)}, ${ll.lng.toFixed(6)}</span>`;
    },
    wert() {
      if (this.manuell) return { lat: this.manuell.lat, lon: this.manuell.lng, genauigkeit: '', quelle: 'Karte' };
      if (this.beste) return { lat: this.beste.coords.latitude, lon: this.beste.coords.longitude, genauigkeit: this.beste.coords.accuracy, quelle: 'GPS' };
      return null;
    },
  };
  if (start && start.lat != null) {
    // Bearbeiten: vorhandene Position zeigen, GPS erst auf Wunsch
    posWahl.nurAnzeige = true;
    $('gpsInfo').innerHTML = `Bisherige Position<br><span class="meta">${start.lat.toFixed(6)}, ${start.lon.toFixed(6)}</span>`;
  } else if (start && start.manuell) posWahl.setzeManuell(start.manuell);
  else if (start) {
    // Bearbeiten ohne Position: nicht still den eigenen Standort übernehmen (z. B. am Schreibtisch)
    posWahl.nurAnzeige = true;
    $('gpsInfo').textContent = 'Noch keine Position. Vor Ort „Mein Standort“ antippen oder auf der Karte wählen.';
  }
  else if (letztePos && Date.now() - letztePos.timestamp < 15000) posWahl.neuePos(letztePos);
  $('btnGps').onclick = () => {
    posWahl.manuell = null; posWahl.beste = null; posWahl.nurAnzeige = false;
    $('gpsInfo').textContent = 'Suche GPS …';
    if (letztePos) posWahl.neuePos(letztePos);
  };
  $('btnKarteWaehlen').onclick = () => {
    const w = posWahl.wert() || (start && start.lat != null ? { lat: start.lat, lon: start.lon } : null);
    if (w) map.setView([w.lat, w.lon], Math.max(map.getZoom(), 17));
    document.querySelectorAll('.seite').forEach(s => s.classList.remove('offen'));
    document.body.classList.add('waehlen');
  };
}
function waehlenEnde(uebernehmen) {
  document.body.classList.remove('waehlen');
  if (uebernehmen && posWahl) posWahl.setzeManuell(map.getCenter());
  oeffneSeite('seiteForm');
}
$('btnHierSetzen').onclick = () => waehlenEnde(true);
$('btnWaehlenAbbrechen').onclick = () => waehlenEnde(false);
map.on('click', e => { if (document.body.classList.contains('waehlen')) map.panTo(e.latlng); });
// Langes Drücken (Handy) / Rechtsklick → neue Einrichtung genau hier (nur Leitung)
map.on('contextmenu', e => {
  if (!istLeitung() || document.body.classList.contains('waehlen') || document.querySelector('.seite.offen')) return;
  if (navigator.vibrate) navigator.vibrate(30);
  formEinrichtung(null, e.latlng);
});

/* ================= Wildkamera-Angaben ================= */
function kameraBlock(e) {
  const jn = (id, w) => `<select id="${id}">${[['', 'nicht erfasst'], ['ja', 'ja'], ['nein', 'nein']].map(([v, t]) => `<option value="${v}" ${v === (w || '') ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
  return `<div id="kameraBlock" class="karte" hidden>
    <b>📷 Wildkamera</b>
    ${konfig().kamera ? `
    <label class="feld">Fabrikat / Modell</label>
    <input type="text" id="kFabrikat" list="kFabrikate" autocomplete="off" placeholder="z. B. Dörr SnapShot Cloud 4G" value="${esc(e && e.fabrikat)}"><datalist id="kFabrikate"></datalist>
    <label class="feld">Seriennummer</label>
    <input type="text" id="kSerie" autocomplete="off" autocorrect="off" autocapitalize="characters" spellcheck="false" value="${esc(e && e.seriennummer)}">
    <div class="reihe">
      <div><label class="feld">Vorhängeschloss</label>${jn('kSchloss', e && e.schloss)}</div>
      <div><label class="feld">Solarmodul</label>${jn('kSolar', e && e.solar)}</div>
    </div>
    <div id="kGurtFeld"></div>` : '<div class="hinweis">Fabrikat, Seriennummer usw. gehen erst, wenn das Backend aktualisiert ist (Code.gs, neue Version).</div>'}
  </div>`;
}
/** Block je nach gewählter Art zeigen; Gurt-Datum nur, wenn es die Maßnahme im Sheet gibt. */
function kameraBlockStarten(e) {
  const zeigen = () => {
    const art = $('fArt').value;
    $('kameraBlock').hidden = !istKamera(art);
    if (!$('kGurtFeld')) return;
    const m = gurtMassnahme(art), l = m && e && e.massnahmen && e.massnahmen[m.name];
    $('kGurtFeld').innerHTML = m ? `<label class="feld">Gurt nachgespannt am</label>
      <input type="date" id="kGurt" max="${heuteISO()}">
      <div class="meta" style="margin-top:4px">${l ? 'Zuletzt: ' + fmtTag(l.datum) + (massnahmeOffen(m, l) ? ' – dieses Jahr noch nicht' : ' – dieses Jahr erledigt') : 'Noch nie eingetragen.'} Leer lassen, wenn nicht gespannt wurde.</div>` : '';
  };
  $('fArt').onchange = zeigen;
  zeigen();
  if ($('kFabrikate')) idb.all('einrichtungen').then(l => {
    if ($('kFabrikate')) $('kFabrikate').innerHTML = [...new Set(l.map(x => x.fabrikat).filter(Boolean))].sort().map(f => `<option value="${esc(f)}">`).join('');
  });
}
function kameraWerte() {
  if ($('kameraBlock').hidden || !$('kFabrikat')) return { felder: {}, gurt: '' };
  const gurt = $('kGurt') ? $('kGurt').value : '';
  if (gurt > heuteISO()) fehler('Gurt: Das Datum liegt in der Zukunft');
  return { felder: { fabrikat: $('kFabrikat').value.trim(), seriennummer: $('kSerie').value.trim(), schloss: $('kSchloss').value, solar: $('kSolar').value }, gurt };
}
/** Karte in den Details */
function kameraKarte(e) {
  if (!istKamera(e.art)) return '';
  const m = gurtMassnahme(e.art), l = m && e.massnahmen && e.massnahmen[m.name], jahr = new Date().getFullYear();
  const erledigt = l && new Date(l.datum).getFullYear() === jahr;
  const z = (k, w) => `<tr><td>${k}</td><td>${w ? esc(w) : '<span class="meta">nicht erfasst</span>'}</td></tr>`;
  return `<label class="feld">Wildkamera</label><div class="karte" style="padding:2px 10px"><table class="mtab" id="kameraTab">
    ${z('Fabrikat', e.fabrikat)}${z('Seriennummer', e.seriennummer)}${z('Vorhängeschloss', e.schloss)}${z('Solarmodul', e.solar)}
    ${m ? z('Gurt ' + jahr + ' nachgespannt', erledigt ? 'ja, ' + fmtTag(l.datum) : 'nein') : ''}</table></div>
    ${m && !erledigt ? '<button class="knopf sekundaer" id="btnGurt" style="width:100%;margin-top:8px">🔧 Gurt nachgespannt</button>' : ''}`;
}

/* ================= Neue Einrichtung / Bearbeiten (Leitung) ================= */
function formEinrichtung(e, kartenPos) {
  const k = konfig();
  if (!k.arten.length) { toast('Erst einmal mit Netz synchronisieren (Arten fehlen)', 4000); return; }
  const neu = !e;
  formZurueck = neu ? null : () => detail(e.id);
  formOeffnen(`
    <h2>${neu ? 'Neue Einrichtung' : 'Bearbeiten: ' + esc(e.name)}</h2>
    ${neu ? '' : `<div class="meta">${esc(e.nr)} · Die Nr. bleibt gleich.</div>`}
    <label class="feld">Art</label>
    <select id="fArt">${neu ? '<option value="">– bitte wählen –</option>' : ''}${k.arten.map(a => `<option ${!neu && a.art === e.art ? 'selected' : ''}>${esc(a.art)}</option>`).join('')}</select>
    <label class="feld">Name</label>
    <input type="text" id="fName" placeholder="z. B. Kanzel Eichenschlag" value="${neu ? '' : esc(e.name)}">
    ${kameraBlock(e)}
    ${positionsBlock()}
    <div class="reihe">
      <div><label class="feld">Baujahr</label><input type="text" id="fBaujahr" inputmode="numeric" value="${neu ? '' : esc(e.baujahr || '')}"></div>
      <div><label class="feld">Für Jagdgäste sichtbar</label><select id="fGast"><option value="">wie Art</option><option value="ja">ja</option><option value="nein">nein</option></select></div>
    </div>
    <label class="feld">Notiz</label>
    <textarea id="fNotiz" placeholder="z. B. Zugang von Süden, Schlüssel im Kasten">${neu ? '' : esc(e.notiz || '')}</textarea>
    ${neu ? '<label class="feld">Fotos</label><div id="fFotos"></div>' : ''}
    ${neu ? '' : '<button type="button" class="knopf warn" id="btnAbbauen" style="width:100%;margin-top:22px">Als abgebaut markieren</button>'}
  `, async () => {
    const art = $('fArt').value, name = $('fName').value.trim();
    if (!art) fehler('Bitte die Art wählen');
    if (!name) fehler('Bitte einen Namen eintragen');
    const pos = posWahl && posWahl.wert();
    const kam = kameraWerte();
    const gast = $('fGast').value;
    if (neu) {
      if (!pos && !confirm('Ohne Position speichern? Sie kann später gesetzt werden.')) return false;
      const id = uuid(), jetzt = new Date().toISOString();
      const data = { id, opId: 'create-' + id, name, art, baujahr: $('fBaujahr').value.trim(), notiz: $('fNotiz').value.trim(),
        fotos: fotos.slice(), datum: jetzt, ...kam.felder, ...(pos || {}) };
      if (gast) data.fuerGaeste = gast === 'ja';
      if (artenAus.has(art)) artenAusSetzen([...artenAus].filter(a => a !== art));   // sonst wäre der neue Punkt unsichtbar
      const schluessel = opKey();
      await idb.put('outbox', { opKey: schluessel, action: 'create', data });
      await idb.put('einrichtungen', {
        id, nr: artInfo(art).kuerzel + '-?', name, art, lat: pos ? pos.lat : null, lon: pos ? pos.lon : null,
        genauigkeit: pos && pos.genauigkeit ? Math.round(pos.genauigkeit) : '', quelle: pos ? pos.quelle : '',
        baujahr: data.baujahr, notiz: data.notiz, zustand: 'in Ordnung', mangel: '', letztePruefung: '',
        fuerGaeste: gast ? gast === 'ja' : artInfo(art).fuerGaeste, fotoIds: [], fotoLokal: data.fotos, massnahmen: {},
        verlauf: [{ typ: 'angelegt', datum: jetzt, von: meinName(), text: art }], pending: true, ...kam.felder,
      });
      posWahl = null; schliesseSeiten();
      // Schlüssel mit Anhang: der Gurt-Eintrag wird sicher nach dem Anlegen gesendet
      if (kam.gurt) await eintragen('massnahme', { id, massnahmen: [gurtMassnahme(art).name], datum: datumAusFeld(kam.gurt) }, 'Angelegt ✔', { key: schluessel + '-b' });
      else { toast('Angelegt ✔'); await zeichnen(); sync(); }
    } else {
      const d = { id: e.id, name, art, baujahr: $('fBaujahr').value.trim(), notiz: $('fNotiz').value.trim(), ...kam.felder };
      if (gast && (gast === 'ja') !== !!e.fuerGaeste) d.fuerGaeste = gast === 'ja';
      if (pos && !posWahl.nurAnzeige) Object.assign(d, pos);
      posWahl = null;
      await eintragen('update', d, 'Geändert ✔', { ohneSync: !!kam.gurt });
      if (kam.gurt) await eintragen('massnahme', { id: e.id, massnahmen: [gurtMassnahme(art).name], datum: datumAusFeld(kam.gurt) }, 'Geändert ✔');
      detail(e.id);
    }
  });
  const fotos = neu ? fotoSammler($('fFotos')) : [];
  kameraBlockStarten(e);
  if (!neu) $('fGast').value = e.fuerGaeste ? 'ja' : 'nein';
  positionsWahlStarten(neu ? (kartenPos ? { manuell: kartenPos } : null) : { lat: e.lat, lon: e.lon });
  if (!neu) $('btnAbbauen').onclick = async () => {
    if (!confirm(e.name + ' als abgebaut markieren? Sie verschwindet aus Karte und Listen (bleibt im Sheet).')) return;
    posWahl = null;
    await eintragen('update', { id: e.id, status: 'abgebaut', text: 'abgebaut' }, 'Als abgebaut markiert');
    schliesseSeiten();
  };
}

/* ================= Detail ================= */
async function detail(id) {
  const e = await idb.get('einrichtungen', id);
  if (!e) return;
  formZurueck = null;
  if (istGast()) return detailGast(e);
  const s = status(e), a = artInfo(e.art);
  const fotos = (e.fotoLokal && e.fotoLokal.length ? e.fotoLokal : (e.fotoIds || []).map(thumb));
  const mz = massnahmenFuer(e).map(m => {
    const l = e.massnahmen && e.massnahmen[m.name];
    const t = l ? tageSeit(l.datum) : null;
    const farbe = !hatIntervall(m) ? '#999' : massnahmeOffen(m, l) ? AMPEL.gelb : (!m.jahr && t > m.tage * 0.85 ? AMPEL.orange : AMPEL.gruen);
    return `<tr><td><span class="dot" style="background:${farbe}"></span>${esc(m.name)}${m.jahr ? ' <span class="meta">(jedes Jahr)</span>' : m.tage ? ` <span class="meta">(alle ${m.tage} T.)</span>` : ''}</td>
      <td>${l ? fmtTag(l.datum) + '<br><span class="meta">' + (t === 0 ? 'heute' : 'vor ' + t + ' T.') + ' · ' + esc(l.von) + '</span>' : '<span class="meta">noch nie</span>'}</td></tr>`;
  }).join('');
  const np = s.np;
  $('detailInhalt').innerHTML = `
    <h2>${esc(e.name)}</h2>
    <div class="meta">${esc(e.nr)} · ${esc(e.art)}${e.baujahr ? ' · Baujahr ' + esc(e.baujahr) : ''}${e.pending ? ' · <b>noch nicht synchronisiert</b>' : ''}</div>
    <div style="margin-top:8px"><span class="badge b-${s.ampel}">${AMPEL_TEXT[s.ampel]}</span></div>
    ${s.gruende.length ? `<ul class="gruende">${s.gruende.map(g => `<li>${esc(g)}</li>`).join('')}</ul>` : ''}
    ${e.zustand === 'gesperrt' ? '<div class="gesperrt-warnung">⚠ GESPERRT – nicht besteigen</div>' : ''}
    <div class="karte">
      <b>Zustand:</b> ${esc(e.zustand || 'in Ordnung')}${e.mangel ? ' – ' + esc(e.mangel) : ''}<br>
      ${a.pruefMonate ? `<b>UVV-Prüfung:</b> ${e.letztePruefung ? 'zuletzt ' + fmtTag(e.letztePruefung) : 'noch nie'} · nächste ${np && np.getTime() ? fmtTag(np) : 'jetzt'}` : '<span class="meta">Keine UVV-Prüfpflicht hinterlegt</span>'}
      ${e.fuerGaeste ? '<br><span class="meta">Für Jagdgäste sichtbar</span>' : ''}
    </div>
    ${e.lat == null ? '<div class="hinweis">Noch keine Position. ' + (istLeitung() ? 'Über „Bearbeiten“ setzen.' : 'Die Leitung kann sie setzen.') + '</div>'
      : `<button class="knopf braun" id="btnFuehren" style="width:100%;margin-top:12px">🧭 Hinführen · ${esc(entfernungText(e) || 'Luftlinie')}</button>`}
    <div class="knopfgitter">
      <button class="knopf primaer breit" id="btnMassnahme">✔ Maßnahme eintragen</button>
      ${a.pruefMonate ? '<button class="knopf sekundaer" id="btnPruefung">🔍 UVV-Prüfung</button>' : ''}
      <button class="knopf warn" id="btnMangel">⚠ Mangel melden</button>
      ${!a.pruefMonate && e.zustand !== 'in Ordnung' ? '<button class="knopf sekundaer" id="btnBehoben">✅ Behoben</button>' : ''}
      <button class="knopf sekundaer" id="btnFotos">📷 Fotos</button>
      ${istLeitung() ? '<button class="knopf sekundaer" id="btnBearbeiten">✏️ Bearbeiten</button>' : ''}
    </div>
    ${kameraKarte(e)}
    ${mz ? `<label class="feld">Maßnahmen</label><div class="karte" style="padding:2px 10px"><table class="mtab">${mz}</table></div>` : ''}
    ${e.notiz ? `<label class="feld">Notiz</label><div class="karte">${esc(e.notiz)}</div>` : ''}
    ${fotos.length ? '<label class="feld">Fotos</label>' + fotoGalerie(fotos) : ''}
    <label class="feld">Verlauf</label>
    <ul class="verlauf">${(e.verlauf || []).slice().reverse().map(verlaufZeile).join('') || '<li>–</li>'}</ul>
    ${e.lat != null ? `<p><a href="https://www.google.com/maps/search/?api=1&query=${e.lat},${e.lon}" target="_blank">In Google Maps öffnen</a> · <span class="meta">${e.lat.toFixed(6)}, ${e.lon.toFixed(6)}${e.quelle ? ' · ' + esc(e.quelle) : ''}</span></p>` : ''}`;
  if ($('btnFuehren')) $('btnFuehren').onclick = () => fuehrungStarten(e);
  $('btnMassnahme').onclick = () => formMassnahme(e);
  if ($('btnGurt')) $('btnGurt').onclick = () => formMassnahme(e, gurtMassnahme(e.art).name);
  if ($('btnPruefung')) $('btnPruefung').onclick = () => formPruefung(e);
  $('btnMangel').onclick = () => formMangel(e);
  if ($('btnBehoben')) $('btnBehoben').onclick = () => formBehoben(e);
  $('btnFotos').onclick = () => formFotos(e);
  if ($('btnBearbeiten')) $('btnBearbeiten').onclick = () => formEinrichtung(e);
  oeffneSeite('seiteDetail');
  $('seiteDetail').scrollTop = 0;
}

function verlaufZeile(v) {
  const typen = { angelegt: 'Angelegt', geaendert: 'Geändert', abgebaut: 'Abgebaut', massnahme: 'Maßnahme', pruefung: 'UVV-Prüfung', mangel: 'Mangel', behoben: 'Behoben', foto: 'Fotos', update: 'Geändert' };
  const teile = [];
  if (v.massnahmen && v.massnahmen.length) teile.push(v.massnahmen.map(esc).join(', '));
  if (v.ergebnis && v.typ !== 'massnahme') teile.push('<b>' + esc(v.ergebnis) + '</b>');
  if (v.text) teile.push('„' + esc(v.text) + '“');
  if (v.stunden) teile.push(esc(v.stunden) + ' h');
  if (v.material) teile.push(esc(v.material) + ' €');
  const fotos = (v.fotoLokal && v.fotoLokal.length ? v.fotoLokal : (v.fotoIds || []).map(thumb));
  return `<li>${fmtDatum(v.datum)} · <b>${typen[v.typ] || esc(v.typ)}</b> · ${esc(v.von)}${teile.length ? '<br>' + teile.join(' · ') : ''}${fotoGalerie(fotos)}</li>`;
}

/* ================= Formulare: Maßnahme, Prüfung, Mangel, Behoben, Fotos ================= */
function datumFeld() { return `<label class="feld">Datum</label><input type="date" id="fDatum" value="${heuteISO()}" max="${heuteISO()}">`; }

function formMassnahme(e, vorwahl) {
  const liste = massnahmenFuer(e);
  formZurueck = () => detail(e.id);
  formOeffnen(`
    <h2>Maßnahme eintragen</h2><div class="meta">${esc(e.name)} · ${esc(e.nr)}</div>
    <label class="feld">Was wurde gemacht?</label>
    ${liste.length ? `<div class="chips" id="fMass">${liste.map(m => {
      const l = e.massnahmen && e.massnahmen[m.name];
      return `<label><input type="checkbox" value="${esc(m.name)}" ${m.name === vorwahl ? 'checked' : ''}>${esc(m.name)}${l ? ` <span class="meta">· ${fmtTag(l.datum)}</span>` : ''}</label>`;
    }).join('')}</div>` : '<div class="hinweis">Für diese Art sind keine Maßnahmen hinterlegt (Blatt „Massnahmen“).</div>'}
    ${datumFeld()}
    <div class="reihe">
      <div><label class="feld">Stunden (optional)</label><input type="text" id="fStunden" inputmode="decimal" placeholder="z. B. 1,5"></div>
      ${istLeitung() ? '<div><label class="feld">Material € (optional)</label><input type="text" id="fMaterial" inputmode="decimal" placeholder="z. B. 12,90"></div>' : ''}
    </div>
    <label class="feld">Notiz (optional)</label>
    <textarea id="fText" placeholder="z. B. Wespenfrei-Spray in alle Ritzen, Netz Ostseite neu gespannt"></textarea>
    <label class="feld">Fotos</label><div id="fFotos"></div>
  `, async () => {
    const m = [...document.querySelectorAll('#fMass input:checked')].map(i => i.value);
    if (!m.length) fehler('Bitte mindestens eine Maßnahme antippen');
    const zahl = (v, n) => { if (!v.trim()) return ''; const z = Number(v.replace(',', '.')); if (!isFinite(z) || z < 0) fehler(n + ': bitte eine Zahl eintragen'); return z; };
    const d = { id: e.id, massnahmen: m, datum: datumAusFeld($('fDatum').value), stunden: zahl($('fStunden').value, 'Stunden'),
      text: $('fText').value.trim(), fotos: fotos.slice() };
    if (istLeitung()) d.material = zahl($('fMaterial').value, 'Material');
    await eintragen('massnahme', d, m.length + ' Maßnahme(n) eingetragen ✔');
    detail(e.id);
  });
  const fotos = fotoSammler($('fFotos'));
}

function formPruefung(e) {
  const pp = konfig().pruefpunkte;
  formZurueck = () => detail(e.id);
  formOeffnen(`
    <h2>UVV-Prüfung</h2><div class="meta">${esc(e.name)} · ${esc(e.nr)} · alle Punkte beantworten</div>
    <button type="button" class="knopf sekundaer klein" id="btnAlleOk" style="margin-top:10px">Alle Punkte „ok“</button>
    <div style="margin-top:10px">${pp.map((p, i) => `
      <div class="punkt"><div class="frage">${i + 1}. ${esc(p)}</div>
        <div class="chips">${['ok', 'Mangel', 'entfällt'].map(w => `<label><input type="radio" name="pp${i}" value="${w}">${w}</label>`).join('')}</div></div>`).join('')}</div>
    <label class="feld">Ergebnis</label>
    <div class="chips" id="fErg">${['in Ordnung', 'Mangel', 'gesperrt'].map(w => `<label><input type="radio" name="erg" value="${w}">${w}</label>`).join('')}</div>
    <label class="feld">Mangel beschreiben</label>
    <textarea id="fText" placeholder="Pflicht bei Mangel oder gesperrt"></textarea>
    ${datumFeld()}
    <label class="feld">Fotos</label><div id="fFotos"></div>
    <div class="meta" style="margin-top:12px">Die Prüfpunkte sind ein Vorschlag (Blatt „Pruefpunkte“). UVV Jagd: mindestens jährlich und vor jeder Benutzung prüfen.</div>
  `, async () => {
    const punkte = {};
    pp.forEach((p, i) => { const r = document.querySelector(`input[name=pp${i}]:checked`); if (r) punkte[p] = r.value; });
    if (Object.keys(punkte).length < pp.length) fehler('Bitte alle Prüfpunkte beantworten');
    const erg = (document.querySelector('input[name=erg]:checked') || {}).value;
    if (!erg) fehler('Bitte ein Ergebnis wählen');
    if (erg === 'in Ordnung' && Object.values(punkte).includes('Mangel')) fehler('Ein Punkt hat einen Mangel – bitte „Mangel“ oder „gesperrt“ wählen');
    const text = $('fText').value.trim();
    if (erg !== 'in Ordnung' && !text) fehler('Bitte den Mangel beschreiben');
    await eintragen('pruefung', { id: e.id, punkte, ergebnis: erg, text, datum: datumAusFeld($('fDatum').value), fotos: fotos.slice() }, 'Prüfung gespeichert ✔');
    detail(e.id);
  });
  const fotos = fotoSammler($('fFotos'));
  $('btnAlleOk').onclick = () => pp.forEach((p, i) => { document.querySelector(`input[name=pp${i}][value=ok]`).checked = true; });
}

function formMangel(e) {
  formZurueck = () => detail(e.id);
  formOeffnen(`
    <h2>Mangel melden</h2><div class="meta">${esc(e.name)} · ${esc(e.nr)}</div>
    <label class="feld">Wie schlimm?</label>
    <div class="chips"><label><input type="radio" name="erg" value="Mangel" checked>Mangel – noch nutzbar</label><label><input type="radio" name="erg" value="gesperrt">Gesperrt – nicht besteigen</label></div>
    <label class="feld">Was ist kaputt?</label>
    <textarea id="fText" placeholder="z. B. Sprosse 4 locker, Tarnnetz zerrissen"></textarea>
    <label class="feld">Fotos</label><div id="fFotos"></div>
    <div class="meta" style="margin-top:12px">${artInfo(e.art).pruefMonate ? 'Aufgehoben wird ein Mangel bei dieser Art nur durch eine vollständige UVV-Prüfung.' : 'Ist es repariert, in den Details „Behoben“ antippen.'}</div>
  `, async () => {
    const text = $('fText').value.trim();
    if (!text) fehler('Bitte kurz beschreiben, was kaputt ist');
    await eintragen('mangel', { id: e.id, ergebnis: document.querySelector('input[name=erg]:checked').value, text, fotos: fotos.slice() }, 'Mangel gemeldet');
    detail(e.id);
  });
  const fotos = fotoSammler($('fFotos'));
}

function formBehoben(e) {
  formZurueck = () => detail(e.id);
  formOeffnen(`
    <h2>Behoben</h2><div class="meta">${esc(e.name)} · bisher: ${esc(e.mangel || e.zustand)}</div>
    <label class="feld">Was wurde gemacht? (optional)</label><textarea id="fText"></textarea>
    <label class="feld">Fotos</label><div id="fFotos"></div>
  `, async () => {
    await eintragen('behoben', { id: e.id, text: $('fText').value.trim(), fotos: fotos.slice() }, 'Als behoben gespeichert ✔');
    detail(e.id);
  });
  const fotos = fotoSammler($('fFotos'));
}

function formFotos(e) {
  formZurueck = () => detail(e.id);
  formOeffnen(`
    <h2>Fotos hinzufügen</h2><div class="meta">${esc(e.name)} · ${esc(e.nr)}</div>
    <label class="feld">Fotos</label><div id="fFotos"></div>
    <label class="feld">Bemerkung (optional)</label><textarea id="fText" placeholder="z. B. Blick vom Sitz nach Westen"></textarea>
  `, async () => {
    if (!fotos.length) fehler('Bitte mindestens ein Foto wählen');
    await eintragen('fotos', { id: e.id, fotos: fotos.slice(), text: $('fText').value.trim() }, fotos.length + ' Foto(s) gespeichert ✔');
    detail(e.id);
  });
  const fotos = fotoSammler($('fFotos'));
}

/* ================= Gast-Ansicht ================= */
function detailGast(e) {
  const g = gastInfo();
  $('detailInhalt').innerHTML = `
    <h2>${esc(e.name)}</h2>
    <div class="meta">${esc(e.nr)} · ${esc(e.art)}</div>
    ${e.meinStand ? `<div class="meinstand">🎯 Dein Stand${g.jagd ? ' für ' + esc(g.jagd) : ''}</div>` : ''}
    ${e.zustand === 'gesperrt' ? '<div class="gesperrt-warnung">⚠ GESPERRT – nicht besteigen</div>' : ''}
    <button class="knopf braun" id="btnFuehren" style="width:100%;margin-top:14px">🧭 Hinführen · ${esc(entfernungText(e) || 'Luftlinie')}</button>
    <p><a href="https://www.google.com/maps/search/?api=1&query=${e.lat},${e.lon}" target="_blank">In Google Maps öffnen</a> · <span class="meta">${e.lat.toFixed(6)}, ${e.lon.toFixed(6)}</span></p>
    <div class="hinweis">Vor dem Besteigen selbst kurz auf sicheren Zustand prüfen. Wege und Grenzen sind auf der Karte eingezeichnet (Ebenen-Symbol oben rechts).</div>`;
  $('btnFuehren').onclick = () => fuehrungStarten(e);
  oeffneSeite('seiteDetail');
}

async function meinStandOeffnen() {
  const s = (await idb.all('einrichtungen')).find(e => e.meinStand);
  if (!s) { toast('Dein Stand ist (noch) nicht geladen – bitte mit Netz öffnen', 4000); return; }
  map.setView([s.lat, s.lon], Math.max(map.getZoom(), 16));
  detail(s.id);
}

// Gast: beim ersten Laden direkt den zugeteilten Stand zeigen
let gastGezeigt = false;
function gastStart() {
  if (!istGast() || gastGezeigt || document.querySelector('.seite.offen')) return;
  gastGezeigt = true;
  if (gastInfo().standNr) meinStandOeffnen();
}

/* ================= Übersicht / Liste ================= */
let listeFilter = ls.get('listeFilter') || 'handeln';

async function liste() {
  const gesamt = (await idb.all('einrichtungen')).filter(e => !e.abgebaut);
  const alle = gesamt.filter(artSichtbar);
  let gefiltert;
  if (istGast()) {
    $('listeTitel').textContent = 'Sitze';
    $('listeFilter').innerHTML = '';
    gefiltert = alle.slice();
  } else {
    const k = konfig();
    const filter = [['handeln', 'Zu erledigen'], ['maengel', 'Mängel/gesperrt'], ['pruefung', 'UVV fällig'], ['ohnepos', 'Ohne Position'], ['alle', 'Alle']];
    const mass = k.massnahmen.filter(hatIntervall);
    if (!filter.some(f => f[0] === listeFilter) && !mass.some(m => 'm:' + m.name === listeFilter)) listeFilter = 'handeln';
    $('listeTitel').textContent = 'Übersicht';
    $('listeFilter').innerHTML = filter.map(([k2, l]) => `<button data-f="${esc(k2)}" class="${k2 === listeFilter ? 'an' : ''}">${esc(l)}</button>`).join('')
      + `<select id="filterMass" style="margin-top:4px"><option value="">Nach offener Maßnahme filtern …</option>${mass.map(m => `<option value="m:${esc(m.name)}" ${'m:' + m.name === listeFilter ? 'selected' : ''}>Offen: ${esc(m.name)}</option>`).join('')}</select>`;
    $('listeFilter').querySelectorAll('button').forEach(b => b.onclick = () => { listeFilter = b.dataset.f; ls.set('listeFilter', listeFilter); liste(); });
    $('filterMass').onchange = ev => { listeFilter = ev.target.value || 'handeln'; ls.set('listeFilter', listeFilter); liste(); };
    const f = listeFilter;
    gefiltert = alle.filter(e => {
      const s = status(e);
      if (f === 'handeln') return s.ampel !== 'gruen';
      if (f === 'maengel') return e.zustand && e.zustand !== 'in Ordnung';
      if (f === 'pruefung') return s.pruefFaellig;
      if (f === 'ohnepos') return e.lat == null;
      if (f.startsWith('m:')) return s.offen.includes(f.slice(2));
      return true;
    });
  }
  const rang = { rot: 0, orange: 1, gelb: 2, gruen: 3 };
  gefiltert.sort((a, b) => {
    if (istGast() && a.meinStand !== b.meinStand) return a.meinStand ? -1 : 1;
    const da = entfernungM(a), db = entfernungM(b);
    if (da && db) return da.d - db.d;
    if (!istGast()) { const r = rang[status(a).ampel] - rang[status(b).ampel]; if (r) return r; }
    return String(a.name).localeCompare(String(b.name), 'de');
  });
  const verborgen = gesamt.length - alle.length;
  $('listeInhalt').innerHTML = (verborgen ? `<div class="hinweis" style="margin:0 0 10px">${verborgen} Einrichtung(en) über „Anzeige“ ausgeblendet. <button class="knopf sekundaer klein" id="btnListeAlle" style="margin-top:6px">Alle Arten zeigen</button></div>` : '')
    + (!gefiltert.length ? '<p class="meta">Nichts in dieser Auswahl. 👍</p>'
    : `<p class="meta">${gefiltert.length} Einrichtung(en)${letztePos ? ' · nach Entfernung' : ''}</p>` + gefiltert.map(e => {
      const s = istGast() ? null : status(e);
      const farbe = istGast() ? (e.meinStand ? '#f2c94c' : e.zustand === 'gesperrt' ? AMPEL.rot : '#3b2f22') : AMPEL[s.ampel];
      const unter = istGast()
        ? [esc(e.art), e.meinStand ? '<b>Dein Stand</b>' : '', e.zustand === 'gesperrt' ? '<b style="color:#c0392b">gesperrt</b>' : ''].filter(Boolean).join(' · ')
        : [esc(e.nr) + ' · ' + esc(e.art), ...s.gruende.slice(0, 2).map(esc)].join('<br>');
      return `<div class="eintrag" data-id="${esc(e.id)}"><span class="kz" style="background:${farbe};${e.meinStand ? 'color:#3b2f22' : ''}">${esc(artInfo(e.art).kuerzel)}</span>
        <div class="txt"><b>${esc(e.name)}</b><span class="meta">${unter}</span></div><span class="dist">${esc(entfernungText(e))}</span></div>`;
    }).join(''));
  if ($('btnListeAlle')) $('btnListeAlle').onclick = () => artenAusSetzen([]);
  $('listeInhalt').querySelectorAll('.eintrag').forEach(el => el.onclick = async () => {
    const e = await idb.get('einrichtungen', el.dataset.id);
    if (e && e.lat != null) map.setView([e.lat, e.lon], Math.max(map.getZoom(), 17));
    detail(el.dataset.id);
  });
}

/* ================= Kompass-Führung ================= */
let kompass = null, kompassQuelle = '', kompassAn = false;
function kompassWert(roh) {
  const dreh = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
  const h = ((roh + dreh) % 360 + 360) % 360;
  if (kompass == null) { kompass = h; return; }
  const diff = ((h - kompass + 540) % 360) - 180;   // kürzester Winkel, sonst springt es bei 359° → 0°
  kompass = (kompass + diff * 0.25 + 360) % 360;
}
function onOrientIOS(ev) { if (ev.webkitCompassHeading == null) return; kompassQuelle = 'ios'; kompassWert(ev.webkitCompassHeading); }
function onOrientAbs(ev) {
  if (kompassQuelle === 'ios' || ev.alpha == null) return;
  if (ev.type === 'deviceorientation' && !ev.absolute) return;
  kompassQuelle = 'absolut'; kompassWert(360 - ev.alpha);
}
function kompassEinschalten() {
  if (kompassAn) return;
  kompassAn = true;
  window.addEventListener('deviceorientation', onOrientIOS, true);
  if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrientAbs, true);
  else window.addEventListener('deviceorientation', onOrientAbs, true);
}
async function kompassFreigeben() {
  kompassEinschalten();
  if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== 'granted') setTimeout(() => { if (fuehrung && kompass == null) toast('Kompass nicht freigegeben – Pfeil zeigt „oben = Norden“', 4500); }, 2000);
    } catch (e) { }
  }
}
function fuehrungStarten(e) {
  fuehrung = { e };
  $('fzTitel').textContent = 'Zu: ' + e.name;
  $('fzWarn').hidden = e.zustand !== 'gesperrt';
  kompassFreigeben();   // durch Antippen ausgelöst → iPhone darf fragen
  try { if (navigator.wakeLock) navigator.wakeLock.request('screen').then(l => { if (fuehrung) fuehrung.lock = l; }).catch(() => { }); } catch (err) { }
  oeffneSeite('seiteFuehren');
  fuehrungZeichnen();
}
function fuehrungEnde() { if (fuehrung && fuehrung.lock) try { fuehrung.lock.release(); } catch (e) { } fuehrung = null; }
$('btnKompassStart').onclick = kompassFreigeben;
$('btnFuehrenKarte').onclick = () => { const e = fuehrung && fuehrung.e; schliesseSeiten(); if (e) map.setView([e.lat, e.lon], Math.max(map.getZoom(), 16)); };
$('btnFuehrenDetail').onclick = () => { const e = fuehrung && fuehrung.e; fuehrungEnde(); if (e) detail(e.id); };

function fuehrungZeichnen() {
  if (!fuehrung) return;
  const z = fuehrung.e, e = entfernungM(z);
  $('btnKompassStart').hidden = kompass != null;
  if (!e) { $('fzDist').textContent = '–'; $('fzGenau').textContent = 'GPS wird gesucht …'; return; }
  const genau = Math.round(letztePos.coords.accuracy);
  $('fzDist').textContent = e.d < 1000 ? Math.round(e.d) + ' m' : (e.d / 1000).toFixed(2).replace('.', ',') + ' km';
  $('fzGenau').textContent = `GPS ± ${genau} m` + (z.genauigkeit ? ` · Ziel ± ${z.genauigkeit} m` : z.quelle === 'Karte' ? ' · Ziel auf Karte gesetzt' : '');
  $('fzZiel').textContent = winkelText(e.b);
  const da = e.d <= Math.max(8, Math.min(genau, 25));
  $('fzPfeil').classList.toggle('da', da);
  if (kompass != null) {
    $('fzHandy').textContent = winkelText(kompass);
    $('fzRing').style.transform = `rotate(${-kompass}deg)`;
    const rel = ((e.b - kompass + 540) % 360) - 180;
    $('fzPfeil').style.transform = `rotate(${rel}deg)`;
    $('fzHinweis').textContent = da ? '✔ Du bist da (im GPS-Umkreis)'
      : Math.abs(rel) <= 20 ? '⬆ Geradeaus' : Math.abs(rel) >= 160 ? '↩ Umdrehen'
      : rel > 0 ? `↻ Nach rechts drehen (${Math.round(rel)}°)` : `↺ Nach links drehen (${Math.round(-rel)}°)`;
  } else {
    $('fzHandy').textContent = 'kein Kompass';
    $('fzRing').style.transform = 'rotate(0deg)';
    $('fzPfeil').style.transform = `rotate(${e.b}deg)`;
    $('fzHinweis').textContent = da ? '✔ Du bist da (im GPS-Umkreis)' : 'Oben = Norden';
  }
}
setInterval(() => { if (fuehrung) fuehrungZeichnen(); }, 250);

/* ================= Offline-Karte ================= */
function kacheln(bounds, z) {
  const n = 2 ** z, r = Math.PI / 180;
  const x = lon => Math.floor((lon + 180) / 360 * n);
  const y = lat => Math.floor((1 - Math.log(Math.tan(lat * r) + 1 / Math.cos(lat * r)) / Math.PI) / 2 * n);
  const out = [];
  for (let xi = x(bounds.getWest()); xi <= x(bounds.getEast()); xi++)
    for (let yi = y(bounds.getNorth()); yi <= y(bounds.getSouth()); yi++) out.push([xi, yi, z]);
  return out;
}
$('btnOffline').onclick = async () => {
  schliesseSeiten();
  if (!navigator.serviceWorker || !navigator.serviceWorker.controller) { toast('Offline-Speicher noch nicht bereit – App einmal neu öffnen', 4000); return; }
  const b = map.getBounds();
  let l = [];
  for (let z = Math.max(12, map.getZoom() - 2); z <= 18; z++) l = l.concat(kacheln(b, z));
  const urls = l.flatMap(([x, y, z]) => [basemapUrl(x, y, z), dopUrl(x, y, z)]);
  if (urls.length > 6000) { alert(`Ausschnitt zu groß (${urls.length} Kacheln). Bitte weiter hineinzoomen und abschnittsweise speichern.`); return; }
  if (!confirm(`${urls.length} Kacheln (Karte + Luftbild, bis Zoom 18) herunterladen? Am besten im WLAN.`)) return;
  let fertig = 0, fehlerZahl = 0;
  const arbeiter = async () => {
    while (urls.length) {
      const u = urls.shift();
      try { await fetch(u, { mode: 'no-cors' }); } catch (e) { fehlerZahl++; }
      if (++fertig % 25 === 0) toast(`Lade Kacheln … ${fertig}`, 1500);
    }
  };
  await Promise.all(Array.from({ length: 6 }, arbeiter));
  toast(`Fertig: ${fertig - fehlerZahl} Kacheln offline gespeichert${fehlerZahl ? ', ' + fehlerZahl + ' Fehler' : ''}`, 4000);
};

/* ================= Menü & Statusleiste ================= */
function setNetz(z) {
  const el = $('netz');
  el.classList.toggle('off', z === false);
  el.textContent = z === 'sync' ? 'sync …' : z ? 'online' : 'offline';
}
$('btnSync').onclick = () => sync(true);
$('btnMenu').onclick = async () => {
  const ops = await idb.all('outbox');
  const fehl = ops.filter(o => o.fehler);
  const r = { leitung: 'Leitung', helfer: 'Helfer', gast: 'Jagdgast' }[rolle()] || '?';
  const g = gastInfo();
  $('btnVerwerfen').hidden = !fehl.length;
  $('menuInfo').innerHTML = `Angemeldet als <b>${esc(ls.get('name') || '?')}</b> (${r})<br>`
    + (istGast() ? `Jagd: ${esc(g.jagd || '–')}${g.standNr ? ' · Stand ' + esc(g.standNr) : ''}${g.gueltigBis ? '<br>Link gültig bis ' + fmtTag(g.gueltigBis) : ''}<br>` : '')
    + `Letzter Sync: ${fmtDatum(ls.get('letzterSync')) || 'noch nie'}<br>Ausstehend: ${ops.length}`
    + (ls.get('letzterFehler') ? `<br><span style="color:#a35a00">${esc(ls.get('letzterFehler'))}</span>` : '')
    + (fehl.length ? `<br><span style="color:#c0392b">Abgelehnt: ${fehl.map(o => esc(o.fehler)).join('; ')}</span>` : '');
  oeffneSeite('seiteMenu');
};
$('btnMenuZu').onclick = schliesseSeiten;
$('btnWege').onclick = () => { schliesseSeiten(); wegeLaden(true); grenzenLaden(true); };
$('btnVerwerfen').onclick = async () => {
  const fehl = (await idb.all('outbox')).filter(o => o.fehler);
  if (!confirm(fehl.length + ' abgelehnte Einträge endgültig verwerfen?')) return;
  for (const o of fehl) await idb.del('outbox', o.opKey);
  schliesseSeiten(); sync(true);
};
$('btnToken').onclick = async () => {
  const t = (prompt('Neuer Zugangscode (der Teil nach ?t= im Link):', '') || '').trim();
  if (!t || t === ls.get('token')) return;
  const offen = (await idb.all('outbox')).length;
  if (offen && !confirm(offen + ' Einträge sind noch nicht gesendet und gehen beim Wechsel verloren. Trotzdem wechseln?')) return;
  ls.set('token', t); ls.set('name', ''); ls.set('rolle', ''); ls.set('gast', '{}');
  await idb.replaceAll('outbox', []); await idb.replaceAll('einrichtungen', []);
  gastGezeigt = false; treffer = null; $('suche').value = ''; suchen(); artenAusSetzen([]); start();
};

/* ================= Start ================= */
async function start() {
  oberflaeche();
  await zeichnen();
  wegeLaden(false);
  grenzenLaden(false);
  if (!token()) { toast('Ohne Zugangscode kein Sync möglich', 4000); return; }
  sync();
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn(e));
if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
window.addEventListener('online', () => sync());
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
setInterval(() => { if (!document.hidden) sync(); }, CONFIG.SYNC_INTERVALL_MS);
start();
