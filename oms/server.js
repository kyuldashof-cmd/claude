/*
 * «Sotuv boʻlimi Namangan Sement» — umumiy bazali lokal server.
 * Hech qanday qoʻshimcha paket kerak emas: faqat Node.js.
 *
 * Ishga tushirish:  node server.js        (yoki «Ishga tushirish.bat» ni ikki marta bosing)
 * Port:             PORT=8080 (oʻzgartirish: set PORT=9000 && node server.js)
 *
 * Qanday ishlaydi: HTML fayl oʻzgartirilmaydi. Server sahifani berayotganda <head> ga
 * kichik «koʻprik» skript (/oms-bridge.js) qoʻshadi. U dasturdagi bulut baza interfeysini
 * (window.claude.use('db'), 'assets', 'user') shu kompyuterdagi serverga ulaydi.
 * Hamma maʼlumot data/db.json da, biriktirilgan fayllar data/files/ da saqlanadi.
 * Bir foydalanuvchi oʻzgartirsa, boshqalarning sahifasi darhol yangilanadi (SSE).
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const auth = require('./auth');

const ROOT = __dirname;
const STARTED = Date.now();
const PORT = +process.env.PORT || 8080;
const HTML_NAME = process.env.OMS_HTML || 'Sotuv boʻlimi Namangan Sement.html';
const DATA = process.env.OMS_DATA || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA, 'db.json');
const FILES = path.join(DATA, 'files');
const BACKUPS = path.join(DATA, 'backups');
const MAX_JSON = 25 * 1024 * 1024;   // bitta yozuv (masalan katta Excel importi)
const MAX_FILE = 16 * 1024 * 1024;   // biriktirilgan PDF / rasm
const COL_RE = /^[A-Za-z0-9_-]{1,64}$/, ID_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
// JS obyektining ichki nomlari kolleksiya yoki yozuv nomi boʻla olmaydi (aks holda server ichki obyektlarini buzib qoʻyish mumkin)
const BAD_KEY = ['__proto__', 'constructor', 'prototype'];
// «toString», «hasOwnProperty» kabi barcha ichki nomlar ham taqiqlanadi (ular bazada yozuv oʻrniga ichki funksiyaga tushib, yoʻqolib ketardi)
function okKey(s, re) { return re.test(s) && BAD_KEY.indexOf(s) < 0 && !(s in Object.prototype); }

for (const d of [DATA, FILES, BACKUPS]) fs.mkdirSync(d, {recursive: true});
auth.init(DATA);

/* ---------- baza: {kolleksiya: {id: maʼlumot}} ---------- */
let db = {};
// baza buzilgan boʻlsa boʻsh baza bilan ishlab ketilmaydi: buzilgan fayl saqlab qoʻyiladi va oxirgi kundalik zaxiradan tiklanadi
db = auth.loadJson(DB_FILE, 'db-', {});
// baza hech qachon toʻliq boʻsh boʻlmasin: aks holda dastur «Shu brauzerda saqlanmoqda» rejimiga oʻtib,
// kiritilgan maʼlumot serverga yozilmay qoladi. Shu belgi yozuv dasturga koʻrinmaydi va hech narsaga taʼsir qilmaydi.
function ensureMark() {
  if (!db.sozlamalar || !db.sozlamalar.server) { (db.sozlamalar || (db.sozlamalar = {})).server = {id: 'server', v: new Date().toISOString()}; return true; }
  return false;
}
/* Faylni xavfsiz yozish: avval vaqtinchalik faylga yoziladi va diskka majburan tushiriladi (fsync), keyin asl fayl bilan almashtiriladi.
 * Shunda yozish paytida tok oʻchsa ham asl fayl butun qoladi (eski yoki yangi holatda, lekin hech qachon boʻsh/buzilgan emas). */
function writeSafe(file, text) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
if (ensureMark()) { try { writeSafe(DB_FILE, JSON.stringify(db)); } catch (e) { /* keyin saqlanadi */ } }
/* ---------- uzoq muddatli ishlash: kundalik zaxira, jurnal, xatolarni yozish ----------
 * Server oylab toʻxtamasdan ishlashi mumkin, shuning uchun zaxira nusxa faqat ishga tushganda emas, har kuni olinadi. */
const LOG_FILE = path.join(DATA, 'server.log');
const KEEP_BACKUPS = 120;        // oxirgi ~4 oylik kundalik nusxalar saqlanadi
function logLine(s) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 5 * 1048576) fs.renameSync(LOG_FILE, LOG_FILE.replace(/\.log$/, '.old.log'));
    fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + s + '\n');
  } catch (e) { /* jurnal yozilmasa ham server ishlayveradi */ }
}
function localDay() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function dailyBackup() {
  try {
    const day = localDay(), bk = path.join(BACKUPS, 'db-' + day + '.json');
    if (fs.existsSync(DB_FILE) && !fs.existsSync(bk)) {
      if (typeof saveTimer !== 'undefined' && saveTimer) saveNow();
      fs.copyFileSync(DB_FILE, bk);
      const uf = path.join(DATA, 'users.json'); if (fs.existsSync(uf)) fs.copyFileSync(uf, path.join(BACKUPS, 'users-' + day + '.json'));
      logLine('Zaxira nusxa olindi: ' + path.basename(bk));
    }
    // eski nusxalar: oxirgi KEEP_BACKUPS kunlik qoladi
    ['db-', 'users-'].forEach(function (pre) {
      const list = fs.readdirSync(BACKUPS).filter(function (f) { return f.indexOf(pre) === 0 && /\.json$/.test(f); }).sort();
      list.slice(0, Math.max(0, list.length - KEEP_BACKUPS)).forEach(function (f) { try { fs.unlinkSync(path.join(BACKUPS, f)); } catch (e) { /* */ } });
    });
  } catch (e) { logLine('Zaxira nusxa olinmadi: ' + e.message); }
  hourlyBackup();
}
/* Soatlik zaxira: backups/soatlik/db-YYYY-MM-DD-HH.json, oxirgi 72 soat (3 kun) saqlanadi.
 * Baza buzilsa, kunlik zaxiradan emas, eng koʻpi bilan 1 soat oldingi holatdan tiklash mumkin. */
const HOURLY = path.join(BACKUPS, 'soatlik');
const KEEP_HOURLY = 72;
function hourlyBackup() {
  try {
    fs.mkdirSync(HOURLY, {recursive: true});
    const d = new Date(), hr = localDay() + '-' + String(d.getHours()).padStart(2, '0'), bk = path.join(HOURLY, 'db-' + hr + '.json');
    if (fs.existsSync(DB_FILE) && !fs.existsSync(bk)) {
      if (typeof saveTimer !== 'undefined' && saveTimer) saveNow();
      fs.copyFileSync(DB_FILE, bk);
    }
    const list = fs.readdirSync(HOURLY).filter(function (f) { return /^db-.*\.json$/.test(f); }).sort();
    list.slice(0, Math.max(0, list.length - KEEP_HOURLY)).forEach(function (f) { try { fs.unlinkSync(path.join(HOURLY, f)); } catch (e) { /* */ } });
  } catch (e) { logLine('Soatlik zaxira olinmadi: ' + e.message); }
}

/* ---------- hech narsa yoʻqolmasin: jurnal + arxiv ----------
 * journal/YYYY-MM.jsonl — har bir oʻzgarish (kim, qachon, oldingi va yangi holat) qoʻshib boriladi, hech qachon oʻchirilmaydi.
 * arxiv.json — dasturda oʻchirilgan yozuvlar; /arxiv sahifasidan qayta tiklash mumkin. */
