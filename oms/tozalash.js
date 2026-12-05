/*
 * Аннулированные (holat = 'bekor') и блокированные (holat = 'blok') договоры
 * и связанные с ними доверенности, выписки (платежи) и строки реализации — убрать из системы.
 *
 * Ничего не удаляется безвозвратно:
 *   - перед изменением делается полная копия базы: data\backups\tozalashdan-oldin-ДАТА.json
 *   - удалённые записи переносятся в архив (страница /arxiv — оттуда можно восстановить)
 *   - каждое изменение пишется в журнал data\journal\
 *
 * Запуск (сервер должен быть ОСТАНОВЛЕН — «Toxtatish»):
 *   node tozalash.js            — только ПОКАЗАТЬ, что будет удалено (ничего не меняет)
 *   node tozalash.js --bajar    — выполнить
 */
'use strict';
const fs = require('fs');
const path = require('path');
const net = require('net');

const ROOT = __dirname;
const DATA = process.env.OMS_DATA || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA, 'db.json');
const ARXIV_FILE = path.join(DATA, 'arxiv.json');
const BACKUPS = path.join(DATA, 'backups');
const JOURNAL = path.join(DATA, 'journal');
const BAJAR = process.argv.includes('--bajar');
const HOLAT_OCHIR = {bekor: 'Аннулирован', blok: 'Блокирован'};
const HOL_NOM = {imzo: 'Ожидает подписи', tolov: 'Ожидает оплаты', tolandi: 'Оплачен', bekor: 'Аннулирован', blok: 'Блокирован',
  ijro: 'Исполнен', qisman: 'Частично исполнен', kech: 'Поставка задержана', '': 'Не указан'};

function writeSafe(file, text) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
function serverIshlayaptimi() {
  return new Promise(function (resolve) {
    const s = net.connect({host: '127.0.0.1', port: Number(process.env.PORT) || 8080});
    s.setTimeout(1500);
    s.on('connect', function () { s.destroy(); resolve(true); });
    s.on('error', function () { resolve(false); });
    s.on('timeout', function () { s.destroy(); resolve(false); });
  });
}
function pauza() {
  if (!process.stdin.isTTY) return Promise.resolve();
  console.log('\nНажмите Enter, чтобы закрыть окно...');
  return new Promise(function (r) { process.stdin.once('data', function () { r(); }); });
}

