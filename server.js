// EDITING BATTLE — خادم بدون أي مكتبات خارجية (Node 18+)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const IMG = path.join(DATA, 'img');
const DB = path.join(DATA, 'db.json');
const REVEAL_MS = 10000;
const HOST_CAN_END_RATING_AFTER = 5 * 60000;
const KEEP_MS = 7 * 24 * 3600000;
const MAX_DESIGN = 100e6; // 100 ميجابايت
const uploading = new Set(); // من يرفع الآن
fs.mkdirSync(IMG, { recursive: true });

let contests = {};
try { contests = JSON.parse(fs.readFileSync(DB, 'utf8')); }
catch (e) { if (e.code !== 'ENOENT') { console.error('تعذر قراءة قاعدة البيانات:', e.message); process.exit(1); } }

function save() {
  fs.writeFileSync(DB + '.tmp', JSON.stringify(contests));
  fs.renameSync(DB + '.tmp', DB);
}
const rid = (n = 9) => crypto.randomBytes(n).toString('base64url');
class Fail extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

function cleanName(v) {
  const s = String(v || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 24);
  if (!s) throw new Fail('اكتب اسمك');
  return s;
}
function saveImage(dataUrl, maxBytes) {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Fail('الصورة غير صالحة (PNG أو JPG أو WEBP)');
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > maxBytes) throw new Fail('حجم الصورة كبير جداً');
  const ok = m[1] === 'png' ? buf.subarray(0, 4).toString('hex') === '89504e47'
    : m[1] === 'jpeg' ? buf.subarray(0, 3).toString('hex') === 'ffd8ff'
    : buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  if (!ok) throw new Fail('الملف ليس صورة صحيحة');
  const file = rid(18) + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
  fs.writeFileSync(path.join(IMG, file), buf);
  return file;
}
const removeImage = f => { if (f) fs.rm(path.join(IMG, f), { force: true }, () => {}); };

// الأعمال التي يجب على هذا المشارك تقييمها (بترتيب عشوائي خاص به)
const toRate = (c, p) => p.order.filter(id => !(id in p.ratings));

function startDesign(c) {
  c.phase = 'design';
  c.deadline = Date.now() + c.minutes * 60000;
}
function startRating(c) {
  const designs = c.players.filter(p => p.design);
  for (const p of c.players) {
    const ids = designs.filter(d => d !== p).map(d => d.designId);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    p.order = ids;
  }
  c.phase = 'rating';
  c.ratingStarted = Date.now();
}
function startReveal(c) {
  c.phase = 'results';
  c.revealAt = Date.now() + REVEAL_MS;
}
// ينقل المسابقة إلى المرحلة التالية عند تحقق الشرط
function tick(c) {
  let changed = false;
  if (c.phase === 'design' && (c.players.every(p => p.design) || (Date.now() >= c.deadline && !c.players.some(p => uploading.has(p.id))))) { startRating(c); changed = true; }
  if (c.phase === 'rating' && c.players.every(p => !toRate(c, p).length)) { startReveal(c); changed = true; }
  return changed;
}

function results(c) {
  const rows = c.players.map(p => {
    const got = c.players.map(r => r.ratings[p.designId]).filter(Boolean);
    return { p, sum: got.reduce((a, b) => a + b, 0), count: got.length };
  });
  // مقارنة المتوسطات بالضرب لتفادي أخطاء الكسور
  const cmp = (a, b) => (!a.count || !b.count) ? (b.count ? 1 : 0) - (a.count ? 1 : 0) : b.sum * a.count - a.sum * b.count;
  rows.sort(cmp);
  let rank = 0;
  return rows.map((r, i) => {
    if (i === 0 || cmp(rows[i - 1], r) !== 0) rank = i + 1;
    return {
      id: r.p.id, name: r.p.name, avatar: r.p.avatar, design: r.p.design,
      rank: r.count ? rank : null, avg: r.count ? r.sum / r.count : null, votes: r.count
    };
  });
}

function view(c, me) {
  const now = Date.now();
  const out = {
    code: c.code, title: c.title, size: c.size, minutes: c.minutes, phase: c.phase, now,
    count: c.players.length
  };
  if (!me) return out;
  out.me = { id: me.id, name: me.name, avatar: me.avatar, host: me.id === c.host, design: me.design };
  out.players = c.players.map(p => ({
    id: p.id, name: p.name, avatar: p.avatar, host: p.id === c.host,
    done: c.phase === 'design' ? !!p.design : c.phase === 'rating' ? !toRate(c, p).length : false
  }));
  if (c.phase !== 'lobby') out.theme = c.theme;
  if (c.phase === 'design') out.deadline = c.deadline;
  if (c.phase === 'rating') {
    const left = toRate(c, me);
    out.total = me.order.length;
    out.rated = me.order.length - left.length;
    if (left.length) {
      const d = c.players.find(p => p.designId === left[0]);
      out.current = { designId: d.designId, image: d.design }; // بدون اسم صاحب العمل
    }
    out.canEndRating = out.me.host && now - c.ratingStarted >= HOST_CAN_END_RATING_AFTER;
  }
  if (c.phase === 'results') {
    out.revealAt = c.revealAt;
    if (now >= c.revealAt) out.results = results(c);
  }
  return out;
}