const JOURNAL = path.join(DATA, 'journal');
const ARXIV_FILE = path.join(DATA, 'arxiv.json');
fs.mkdirSync(JOURNAL, {recursive: true});
let arxiv = {};
arxiv = auth.loadJson(ARXIV_FILE, 'arxiv-', {});
// Har bir yozuv jurnalga diskka toʻliq tushirilib (fsync) yoziladi — xodimga «saqlandi» javobi shundan KEYIN beriladi.
// Tok oʻchsa ham kiritilgan oʻzgarish jurnalda qoladi va server qayta yonganda bazaga tiklanadi (pastdagi replayJournal).
function journal(rec) {
  try {
    const fd = fs.openSync(path.join(JOURNAL, new Date().toISOString().slice(0, 7) + '.jsonl'), 'a');
    try { fs.writeSync(fd, JSON.stringify(rec) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (e) { console.error('Jurnalga yozib boʻlmadi:', e.message); }
}
/* Tok oʻchgandan keyin tiklash: db.json oxirgi marta saqlangandan keyingi jurnal yozuvlari bazaga qayta qoʻllanadi.
 * Yozuvlar tartib bilan qoʻllanadi, shuning uchun bir yozuv ikki marta qoʻllansa ham natija bir xil boʻladi. */
function replayJournal() {
  let since = 0; try { since = fs.statSync(DB_FILE).mtimeMs - 10000; } catch (e) { since = 0; }
  const now = new Date(), months = [new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)), now].map(function (d) { return d.toISOString().slice(0, 7); });
  let n = 0;
  months.forEach(function (m) {
    let txt = ''; try { txt = fs.readFileSync(path.join(JOURNAL, m + '.jsonl'), 'utf8'); } catch (e) { return; }
    txt.split('\n').forEach(function (line) {
      if (!line) return; let r; try { r = JSON.parse(line); } catch (e) { return; }   // tok oʻchganda chala yozilgan oxirgi qator tashlab ketiladi
      if (!r || !r.t || Date.parse(r.t) < since || !okKey(String(r.col || ''), COL_RE) || !okKey(String(r.id || ''), ID_RE)) return;
      if (r.op === 'new' || r.op === 'edit' || r.op === 'restore') { if (r.after && typeof r.after === 'object') { (db[r.col] || (db[r.col] = {}))[r.id] = r.after; n++; } }
      else if (r.op === 'del') { if (db[r.col] && db[r.col][r.id]) { delete db[r.col][r.id]; n++; } }
    });
  });
  if (n) { try { writeSafe(DB_FILE, JSON.stringify(db)); } catch (e) { /* saveNow keyin qayta urinadi */ } logLine('Jurnaldan tiklandi: ' + n + ' ta oʻzgarish (server toʻsatdan toʻxtagan yoki tok oʻchgan).'); }
}
replayJournal();
function saveArxiv() {
  try { writeSafe(ARXIV_FILE, JSON.stringify(arxiv)); }
  catch (e) { console.error('Arxivni saqlab boʻlmadi:', e.message); }
}

let saveTimer = null, saveFirst = 0;
// koʻp yozuv ketma-ket kelsa ham (import) saqlash 2 soniyadan ortiq kechiktirilmaydi
function saveSoon() {
  clearTimeout(saveTimer);
  if (!saveFirst) saveFirst = Date.now();
  saveTimer = setTimeout(saveNow, Date.now() - saveFirst > 2000 ? 0 : 250);
}
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  saveFirst = 0;
  try { writeSafe(DB_FILE, JSON.stringify(db)); }
  // fayl band boʻlsa (antivirus, zaxira nusxa) — 1 soniyadan keyin qayta urinadi
  catch (e) { logLine('Bazani saqlab boʻlmadi: ' + e.message); if (!saveTimer) saveTimer = setTimeout(saveNow, 1000); }
}

/* ---------- foydalanuvchi uchun «faqat qoʻshish» qoidasi ----------
 * Oddiy foydalanuvchi mavjud yozuvga faqat yangi maʼlumot qoʻsha oladi (boʻsh maydonni toʻldirish, roʻyxatga qator qoʻshish).
 * Avval toʻldirilgan qiymatni oʻzgartirish yoki oʻchirish — faqat administrator. */
function isEmpty(v) { return v == null || v === '' || v === false || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length); }
function additive(b, a) {
  if (isEmpty(b)) return true;
  if (Array.isArray(b)) return Array.isArray(a) && a.length >= b.length && b.every(function (x, i) { return additive(x, a[i]); });
  if (typeof b === 'object') {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
    return Object.keys(b).every(function (k) { return k === 'v' || additive(b[k], a[k]); });
  }
  return b === a;
}

/* ---------- foydalanuvchi ruxsatlari: kolleksiya → boʻlim ---------- */
const COL_SEC = {shartnomalar: 'shartnomalar', ishonchnomalar: 'ishonchnomalar', zayavkalar: 'zayavkalar', realizatsiya_import: 'realizatsiya',
  dilerlar: 'dilerlar', mahsulotlar: 'mahsulotlar', tolovlar: 'vypiska', sozlamalar: 'realizatsiya'};
// dastur ishlatadigan boʻlimlar; administrator boʻlmagan foydalanuvchi bazada yoʻq yangi nomli boʻlim ocha olmaydi (diskni toʻldirib yuborishning oldi olinadi)
const KNOWN_COL = Object.assign({jurnal: 1}, COL_SEC);
// zayavkaning ish jarayoni bosqichlari (sotib oluvchi ularni oʻzgartira olmaydi)
const STEP_KEYS = ['shartnomaId', 'shV', 'ish', 'ttn', 'hf', 'didox', 'birja'];
function sameVal(a, b) { return (isEmpty(a) && isEmpty(b)) || JSON.stringify(a) === JSON.stringify(b); }
function nextRaqam() { const z = db.zayavkalar || {}; return Object.keys(z).reduce(function (m, k) { return Math.max(m, +z[k].raqam || 0); }, 1000) + 1; }
function raqamBand(n, id) { const z = db.zayavkalar || {}; n = +n; return !n || Object.keys(z).some(function (k) { return k !== id && +z[k].raqam === n; }); }
function perm(me, col, kind) {
  if (me.rol === 'admin' || me.rol === 'owner') return true;
  const h = auth.huquq(me); if (!h) return false;
  const sec = COL_SEC[col]; return !!sec && h[kind].indexOf(sec) >= 0;
}

/* ---------- sotib oluvchi (diler) koʻradigan maʼlumot ----------
 * Faqat oʻz kompaniyasi: oʻz kartochkasi, mahsulotlar, oʻz shartnomalari, ishonchnomalari va zayavkalari. Boshqalarniki yuborilmaydi. */
function dilerSees(dilerId, col, doc, id) {
  if (!dilerId) return col === 'mahsulotlar';
  if (col === 'mahsulotlar') return true;
  if (col === 'sozlamalar') return id === 'server';
  if (!doc) { const cur = db[col] && db[col][id]; return !!cur && dilerSees(dilerId, col, cur, id); }
  if (col === 'dilerlar') return doc.id === dilerId || id === dilerId;
  if (col === 'shartnomalar' || col === 'zayavkalar') return doc.dilerId === dilerId;
  if (col === 'ishonchnomalar') { const c = db.shartnomalar && db.shartnomalar[doc.shartnomaId]; return !!c && c.dilerId === dilerId; }
  return false;
}
function dilerView(dilerId) {
  const out = {};
  Object.keys(db).forEach(function (col) {
    Object.keys(db[col]).forEach(function (id) { if (dilerSees(dilerId, col, db[col][id], id)) (out[col] || (out[col] = {}))[id] = db[col][id]; });
  });
  if (!out.sozlamalar) out.sozlamalar = {server: {id: 'server'}};
  return out;
}
/* ---------- jonli yangilanishlar (Server-Sent Events) ---------- */
const clients = new Set();
/* ---------- kim tizimda: sahifa ochilganda «onlayn», hammasi yopilgach 45 soniyadan keyin «oflayn» ---------- */
const offTimers = {}, onNow = {};
function presence(res, open) {
  const uid = res.__uid; if (!uid || res.__owner) return;   // owner yashirin: onlayn holati va seanslari jurnalga yozilmaydi
  let n = 0; for (const r of clients) if (r.__uid === uid) n++;
  if (open) {
    if (offTimers[uid]) { clearTimeout(offTimers[uid]); delete offTimers[uid]; return; }   // sahifa yangilandi — seans davom etadi
    if (!n && !onNow[uid]) { onNow[uid] = 1; journal({t: new Date().toISOString(), ip: res.__ip, kim: res.__login, op: 'online', col: 'kirish', id: ''}); }
  } else if (!n) {
    offTimers[uid] = setTimeout(function () {
      delete offTimers[uid];
      let m = 0; for (const r of clients) if (r.__uid === uid) m++;
      if (!m && onNow[uid]) { delete onNow[uid]; journal({t: new Date(Date.now() - 45000).toISOString(), ip: res.__ip, kim: res.__login, op: 'offline', col: 'kirish', id: ''}); }
    }, 45000);
  }
}
function online() {
 const m = {}; for (const res of clients) if (res.__uid && !res.__owner) m[res.__uid] = (m[res.__uid] || 0) + 1; return m; }
