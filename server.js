'use strict';
/* ============================================================
   Server CRM Đơn Hàng – phục vụ index.html và lưu dữ liệu vào SQLite.
   Chạy: node server.js   (Node >= 22.13, không cần npm install)
   Biến môi trường: PORT (3005), HOST (127.0.0.1), DB_FILE (data/crm.db),
                    APP_AUTH="user:matkhau" để bật đăng nhập Basic Auth.
                    Mật khẩu đổi trong Cài đặt (lưu băm trong DB) được ưu tiên; quên mật khẩu thì sửa APP_AUTH rồi chạy lại server.
   Webhook SuperShip: POST /hook/supership/<bí mật> (không cần đăng nhập).
   ============================================================ */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const scrypt = require('node:util').promisify(crypto.scrypt);
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3005;
const HOST = process.env.HOST || '127.0.0.1';
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'crm.db');
const AUTH = process.env.APP_AUTH || '';
const FB_GRAPH = process.env.FB_GRAPH || 'https://graph.facebook.com';
const POS_API = process.env.POS_API || 'https://pos.pages.fm/api/v1';
const MAX_BODY = 50 * 1024 * 1024;
// Đổi mỗi lần deploy (index.html mới): tab đang mở so sánh để biết cần tải lại trang
const BUILD = String(Math.round(fs.statSync(path.join(__dirname, 'index.html')).mtimeMs));

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, soc TEXT, ss_code TEXT, status TEXT, phone TEXT,
    created_at TEXT, updated_at TEXT, data TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS orders_phone ON orders(phone);
  CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
  CREATE TABLE IF NOT EXISTS customers (phone TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS stock_moves (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS auth (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, env_hash TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pos_orders (id TEXT PRIMARY KEY, name TEXT, phone TEXT, ad_id TEXT, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pos_ads (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pos_ad_days (date TEXT, ad_id TEXT, spend REAL, impressions INTEGER, clicks INTEGER, PRIMARY KEY (date, ad_id));
`);
// rev: tăng mỗi khi server tự ghi đơn (webhook / kéo từ SuperShip) để trình duyệt đang mở lấy về
if (!db.prepare('PRAGMA table_info(orders)').all().some(c => c.name === 'rev')) db.exec('ALTER TABLE orders ADD COLUMN rev INTEGER NOT NULL DEFAULT 0');

const q = {
  metaAll: db.prepare('SELECT k, v FROM meta'),
  metaSet: db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
  ordersAll: db.prepare('SELECT data FROM orders ORDER BY created_at DESC, rowid DESC'),
  ordersAfter: db.prepare('SELECT data FROM orders WHERE rev > ? ORDER BY rev'),
  maxRev: db.prepare('SELECT COALESCE(MAX(rev), 0) AS rev FROM orders'),
  orderFind: db.prepare('SELECT data FROM orders WHERE ss_code = ? OR (? IS NOT NULL AND soc = ?) LIMIT 1'),
  orderRev: db.prepare('UPDATE orders SET rev = ? WHERE id = ?'),
  orderSet: db.prepare(`INSERT INTO orders (id, soc, ss_code, status, phone, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET soc = excluded.soc, ss_code = excluded.ss_code, status = excluded.status, phone = excluded.phone,
    created_at = excluded.created_at, updated_at = excluded.updated_at, data = excluded.data`),
  orderDel: db.prepare('DELETE FROM orders WHERE id = ?'),
  custAll: db.prepare('SELECT phone, data FROM customers'),
  custSet: db.prepare('INSERT INTO customers (phone, data) VALUES (?, ?) ON CONFLICT(phone) DO UPDATE SET data = excluded.data'),
  custDel: db.prepare('DELETE FROM customers WHERE phone = ?'),
  posOrderSet: db.prepare('INSERT INTO pos_orders (id, name, phone, ad_id, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, phone = excluded.phone, ad_id = excluded.ad_id, at = excluded.at'),
  posAdSet: db.prepare('INSERT INTO pos_ads (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'),
  posDayDel: db.prepare('DELETE FROM pos_ad_days WHERE date = ?'),
  posDaySet: db.prepare('INSERT INTO pos_ad_days (date, ad_id, spend, impressions, clicks) VALUES (?, ?, ?, ?, ?)'),
  posOrders: db.prepare('SELECT name, phone, ad_id AS adId, at FROM pos_orders'),
  posAds: db.prepare('SELECT data FROM pos_ads'),
  posDays: db.prepare('SELECT date, ad_id, spend, impressions, clicks FROM pos_ad_days'),
  moveAll: db.prepare('SELECT data FROM stock_moves ORDER BY rowid'),
  moveSet: db.prepare('INSERT INTO stock_moves (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'),
  moveDel: db.prepare('DELETE FROM stock_moves WHERE id = ?'),
};
const str = v => v == null ? null : String(v);
const stockMoves = () => q.moveAll.all().map(r => JSON.parse(r.data));

function readState(){
  const meta = {}; for (const r of q.metaAll.all()) meta[r.k] = JSON.parse(r.v);
  if (!meta.state) return null;
  const customers = {}; for (const r of q.custAll.all()) customers[r.phone] = JSON.parse(r.data);
  return Object.assign({}, meta.state, { products: meta.products || [], orders: q.ordersAll.all().map(r => JSON.parse(r.data)), customers, stockMoves: stockMoves() });
}
const getMeta = k => { const r = q.metaAll.all().find(x => x.k === k); return r ? JSON.parse(r.v) : null; };
function upsertOrder(o){
  q.orderSet.run(String(o.id), str(o.soc), str(o.ssCode), str(o.status), str(o.receiver && o.receiver.phone), str(o.createdAt), str(o.updatedAt), JSON.stringify(o));
}
// Thay đổi: { meta?, products?, orders?: [..], deleteOrders?: [id], customers?: {phone: obj}, deleteCustomers?: [phone], stockMoves?: [..], deleteStockMoves?: [id], replace?: true }
function applyChanges(ch){
  db.exec('BEGIN');
  try {
    if (ch.replace) db.exec('DELETE FROM orders; DELETE FROM customers; DELETE FROM meta; DELETE FROM stock_moves; DELETE FROM pos_orders; DELETE FROM pos_ads; DELETE FROM pos_ad_days;');
    if (ch.meta) q.metaSet.run('state', JSON.stringify(ch.meta));
    if (ch.products) q.metaSet.run('products', JSON.stringify(ch.products));
    let rev = null;
    for (const o of ch.orders || []) if (o && o.id){
      // Tab đang chạy bản cũ có thể ghi lại mã chung 23: sửa thành trạng thái thật và báo cho các tab đang mở
      const fixed = (o.status === '23' || o.ssStatus === '23') && fixStatus(o);
      upsertOrder(o);
      if (fixed){ rev = (rev ?? q.maxRev.get().rev) + 1; q.orderRev.run(rev, o.id); }
    }
    for (const id of ch.deleteOrders || []) q.orderDel.run(String(id));
    for (const [phone, c] of Object.entries(ch.customers || {})) q.custSet.run(phone, JSON.stringify(c));
    for (const phone of ch.deleteCustomers || []) q.custDel.run(String(phone));
    for (const m of ch.stockMoves || []) if (m && m.id) q.moveSet.run(String(m.id), JSON.stringify(m));
    for (const id of ch.deleteStockMoves || []) q.moveDel.run(String(id));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// Sửa một lần các đơn kéo từ SuperShip trước khi có normalizeSuperShipOrder (payer/config dạng chữ)
// Đơn mang mã chung 23: trạng thái thật theo hành trình. Trả về true nếu trạng thái đổi.
function fixStatus(o){
  const st = realStatus('23', o.journeys); const changed = st !== o.status;
  o.ssStatus = '23'; o.status = st;
  if (changed && ISSUE_CODES.includes(st) && !(o.issue && o.issue.handled)) o.issue = { handled: false, note: (o.issue || {}).note || '' };
  return changed;
}
// Đơn đang mang mã chung 23: tính lại trạng thái thật theo hành trình
function fixStatuses(){
  for (const r of db.prepare(`SELECT data FROM orders WHERE status = '23' OR (ss_code IS NOT NULL AND data LIKE '%"ssStatus":"23"%')`).all()){
    const o = JSON.parse(r.data); const st = realStatus('23', o.journeys);
    if (st !== o.status){ o.ssStatus = '23'; o.status = st; if (ISSUE_CODES.includes(st) && !(o.issue && o.issue.handled)) o.issue = { handled: false, note: (o.issue || {}).note || '' }; upsertOrder(o); }
  }
}
function fixPulledOrders(){
  for (const r of db.prepare(`SELECT data FROM orders WHERE data LIKE '%"source":"supership"%'`).all()){
    const o = JSON.parse(r.data); if (normalizeSuperShipOrder(o, null)) upsertOrder(o);
  }
}

// ---------- SuperShip (gọi từ server, dùng token lưu trong Cài đặt) ----------
const STATUS_NAMES = {'0':'Huỷ','1':'Đã Tiếp Nhận','2':'Chờ Lấy Hàng','3':'Đang Lấy Hàng','4':'Đã Lấy Hàng','5':'Hoãn Lấy Hàng','6':'Không Lấy Được','7':'Đang Nhập Kho','8':'Đã Nhập Kho','9':'Đang Chuyển Kho Giao','10':'Đã Chuyển Kho Giao','11':'Đang Giao Hàng','12':'Đã Giao Hàng Toàn Bộ','13':'Đã Giao Hàng Một Phần','14':'Hoãn Giao Hàng','15':'Không Giao Được','16':'Đã Đối Soát Giao Hàng','17':'Đã Đối Soát Trả Hàng','18':'Đang Chuyển Kho Trả','19':'Đã Chuyển Kho Trả','20':'Đang Trả Hàng','21':'Đã Trả Hàng','22':'Hoãn Trả Hàng','23':'Đang Vận Chuyển','24':'Xác Nhận Hoàn','25':'Hàng Thất Lạc','26':'Không Trả Được','27':'Đã Bồi Hoàn'};
const ISSUE_CODES = ['5','6','14','15','22','25','26'];
const foldName = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().trim();
const CODE_BY_NAME = Object.fromEntries(Object.entries(STATUS_NAMES).map(([k, v]) => [foldName(v), k]));
// SuperShip hay trả mã chung 23 "Đang Vận Chuyển" cho cả đơn còn chờ lấy / đang giao / hoãn giao.
// Trạng thái thật (khớp các tab trên trang SuperShip) là bước mới nhất trong hành trình.
function realStatus(code, journeys){
  if (code !== '23' || !Array.isArray(journeys) || !journeys.length) return code;
  const last = journeys.reduce((a, j) => !a || String(j.time) >= String(a.time) ? j : a, null);
  const c = CODE_BY_NAME[foldName(last.status)] || code;
  // từng hoãn giao rồi quay lại "Đang Vận Chuyển" (chờ giao lại): trang SuperShip xếp vào tab Hoãn giao hàng
  if (c === '23' && journeys.some(j => CODE_BY_NAME[foldName(j.status)] === '14')) return '14';
  return c;
}
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const num = v => +String(v ?? '').replace(/[^\d.-]/g, '') || 0;

async function ssApi(method, apiPath, { query, body } = {}){
  const st = (getMeta('state') || {}).settings || {};
  if (!st.token) throw new Error('Chưa có token SuperShip trong Cài đặt.');
  let url = String(st.apiBase || 'https://api.mysupership.vn').replace(/\/$/, '') + apiPath;
  if (query) url += '?' + new URLSearchParams(query);
  const res = await fetch(url, { method, headers: Object.assign({ Accept: 'application/json', Authorization: 'Bearer ' + st.token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  let data = null; try { data = await res.json(); } catch (e) {}
  const ok = data && data.status ? String(data.status).toLowerCase() === 'success' : res.ok;
  if (!res.ok || !ok) throw new Error((data && (data.message || data.error)) || ('SuperShip trả lỗi HTTP ' + res.status));
  return data.results || data;
}
// orders/info trả người trả phí, cách giao dạng chữ ("Người Gửi", "Cho Xem Hàng Nhưng Không Cho Thử") và địa chỉ gộp một chuỗi
const payerCode = v => { const t = String(v ?? '').toLowerCase(); return /^[12]$/.test(t) ? t : /gửi|gui/.test(t) ? '1' : /nhận|nhan/.test(t) ? '2' : null; };
const configCode = v => { const t = String(v ?? '').toLowerCase(); return /^[123]$/.test(t) ? t : /không cho xem|khong cho xem/.test(t) ? '3' : /không cho thử|khong cho thu/.test(t) ? '1' : /thử|thu/.test(t) ? '2' : null; };
function splitAddress(rc){
  const fa = String(rc.formatted_address || '').split(',').map(x => x.trim()).filter(Boolean);
  if (rc.province || fa.length < 4) return null;
  return { address: rc.address || fa.slice(0, -3).join(', '), commune: fa[fa.length - 3], district: fa[fa.length - 2], province: fa[fa.length - 1] };
}
function normalizeSuperShipOrder(o, info){
  let ch = false;
  const pc = payerCode(info ? info.payer : o.payer); if (pc && pc !== o.payer){ o.payer = pc; ch = true; }
  const cc = configCode(info ? info.config : o.config); if (cc && cc !== o.config){ o.config = cc; ch = true; }
  const rc = info && info.receiver && typeof info.receiver === 'object' ? info.receiver : null;
  const sp = rc && !o.receiver.province ? splitAddress(rc) : null;
  if (sp){ Object.assign(o.receiver, sp); ch = true; }
  return ch;
}
const addLog = (o, text) => (o.log = o.log || []).push({ time: new Date().toISOString(), text });
// Ghi thông tin SuperShip (orders/info hoặc payload webhook) vào đơn CRM; tạo đơn mới nếu CRM chưa có.
function applySuperShip(info, how){
  const code = str(info.code); if (!code) throw new Error('Thiếu mã đơn SuperShip');
  const soc = info.soc ? String(info.soc) : null;
  const row = q.orderFind.get(code, soc, soc);
  const now = new Date().toISOString();
  let o = row && JSON.parse(row.data);
  const rawStatus = info.status != null ? String(info.status) : null;
  // webhook không kèm hành trình: tính cả bước mới mà webhook báo
  const journeys = Array.isArray(info.journeys) ? info.journeys : ((o && o.journeys) || []).concat(how === 'hook' && rawStatus ? [{ time: info.updated_at || now, status: info.status_name || '' }] : []);
  const status = rawStatus && realStatus(rawStatus, journeys);
  if (!o){
    const rc = info.receiver && typeof info.receiver === 'object' ? info.receiver : {};
    const prods = Array.isArray(info.products) ? info.products : [];
    const items = prods.length ? prods.map(p => ({ sku: str(p.sku) || '', name: str(p.name) || '', qty: num(p.quantity) || 1, price: 0, cost: 0, weight: num(p.weight) }))
      : info.product ? [{ sku: '', name: String(info.product), qty: 1, price: 0, cost: 0, weight: 0 }] : [];
    o = { id: uid(), soc: soc || code, ssCode: code, shortcode: str(info.shortcode) || '', sorting: str(info.sorting) || '',
      createdAt: info.created_at ? new Date(info.created_at).toISOString() : now, updatedAt: now,
      receiver: { name: str(rc.name ?? info.name) || '', phone: str(rc.phone ?? info.phone) || '', address: str(rc.address ?? info.address) || '',
        province: str(rc.province) || '', district: str(rc.district) || '', commune: str(rc.commune) || '' },
      items, subtotal: num(info.value ?? info.amount), amount: num(info.amount), value: num(info.value ?? info.amount), weight: num(info.weight), cost: 0,
      payer: str(info.payer) || '2', config: str(info.config) || '1', note: str(info.note) || '', status: status || '1',
      fee: { shipment: 0, insurance: 0, return: 0 }, journeys: [], ssNotes: [], log: [], issue: { handled: false, note: '' }, source: 'supership' };
    addLog(o, how === 'hook' ? 'Nhận từ SuperShip (webhook), mã ' + code : 'Kéo từ SuperShip, mã ' + code);
  } else if (status && status !== o.status){
    addLog(o, `Trạng thái: ${STATUS_NAMES[o.status] || o.status} → ${STATUS_NAMES[status] || status}`);
    o.status = status; o.updatedAt = now;
    if (ISSUE_CODES.includes(status)) o.issue = { handled: false, note: (o.issue || {}).note || '' };
  }
  o.ssCode = code; if (rawStatus) o.ssStatus = rawStatus;
  if (info.shortcode) o.shortcode = String(info.shortcode);
  if (Array.isArray(info.journeys)) o.journeys = info.journeys;
  else if (how === 'hook' && status) (o.journeys = o.journeys || []).push({ time: info.updated_at || now, status: info.status_name || STATUS_NAMES[status] || status, note: info.reason_text || '' });
  if (Array.isArray(info.notes)) o.ssNotes = info.notes;
  if (info.fee && typeof info.fee === 'object') o.fee = { shipment: num(info.fee.shipment), insurance: num(info.fee.insurance), return: num(info.fee.return) };
  else if (info.fshipment != null) o.fee = Object.assign({}, o.fee, { shipment: num(info.fshipment), insurance: num(info.finsurance ?? (o.fee || {}).insurance) });
  if (info.type === 'update_weight' && info.weight != null) o.weight = num(info.weight);
  if (o.source === 'supership') normalizeSuperShipOrder(o, info);
  o.lastSync = now;
  const rev = q.maxRev.get().rev + 1;
  db.exec('BEGIN');
  try { upsertOrder(o); q.orderRev.run(rev, o.id); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  return o;
}
async function pullCode(code, hookPayload){
  let info = null;
  try { info = await ssApi('GET', '/v1/partner/orders/info', { query: { code } }); }
  catch (e) { if (!hookPayload) throw e; }
  // Không gọi được orders/info (chưa có token...) thì vẫn ghi theo payload webhook
  return applySuperShip(info ? Object.assign({}, hookPayload || {}, info) : hookPayload, hookPayload ? 'hook' : 'pull');
}
let hookQueue = Promise.resolve();
function hookSecret(){
  let s = getMeta('hookSecret');
  if (!s){ s = require('node:crypto').randomBytes(16).toString('hex'); q.metaSet.run('hookSecret', JSON.stringify(s)); }
  return s;
}
// ---------- Facebook Marketing API: chi phí quảng cáo theo ngày ----------
// Trả về { days: {'YYYY-MM-DD': số tiền}, accounts: [{id, name, currency, spend, error}] }, ngày theo múi giờ tài khoản quảng cáo
async function fbSpend(since, until){
  const st = (getMeta('state') || {}).settings || {};
  if (!st.fbToken) throw new Error('Chưa nhập token Facebook.');
  const ids = String(st.fbAccounts || '').split(/[\s,;]+/).map(x => x.replace(/^act_/, '')).filter(Boolean);
  if (!ids.length) throw new Error('Chưa nhập ID tài khoản quảng cáo.');
  const ver = String(st.fbVersion || 'v25.0').trim();
  const days = {}, accounts = [];
  for (const id of ids){
    const acc = { id, spend: 0 };
    try {
      let next = `${FB_GRAPH}/${ver}/act_${id}/insights?` + new URLSearchParams({
        level: 'account', fields: 'spend,account_name,account_currency', time_increment: '1', limit: '500',
        time_range: JSON.stringify({ since, until }), access_token: st.fbToken });
      while (next){
        const res = await fetch(next, { signal: AbortSignal.timeout(30000) });
        const d = await res.json().catch(() => ({}));
        if (!res.ok || d.error) throw new Error((d.error && d.error.message) || 'Facebook trả lỗi HTTP ' + res.status);
        for (const r of d.data || []){
          acc.name = r.account_name; acc.currency = r.account_currency;
          const v = +r.spend || 0; acc.spend += v; days[r.date_start] = (days[r.date_start] || 0) + v;
        }
        next = d.paging && d.paging.next;
      }
    } catch (e) { acc.error = e.message; }
    accounts.push(acc);
  }
  for (const k in days) days[k] = Math.round(days[k]);
  return { days, accounts };
}

// ---------- Facebook: trạng thái, bật/tắt và ngân sách của chiến dịch / nhóm / quảng cáo ----------
// Facebook tính ngân sách theo đơn vị nhỏ nhất; VND và các loại tiền dưới đây không có phần lẻ
const NO_CENTS = new Set(['VND','JPY','KRW','CLP','COP','CRC','HUF','IDR','ISK','PYG','TWD']);
const fbCurrency = new Map();
async function fbApi(method, apiPath, params){
  const st = (getMeta('state') || {}).settings || {};
  if (!st.fbToken) throw new Error('Chưa nhập Access token Facebook.');
  const p = new URLSearchParams(Object.assign({}, params, { access_token: st.fbToken }));
  const base = `${FB_GRAPH}/${String(st.fbVersion || 'v25.0').trim()}/${apiPath}`;
  let res, d;
  try { res = await fetch(method === 'GET' ? base + '?' + p : base, { method, body: method === 'GET' ? undefined : p, signal: AbortSignal.timeout(25000) }); d = await res.json().catch(() => null); }
  catch (e) { throw new Error(method === 'GET' ? 'Không kết nối được Facebook.' : 'Facebook không phản hồi. Hãy tải lại trạng thái để xem thay đổi đã được nhận chưa.'); }
  if (res.ok && d && !d.error) return d;
  const er = (d && d.error) || {}; const err = new Error(er.error_user_msg || er.message || 'Facebook trả lỗi HTTP ' + res.status); err.code = er.code;
  if (er.code === 190) err.message = 'Access token Facebook sai hoặc đã hết hạn.';
  else if ([10, 200, 294].includes(er.code)) err.message = 'Token Facebook chưa đủ quyền. Cần quyền ads_management và quyền Quản lý chiến dịch trên tài khoản quảng cáo.';
  throw err;
}
const FB_FIELDS = { campaign: 'id,status,effective_status,account_id,daily_budget,lifetime_budget', adset: 'id,status,effective_status,account_id,daily_budget,lifetime_budget,campaign{daily_budget,lifetime_budget}', ad: 'id,status,effective_status,account_id' };
async function fbShape(x){
  const acc = String(x.account_id || '');
  if (acc && !fbCurrency.has(acc)) fbCurrency.set(acc, (await fbApi('GET', 'act_' + acc, { fields: 'currency' })).currency || 'VND');
  const currency = fbCurrency.get(acc) || 'VND', unit = NO_CENTS.has(currency) ? 1 : 100; const money = v => +v > 0 ? +v / unit : null;
  const c = x.campaign || {};
  return { id: String(x.id), status: x.status, effective: x.effective_status, currency, daily: money(x.daily_budget), lifetime: money(x.lifetime_budget), byCampaign: !!(+c.daily_budget || +c.lifetime_budget) };
}
async function fbObjects(level, ids){
  const out = [], errors = []; const fields = FB_FIELDS[level];
  for (let i = 0; i < ids.length; i += 50){
    const part = ids.slice(i, i + 50); let got = {};
    try { got = await fbApi('GET', '', { ids: part.join(','), fields }); }
    catch (e) {
      if (e.code !== 100 || part.length === 1) { if (e.code === 100){ errors.push({ id: part[0], error: e.message }); continue; } throw e; }
      // Một ID đã xoá / không có quyền làm hỏng cả lượt: đọc lại từng ID
      const q2 = [...part];
      await Promise.all([0, 1, 2, 3].map(async () => { while (q2.length){ const id = q2.shift(); try { got[id] = await fbApi('GET', id, { fields }); } catch (e2) { if (e2.code !== 100) throw e2; errors.push({ id, error: 'Không có quyền hoặc đã bị xoá' }); } } }));
    }
    for (const x of Object.values(got)) if (x && x.id) out.push(await fbShape(x));
  }
  return { objects: out, errors };
}
const fbKnown = (level, id) => q.posAds.all().some(r => { const a = JSON.parse(r.data); return level === 'ad' ? a.id === id : !!(a[level] && a[level].id === id); });
async function fbUpdate({ level, id, status, budget, type }){
  id = String(id || '');
  if (!FB_FIELDS[level] || !/^\d+$/.test(id) || !fbKnown(level, id)) throw new Error('Không tìm thấy quảng cáo này trong dữ liệu Poscake.');
  const body = {};
  if (status !== undefined){ if (!['ACTIVE', 'PAUSED'].includes(status)) throw new Error('Trạng thái không hợp lệ.'); body.status = status; }
  else {
    if (level === 'ad') throw new Error('Quảng cáo không có ngân sách riêng.');
    const cur = await fbShape(await fbApi('GET', id, { fields: FB_FIELDS[level] })); const unit = NO_CENTS.has(cur.currency) ? 1 : 100;
    const amount = Math.round(Number(budget) * unit);
    if (!(amount > 0) || !Number.isSafeInteger(amount)) throw new Error('Ngân sách không hợp lệ.');
    // Chỉ sửa đúng loại ngân sách đang dùng, không đổi loại hay nơi đặt ngân sách
    if (!['daily', 'lifetime'].includes(type) || cur[type] == null) throw new Error('Ngân sách đã thay đổi trên Facebook. Hãy tải lại trạng thái rồi sửa lại.');
    body[type + '_budget'] = String(amount);
  }
  await fbApi('POST', id, body);
  console.log(new Date().toISOString(), 'facebook', level, id, JSON.stringify(body));
  // Đã đổi xong; đọc lại không được thì cũng không báo là đổi thất bại
  try { return { object: await fbShape(await fbApi('GET', id, { fields: FB_FIELDS[level] })) }; } catch (e) { return { object: null }; }
}

// ---------- Poscake (Pancake POS): đơn hàng (tên, SĐT, ADS ID) và số liệu quảng cáo theo ngày ----------
const VN = 7 * 3600e3, DAY = 864e5;
const vnDay = t => new Date(t + VN).toISOString().slice(0, 10);
const dayStart = d => Date.parse(d + 'T00:00:00+07:00');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function posApi(apiPath, query = {}){
  const st = (getMeta('state') || {}).settings || {};
  if (!st.posKey) throw new Error('Chưa nhập API key Poscake.');
  const url = POS_API + apiPath + '?' + new URLSearchParams(Object.assign({}, query, { api_key: st.posKey }));
  for (let i = 0; ; i++){
    let res, d;
    try { res = await fetch(url, { signal: AbortSignal.timeout(25000) }); d = await res.json().catch(() => null); }
    catch (e) { if (i < 2){ await sleep(1000 * 2 ** i); continue; } throw new Error('Không kết nối được Poscake.'); }
    if (res.ok && d && d.success !== false) return d;
    const code = d && d.error_code;
    if (code !== 109 && (res.status === 429 || res.status >= 500) && i < 3){ await sleep(1000 * 2 ** i); continue; }
    if (code === 105) throw new Error('API key Poscake không đúng.');
    if (code === 109) throw new Error('Nhập sai API key quá nhiều lần, Poscake khoá 5 phút.');
    throw new Error((d && d.message) || 'Poscake trả lỗi HTTP ' + res.status);
  }
}
async function posShopId(){
  const st = (getMeta('state') || {}).settings || {};
  if (/^\d+$/.test(String(st.posShop || ''))) return String(st.posShop);
  const shops = (await posApi('/shops')).shops || [];
  if (shops.length === 1) return String(shops[0].id);
  throw new Error(shops.length ? 'Nhập Shop ID. API key này có các shop: ' + shops.map(s => `${s.name} (${s.id})`).join(', ') : 'API key này không xem được shop nào.');
}
// Đọc hết các trang; pageParam: orders dùng page_number, ads_manager dùng page
async function posPages(apiPath, query, pageParam){
  const out = [];
  for (let page = 1; page <= 500; page++){
    const d = await posApi(apiPath, Object.assign({}, query, { [pageParam]: page, page_size: 100 }));
    out.push(...(d.data || []));
    if (page >= (+d.total_pages || 1)) return out;
  }
  throw new Error('Poscake trả quá nhiều trang, hãy chọn khoảng ngày ngắn hơn.');
}
function inTx(fn){ db.exec('BEGIN'); try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } }
async function posOrders(shop, since, until){
  const list = await posPages(`/shops/${shop}/orders`, { updateStatus: 'inserted_at', startDateTime: dayStart(since) / 1000, endDateTime: (dayStart(until) + DAY) / 1000 - 1 }, 'page_number');
  // Giờ của Poscake là UTC, có khi thiếu chữ Z
  const utc = v => { const s = String(v || ''); const t = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : s + 'Z'); return t > 0 ? new Date(t).toISOString() : null; };
  let n = 0;
  inTx(() => { for (const o of list){
    const at = utc(o.inserted_at); if (o.id == null || !at) continue;
    q.posOrderSet.run(shop + ':' + o.id, String(o.bill_full_name || ''), String(o.bill_phone_number || (o.shipping_address || {}).phone_number || ''), String(o.ad_id || '').trim(), at); n++;
  } });
  return { orders: n };
}
async function posAds(shop, since, until){
  const days = {}, currencies = new Set(), list = [];
  for (let t = dayStart(since); vnDay(t) <= until; t += DAY) list.push(vnDay(t));
  const one = async date => {
    const s = dayStart(date) / 1000;
    const ads = await posPages(`/shops/${shop}/ads_manager/ads_v2`, { start_time: s, end_time: s + 86399 }, 'page');
    // Chỉ thay số liệu của ngày khi đã đọc đủ các trang
    inTx(() => {
      q.posDayDel.run(date); days[date] = 0;
      const byId = new Map(ads.filter(a => a.id != null).map(a => [String(a.id), a]));
      for (const [id, a] of byId){
        const ref = x => x ? { id: String(x.id ?? ''), name: String(x.name || '') } : null; const i = a.insights || {};
        q.posAdSet.run(id, JSON.stringify({ id, name: String(a.name || ''), status: String(a.effective_status || a.status || ''), account: ref(a.ad_account), campaign: ref(a.ad_campaign), adset: ref(a.ad_set) }));
        const spend = Number(i.spend) || 0, imp = Number(i.impressions) || 0, clicks = Number(i.clicks) || 0;
        if (!spend && !imp && !clicks) continue;
        if (spend && a.ad_account && a.ad_account.currency) currencies.add(a.ad_account.currency);
        q.posDaySet.run(date, id, spend, imp, clicks); days[date] += spend;
      }
      days[date] = Math.round(days[date]);
    });
  };
  await Promise.all([0, 1, 2].map(async () => { while (list.length) await one(list.shift()); }));
  return { days, currencies: [...currencies] };
}

const publicBase = req =>(req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host;

function send(res, code, body, type = 'application/json; charset=utf-8'){
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req){
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY){ reject(new Error('Dữ liệu quá lớn')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(new Error('JSON không hợp lệ')); } });
    req.on('error', reject);
  });
}
// ---------- Đăng nhập ----------
// Bảng auth có dòng khi đã đổi mật khẩu trong Cài đặt: hash = băm "user:matkhau" đang dùng,
// env_hash = băm APP_AUTH lúc đổi. APP_AUTH khác đi (quên mật khẩu, sửa env) thì APP_AUTH thắng.
const AUTH_USER = AUTH.split(':')[0];
async function hashAuth(s){ const salt = crypto.randomBytes(16); return salt.toString('hex') + ':' + (await scrypt(s, salt, 32)).toString('hex'); }
async function checkAuth(s, stored){
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(await scrypt(s, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}
let authHash = '', authOk = null; // authOk: thông tin đăng nhập đúng gần nhất (băm nhanh), khỏi chạy scrypt mỗi request
const quick = s => crypto.createHash('sha256').update(s).digest('hex');
async function initAuth(){
  if (!AUTH) return;
  const row = db.prepare('SELECT hash, env_hash FROM auth WHERE id = 1').get();
  if (row && await checkAuth(AUTH, row.env_hash)) authHash = row.hash;
  else { if (row) db.exec('DELETE FROM auth'); authHash = await hashAuth(AUTH); }
}
async function validAuth(s){
  const k = quick(s); if (k === authOk) return true;
  const against = authHash; if (!await checkAuth(s, against) || against !== authHash) return false;
  authOk = k; return true;
}
async function authorized(req){
  if (!AUTH) return true;
  const h = req.headers.authorization || '';
  return h.startsWith('Basic ') && validAuth(Buffer.from(h.slice(6), 'base64').toString('utf8'));
}
async function changePassword({ current, next }){
  if (!AUTH) return [400, 'Server chưa bật đăng nhập (APP_AUTH)'];
  if (typeof current !== 'string' || typeof next !== 'string') return [400, 'Thiếu mật khẩu'];
  if (!/^[\x21-\x7e]{8,128}$/.test(next)) return [400, 'Mật khẩu mới cần 8–128 ký tự, không dấu, không khoảng trắng'];
  if (!await validAuth(AUTH_USER + ':' + current)) return [400, 'Mật khẩu hiện tại không đúng'];
  if (next === current) return [400, 'Mật khẩu mới phải khác mật khẩu hiện tại'];
  const hash = await hashAuth(AUTH_USER + ':' + next), env = await hashAuth(AUTH);
  db.prepare('INSERT INTO auth (id, hash, env_hash) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, env_hash = excluded.env_hash').run(hash, env);
  authHash = hash; authOk = null;
  return null;
}

fixPulledOrders(); fixStatuses();
const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/hook/supership/' + hookSecret()){
    let payload; try { payload = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    send(res, 200, { ok: true });
    if (payload && payload.code) hookQueue = hookQueue.then(() => pullCode(String(payload.code), payload)).catch(e => console.error('webhook', payload.code, e.message));
    return;
  }
  // Trang chính sách quyền riêng tư công khai (Facebook cần đọc được, không qua Basic Auth)
  if ((req.method === 'GET' || req.method === 'HEAD') && /^\/(privacy|data-deletion)\/?$/.test(req.url.split('?')[0]))
    return send(res, 200, fs.readFileSync(path.join(__dirname, 'privacy.html')), 'text/html; charset=utf-8');
  if (!await authorized(req)){ res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="CRM", charset="UTF-8"' }); return res.end('Cần đăng nhập'); }
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/state' && req.method === 'GET') return send(res, 200, { state: readState(), rev: q.maxRev.get().rev, build: BUILD });
    if (url.pathname === '/api/orders' && req.method === 'GET') return send(res, 200, { orders: q.ordersAfter.all(+url.searchParams.get('after') || 0).map(r => JSON.parse(r.data)), stockMoves: stockMoves(), rev: q.maxRev.get().rev, build: BUILD });
    if (url.pathname === '/api/supership/pull' && req.method === 'POST'){
      const { codes } = await readBody(req); const orders = [], errors = [];
      for (const code of [...new Set((codes || []).map(c => String(c).trim()).filter(Boolean))].slice(0, 500)){
        try { orders.push(await pullCode(code)); } catch (e) { errors.push({ code, error: e.message }); }
      }
      return send(res, 200, { orders, errors, rev: q.maxRev.get().rev });
    }
    if (url.pathname === '/api/password' && req.method === 'POST'){
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'Cần Content-Type application/json' });
      const bad = await changePassword(await readBody(req) || {});
      return bad ? send(res, bad[0], { error: bad[1] }) : send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/supership/webhook'){
      const hookUrl = publicBase(req) + '/hook/supership/' + hookSecret();
      if (req.method === 'POST') await ssApi('POST', '/v1/partner/webhooks/create', { body: { url: hookUrl } });
      let current = null; try { current = await ssApi('GET', '/v1/partner/webhooks'); } catch (e) { current = { error: e.message }; }
      return send(res, 200, { url: hookUrl, current });
    }
    if (url.pathname === '/api/pos/data' && req.method === 'GET') return send(res, 200, { orders: q.posOrders.all(), ads: q.posAds.all().map(r => JSON.parse(r.data)), days: q.posDays.all().map(r => [r.date, r.ad_id, r.spend, r.impressions, r.clicks]) });
    if (url.pathname === '/api/pos/sync' && req.method === 'POST'){
      const { what, since, until } = await readBody(req); const re = /^\d{4}-\d{2}-\d{2}$/;
      if (!re.test(since) || !re.test(until) || since > until || dayStart(until) - dayStart(since) > 60 * DAY) return send(res, 400, { error: 'Khoảng ngày không hợp lệ' });
      const shop = await posShopId();
      return send(res, 200, Object.assign({ shop }, await (what === 'ads' ? posAds : posOrders)(shop, since, until)));
    }
    if ((url.pathname === '/api/fb/objects' || url.pathname === '/api/fb/update') && req.method === 'POST'){
      // Bắt buộc JSON để trang web khác không gửi lệnh thay người dùng được (trình duyệt sẽ chặn vì khác nguồn)
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'Cần Content-Type application/json' });
      const b = await readBody(req);
      if (url.pathname === '/api/fb/update') return send(res, 200, await fbUpdate(b));
      const ids = [...new Set((b.ids || []).map(String))].filter(x => /^\d+$/.test(x)).slice(0, 500);
      if (!FB_FIELDS[b.level]) return send(res, 400, { error: 'Cấp quảng cáo không hợp lệ' });
      return send(res, 200, await fbObjects(b.level, ids));
    }
    if (url.pathname === '/api/fb/spend' && req.method === 'POST'){
      const { since, until } = await readBody(req); const re = /^\d{4}-\d{2}-\d{2}$/;
      if (!re.test(since) || !re.test(until) || since > until) return send(res, 400, { error: 'Khoảng ngày không hợp lệ' });
      return send(res, 200, await fbSpend(since, until));
    }
    if (url.pathname === '/api/state' && req.method === 'POST'){ applyChanges(await readBody(req)); return send(res, 200, { ok: true }); }
    if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html; charset=utf-8');
    send(res, 404, { error: 'Không tìm thấy' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
});
initAuth().then(() => server.listen(PORT, HOST, () => console.log(`CRM Đơn Hàng: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}  (DB: ${DB_FILE})`)));
