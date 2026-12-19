// Simpan sebagai: api/telegram.js (di repo GitHub Kendali)
// Webhook Telegram Bot untuk kontrol Kendali dari Huawei Band 11 (via Quick Reply emoji).
// Menggunakan database Upstash Redis yang sama dengan api/sync.js (hash: 'urge').

const DB_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const DB_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ALLOWED_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || '').trim();
const WEBHOOK_SECRET = String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
const TZ = process.env.APP_TZ || 'Asia/Jakarta';

const DEF_EM_MAP = {
  '😅': 'Mandi',
  '📚': 'Belajar',
  '💻': 'Kerja',
  '🕌': 'Shalat',
  '🏃': 'Olahraga',
  '⏹️': 'STOP',
  '⚠️': 'JATUH',
  '🛡️': 'DITAHAN',
};

const SPECIAL_STOP = 'STOP';
const SPECIAL_JATUH = 'JATUH';
const SPECIAL_DITAHAN = 'DITAHAN';

async function redis(cmd) {
  const r = await fetch(DB_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + DB_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

async function tgCall(method, payload) {
  if (!BOT_TOKEN) return null;
  const r = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return r.json().catch(() => null);
}

function pad(n) {
  return (n < 10 ? '0' : '') + n;
}

function normEmoji(s) {
  return String(s || '').trim().replace(/\uFE0F/g, '');
}

function uid() {
  return Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
}

function getTzParts(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const out = {};
  for (const p of parts) if (p.type !== 'literal') out[p.type] = Number(p.value);
  if (out.hour === 24) out.hour = 0;
  return out;
}

function dateKeyInTz(ms) {
  const p = getTzParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

function hmInTz(ms) {
  const p = getTzParts(ms);
  return `${pad(p.hour)}.${pad(p.minute)}`;
}

function tzOffsetMs(ms) {
  const p = getTzParts(ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const baseSec = Math.floor(ms / 1000) * 1000;
  return asUtc - baseSec;
}

function nextMidnightMsInTz(ms) {
  const p = getTzParts(ms);
  const nextUtcMidnight = Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0);
  return nextUtcMidnight - tzOffsetMs(ms);
}

function durText(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(t / 60);
  const h = Math.floor(m / 60);
  const s = t % 60;
  const rm = m % 60;
  if (h > 0 && rm > 0) return `${h}j ${rm}m`;
  if (h > 0) return `${h}j`;
  if (rm > 0) return `${rm}m`;
  return `${s}d`;
}

async function getHashJson(key) {
  const val = await redis(['HGET', 'urge', key]);
  if (!val) return null;
  try {
    return JSON.parse(val);
  } catch {
    return null;
  }
}

async function setHashJson(key, obj) {
  const text = JSON.stringify(obj);
  if (text.length > 900000) throw new Error('data terlalu besar');
  await redis(['HSET', 'urge', key, text]);
}

function ensureCfg(cfg, todayKey) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  if (!Array.isArray(c.opts)) c.opts = [15, 30, 60];
  if (typeof c.u !== 'number') c.u = 0;
  if (!c.st) c.st = todayKey;
  c.why = c.why || '';
  c.plan = c.plan || '';
  if (!Array.isArray(c.tags)) c.tags = ['bosan', 'capek', 'stres', 'sendirian', 'malam', 'scroll hp', 'lapar', 'emosi'];
  if (!c.tk || !Array.isArray(c.tk.list)) c.tk = { list: [], u: 0 };
  if (!c.ac || typeof c.ac !== 'object') c.ac = { id: null, st: 0, u: 0 };
  if (!c.em || !c.em.map || typeof c.em.map !== 'object') {
    c.em = { map: { ...DEF_EM_MAP }, u: 0 };
  }
  return c;
}

function taskNameById(cfg, id) {
  const found = (cfg.tk.list || []).find((x) => x.id === id);
  return found ? found.name : '(dihapus)';
}

function resolveEmojiAction(cfg, rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;

  const map = (cfg.em && cfg.em.map) || DEF_EM_MAP;
  const normInput = normEmoji(trimmed);

  // 1. Exact emoji match (tolerant of variation selector U+FE0F)
  for (const emoji of Object.keys(map)) {
    if (normEmoji(emoji) === normInput) {
      return { emoji, target: String(map[emoji] || '').trim() };
    }
  }

  // 2. Direct text fallback (mis. mengetik "Mandi", "stop", "jatuh", "ditahan")
  const low = trimmed.toLowerCase();
  if (low === 'stop' || low === 'berhenti' || low === 'selesai') {
    return { emoji: '⏹️', target: SPECIAL_STOP };
  }
  if (low === 'jatuh') return { emoji: '⚠️', target: SPECIAL_JATUH };
  if (low === 'ditahan' || low === 'tahan') return { emoji: '🛡️', target: SPECIAL_DITAHAN };

  // 3. Match existing task name or mapped activity name case-insensitively
  for (const emoji of Object.keys(map)) {
    const t = String(map[emoji] || '').trim();
    if (t && t.toLowerCase() === low) return { emoji, target: t };
  }
  const existing = (cfg.tk.list || []).find((x) => String(x.name || '').toLowerCase() === low);
  if (existing) return { emoji: '•', target: existing.name };

  return null;
}

function formatMapLines(cfg) {
  const map = (cfg.em && cfg.em.map) || DEF_EM_MAP;
  const entries = Object.keys(map);
  if (!entries.length) return 'Belum ada mapping emoji. Atur di Pengaturan web Kendali.';
  return entries
    .map((em) => {
      const t = String(map[em] || '').trim();
      const label =
        t === SPECIAL_STOP
          ? 'Stop timer'
          : t === SPECIAL_JATUH
          ? 'Catat jatuh'
          : t === SPECIAL_DITAHAN
          ? 'Dorongan ditahan'
          : t;
      return `${em} → ${label}`;
    })
    .join('\n');
}

function buildKeyboard(cfg) {
  const map = (cfg.em && cfg.em.map) || DEF_EM_MAP;
  const keys = Object.keys(map);
  const rows = [];
  for (let i = 0; i < keys.length; i += 2) {
    const row = keys.slice(i, i + 2).map((em) => ({
      text: `${em} ${map[em] === SPECIAL_STOP ? 'Stop' : map[em] === SPECIAL_JATUH ? 'Jatuh' : map[em] === SPECIAL_DITAHAN ? 'Ditahan' : map[em]}`,
      callback_data: 'em:' + em,
    }));
    rows.push(row);
  }
  return { inline_keyboard: rows };
}

async function addSplitLogs(tid, name, a, b, extra) {
  let seg = a;
  let i = 0;
  const dirtyDocs = {};
  const now = Date.now();

  while (seg < b && i < 40) {
    const k = dateKeyInTz(seg);
    const m = k.slice(0, 7);
    const e = Math.min(b, nextMidnightMsInTz(seg));
    if (e <= seg) break;

    if (!dirtyDocs[m]) {
      const existing = await getHashJson(m);
      dirtyDocs[m] = existing && typeof existing.days === 'object' && existing.days ? existing : { days: {} };
    }
    const day = dirtyDocs[m].days[k] || (dirtyDocs[m].days[k] = { ev: {} });
    day.lg = day.lg || {};
    const entry = { n: name, a: seg, b: e, u: now };
    if (extra) {
      if (extra.i) entry.i = extra.i;
      if (extra.q) entry.q = extra.q;
      if (extra.tg) entry.tg = extra.tg;
    }
    day.lg['l' + a.toString(36) + '_' + tid + '_' + i] = entry;
    seg = e;
    i++;
  }

  for (const m of Object.keys(dirtyDocs)) {
    await setHashJson(m, dirtyDocs[m]);
  }
}

async function getDayStats(dateKey) {
  const m = dateKey.slice(0, 7);
  const doc = await getHashJson(m);
  const day = doc && doc.days && doc.days[dateKey];
  let totalMs = 0;
  let jatuh = 0;
  let ditahan = 0;
  let lastLog = null;

  if (day) {
    if (day.lg) {
      for (const id of Object.keys(day.lg)) {
        const l = day.lg[id];
        if (!l || l.x) continue;
        if (l.b > l.a) totalMs += l.b - l.a;
        if (!lastLog || l.b > lastLog.b) lastLog = l;
      }
    }
    if (day.ev) {
      for (const id of Object.keys(day.ev)) {
        const ev = day.ev[id];
        if (!ev || ev.x) continue;
        if (ev.k === 'u') ditahan++;
        else jatuh++;
      }
    }
  }
  return { doc, totalMs, jatuh, ditahan, lastLog };
}

async function handleAction(action, cfg, now) {
  const todayKey = dateKeyInTz(now);
  const target = action.target;
  const targetUp = target.toUpperCase();
  const ac = cfg.ac;
  const hasRunning = !!(ac && ac.id && ac.st > 0);
  const runName = hasRunning ? ac.n || taskNameById(cfg, ac.id) : '';

  // 1. STOP
  if (targetUp === SPECIAL_STOP) {
    if (!hasRunning) {
      return 'ℹ️ Tidak ada timer yang sedang jalan.';
    }
    const elapsed = Math.max(0, now - ac.st);
    if (elapsed > 1000) {
      await addSplitLogs(ac.id, runName, ac.st, now, { i: ac.i, tg: ac.tg });
    }
    cfg.ac = { id: null, st: 0, u: now };
    await setHashJson('cfg', cfg);
    const st = await getDayStats(todayKey);
    return `⏹️ Stop: ${runName} (${durText(elapsed)})\nTotal hari ini: ${durText(st.totalMs)}`;
  }

  // 2. JATUH / DITAHAN
  if (targetUp === SPECIAL_JATUH || targetUp === SPECIAL_DITAHAN) {
    const isUrge = targetUp === SPECIAL_DITAHAN;
    const m = todayKey.slice(0, 7);
    const st = await getDayStats(todayKey);
    const doc = st.doc && typeof st.doc.days === 'object' && st.doc.days ? st.doc : { days: {} };
    const day = doc.days[todayKey] || (doc.days[todayKey] = { ev: {} });
    day.ev = day.ev || {};

    let ctx = '';
    if (hasRunning) ctx = runName;
    else if (st.lastLog && st.lastLog.b <= now && now - st.lastLog.b <= 15 * 60000) ctx = st.lastLog.n;

    const ev = { t: now, s: 0 };
    if (isUrge) ev.k = 'u';
    if (ctx) ev.ac = ctx;
    day.ev[uid()] = ev;
    await setHashJson(m, doc);

    if (isUrge) {
      return `🛡️ Dorongan ditahan (${hmInTz(now)})\nHari ini: ${st.ditahan + 1} ditahan. Mantap, lanjutkan!`;
    }
    return `⚠️ Jatuh tercatat (${hmInTz(now)})${ctx ? '\nSaat: ' + ctx : ''}\nHari ini: ${st.jatuh + 1} jatuh. Tarik napas, kembali ke jalur.`;
  }

  // 3. MULAI / GANTI AKTIVITAS
  if (hasRunning && runName.toLowerCase() === target.toLowerCase()) {
    return `${action.emoji} ${runName} sudah jalan (${durText(now - ac.st)}).\nKirim ⏹️ kalau mau berhenti.`;
  }

  let prevMsg = '';
  if (hasRunning) {
    const elapsed = Math.max(0, now - ac.st);
    if (elapsed > 1000) {
      await addSplitLogs(ac.id, runName, ac.st, now, { i: ac.i, tg: ac.tg });
    }
    prevMsg = `\nSelesai: ${runName} (${durText(elapsed)})`;
  }

  let task = (cfg.tk.list || []).find((x) => String(x.name || '').toLowerCase() === target.toLowerCase());
  if (!task) {
    task = { id: uid(), name: target };
    cfg.tk.list.push(task);
    cfg.tk.u = now;
  }

  cfg.ac = { id: task.id, n: task.name, st: now, u: now };
  await setHashJson('cfg', cfg);

  return `${action.emoji} ${task.name} dimulai (${hmInTz(now)})${prevMsg}`;
}

const LAST_PING_KEY = 'kendali:tg_last';
const DUE_FOR_KEY = 'kendali:tg_due_for';

function isWithinHours(hour, start, end) {
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

function getPingSecret(req) {
  const hdr = String(req.headers['x-telegram-bot-api-secret-token'] || '').trim();
  if (hdr) return hdr;
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return String((req.query && req.query.secret) || '').trim();
}

function parseIntParam(val, def, min, max) {
  const n = parseInt(String(val == null ? '' : val), 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

async function handlePing(req, res) {
  if (!WEBHOOK_SECRET) {
    return res.status(403).json({ error: 'TELEGRAM_WEBHOOK_SECRET belum diatur di Vercel' });
  }
  if (getPingSecret(req) !== WEBHOOK_SECRET) {
    return res.status(401).json({ error: 'secret tidak valid' });
  }
  if (!DB_URL || !DB_TOKEN || !BOT_TOKEN || !ALLOWED_CHAT_ID) {
    return res.status(500).json({ error: 'environment belum lengkap (redis/botToken/chatId)' });
  }

  const q = req.query || {};
  const force = String(q.force || '') === '1' || String(q.force || '').toLowerCase() === 'true';
  const startHour = parseIntParam(q.start, 6, 0, 23);
  const endHour = parseIntParam(q.end, 23, 0, 24);
  const gapMin = parseIntParam(q.gap, 55, 1, 720);

  const now = Date.now();
  const tzParts = getTzParts(now);
  const todayKey = dateKeyInTz(now);
  const cfg = ensureCfg(await getHashJson('cfg'), todayKey);
  const ac = cfg.ac;
  const hasRunning = !!(ac && ac.id && ac.st > 0);
  const runningMs = hasRunning ? Math.max(0, now - ac.st) : 0;
  const runningName = hasRunning ? ac.n || taskNameById(cfg, ac.id) : '';
  const runningText = hasRunning ? `${runningName} (${durText(runningMs)})` : 'senggang';

  // Cek apakah target waktu kegiatan yang berjalan sudah habis
  const isDue = !!(hasRunning && ac.tg && ac.tg > 0 && runningMs >= ac.tg * 60000);
  let shouldAlertDue = false;
  if (isDue) {
    const dueFor = await redis(['GET', DUE_FOR_KEY]);
    shouldAlertDue = String(dueFor || '') !== String(ac.st);
  }

  if (!force && !shouldAlertDue) {
    if (!isWithinHours(tzParts.hour, startHour, endHour)) {
      return res.status(200).json({
        ok: true,
        sent: false,
        skipped: 'quiet_hours',
        hour: tzParts.hour,
        activeWindow: `${pad(startHour)}:00-${pad(endHour)}:00`,
      });
    }
    const lastTs = Number((await redis(['GET', LAST_PING_KEY])) || 0);
    const elapsedMin = lastTs > 0 ? (now - lastTs) / 60000 : Infinity;
    if (elapsedMin < gapMin) {
      return res.status(200).json({
        ok: true,
        sent: false,
        skipped: 'recent_activity',
        elapsedMin: Math.floor(elapsedMin),
        nextInMin: Math.ceil(gapMin - elapsedMin),
      });
    }
  }

  let text;
  let reason;
  if (shouldAlertDue) {
    reason = 'due';
    text = `⏰ Waktu ${runningName} habis (${durText(runningMs)}, target ${ac.tg}m).\nLanjut apa? Balas emoji dari Huawei Band atau ⏹️ untuk stop.`;
  } else {
    reason = force ? 'force' : 'checkin';
    text = `⏰ Lagi ngapain sekarang? (${hmInTz(now)})\nSaat ini: ${runningText}\nBalas dengan emoji Quick Reply dari Huawei Band.`;
  }

  await tgCall('sendMessage', {
    chat_id: ALLOWED_CHAT_ID,
    text,
    reply_markup: buildKeyboard(cfg),
  });
  await redis(['SET', LAST_PING_KEY, String(now)]);
  if (shouldAlertDue) {
    await redis(['SET', DUE_FOR_KEY, String(ac.st)]);
  }

  return res.status(200).json({ ok: true, sent: true, reason, running: runningText });
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  // Auto check-in / tombol panggil ulang notifikasi (GET atau POST ?action=ping)
  if (req.query && String(req.query.action || '').toLowerCase() === 'ping') {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return res.status(405).json({ error: 'metode tidak didukung' });
    }
    try {
      return await handlePing(req, res);
    } catch (e) {
      console.error('telegram ping error:', e);
      return res.status(500).json({ error: String(e.message || e) });
    }
  }

  // Health check / status endpoint (tanpa membocorkan secret apa pun)
  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      service: 'kendali-telegram',
      tz: TZ,
      pingEndpoint: true,
      configured: {
        redis: !!(DB_URL && DB_TOKEN),
        botToken: !!BOT_TOKEN,
        chatIdLocked: !!ALLOWED_CHAT_ID,
        webhookSecret: !!WEBHOOK_SECRET,
      },
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'metode tidak didukung' });
  }

  if (WEBHOOK_SECRET) {
    const hdr = req.headers['x-telegram-bot-api-secret-token'];
    if (hdr !== WEBHOOK_SECRET) return res.status(401).json({ error: 'secret tidak valid' });
  }

  if (!DB_URL || !DB_TOKEN || !BOT_TOKEN) {
    return res.status(500).json({ error: 'environment belum lengkap' });
  }

  try {
    const update = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const cb = update.callback_query;
    const msg = update.message || (cb && cb.message);
    if (!msg || !msg.chat) return res.status(200).json({ ok: true });

    const chatId = String(msg.chat.id);
    const rawText = cb ? String(cb.data || '').replace(/^em:/, '') : String(msg.text || '').trim();
    const low = rawText.toLowerCase();

    if (cb && cb.id) {
      await tgCall('answerCallbackQuery', { callback_query_id: cb.id });
    }

    // Perintah /id selalu bisa dipakai agar pengguna mudah menyalin chat ID untuk setup awal
    if (low === '/id') {
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Chat ID kamu:\n${chatId}\n\nSalin angka ini ke Vercel → Settings → Environment Variables → TELEGRAM_CHAT_ID`,
      });
      return res.status(200).json({ ok: true });
    }

    // Tolak semua perintah ubah data jika TELEGRAM_CHAT_ID belum di-set (keamanan)
    if (!ALLOWED_CHAT_ID) {
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Bot belum dikunci ke akunmu.\nKirim /id untuk melihat Chat ID kamu (${chatId}), lalu simpan ke TELEGRAM_CHAT_ID di Vercel.`,
      });
      return res.status(200).json({ ok: true });
    }

    // Abaikan diam-diam jika bukan pemilik akun
    if (chatId !== ALLOWED_CHAT_ID) {
      return res.status(200).json({ ok: true });
    }

    const now = Date.now();
    const todayKey = dateKeyInTz(now);
    const cfg = ensureCfg(await getHashJson('cfg'), todayKey);
    await redis(['SET', LAST_PING_KEY, String(now)]);

    if (low === '/start' || low === '/help') {
      const ac = cfg.ac;
      const running = ac && ac.id ? `${ac.n || taskNameById(cfg, ac.id)} (${durText(now - ac.st)})` : 'tidak ada';
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Kendali Bot siap dipakai.\nSedang jalan: ${running}\n\nDaftar emoji aktif:\n${formatMapLines(cfg)}\n\nPerintah: /status, /ping, /id`,
        reply_markup: buildKeyboard(cfg),
      });
      return res.status(200).json({ ok: true });
    }

    if (low === '/ping' || low === '/ask' || low === 'cek') {
      const ac = cfg.ac;
      const running = ac && ac.id ? `${ac.n || taskNameById(cfg, ac.id)} (${durText(now - ac.st)})` : 'senggang';
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Lagi ngapain sekarang?\nSaat ini: ${running}\nBalas dengan emoji Quick Reply dari Huawei Band.`,
        reply_markup: buildKeyboard(cfg),
      });
      return res.status(200).json({ ok: true });
    }

    if (low === '/status' || low === 'status') {
      const ac = cfg.ac;
      const st = await getDayStats(todayKey);
      const runningMs = ac && ac.id && ac.st > 0 ? Math.max(0, now - ac.st) : 0;
      const running = ac && ac.id ? `${ac.n || taskNameById(cfg, ac.id)} (${durText(runningMs)})` : 'senggang';
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Status (${hmInTz(now)})\nJalan: ${running}\nTercatat hari ini: ${durText(st.totalMs)}\nJatuh: ${st.jatuh} · Ditahan: ${st.ditahan}`,
      });
      return res.status(200).json({ ok: true });
    }

    const action = resolveEmojiAction(cfg, rawText);
    if (!action) {
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Emoji/perintah "${rawText}" belum dikenal.\n\nDaftar aktif:\n${formatMapLines(cfg)}`,
      });
      return res.status(200).json({ ok: true });
    }

    const reply = await handleAction(action, cfg, now);
    await tgCall('sendMessage', { chat_id: chatId, text: reply });
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('telegram webhook error:', e);
    return res.status(500).json({ error: String(e.message || e) });
  }
};