function broadcast(msg, was) {
  const line = 'data: ' + JSON.stringify(msg) + '\n\n';
  for (const res of clients) {
    // sotib oluvchiga faqat oʻz kompaniyasiga tegishli yozuvlar yuboriladi
    if (res.__diler != null && !dilerSees(res.__diler, msg.col, msg.data || was, msg.id)) continue;
    try { res.write(line); } catch (e) { clients.delete(res); }
  }
}
setInterval(function () { for (const res of clients) { try { res.write(': ping\n\n'); } catch (e) { clients.delete(res); } } }, 25000);

/* ---------- yordamchilar ---------- */
function isLocal(req) {
  const a = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1';
}
function who(req) { return (req.socket.remoteAddress || '').replace(/^::ffff:/, ''); }

/* ---------- IP himoyasi: dastur faqat ruxsat etilgan tarmoqdan (ofisdan) ochiladi ----------
 * data/ip-ruxsat.json: {yoqilgan: true, royxat: ['192.168.88.0/24', '192.168.88.15', '10.0.0.*']}
 * Server kompyuterining oʻzi (localhost) har doim kira oladi — administrator oʻzini butunlay qulflab qoʻya olmaydi. */
const IP_FILE = path.join(DATA, 'ip-ruxsat.json');
function ip4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s || '').trim()); if (!m) return null;
  const a = m.slice(1).map(Number); if (a.some(function (x) { return x > 255; })) return null;
  return ((a[0] << 24) >>> 0) + (a[1] << 16) + (a[2] << 8) + a[3];
}
// qoida: bitta IP, CIDR (192.168.88.0/24) yoki yulduzcha (192.168.88.*, 192.168.*.*) — {base, mask} yoki null
function ipRule(r) {
  r = String(r || '').trim(); let bits = 32, m;
  if ((m = /^(.+)\/(\d{1,2})$/.exec(r))) { bits = +m[2]; r = m[1]; if (bits > 32) return null; }
  else if (/\*/.test(r)) { const p = r.split('.'); if (p.length !== 4) return null; const k = p.indexOf('*'); if (k < 1 || p.slice(k).some(function (x) { return x !== '*'; })) return null; bits = k * 8; r = p.map(function (x) { return x === '*' ? '0' : x; }).join('.'); }
  const n = ip4(r); if (n == null) return null;
  const mask = bits ? (0xFFFFFFFF << (32 - bits)) >>> 0 : 0;
  return {base: (n & mask) >>> 0, mask: mask};
}
function ipDefault() {
  const nets = lanIPs().filter(function (ip) { return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip); }).map(function (ip) { return ip.split('.').slice(0, 3).join('.') + '.0/24'; });
  return {yoqilgan: nets.length > 0, royxat: nets.filter(function (v, i, a) { return a.indexOf(v) === i; })};
}
let IPCFG = null;
try { IPCFG = JSON.parse(fs.readFileSync(IP_FILE, 'utf8')); } catch (e) { IPCFG = null; }
if (!IPCFG || !Array.isArray(IPCFG.royxat)) { IPCFG = ipDefault(); try { fs.writeFileSync(IP_FILE, JSON.stringify(IPCFG, null, 2)); } catch (e) { /* keyin saqlanadi */ } logLine('IP himoyasi yoqildi: ' + IPCFG.royxat.join(', ')); }
function ipOk(ip, cfg) {
  cfg = cfg || IPCFG;
  if (ip === '127.0.0.1' || ip === '::1' || !cfg.yoqilgan) return true;
  const n = ip4(ip); if (n == null) return false;
  return cfg.royxat.some(function (r) { const q = ipRule(r); return q && ((n & q.mask) >>> 0) === q.base; });
}
// rad etilgan urinishlar (administrator «Tizim» boʻlimida koʻradi); har IP jurnalga 10 daqiqada bir marta yoziladi
const IP_DENIED = {};
function ipDenied(ip, p) {
  const r = IP_DENIED[ip] || (IP_DENIED[ip] = {ip: ip, n: 0, t: '', logged: 0});
  r.n++; r.t = new Date().toISOString(); r.p = String(p).slice(0, 80);
  if (Date.now() - r.logged > 600000) { r.logged = Date.now(); logLine('IP himoyasi: ruxsat etilmagan manzildan kirish urinishi rad etildi — ' + ip + ' ' + r.p); }
  const keys = Object.keys(IP_DENIED); if (keys.length > 200) delete IP_DENIED[keys.sort(function (a, b) { return IP_DENIED[a].t < IP_DENIED[b].t ? -1 : 1; })[0]];
}
const IP_PAGE = '<!DOCTYPE html><html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>403</title>' +
  '<style>body{font:15px/1.6 system-ui,Segoe UI,Arial,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6fb;color:#0f1a33}main{max-width:520px;padding:32px;background:#fff;border:1px solid #e5e9f2;border-radius:14px}h1{font-size:20px;margin:0 0 12px}p{margin:0 0 10px;color:#41506f}code{background:#f1f3f9;padding:2px 6px;border-radius:6px}</style></head><body><main>' +
  '<h1>Kirish taqiqlangan · Кириш тақиқланган · Доступ запрещён</h1>' +
  '<p>Bu dastur faqat ofis tarmogʻidan ochiladi.</p><p>Бу дастур фақат офис тармоғидан очилади.</p><p>Программа доступна только из сети офиса.</p><p>IP: <code>{IP}</code></p></main></body></html>';

/* ---------- /arxiv: oʻchirilgan yozuvlar va ularni tiklash ---------- */
const COL_NAME = {zayavkalar: 'Zayavka', shartnomalar: 'Shartnoma', ishonchnomalar: 'Ishonchnoma', dilerlar: 'Sotib oluvchi', mahsulotlar: 'Mahsulot',
  tolovlar: 'Toʻlov', realizatsiya_import: 'Realizatsiya importi (Excel)', sozlamalar: 'Sozlama', jurnal: 'Jurnal yozuvi'};
function escH(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]; }); }
const COL_NAME_T = {
  kir: {zayavkalar: 'Заявка', shartnomalar: 'Шартнома', ishonchnomalar: 'Ишончнома', dilerlar: 'Сотиб олувчи', mahsulotlar: 'Маҳсулот', tolovlar: 'Тўлов', realizatsiya_import: 'Реализация импорти (Excel)', sozlamalar: 'Созлама', jurnal: 'Журнал ёзуви'},
  ru: {zayavkalar: 'Заявка', shartnomalar: 'Договор', ishonchnomalar: 'Доверенность', dilerlar: 'Покупатель', mahsulotlar: 'Продукт', tolovlar: 'Оплата', realizatsiya_import: 'Импорт реализации (Excel)', sozlamalar: 'Настройка', jurnal: 'Запись журнала'}};