function addPlayer(c, body) {
  const name = cleanName(body.name);
  const p = { id: rid(), token: rid(24), name, avatar: body.avatar ? saveImage(body.avatar, 600e3) : null, design: null, designId: rid(), order: [], ratings: {} };
  c.players.push(p);
  return p;
}

const hits = new Map();
function limit(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 3600000);
  if (list.length >= 30) throw new Fail('محاولات كثيرة، حاول لاحقاً', 429);
  list.push(now); hits.set(ip, list);
}

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const ch of req) {
    size += ch.length;
    if (size > 9e6) throw new Fail('الملف كبير جداً', 413);
    chunks.push(ch);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}') || {}; }
  catch { throw new Fail('طلب غير صالح'); }
}

// يُحفظ الملف على القرص أثناء وصوله. من بدأ الرفع قبل انتهاء الوقت يُقبل منه
function kind(h) {
  if (h.toString('ascii', 4, 8) === 'ftyp') return h.toString('ascii', 8, 10) === 'qt' ? 'mov' : 'mp4';
  if (['moov', 'mdat', 'wide'].includes(h.toString('ascii', 4, 8))) return 'mov';
  if (h.subarray(0, 4).toString('hex') === '1a45dfa3') return 'webm';
  if (h.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpg';
  if (h.subarray(0, 4).toString('hex') === '89504e47') return 'png';
  if (h.toString('ascii', 0, 4) === 'RIFF' && h.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}
async function uploadDesign(req, c) {
  const me = c.players.find(p => p.token === req.headers['x-token']);
  if (!me) throw new Fail('أنت لست مشاركاً في هذه المسابقة', 403);
  if (tick(c)) save();
  if (c.phase !== 'design') throw new Fail('انتهى وقت رفع التصاميم', 409);
  if (me.design || uploading.has(me.id)) throw new Fail('رفعت تصميمك بالفعل', 409);
  if (Number(req.headers['content-length']) > MAX_DESIGN) throw new Fail('الحد الأقصى 100 ميجابايت', 413);
  uploading.add(me.id);
  const tmp = path.join(IMG, rid(18) + '.part');
  try {
    let size = 0, head = Buffer.alloc(0);
    await pipeline(req, async function* (src) {
      for await (const ch of src) {
        size += ch.length;
        if (size > MAX_DESIGN) throw new Fail('الحد الأقصى 100 ميجابايت', 413);
        if (head.length < 12) head = Buffer.concat([head, ch]).subarray(0, 12);
        yield ch;
      }
    }, fs.createWriteStream(tmp));
    const ext = kind(head);
    if (!ext) throw new Fail('ارفع فيديو (MP4 أو MOV أو WEBM) أو صورة');
    me.design = rid(18) + '.' + ext;
    fs.renameSync(tmp, path.join(IMG, me.design));
  } finally {
    uploading.delete(me.id);
    fs.rmSync(tmp, { force: true });
  }
  tick(c); save();
  return view(c, me);
}

async function api(req, url) {
  const parts = url.pathname.split('/').filter(Boolean); // api, contests, CODE, action
  if (parts[1] !== 'contests') throw new Fail('غير موجود', 404);
  if (req.method === 'POST' && parts.length === 2) {
    limit(req);
    const b = await readBody(req);
    const title = String(b.title || '').trim().slice(0, 60) || 'تحدي التصميم';
    const theme = String(b.theme || '').trim().slice(0, 300);
    const size = Number(b.size), minutes = Number(b.minutes);
    if (!theme) throw new Fail('اكتب موضوع التحدي');
    if (!Number.isInteger(size) || size < 2 || size > 30) throw new Fail('عدد المشاركين من 2 إلى 30');
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 180) throw new Fail('الوقت من 1 إلى 180 دقيقة');
    if (Object.keys(contests).length >= 500) throw new Fail('الخادم ممتلئ حالياً', 503);
    const c = { code: rid(6), title, theme, size, minutes, phase: 'lobby', created: Date.now(), players: [] };
    const p = addPlayer(c, b);
    c.host = p.id;
    contests[c.code] = c; save();
    return { code: c.code, token: p.token };
  }
  const code = parts[2];
  if (!code || !Object.hasOwn(contests, code)) throw new Fail('المسابقة غير موجودة', 404);
  const c = contests[code];
  const action = parts[3];
  if (req.method === 'POST' && action === 'design') return uploadDesign(req, c);
  const body = req.method === 'POST' ? await readBody(req) : null;
  // من هنا حتى الرد لا يوجد await، فلا تتداخل الطلبات
  if (tick(c)) save();
  const me = c.players.find(p => p.token === req.headers['x-token']);
  if (req.method === 'GET' && !action) return view(c, me);
  if (req.method !== 'POST') throw new Fail('غير موجود', 404);

  if (action === 'join') {
    if (me) return { token: me.token };
    if (c.phase !== 'lobby') throw new Fail('بدأت المسابقة، لا يمكن الانضمام الآن', 409);
    const p = addPlayer(c, body);
    if (c.players.length >= c.size) startDesign(c);
    save();
    return { token: p.token };
  }
  if (!me) throw new Fail('أنت لست مشاركاً في هذه المسابقة', 403);

  if (action === 'profile') {
    const name = cleanName(body.name);
    if (body.avatar) { const f = saveImage(body.avatar, 600e3); removeImage(me.avatar); me.avatar = f; }
    me.name = name;
  } else if (action === 'rate') {
    if (c.phase !== 'rating') throw new Fail('التقييم غير متاح الآن', 409);
    const { designId, stars } = body;
    if (designId === me.designId) throw new Fail('لا يمكنك تقييم تصميمك', 403);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new Fail('اختر من 1 إلى 5 نجوم');
    if (designId in me.ratings) throw new Fail('قيّمت هذا التصميم مسبقاً', 409);
    if (toRate(c, me)[0] !== designId) throw new Fail('هذا التصميم ليس دورك الآن', 409);
    me.ratings[designId] = stars;
  } else if (action === 'end-rating') {
    if (me.id !== c.host) throw new Fail('للمنشئ فقط', 403);
    if (c.phase !== 'rating' || Date.now() - c.ratingStarted < HOST_CAN_END_RATING_AFTER) throw new Fail('غير متاح الآن', 409);
    startReveal(c);
  } else throw new Fail('غير موجود', 404);
  tick(c); save();
  return view(c, me);
}

// الصور لا تظهر إلا لمن يحق له رؤيتها في المرحلة الحالية
function canSee(file, token) {
  for (const c of Object.values(contests)) {
    const owner = c.players.find(p => p.design === file || p.avatar === file);
    if (!owner) continue;
    const me = c.players.find(p => p.token === token);
    if (!me) return false;
    if (owner.avatar === file || owner === me) return true;
    if (tick(c)) save();
    return c.phase === 'rating' || (c.phase === 'results' && Date.now() >= c.revealAt);
  }
  return false;
}

const INDEX = [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')].find(f => fs.existsSync(f));
const TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/mp4', webm: 'video/webm' };

// دعم Range ضروري لتشغيل الفيديو على الآيفون
function sendFile(req, res, file) {
  const full = path.join(IMG, file), size = fs.statSync(full).size;
  const head = { 'Content-Type': TYPES[file.split('.').pop()], 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'private, max-age=86400', 'Accept-Ranges': 'bytes' };
  let start = 0, end = size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], end); }
    else start = Math.max(0, size - +m[2]);
    if (start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
    status = 206; head['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  head['Content-Length'] = end - start + 1;
  res.writeHead(status, head);
  pipeline(fs.createReadStream(full, { start, end }), res).catch(() => {});
}

const server = http.createServer(async (req, res) => {
  const send = (status, body, type, extra) => {
    res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', ...extra });
    res.end(body);
  };
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return send(200, JSON.stringify(await api(req, url)), 'application/json; charset=utf-8');
    if (url.pathname.startsWith('/img/')) {
      const file = url.pathname.slice(5);
      if (!/^[\w-]+\.(jpg|png|webp|mp4|mov|webm)$/.test(file) || !canSee(file, url.searchParams.get('t'))) return send(404, 'not found', 'text/plain');
      return sendFile(req, res, file);
    }
    if (url.pathname === '/') return send(200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
    send(404, 'not found', 'text/plain');
  } catch (e) {
    if (!(e instanceof Fail)) console.error(e);
    send(e.status || 500, JSON.stringify({ error: e instanceof Fail ? e.message : 'خطأ في الخادم' }), 'application/json; charset=utf-8');
  }
});

// حذف المسابقات القديمة وصورها
setInterval(() => {
  let changed = false;
  for (const [code, c] of Object.entries(contests)) {
    if (Date.now() - c.created < KEEP_MS) continue;
    c.players.forEach(p => { removeImage(p.avatar); removeImage(p.design); });
    delete contests[code]; changed = true;
  }
  if (changed) save();
}, 3600000).unref();

server.listen(PORT, () => console.log('EDITING BATTLE يعمل على http://localhost:' + PORT));