(async function main() {
  if (!fs.existsSync(DB_FILE)) { console.log('Не найден файл базы: ' + DB_FILE + '\nПоложите tozalash.js в папку OMS (рядом с server.js).'); return pauza(); }
  if (BAJAR && await serverIshlayaptimi()) {
    console.log('СЕРВЕР РАБОТАЕТ. Сначала остановите его («Toxtatish»), потом запустите снова.\nИначе сервер перезапишет базу и изменения потеряются.');
    return pauza();
  }

  const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  const C = db.shartnomalar || {}, A = db.ishonchnomalar || {}, Y = db.tolovlar || {}, I = db.realizatsiya_import || {}, O = db.zayavkalar || {}, D = db.dilerlar || {};

  // 1. Статусы всех договоров — для проверки
  const stat = {};
  Object.keys(C).forEach(function (id) { const h = (C[id] && C[id].holat) || ''; stat[h] = (stat[h] || 0) + 1; });
  console.log('Всего договоров: ' + Object.keys(C).length);
  Object.keys(stat).forEach(function (h) { console.log('   ' + (HOL_NOM[h] || h) + ': ' + stat[h]); });

  // 2. Какие договоры удалить
  const del = {};
  Object.keys(C).forEach(function (id) { if (C[id] && HOLAT_OCHIR[C[id].holat]) del[id] = C[id]; });
  const ids = Object.keys(del);
  console.log('\n=== ДОГОВОРЫ к удалению: ' + ids.length + ' ===');
  ids.sort(function (a, b) { return String(del[a].sana).localeCompare(String(del[b].sana)); }).forEach(function (id) {
    const c = del[id], d = D[c.dilerId];
    console.log('   № ' + (c.raqam || '—') + '  ' + (c.sana || '') + '  ' + HOLAT_OCHIR[c.holat] + '  ' + (d ? d.nom : '') + '  ' + (c.miqdor || 0) + ' т');
  });
  if (!ids.length) { console.log('Удалять нечего.'); return pauza(); }

  // 3. Связанные записи
  const aDel = Object.keys(A).filter(function (k) { return A[k] && del[A[k].shartnomaId]; });
  const yDel = Object.keys(Y).filter(function (k) { return Y[k] && del[Y[k].shartnomaId]; });
  const aSet = {}; aDel.forEach(function (k) { aSet[k] = 1; });
  const iFull = [], iPart = []; let rowsN = 0;
  Object.keys(I).forEach(function (k) {
    const b = I[k]; if (!b || !Array.isArray(b.rows)) return;
    const n = b.rows.filter(function (r) { return r && (del[r.shartnomaId] || aSet[r.ishId]); }).length;
    if (!n) return; rowsN += n;
    if (n === b.rows.length) iFull.push(k); else iPart.push(k);
  });
  const oLinked = Object.keys(O).filter(function (k) { return O[k] && del[O[k].shartnomaId]; });

  console.log('\n=== СВЯЗАННЫЕ ЗАПИСИ ===');
  console.log('   Доверенности:            ' + aDel.length);
  aDel.forEach(function (k) { console.log('      № ' + (A[k].raqam || '—') + '  ' + (A[k].sana || '') + '  ' + (A[k].vakil || '')); });
  console.log('   Выписки (платежи):       ' + yDel.length);
  yDel.forEach(function (k) { console.log('      ' + (Y[k].sana || '') + '  ' + (Y[k].summa || 0) + ' сум  ' + (Y[k].tolovchi || '')); });
  console.log('   Реализация (строки):     ' + rowsN + '  (файлов импорта целиком: ' + iFull.length + ', частично: ' + iPart.length + ')');
  console.log('   Заявки по этим договорам: ' + oLinked.length + '  — НЕ трогаются (остаются как есть)');

  if (!BAJAR) {
    console.log('\nЭто был ПРОСМОТР — ничего не изменено.');
    console.log('Чтобы выполнить: остановите сервер («Toxtatish») и запустите:  node tozalash.js --bajar');
    return pauza();
  }

  // 4. Выполнение
  fs.mkdirSync(BACKUPS, {recursive: true}); fs.mkdirSync(JOURNAL, {recursive: true});
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const bk = path.join(BACKUPS, 'tozalashdan-oldin-' + stamp + '.json');
  fs.copyFileSync(DB_FILE, bk);
  let arxiv = {}; try { arxiv = JSON.parse(fs.readFileSync(ARXIV_FILE, 'utf8')); } catch (e) { arxiv = {}; }
  if (fs.existsSync(ARXIV_FILE)) fs.copyFileSync(ARXIV_FILE, path.join(BACKUPS, 'arxiv-tozalashdan-oldin-' + stamp + '.json'));

  const t = new Date().toISOString(), jl = [];
  function ochir(col, id) {
    const before = db[col][id];
    (arxiv[col] || (arxiv[col] = {}))[id] = {t: t, ip: 'tozalash.js', kim: 'admin', data: before};
    jl.push({t: t, ip: 'tozalash.js', kim: 'admin', op: 'del', col: col, id: id, before: before, after: null});
    delete db[col][id];
  }
  function ozgartir(col, id, after) {
    jl.push({t: t, ip: 'tozalash.js', kim: 'admin', op: 'edit', col: col, id: id, before: db[col][id], after: after});
    db[col][id] = after;
  }
  iPart.forEach(function (k) {
    const b = JSON.parse(JSON.stringify(I[k]));
    b.rows = b.rows.filter(function (r) { return !(r && (del[r.shartnomaId] || aSet[r.ishId])); });
    ozgartir('realizatsiya_import', k, b);
  });
  iFull.forEach(function (k) { ochir('realizatsiya_import', k); });
  yDel.forEach(function (k) { ochir('tolovlar', k); });
  aDel.forEach(function (k) { ochir('ishonchnomalar', k); });
  ids.forEach(function (k) { ochir('shartnomalar', k); });

  writeSafe(ARXIV_FILE, JSON.stringify(arxiv));
  writeSafe(DB_FILE, JSON.stringify(db));
  const jf = path.join(JOURNAL, t.slice(0, 7) + '.jsonl');
  const fd = fs.openSync(jf, 'a');
  try { fs.writeSync(fd, jl.map(function (r) { return JSON.stringify(r); }).join('\n') + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }

  console.log('\nГОТОВО.');
  console.log('   Удалено договоров: ' + ids.length + ', доверенностей: ' + aDel.length + ', платежей: ' + yDel.length + ', строк реализации: ' + rowsN);
  console.log('   Копия базы до удаления: ' + bk);
  console.log('   Всё удалённое лежит в архиве: http://namangansementsrm:8080/arxiv');
  console.log('Теперь запустите сервер снова («Serverni-qayta-yoqish» или «Ishga tushirish»).');
  return pauza();
})().then(function () { process.exit(0); }, function (e) { console.error('ОШИБКА: ' + e.message + '\nБаза не изменена.'); process.exit(1); });