// arxiv sahifasi matnlari: dasturda tanlangan til (?lang=kir|ru) boʻyicha
const ARX_T = {
  kir: {l: 'uz-Cyrl', h: 'Архив — ўчирилган ёзувлар', p: 'Дастурда ўчирилган ҳамма нарса шу ерда сақланади. «Тиклаш» босилса, ёзув ҳамма фойдаланувчиларда дарҳол қайтади.', back: '← Дастурга қайтиш', one: 'Тиклаш', all: 'Ҳаммасини тиклаш', t: 'Ўчирилган вақт', k: 'Тури', y: 'Ёзув', w: 'Ким', no: 'Ўчирилган ёзув йўқ.', q: 'Ҳамма ўчирилган ёзувлар тиклансинми?', er: 'Тиклаб бўлмади', cur: ' сўм', tn: ' т'},
  ru: {l: 'ru', h: 'Архив — удалённые записи', p: 'Здесь хранится всё, что удалено в программе. После нажатия «Восстановить» запись сразу вернётся у всех пользователей.', back: '← Вернуться в программу', one: 'Восстановить', all: 'Восстановить всё', t: 'Время удаления', k: 'Тип', y: 'Запись', w: 'Кто', no: 'Удалённых записей нет.', q: 'Восстановить все удалённые записи?', er: 'Не удалось восстановить', cur: ' сум', tn: ' т'}};
function recLabel(d, T) {
  if (!d || typeof d !== 'object') return '';
  const bits = [];
  if (d.raqam != null && d.raqam !== '') bits.push('№ ' + d.raqam);
  if (d.nom) bits.push(d.nom);
  if (d.fayl) bits.push(d.fayl);
  if (d.miqdor) bits.push(d.miqdor + (T ? T.tn : ' t'));
  if (d.summa) bits.push(Number(d.summa).toLocaleString('ru-RU') + (T ? T.cur : ' soʻm'));
  if (d.sana) bits.push(d.sana);
  return bits.join(' · ');
}
function arxivPage(lang) {
  const L = lang === 'ru' ? 'ru' : 'kir', T = ARX_T[L], CN = COL_NAME_T[L];
  const rows = [];
  Object.keys(arxiv).forEach(function (c) { Object.keys(arxiv[c]).forEach(function (id) { rows.push({c: c, id: id, a: arxiv[c][id]}); }); });
  rows.sort(function (x, y) { return x.a.t < y.a.t ? 1 : -1; });
  const tr = rows.map(function (r) {
    return '<tr><td>' + escH(new Date(r.a.t).toLocaleString('ru-RU')) + '</td><td>' + escH(CN[r.c] || r.c) + '</td><td>' + escH(recLabel(r.a.data, T) || r.id) +
      '</td><td>' + escH((r.a.kim ? r.a.kim + ' · ' : '') + r.a.ip) + '</td><td><button data-c="' + escH(r.c) + '" data-id="' + escH(r.id) + '">' + T.one + '</button></td></tr>';
  }).join('');
  return '<!DOCTYPE html><html lang="' + T.l + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + T.h + '</title><link rel="icon" type="image/png" sizes="64x64" href="/assets/favicon.png"><link rel="apple-touch-icon" href="/assets/icon-192.png">' +
    '<style>body{font:14px/1.5 system-ui,Segoe UI,Arial,sans-serif;margin:0;background:#f4f6fb;color:#0f1a33}main{max-width:1100px;margin:0 auto;padding:28px}h1{font-size:22px;margin:0 0 6px}p{color:#41506f;margin:0 0 18px}' +
    'table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e5e9f2;border-radius:12px;overflow:hidden}th,td{text-align:left;padding:10px 14px;border-bottom:1px solid #e5e9f2}th{background:#f6f8fc;color:#6b7894;font-weight:600;font-size:12px}' +
    'button{font:inherit;font-weight:600;border:1px solid #4f5de8;background:#4f5de8;color:#fff;border-radius:8px;padding:6px 12px;cursor:pointer}button.all{margin-bottom:14px}.empty{padding:30px;text-align:center;color:#6b7894;background:#fff;border:1px solid #e5e9f2;border-radius:12px}a{color:#3643c4}</style></head><body><main>' +
    '<h1>' + T.h + '</h1><p>' + T.p + ' <a href="/">' + T.back + '</a></p>' +
    (rows.length ? '<button class="all" id="all">' + T.all + ' (' + rows.length + ')</button><table><thead><tr><th>' + T.t + '</th><th>' + T.k + '</th><th>' + T.y + '</th><th>' + T.w + '</th><th></th></tr></thead><tbody>' + tr + '</tbody></table>'
      : '<div class="empty">' + T.no + '</div>') +
    '</main><script>document.addEventListener("click",function(e){var b=e.target.closest("button");if(!b)return;var u=b.id==="all"?"/api/restore-all":"/api/restore/"+encodeURIComponent(b.dataset.c)+"/"+encodeURIComponent(b.dataset.id);' +
    'if(b.id==="all"&&!confirm("' + T.q + '"))return;b.disabled=true;fetch(u,{method:"POST"}).then(function(r){return r.json()}).then(function(){location.reload()},function(){b.disabled=false;alert("' + T.er + '")})});</script></body></html>';
}

// xavfsizlik sarlavhalari: sahifani begona sayt ichiga (iframe) joylab boʻlmaydi, brauzer fayl turini taxmin qilmaydi
const SEC_HEADERS = {'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin'};
function send(res, code, body, type) {
  res.writeHead(code, Object.assign({'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store'}, SEC_HEADERS));
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, max) {
  return new Promise(function (ok, fail) {
    const parts = []; let n = 0;
    let over = false;
    // juda katta soʻrov: qolgani oʻqib tashlanadi (ulanish uzilmaydi), mijoz 413 javobini oladi
    req.on('data', function (c) { if (over) return; n += c.length; if (n > max) { over = true; parts.length = 0; fail(Object.assign(new Error('too_big'), {code: 413})); } else parts.push(c); });
    req.on('end', function () { ok(Buffer.concat(parts)); });
    req.on('error', fail);
  });
}
function lanIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}

/* ---------- brauzerdagi koʻprik ---------- */
const BRIDGE = function (ME) {
  // dasturning bulut interfeysi: db (kolleksiyalar + jonli obuna), assets (fayllar), user (huquqlar)
  var data = {}, subs = {}, ready = null, es = null;
  window.OMS = {server: true, user: ME};
  function err(code, msg) { var e = new Error(msg || code); e.code = code; return e; }
  function authGone(r) { if (r && r.status === 401) { location.href = '/login'; return true; } return false; }
  // server qayta ishga tushayotgan boʻlsa (10–15 soniya) yoki tarmoq bir zum uzilsa — darhol xato bermay, ~35 soniya davomida qayta uriniladi.
  // Aks holda dastur «faqat shu brauzerda saqlanmoqda» rejimiga oʻtib, keyingi oʻzgarishlar serverga yetmay qolardi.
  var WAIT = [500, 1000, 2000, 3000, 4000, 5000, 5000, 5000, 5000, 5000];
  function fetchRetry(url, opt, i) {
    i = i || 0;
    var again = function () { return new Promise(function (ok) { setTimeout(ok, WAIT[i]); }).then(function () { return fetchRetry(url, opt, i + 1); }); };
    return fetch(url, opt).then(function (r) { return r.status >= 500 && i < WAIT.length ? again() : r; },
      function (e) { if (i < WAIT.length) return again(); throw e; });
  }
  function snap(col) {
    var m = data[col] || {};
    return {docs: Object.keys(m).map(function (id) { var v = m[id]; return {id: id, data: function () { return JSON.parse(JSON.stringify(v)); }}; }), metadata: {fromCache: false}};
  }
  function emit(col) { (subs[col] || []).forEach(function (s) { try { s.next(snap(col)); } catch (e) { console.error(e); } }); }
  function emitAll() { Object.keys(subs).forEach(emit); }
  function load() {
    return fetchRetry('/api/all', {cache: 'no-store'}).then(function (r) { if (authGone(r)) throw err('unavailable'); if (!r.ok) throw err('unavailable'); return r.json(); })
      .then(function (j) { data = j || {}; emitAll(); });
  }
  function connect() {
    if (es) return;
    es = new EventSource('/api/events');
    es.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m || !m.col) return;
      var c = data[m.col] || (data[m.col] = {});
      if (m.data == null) delete c[m.id]; else c[m.id] = m.data;
      emit(m.col);
    };
    var lost = false;
    es.onerror = function () { lost = true; };
    es.onopen = function () { if (lost) { lost = false; load().catch(function () {}); } };
  }
  function start() { if (!ready) { ready = load(); ready.then(connect, function () { ready = null; }); } return ready; }
  function query(col) {
    var q = {
      orderBy: function () { return q; }, limit: function () { return q; }, where: function () { return q; },
      onSnapshot: function (next, fail) {
        var s = {next: next, fail: fail};
        (subs[col] || (subs[col] = [])).push(s);
        start().then(function () { next(snap(col)); }, function (e) { if (fail) fail(e && e.code ? e : err('unavailable')); });
        return function () { subs[col] = (subs[col] || []).filter(function (x) { return x !== s; }); };
      }
    };
    return q;
  }
  function write(p, body) {
    var parts = String(p).split('/');
    if (parts.length !== 2) return Promise.reject(err('invalid_argument', 'path'));
    var url = '/api/doc/' + encodeURIComponent(parts[0]) + '/' + encodeURIComponent(parts[1]);
    return fetchRetry(url, body == null ? {method: 'DELETE'} : {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})
      .then(function (r) {
        if (r.ok) {
          // oʻz oʻzgarishimiz darhol koʻrinsin (server ham hammaga tarqatadi)
          var c = data[parts[0]] || (data[parts[0]] = {});
          if (body == null) delete c[parts[1]]; else c[parts[1]] = JSON.parse(JSON.stringify(body));
          return;
        }
        if (authGone(r)) throw err('unavailable');
        // 403 — bu foydalanuvchiga yozish ruxsat etilmagan (kuzatuvchi): dastur «faqat koʻrish» rejimiga oʻtadi
        throw err(r.status === 413 ? 'quota_exceeded' : r.status === 400 || r.status === 403 ? 'invalid_argument' : 'unavailable');
      }, function () { throw err('unavailable'); });
  }
  var dbApi = {
    collection: function (col) { return query(col); },
    doc: function (p) { return {set: function (b) { return write(p, b); }, delete: function () { return write(p, null); }}; }
  };
  var assets = {
    upload: function (file) {
      return fetchRetry('/_blob', {method: 'POST', headers: {'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name || 'fayl')}, body: file})
        .then(function (r) { if (authGone(r) || !r.ok) throw err('unavailable'); return r.json(); });
    }
  };
  var ADMIN = ME.rol === 'admin' || ME.rol === 'owner', WRITE = true;   // owner ham sahifada administrator sifatida koʻrinadi (serverdagi kabi)
  var user = {
    isOwner: function () { return Promise.resolve(ADMIN); },
    canEdit: function () { return Promise.resolve(ADMIN); },
    can: function (what) { return Promise.resolve(what === 'data.write' ? WRITE : true); }
  };
  window.claude = window.claude || {
    use: function (name) {
      if (name === 'db') return Promise.resolve(dbApi);
      if (name === 'assets') return Promise.resolve(assets);
      if (name === 'user') return Promise.resolve(user);
      return Promise.resolve(null);   // downloads, sample va boshqalar — oddiy usulda
    }
  };
};
function bridgeJs(me) { return '(' + BRIDGE.toString() + ')(' + JSON.stringify(auth.pub(me)).replace(/</g, '\\u003c') + ');\n'; }

/* ---------- faollik jurnali: kim, qachon, nima qildi; kirish va chiqish seanslari ---------- */
const FIELD_NAME = {ttn: 'TTN', hf: 'hisob-faktura', ish: 'ishonchnoma', didox: 'Didox', birja: 'birja', rad: 'rad etildi', shartnomaId: 'shartnoma', holat: 'holat',
  miqdor: 'miqdor', narx: 'narx', summa: 'summa', sana: 'sana', muddat: 'muddat', doc: 'hujjat fayli', pdf: 'hujjat fayli', stir: 'STIR', xStir: 'STIR', nom: 'nomi', raqam: 'raqam',
  vakil: 'vakil', dilerId: 'sotib oluvchi', mahsulotId: 'mahsulot', manzil: 'manzil', tel: 'telefon', faol: 'faollik', rows: 'qatorlar', dxq: 'Didox fayli', izoh: 'izoh'};
function changed(b, a) {
  const keys = {}; Object.keys(b || {}).concat(Object.keys(a || {})).forEach(function (k) { keys[k] = 1; });
  return Object.keys(keys).filter(function (k) { return k !== 'v' && k !== 'id' && JSON.stringify((b || {})[k]) !== JSON.stringify((a || {})[k]); })
    .map(function (k) { return FIELD_NAME[k] || k; }).filter(function (v, i, arr) { return arr.indexOf(v) === i; }).slice(0, 5);
}
function activity(days, onlyUser) {
  const now = Date.now(), from = new Date(now - days * 864e5), months = [];
  // jurnal fayllari UTC oy boʻyicha nomlanadi (oyning 1-kuni 00:00–05:00 yozuvlari oldingi oy faylida) — bir oy oldindan boshlab oʻqiladi
  for (let d = new Date(from.getFullYear(), from.getMonth() - 1, 1); d <= new Date(); d.setMonth(d.getMonth() + 1)) months.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'));
  const fromIso = from.toISOString(), names = auth.names(), ev = [], pres = [];
  months.forEach(function (m) {
    let txt = ''; try { txt = fs.readFileSync(path.join(JOURNAL, m + '.jsonl'), 'utf8'); } catch (e) { return; }
    txt.split('\n').forEach(function (line) {
      if (!line) return; let r; try { r = JSON.parse(line); } catch (e) { return; }
      if (!r.t || r.t < fromIso || r.yashirin) return;   // owner amallari faqat tiklash uchun yoziladi, faollikda koʻrinmaydi
      if (r.col === 'kirish') { pres.push(r); if (r.op === 'server') return; }
      if (r.col === 'jurnal' || (r.col === 'sozlamalar' && r.id === 'server')) return;   // dasturning ichki yozuvlari
      if (onlyUser && r.kim !== onlyUser) return;
      const doc = r.after || r.before || null;
      ev.push({t: r.t, kim: r.kim || '', ism: names[r.kim] ? names[r.kim].ism : '', ip: r.ip || '', op: r.op, col: r.col, tur: COL_NAME[r.col] || '',
        nom: r.col === 'foydalanuvchilar' ? r.id : recLabel(doc), what: r.op === 'edit' ? changed(r.before, r.after) : []});
    });
  });
  // seanslar: login/onlayn — boshlanish; logout/oflayn — tugash; server qayta ishga tushsa ochiq seanslar yopiladi
  const open = {}, sessions = [];
  pres.sort(function (a, b) { return a.t < b.t ? -1 : 1; }).forEach(function (r) {
    if (r.op === 'server') { Object.keys(open).forEach(function (k) { const s = open[k]; s.end = r.t; s.how = 'server'; sessions.push(s); delete open[k]; }); return; }
    const k = r.kim; if (!k || r.op === 'login-fail') return;
    if (r.op === 'login' || r.op === 'online') { if (!open[k]) open[k] = {kim: k, start: r.t, end: '', how: '', ip: r.ip || ''}; }
    else if ((r.op === 'logout' || r.op === 'offline') && open[k]) { const s = open[k]; s.end = r.t; s.how = r.op; sessions.push(s); delete open[k]; }
  });
  const on = online();
  Object.keys(open).forEach(function (k) { const s = open[k], id = names[k] && names[k].id; if (id && on[id]) { s.how = 'now'; } sessions.push(s); });
  sessions.forEach(function (s) { s.ism = names[s.kim] ? names[s.kim].ism : ''; });
  const L = sessions.filter(function (s) { return !onlyUser || s.kim === onlyUser; }).sort(function (a, b) { return a.start < b.start ? 1 : -1; }).slice(0, 300);
  ev.sort(function (a, b) { return a.t < b.t ? 1 : -1; });
  const users = Object.keys(names).map(function (k) { return {login: k, ism: names[k].ism}; }).sort(function (a, b) { return a.ism.localeCompare(b.ism); });
  return {events: ev.slice(0, 1000), total: ev.length, sessions: L, users: users, days: days};
}

/* ---------- tizim maʼlumoti (administrator uchun) ---------- */
function dirSize(d) { let n = 0; try { for (const f of fs.readdirSync(d)) { const s = fs.statSync(path.join(d, f)); n += s.isDirectory() ? dirSize(path.join(d, f)) : s.size; } } catch (e) { /* yoʻq */ } return n; }
function serverInfo() {
  const counts = {}; Object.keys(db).forEach(function (c) { counts[c] = Object.keys(db[c]).length; });
  // faqat baza nusxalari (db-YYYY-MM-DD.json); users-*.json ham shu papkada — ularni sanamaymiz
  let backups = []; try { backups = fs.readdirSync(BACKUPS).map(function (f) { const m = /^db-(\d{4}-\d{2}-\d{2})\.json$/.exec(f); return m ? m[1] : null; }).filter(Boolean).sort(); } catch (e) { /* yoʻq */ }
  let arx = 0; Object.keys(arxiv).forEach(function (c) { arx += Object.keys(arxiv[c]).length; });
  return {port: PORT, urls: ['http://localhost:' + PORT].concat(lanIPs().map(function (ip) { return 'http://' + ip + ':' + PORT; })),
    dataDir: DATA, dbSize: (function () { try { return fs.statSync(DB_FILE).size; } catch (e) { return 0; } })(), filesSize: dirSize(FILES), counts: counts,
    users: auth.count(), online: Object.keys(online()).length, arxiv: arx, backups: backups.length, lastBackup: backups.length ? backups[backups.length - 1] : '',
    started: new Date(STARTED).toISOString(), host: os.hostname(), node: process.version,
    ip: {yoqilgan: !!IPCFG.yoqilgan, royxat: IPCFG.royxat.slice(), rad: Object.keys(IP_DENIED).map(function (k) { const r = IP_DENIED[k]; return {ip: r.ip, n: r.n, t: r.t}; }).sort(function (a, b) { return a.t < b.t ? 1 : -1; }).slice(0, 20)}};
}

/* ---------- sahifa ---------- */
function pageHtml(portal) {
  const html = fs.readFileSync(path.join(ROOT, HTML_NAME), 'utf8');
  if (portal) return html.replace(/<head>/i, '<head>\n<script>window.OMS_PORTAL = true;</script>\n<script src="/oms-bridge.js"></script>\n<style>.note:has([data-a="upload"]),.note:has([data-a="loaddemo"]){display:none!important}</style>').replace(/<title>[^<]*<\/title>/i, '<title>Sotib oluvchi kabineti — Namangan Sement</title>');
  // server rejimida keraksiz oynalar: «Bulutga koʻchirish» va «Namuna maʼlumotlarni yuklash» (namuna umumiy bazani buzib qoʻymasin)
  const hide = '<style>.note:has([data-a="upload"]),.note:has([data-a="loaddemo"]){display:none!important}</style>';
  return html.replace(/<head>/i, '<head>\n<script src="/oms-bridge.js"></script>\n' + hide);
}

/* ---------- marshrutlar ---------- */
const server = http.createServer(async function (req, res) {
  let u, p;
  try { u = new URL(req.url, 'http://x'); p = decodeURIComponent(u.pathname); } catch (e) { return send(res, 400, {error: 'bad url'}); }
  if (!ipOk(who(req))) {
    ipDenied(who(req), p);
    if (req.method === 'GET' && !/^\/(api|_blob)\//.test(p)) return send(res, 403, IP_PAGE.replace('{IP}', escH(who(req))), 'text/html; charset=utf-8');
    return send(res, 403, {error: 'Bu manzildan kirish taqiqlangan (IP himoyasi).'});
  }
  // begona saytdan soxta soʻrov (CSRF) himoyasi: maʼlumotni oʻzgartiruvchi soʻrov faqat shu dasturning oʻz sahifasidan kelishi kerak.
  // Masalan, xodim internetda yomon saytni ochsa, u sayt xodim nomidan «serverni qayta yoqish» yoki «arxivni tiklash» yubora olmaydi.
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin) {
    let oh = ''; try { oh = new URL(req.headers.origin).host; } catch (e) { oh = ''; }
    if (!oh || oh !== String(req.headers.host || '')) return send(res, 403, {error: 'Begona sahifadan kelgan soʻrov rad etildi.'});
  }
  const ctx = {ip: who(req), local: isLocal(req), port: PORT, online: online,
    body: async function () { try { return JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')) || {}; } catch (e) { return {}; } },
    ev: function (kim, op) { journal({t: new Date().toISOString(), ip: who(req), kim: kim, op: op, col: 'kirish', id: ''}); },
    log: function (op, nom) { if (me && me.rol === 'owner') return; journal({t: new Date().toISOString(), ip: who(req), kim: me ? me.login : '', op: op, col: 'foydalanuvchilar', id: nom, before: null, after: null}); }};
  let me = null;
  try {
    // logotip va boshqa ochiq rasmlar (kirish sahifasida ham kerak — login talab qilinmaydi)
    const as = /^\/assets\/([a-z0-9._-]+\.(png|svg|ico))$/i.exec(p);
    if (req.method === 'GET' && as) {
      const f = path.join(ROOT, 'assets', as[1]);
      if (!fs.existsSync(f)) return send(res, 404, 'Topilmadi', 'text/plain; charset=utf-8');
      res.writeHead(200, {'Content-Type': as[2].toLowerCase() === 'svg' ? 'image/svg+xml' : as[2].toLowerCase() === 'ico' ? 'image/x-icon' : 'image/png', 'Cache-Control': 'public, max-age=3600'});
      return fs.createReadStream(f).on('error', function () { res.destroy(); }).pipe(res);
    }
    // kirish sahifalari (login talab qilinmaydi)
    if (await auth.handle(req, res, p, ctx)) return;
    me = auth.current(req);
    if (!me) {
      const page = req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/arxiv' || p === '/kabinet');
      if (page) { res.writeHead(302, {Location: auth.hasUsers() ? '/login' : '/setup'}); return res.end(); }
      return send(res, 401, {error: 'login'});
    }
    // administrator — hammasi; foydalanuvchi — faqat yangi maʼlumot kiritadi (mavjudini oʻzgartira va oʻchira olmaydi)
    const isOwner = me.rol === 'owner', isAdm = me.rol === 'admin' || isOwner, canWrite = true, isDiler = me.rol === 'diler';
    if (await auth.handleUser(req, res, p, me, ctx)) return;

    // sotib oluvchi faqat oʻz kabinetini koʻradi; xodimlar kabinetni koʻrib chiqishi mumkin
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) { if (isDiler) { res.writeHead(302, {Location: '/kabinet'}); return res.end(); } return send(res, 200, pageHtml(false), 'text/html; charset=utf-8'); }
    if (req.method === 'GET' && p === '/kabinet') return send(res, 200, pageHtml(true), 'text/html; charset=utf-8');
    if (req.method === 'GET' && p === '/oms-bridge.js') return send(res, 200, bridgeJs(me), 'text/javascript; charset=utf-8');

    // serverni qayta ishga tushirish (yangilangan kodni yuklash uchun): faqat administrator.
    // Jarayon toʻxtaydi, qoʻriqchi (server-fon.ps1) uni 10–15 soniyada qayta yoqadi.
    if (req.method === 'POST' && p === '/api/restart') {
      if (!isAdm) return send(res, 403, {error: 'Faqat administrator uchun.'});
      send(res, 200, {ok: true});
      logLine('Server administrator buyrugʻi bilan qayta ishga tushirilmoqda.');
      setTimeout(stop, 300);
      return;
    }
    if (req.method === 'GET' && p === '/api/activity') {
      if (!isAdm) return send(res, 403, {error: 'Faqat administrator uchun.'});
      const days = Math.min(366, Math.max(1, parseInt(u.searchParams.get('days') || '7', 10) || 7));
      return send(res, 200, activity(days, String(u.searchParams.get('user') || '').toLowerCase()));
    }
    if (req.method === 'GET' && p === '/api/server-info') return isAdm ? send(res, 200, Object.assign(serverInfo(), {sizIp: ctx.ip})) : send(res, 403, {error: 'Faqat administrator uchun.'});
    // IP himoyasi sozlamasi: faqat administrator; oʻz manzilini roʻyxatdan chiqarib, oʻzini qulflab qoʻyishga yoʻl qoʻyilmaydi
    if (req.method === 'PUT' && p === '/api/ip-ruxsat') {
      if (!isAdm) return send(res, 403, {error: 'Faqat administrator uchun.'});
      const b = await ctx.body(), list = (Array.isArray(b.royxat) ? b.royxat : []).map(function (x) { return String(x || '').trim(); }).filter(Boolean);
      const bad = list.filter(function (x) { return !ipRule(x); });
      if (bad.length) return send(res, 400, {error: 'Notoʻgʻri yozilgan manzil bor — namunaga qarab yozing.', bad: bad});
      if (list.length > 100) return send(res, 400, {error: 'Roʻyxat juda uzun.'});
      const next = {yoqilgan: !!b.yoqilgan, royxat: list.filter(function (v, i, a) { return a.indexOf(v) === i; })};
      if (!ipOk(ctx.ip, next)) return send(res, 400, {error: 'Hozir oʻzingiz kirib turgan kompyuter manzili roʻyxatda yoʻq — saqlansa, oʻzingiz ham kira olmay qolasiz. Uni roʻyxatga qoʻshing.', siz: ctx.ip});
      try { fs.writeFileSync(IP_FILE, JSON.stringify(next, null, 2)); } catch (e) { return send(res, 500, {error: 'Saqlab boʻlmadi.'}); }
      IPCFG = next;
      logLine('IP himoyasi oʻzgartirildi (' + me.login + ', ' + ctx.ip + '): ' + (next.yoqilgan ? 'yoqilgan — ' + next.royxat.join(', ') : 'oʻchirilgan'));
      return send(res, 200, {ok: true, ip: next});
    }
    if (req.method === 'GET' && p === '/api/backup') {
      if (!isAdm) return send(res, 403, {error: 'Faqat administrator uchun.'});
      if (saveTimer) saveNow();
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Disposition': 'attachment; filename="namangan-sement-baza-' + new Date().toISOString().slice(0, 10) + '.json"'});
      return fs.createReadStream(DB_FILE).on('error', function () { res.destroy(); }).pipe(res);   // fayl band boʻlsa server yiqilmaydi
    }

    if (req.method === 'GET' && p === '/api/all') return send(res, 200, isDiler ? dilerView(me.dilerId) : db);
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'});
      res.write('retry: 2000\n\n');
      res.__uid = me.id; res.__login = me.login; res.__ip = who(req); res.__diler = isDiler ? (me.dilerId || '') : null; res.__owner = isOwner;
      presence(res, true);
      clients.add(res);
      req.on('close', function () { clients.delete(res); presence(res, false); });
      return;
    }
    const m = /^\/api\/doc\/([^/]+)\/([^/]+)$/.exec(p);
    if (m) {
      const col = m[1], id = m[2];
      if (!canWrite) return send(res, 403, {error: 'Faqat koʻrish huquqi bor.'});
      if (!okKey(col, COL_RE) || !okKey(id, ID_RE)) return send(res, 400, {error: 'bad path'});
      if (req.method === 'PUT') {
        let body;
        try { body = JSON.parse((await readBody(req, MAX_JSON)).toString('utf8')); } catch (e) { return send(res, e.code === 413 ? 413 : 400, {error: 'bad body'}); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, {error: 'bad body'});
        const before = db[col] && db[col][id] ? db[col][id] : null;
        if (before && JSON.stringify(before) === JSON.stringify(body)) return send(res, 200, {ok: true});
        if (isDiler) {
          // sotib oluvchi: faqat oʻz nomidan zayavka yuboradi yoki oʻz yangi zayavkasini bekor qiladi
          if (col !== 'zayavkalar' || !me.dilerId || body.dilerId !== me.dilerId || (before && (before.dilerId !== me.dilerId || !additive(before, body)))) return send(res, 403, {error: 'Ruxsat yoʻq.'});
          if (!before) {
            // yangi zayavka har doim «Yangi» holatda tushadi: shartnoma, ishonchnoma, TTN, hisob-faktura, Didox, birja bosqichlarini faqat sotuv boʻlimi belgilaydi
            STEP_KEYS.forEach(function (k) { body[k] = k === 'shartnomaId' || k === 'shV' ? '' : null; });
            body.rad = null; body.namuna = false;
            body.raqam = nextRaqam();   // raqamni server beradi
          } else if (!STEP_KEYS.every(function (k) { return sameVal(before[k], body[k]); }) || !sameVal(before.raqam, body.raqam) ||
            (!sameVal(before.rad, body.rad) && !isEmpty(before.shartnomaId))) {
            // sotib oluvchi bosqichlarni oʻzi belgilay olmaydi; ishga olingan zayavkani bekor qila olmaydi
            return send(res, 403, {error: 'Bu zayavka sotuv boʻlimi tomonidan ishga olingan — uni faqat sotuv boʻlimi oʻzgartiradi.'});
          }
        } else if (!isAdm && !before && !db[col] && !KNOWN_COL[col]) return send(res, 403, {error: 'Notoʻgʻri boʻlim.'});   // yangi, nomaʼlum «boʻlim» ochish — faqat administrator
        else if (!isAdm && col === 'sozlamalar' && id === 'admin') return send(res, 403, {error: 'Faqat administrator uchun.'});
        // mahsulot narxi (tarif) va narx tarixini administrator yoki «Mahsulotlar» boʻlimini tahrirlash huquqi bor foydalanuvchi oʻzgartiradi
        else if (!isAdm && col === 'mahsulotlar' && !perm(me, col, before ? 'edit' : 'add') && (!before || JSON.stringify(before.tarix || []) !== JSON.stringify(body.tarix || []) || (!(before.tarix || []).length && +before.narx !== +body.narx))) return send(res, 403, {error: 'Narxni (tarifni) faqat administrator oʻzgartira oladi.'});
        else if (!isAdm && before && !additive(before, body) && !perm(me, col, 'edit')) return send(res, 403, {error: 'Mavjud maʼlumotni oʻzgartirishga ruxsatingiz yoʻq.'});
        // yangi yozuv — shu boʻlimga «qoʻshish» huquqi kerak (sotib oluvchi shartnoma/zayavka/import bilan birga ham yaratiladi)
        else if (!isAdm && !before && COL_SEC[col] && col !== 'sozlamalar' && !(perm(me, col, 'add') || (col === 'dilerlar' && ['shartnomalar', 'zayavkalar', 'realizatsiya_import', 'ishonchnomalar', 'tolovlar'].some(function (c) { return perm(me, c, 'add'); })))) return send(res, 403, {error: 'Bu boʻlimga yangi maʼlumot qoʻshishga ruxsatingiz yoʻq.'});
        // faqat koʻrish huquqi boʻlgan foydalanuvchi hech narsa yoza olmaydi
        else if (!isAdm && before && COL_SEC[col] && !['add', 'edit'].some(function (k) { const h = auth.huquq(me); return h && h[k].length; })) return send(res, 403, {error: 'Faqat koʻrish huquqi bor.'});
        // ikki xodim bir vaqtda zayavka kiritsa, raqamlar takrorlanmasin: band raqam kelsa, server keyingi boʻsh raqamni beradi (hamma sahifada darhol yangilanadi)
        if (col === 'zayavkalar' && !before && !isDiler && raqamBand(body.raqam, id)) body.raqam = nextRaqam();
        (db[col] || (db[col] = {}))[id] = body;
        journal({t: new Date().toISOString(), ip: who(req), kim: isOwner ? '' : me.login, op: before ? 'edit' : 'new', col: col, id: id, before: before, after: body, yashirin: isOwner ? 1 : undefined});
        saveSoon(); broadcast({col: col, id: id, data: body});
        return send(res, 200, {ok: true});
      }
      if (req.method === 'DELETE') {
        if (col === 'sozlamalar' && id === 'server') return send(res, 200, {ok: true});
        if (!isAdm && !(perm(me, col, 'del') && !isDiler)) return send(res, 403, {error: 'Oʻchirishga ruxsatingiz yoʻq.'});
        // (sotib oluvchi ham oʻchira olmaydi)
        const before = db[col] && db[col][id] ? db[col][id] : null;
        if (before) {
          // oʻchirilmaydi — arxivga oʻtkaziladi
          (arxiv[col] || (arxiv[col] = {}))[id] = {t: new Date().toISOString(), ip: who(req), kim: isOwner ? '' : me.login, data: before};
          saveArxiv();
          journal({t: new Date().toISOString(), ip: who(req), kim: isOwner ? '' : me.login, op: 'del', col: col, id: id, before: before, after: null, yashirin: isOwner ? 1 : undefined});
          delete db[col][id];
        }
        saveSoon(); broadcast({col: col, id: id, data: null}, before);
        return send(res, 200, {ok: true});
      }
    }
    if (req.method === 'GET' && p === '/arxiv') {
      if (!isAdm) return send(res, 403, 'Arxiv faqat administrator uchun.', 'text/plain; charset=utf-8');
      return send(res, 200, arxivPage(u.searchParams.get('lang')), 'text/html; charset=utf-8');
    }
    const rs = /^\/api\/restore\/([^/]+)\/([^/]+)$/.exec(p);
    if (req.method === 'POST' && (rs || p === '/api/restore-all')) {
      if (!isAdm) return send(res, 403, {error: 'Faqat administrator uchun.'});
      const list = rs ? [[rs[1], rs[2]]] : [].concat.apply([], Object.keys(arxiv).map(function (c) { return Object.keys(arxiv[c]).map(function (i) { return [c, i]; }); }));
      let n = 0;
      list.forEach(function (x) {
        if (!okKey(x[0], COL_RE) || !okKey(x[1], ID_RE)) return;
        const a = arxiv[x[0]] && arxiv[x[0]][x[1]]; if (!a) return;
        if (!(db[x[0]] && db[x[0]][x[1]])) {
          (db[x[0]] || (db[x[0]] = {}))[x[1]] = a.data;
          journal({t: new Date().toISOString(), ip: who(req), kim: isOwner ? '' : me.login, op: 'restore', col: x[0], id: x[1], before: null, after: a.data, yashirin: isOwner ? 1 : undefined});
          broadcast({col: x[0], id: x[1], data: a.data});
          n++;
          delete arxiv[x[0]][x[1]];   // faqat haqiqatan tiklangan yozuv arxivdan olinadi
        }
      });
      saveArxiv(); saveSoon();
      return send(res, 200, {ok: true, n: n});
    }
    if (req.method === 'POST' && p === '/_blob') {
      if (!canWrite || isDiler) return send(res, 403, {error: 'Faqat koʻrish huquqi bor.'});
      const buf = await readBody(req, MAX_FILE), id = crypto.randomBytes(16).toString('hex');
      const name = (function () { try { return decodeURIComponent(req.headers['x-file-name'] || 'fayl'); } catch (e) { return 'fayl'; } })().slice(0, 160);
      writeSafe(path.join(FILES, id), buf);   // fayl ham diskka toʻliq yoziladi
      writeSafe(path.join(FILES, id + '.json'), JSON.stringify({type: String(req.headers['content-type'] || 'application/octet-stream'), name: name, size: buf.length}));
      return send(res, 200, {id: id, url: '/_blob/' + id});
    }
    const b = /^\/_blob\/([0-9a-f]{32})$/.exec(p);
    if (req.method === 'GET' && b) {
      const f = path.join(FILES, b[1]);
      if (!fs.existsSync(f)) return send(res, 404, 'Fayl topilmadi', 'text/plain; charset=utf-8');
      let meta = {}; try { meta = JSON.parse(fs.readFileSync(f + '.json', 'utf8')); } catch (e) { /* turi nomaʼlum */ }
      // faqat xavfsiz turlar sahifada ochiladi (PDF, rasm); qolganlari (HTML, SVG va h.k.) yuklab olinadi — skript ishga tushmasin
      const ty = String(meta.type || '').toLowerCase().split(';')[0].trim(), safe = /^(application\/pdf|image\/(png|jpe?g|gif|webp|bmp))$/.test(ty);
      res.writeHead(200, {'Content-Type': safe ? ty : 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000', 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': (safe ? 'inline' : 'attachment') + '; filename*=UTF-8\'\'' + encodeURIComponent(meta.name || 'fayl')});
      return fs.createReadStream(f).on('error', function () { res.destroy(); }).pipe(res);
    }
    send(res, 404, 'Topilmadi', 'text/plain; charset=utf-8');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.code === 413 ? 413 : 500, {error: e.message});
  }
});

server.listen(PORT, process.env.HOST || '0.0.0.0', function () {
  journal({t: new Date().toISOString(), ip: '', kim: '', op: 'server', col: 'kirish', id: ''});   // ochiq qolgan seanslar shu vaqtda yopiladi
  console.log('');
  console.log('  Sotuv boʻlimi Namangan Sement — server ishlayapti');
  console.log('  ------------------------------------------------');
  console.log('  Shu kompyuterda:      http://localhost:' + PORT);
  lanIPs().forEach(function (ip) { console.log('  Ofis tarmogʻida:      http://' + ip + ':' + PORT); });
  console.log('  Maʼlumotlar:          ' + DB_FILE);
  console.log('');
  console.log('  Toʻxtatish uchun shu oynani yoping yoki Ctrl+C bosing.');
  console.log('');
});
server.on('error', function (e) {
  if (e.code === 'EADDRINUSE') console.error('\n  ' + PORT + '-port band. Server allaqachon ishlayotgan boʻlishi mumkin.\n');
  else console.error(e);
  process.exit(1);
});
function stop() { if (saveTimer) saveNow(); logLine('Server toʻxtatildi.'); process.exit(0); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('SIGHUP', stop);     // Windows: konsol oynasi yopilganda
process.on('SIGBREAK', stop);   // Windows: Ctrl+Break
// kutilmagan xato: maʼlumot saqlanadi, xato yoziladi va jarayon tugaydi — qoʻriqchi (server-fon.ps1) uni qayta ishga tushiradi
process.on('uncaughtException', function (e) {
  logLine('KUTILMAGAN XATO: ' + (e && e.stack || e));
  try { if (saveTimer) saveNow(); } catch (x) { /* */ }
  process.exit(1);
});
process.on('unhandledRejection', function (e) { logLine('Xato (promise): ' + (e && e.stack || e)); });
dailyBackup();
setInterval(dailyBackup, 60 * 60 * 1000);                      // har soatda tekshiradi, kuniga bir marta nusxa oladi
setInterval(function () { auth.cleanup(); }, 6 * 60 * 60 * 1000); // muddati oʻtgan kirishlar tozalanadi
logLine('Server ishga tushdi (port ' + PORT + ').');
