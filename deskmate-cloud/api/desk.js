const crypto = require('crypto');

const STATE_KEY = 'deskmate:pro:state:v2';
const TZ_OFFSET_MIN = Number.isFinite(Number(process.env.DEFAULT_TZ_OFFSET_MINUTES))
  ? Number(process.env.DEFAULT_TZ_OFFSET_MINUTES)
  : 330;
const TIMEZONE_NAME = (process.env.DEFAULT_TIMEZONE || 'Asia/Colombo').trim();

const REDIS_URL = (
  process.env.UPSTASH_REDIS_REST_URL ||
  process.env.KV_REST_API_URL ||
  ''
)
  .trim()
  .replace(/\/+$/, '');

const REDIS_TOKEN = (
  process.env.UPSTASH_REDIS_REST_TOKEN ||
  process.env.KV_REST_API_TOKEN ||
  ''
).trim();

const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_TOKEN_SECRET = (process.env.ADMIN_TOKEN_SECRET || '').trim();
const DEVICE_API_KEY = (process.env.DEVICE_API_KEY || '').trim();

const VALID_STATUSES = new Set(['FREE', 'OCCUPIED', 'AWAY', 'MEETING', 'BLOCKED']);
const VALID_BUZZER = new Set(['none', 'short', 'double', 'meeting']);

function defaultState() {
  return {
    deskStatus: 'FREE',
    currentUser: '',
    statusNote: 'Ready for booking',
    buzzerAlert: { pattern: 'none', nonce: 0, updatedAt: null },
    lastDeviceSync: null,
    deviceInfo: { fw: 'unknown', ip: '-', rssi: null, uptimeSec: null, tempC: null },
    bookings: [],
    meetings: [],
    blocks: [],
    updatedAt: new Date().toISOString()
  };
}

function getLocalClock(nowMs = Date.now()) {
  const safeMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const shifted = new Date(safeMs + TZ_OFFSET_MIN * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
  const time = `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
  const sec = pad(shifted.getUTCSeconds());
  return {
    date,
    time,
    dateTime: `${date} ${time}:${sec}`,
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  };
}

function isValidDate(str) {
  return typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str);
}

function isValidTime(str) {
  if (typeof str !== 'string' || !/^\d{2}:\d{2}$/.test(str.trim())) return false;
  const [h, m] = str.trim().split(':').map(Number);
  return Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function toMinutes(hhmm, fallback = null) {
  if (typeof hhmm !== 'string') return fallback;
  const trimmed = hhmm.trim();
  if (!trimmed.includes(':')) return fallback;
  const parts = trimmed.split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return fallback;
  if (h < 0 || h > 23 || m < 0 || m > 59) return fallback;
  return h * 60 + m;
}

function addMinutes(hhmm, delta) {
  const base = toMinutes(hhmm, 0);
  const total = Math.min(23 * 60 + 59, Math.max(0, base + Math.max(1, Number(delta) || 30)));
  const h = String(Math.floor(total / 60)).padStart(2, '0');
  const m = String(total % 60).padStart(2, '0');
  return `${h}:${m}`;
}

function overlaps(s1, e1, s2, e2) {
  if (
    typeof s1 !== 'number' ||
    typeof e1 !== 'number' ||
    typeof s2 !== 'number' ||
    typeof e2 !== 'number'
  ) {
    return false;
  }
  return s1 < e2 && s2 < e1;
}

function cleanText(val, maxLen = 100) {
  return String(val ?? '').trim().slice(0, maxLen);
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isRedisConfigured() {
  return Boolean(REDIS_URL && REDIS_TOKEN && /^https?:\/\//i.test(REDIS_URL));
}

async function redisCommand(command) {
  if (!isRedisConfigured()) {
    throw new Error(
      'Redis is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL and KV_REST_API_TOKEN) in Vercel Environment Variables.'
    );
  }
  const resp = await fetch(REDIS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(command)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) {
    throw new Error(data.error || `Upstash HTTP ${resp.status}`);
  }
  return data.result;
}

async function loadState() {
  const raw = await redisCommand(['GET', STATE_KEY]);
  if (!raw) return defaultState();
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return {
      ...defaultState(),
      ...(parsed && typeof parsed === 'object' ? parsed : {}),
      buzzerAlert: { ...defaultState().buzzerAlert, ...((parsed && parsed.buzzerAlert) || {}) },
      deviceInfo: { ...defaultState().deviceInfo, ...((parsed && parsed.deviceInfo) || {}) },
      bookings: Array.isArray(parsed && parsed.bookings) ? parsed.bookings : [],
      meetings: Array.isArray(parsed && parsed.meetings) ? parsed.meetings : [],
      blocks: Array.isArray(parsed && parsed.blocks) ? parsed.blocks : []
    };
  } catch {
    return defaultState();
  }
}

async function saveState(state) {
  state.updatedAt = new Date().toISOString();
  await redisCommand(['SET', STATE_KEY, JSON.stringify(state)]);
  return state;
}

function signAdminToken(username) {
  const payload = { u: username, exp: Date.now() + 24 * 60 * 60 * 1000 };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', ADMIN_TOKEN_SECRET).update(body).digest('base64url');
  return { token: `${body}.${sig}`, expiresAt: new Date(payload.exp).toISOString() };
}

function verifyAdminRequest(req) {
  if (!ADMIN_TOKEN_SECRET) return false;
  const headers = (req && req.headers) || {};
  const auth = headers.authorization || headers.Authorization || '';
  const match = String(auth).match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const parts = match[1].trim().split('.');
  if (parts.length !== 2) return false;
  const [body, sig] = parts;
  const expected = crypto.createHmac('sha256', ADMIN_TOKEN_SECRET).update(body).digest('base64url');
  if (!safeEqual(sig, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return Boolean(payload && payload.u === ADMIN_USERNAME && Number(payload.exp) > Date.now());
  } catch {
    return false;
  }
}

function verifyDeviceKey(req, queryObj) {
  if (!DEVICE_API_KEY) return true;
  const headers = (req && req.headers) || {};
  const headerKey = String(headers['x-device-api-key'] || headers['X-Device-API-Key'] || '').trim();
  const auth = headers.authorization || headers.Authorization || '';
  const bearer = String(auth).match(/^Bearer\s+(.+)$/i);
  const candidate = headerKey || (bearer ? bearer[1].trim() : '') || String((queryObj && queryObj.key) || '').trim();
  return Boolean(candidate && safeEqual(candidate, DEVICE_API_KEY));
}

async function readBody(req) {
  if (!req) return {};
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  if (typeof req[Symbol.asyncIterator] !== 'function') return {};
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return {}; }
}

function computeSnapshot(state) {
  const clock = getLocalClock();
  const nowMin = clock.minutes;

  const blocks = Array.isArray(state.blocks) ? state.blocks : [];
  const meetings = Array.isArray(state.meetings) ? state.meetings : [];
  const bookings = Array.isArray(state.bookings) ? state.bookings : [];

  const activeBlock = blocks.find((b) => {
    if (!b || (!b.recurringDaily && b.date !== clock.date)) return false;
    const s = toMinutes(b.start);
    const e = toMinutes(b.end);
    return s !== null && e !== null && overlaps(nowMin, nowMin + 1, s, e);
  });

  const activeMeeting = meetings.find((m) => {
    if (!m || m.date !== clock.date) return false;
    const start = toMinutes(m.time);
    if (start === null) return false;
    const end = start + (Number(m.durationMin) || 30);
    return overlaps(nowMin, nowMin + 1, start, end);
  });

  const activeBooking = bookings.find((b) => {
    if (!b || b.date !== clock.date) return false;
    const s = toMinutes(b.start);
    const e = toMinutes(b.end);
    return s !== null && e !== null && overlaps(nowMin, nowMin + 1, s, e);
  });

  const pendingReminder = meetings.find((m) => {
    if (!m || m.date !== clock.date) return false;
    const start = toMinutes(m.time);
    if (start === null) return false;
    const remindAt = start - Math.max(0, Number(m.remindBeforeMin) || 0);
    return nowMin >= remindAt && nowMin < start;
  });

  let effectiveStatus = state.deskStatus || 'FREE';
  let statusSubtitle = state.statusNote || 'Ready for booking';
  let oledLine1 = 'DESK FREE';
  let oledLine2 = state.statusNote || 'Available now';

  if (activeBlock) {
    effectiveStatus = 'BLOCKED';
    statusSubtitle = activeBlock.reason || activeBlock.title || 'Blocked';
    oledLine1 = 'ADMIN BLOCK';
    oledLine2 = activeBlock.title || 'Blocked';
  } else if (activeMeeting) {
    effectiveStatus = 'MEETING';
    statusSubtitle = `${activeMeeting.title || 'Meeting'} (${activeMeeting.time || ''})`;
    oledLine1 = 'IN MEETING';
    oledLine2 = activeMeeting.title || 'Meeting';
  } else if (activeBooking) {
    effectiveStatus = 'OCCUPIED';
    statusSubtitle = `Booked by ${activeBooking.person || 'User'} — ${activeBooking.title || 'Booking'}`;
    oledLine1 = 'BOOKED';
    oledLine2 = `${activeBooking.person || ''} ${activeBooking.start || ''}`.trim();
  } else if (effectiveStatus === 'OCCUPIED') {
    oledLine1 = 'OCCUPIED';
    oledLine2 = state.currentUser || state.statusNote || 'In use';
  } else if (effectiveStatus === 'AWAY') {
    oledLine1 = 'STEPPED AWAY';
    oledLine2 = state.statusNote || 'Back shortly';
  } else if (effectiveStatus === 'MEETING') {
    oledLine1 = 'IN MEETING';
    oledLine2 = state.statusNote || 'Do not disturb';
  } else if (effectiveStatus === 'BLOCKED') {
    oledLine1 = 'BLOCKED';
    oledLine2 = state.statusNote || 'Unavailable';
  }

  const upcomingCandidates = [];

  for (const b of blocks) {
    if (!b || (!b.recurringDaily && b.date !== clock.date)) continue;
    const min = toMinutes(b.start);
    if (min !== null && min > nowMin) {
      upcomingCandidates.push({ kind: 'Block', time: b.start, min, title: b.title || 'Block' });
    }
  }
  for (const m of meetings) {
    if (!m || m.date !== clock.date) continue;
    const min = toMinutes(m.time);
    if (min !== null && min > nowMin) {
      upcomingCandidates.push({ kind: 'Meeting', time: m.time, min, title: m.title || 'Meeting' });
    }
  }
  for (const bk of bookings) {
    if (!bk || bk.date !== clock.date) continue;
    const min = toMinutes(bk.start);
    if (min !== null && min > nowMin) {
      upcomingCandidates.push({
        kind: 'Booking',
        time: bk.start,
        min,
        title: `${bk.person || 'User'}: ${bk.title || 'Booking'}`
      });
    }
  }

  upcomingCandidates.sort((a, b) => a.min - b.min);
  const nextEvent = upcomingCandidates[0] || null;
  const leds = {
    green: effectiveStatus === 'FREE',
    red: effectiveStatus === 'OCCUPIED' || effectiveStatus === 'MEETING' || effectiveStatus === 'BLOCKED'
  };

  const suggestedBuzzer =
    state.buzzerAlert && state.buzzerAlert.pattern && state.buzzerAlert.pattern !== 'none'
      ? state.buzzerAlert.pattern
      : pendingReminder
        ? 'meeting'
        : 'none';

  return {
    clock,
    effectiveStatus,
    statusSubtitle,
    oledLine1: String(oledLine1).slice(0, 20),
    oledLine2: String(oledLine2).slice(0, 20),
    oledLine3: nextEvent ? `NEXT ${nextEvent.time} ${nextEvent.title}`.slice(0, 20) : 'NO MORE EVENTS TODAY',
    leds,
    nextEvent,
    pendingReminder: pendingReminder || null,
    suggestedBuzzer
  };
}

function sendJson(res, status, payload) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Device-API-Key');
  res.status(status).send(JSON.stringify(payload));
}

function parseRouteAndId(req) {
  const q = req && req.query && typeof req.query === 'object' ? req.query : {};
  let searchParams = new URLSearchParams();
  try {
    const parsedUrl = new URL(req && req.url ? String(req.url) : '/', 'http://localhost');
    searchParams = parsedUrl.searchParams;
  } catch {
    // Fallback if req.url is malformed
  }
  const route = String(q.route ?? searchParams.get('route') ?? '').trim();
  const id = String(q.id ?? searchParams.get('id') ?? '').trim();
  const query = {};
  for (const [k, v] of searchParams.entries()) {
    query[k] = v;
  }
  return { route, id, query };
}

function validateBookingConflict(state, date, start, end, excludeId = null) {
  const sMin = toMinutes(start);
  const eMin = toMinutes(end);
  if (sMin === null || eMin === null || sMin >= eMin) {
    return { status: 400, error: 'End time must be after start time.' };
  }

  for (const b of state.blocks || []) {
    if (!b || (!b.recurringDaily && b.date !== date)) continue;
    const bs = toMinutes(b.start);
    const be = toMinutes(b.end);
    if (bs !== null && be !== null && overlaps(sMin, eMin, bs, be)) {
      return {
        status: 409,
        error: `That time is blocked by Admin: "${b.title}" (${b.start}–${b.end}).`
      };
    }
  }

  for (const m of state.meetings || []) {
    if (!m || m.date !== date) continue;
    const ms = toMinutes(m.time);
    if (ms === null) continue;
    const dur = Math.max(1, Number(m.durationMin) || 30);
    const me = ms + dur;
    if (overlaps(sMin, eMin, ms, me)) {
      const meFmt = addMinutes(m.time, dur);
      return {
        status: 409,
        error: `Conflicts with meeting "${m.title}" (${m.time}–${meFmt}).`
      };
    }
  }

  for (const bk of state.bookings || []) {
    if (!bk || bk.id === excludeId || bk.date !== date) continue;
    const bs = toMinutes(bk.start);
    const be = toMinutes(bk.end);
    if (bs !== null && be !== null && overlaps(sMin, eMin, bs, be)) {
      return {
        status: 409,
        error: `Already booked by ${bk.person} ("${bk.title}", ${bk.start}–${bk.end}).`
      };
    }
  }

  return null;
}

module.exports = async function handler(req, res) {
  if (req && req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Device-API-Key');
    return res.status(204).end();
  }

  const { route, id, query } = parseRouteAndId(req);

  if (route === 'health' || route === '') {
    let redisConnected = false;
    let redisError = null;
    if (isRedisConfigured()) {
      try {
        const pong = await redisCommand(['PING']);
        redisConnected = pong === 'PONG';
      } catch (err) {
        redisError = err.message;
      }
    }
    return sendJson(res, 200, {
      ok: true,
      service: 'deskmate-cloud',
      version: '2.1.1',
      redisConfigured: isRedisConfigured(),
      redisConnected,
      redisError,
      adminConfigured: Boolean(ADMIN_PASSWORD && ADMIN_TOKEN_SECRET),
      deviceApiKeyEnabled: Boolean(DEVICE_API_KEY),
      timezone: TIMEZONE_NAME,
      tzOffsetMinutes: TZ_OFFSET_MIN,
      clock: getLocalClock()
    });
  }

  try {
    if (route === 'admin-login' && req.method === 'POST') {
      if (!ADMIN_PASSWORD || !ADMIN_TOKEN_SECRET) {
        return sendJson(res, 500, {
          ok: false,
          error: 'ADMIN_PASSWORD or ADMIN_TOKEN_SECRET is missing in Vercel Environment Variables.'
        });
      }
      const body = await readBody(req);
      const user = cleanText(body.username, 64);
      const pass = String(body.password || '');
      if (!safeEqual(user, ADMIN_USERNAME) || !safeEqual(pass, ADMIN_PASSWORD)) {
        return sendJson(res, 401, { ok: false, error: 'Invalid admin username or password.' });
      }
      const issued = signAdminToken(user);
      return sendJson(res, 200, { ok: true, username: user, ...issued });
    }

    if (route === 'admin-logout' && req.method === 'POST') {
      return sendJson(res, 200, { ok: true });
    }

    if (route === 'admin-verify' && req.method === 'GET') {
      if (!verifyAdminRequest(req)) return sendJson(res, 401, { ok: false, error: 'Session expired.' });
      return sendJson(res, 200, { ok: true, username: ADMIN_USERNAME });
    }

    if (!isRedisConfigured()) {
      return sendJson(res, 503, {
        ok: false,
        configMissing: true,
        error:
          'Redis is not connected. Add UPSTASH_REDIS_REST_URL & UPSTASH_REDIS_REST_TOKEN (or link Upstash KV) in Vercel Settings → Environment Variables and redeploy.'
      });
    }

    if (route === 'state' && req.method === 'GET') {
      const state = await loadState();
      const snap = computeSnapshot(state);
      return sendJson(res, 200, {
        ok: true,
        timezone: TIMEZONE_NAME,
        tzOffsetMinutes: TZ_OFFSET_MIN,
        ...snap,
        deskStatus: state.deskStatus,
        currentUser: state.currentUser,
        statusNote: state.statusNote,
        buzzerAlert: state.buzzerAlert,
        lastDeviceSync: state.lastDeviceSync,
        deviceInfo: state.deviceInfo,
        bookings: state.bookings,
        meetings: state.meetings,
        blocks: state.blocks,
        updatedAt: state.updatedAt
      });
    }

    if (route === 'device-sync' && (req.method === 'GET' || req.method === 'POST')) {
      if (!verifyDeviceKey(req, query)) {
        return sendJson(res, 401, { ok: false, error: 'Invalid DEVICE_API_KEY.' });
      }
      const state = await loadState();
      let dirty = false;

      if (req.method === 'POST') {
        const body = await readBody(req);
        state.lastDeviceSync = new Date().toISOString();
        dirty = true;

        if (body.fw) state.deviceInfo.fw = cleanText(body.fw, 32);
        if (body.ip) state.deviceInfo.ip = cleanText(body.ip, 45);
        if (body.rssi !== undefined && body.rssi !== null) state.deviceInfo.rssi = Number(body.rssi);
        if (body.uptimeSec !== undefined) state.deviceInfo.uptimeSec = Number(body.uptimeSec);
        if (body.tempC !== undefined && body.tempC !== null) state.deviceInfo.tempC = Number(body.tempC);

        const reqStatus = cleanText(body.status, 16).toUpperCase();
        if (VALID_STATUSES.has(reqStatus)) {
          state.deskStatus = reqStatus;
          if (body.note !== undefined) state.statusNote = cleanText(body.note, 64);
        }
        if (body.button === 'toggle') {
          state.deskStatus = state.deskStatus === 'FREE' ? 'OCCUPIED' : 'FREE';
          state.statusNote = state.deskStatus === 'FREE' ? 'Available (button)' : 'Occupied (button)';
        }
        if (body.ackBuzzer && state.buzzerAlert.pattern !== 'none') {
          state.buzzerAlert = { pattern: 'none', nonce: state.buzzerAlert.nonce + 1, updatedAt: new Date().toISOString() };
        }
      }

      if (dirty) await saveState(state);
      const snap = computeSnapshot(state);

      return sendJson(res, 200, {
        ok: true,
        status: snap.effectiveStatus,
        rawStatus: state.deskStatus,
        ledGreen: snap.leds.green,
        ledRed: snap.leds.red,
        buzzer: snap.suggestedBuzzer,
        buzzerNonce: state.buzzerAlert.nonce,
        line1: snap.oledLine1,
        line2: snap.oledLine2,
        line3: snap.oledLine3,
        date: snap.clock.date,
        time: snap.clock.time,
        epochSec: Math.floor(Date.now() / 1000),
        tzOffsetMin: TZ_OFFSET_MIN,
        lastSync: state.lastDeviceSync
      });
    }

    if (route === 'bookings') {
      const state = await loadState();
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, bookings: state.bookings });

      if (req.method === 'POST') {
        const body = await readBody(req);
        const title = cleanText(body.title, 80);
        const person = cleanText(body.person, 50);
        const date = cleanText(body.date, 10);
        const start = cleanText(body.start, 5);
        const end = cleanText(body.end, 5);
        const notes = cleanText(body.notes, 200);

        if (!title || !person || !isValidDate(date) || !isValidTime(start) || !isValidTime(end)) {
          return sendJson(res, 400, { ok: false, error: 'Please enter your name, purpose, valid date, and start/end times.' });
        }
        const conflict = validateBookingConflict(state, date, start, end);
        if (conflict) return sendJson(res, conflict.status, { ok: false, error: conflict.error });

        const item = {
          id: `bk_${crypto.randomBytes(4).toString('hex')}`,
          title,
          person,
          date,
          start,
          end,
          notes,
          createdAt: new Date().toISOString()
        };
        state.bookings.push(item);
        state.bookings.sort((a, b) => `${a.date || ''} ${a.start || ''}`.localeCompare(`${b.date || ''} ${b.start || ''}`));
        await saveState(state);
        return sendJson(res, 201, { ok: true, booking: item });
      }

      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (!verifyAdminRequest(req)) return sendJson(res, 401, { ok: false, error: 'Admin sign-in required to edit bookings.' });
        if (!id) return sendJson(res, 400, { ok: false, error: 'Missing booking ID.' });
        const idx = state.bookings.findIndex((b) => b.id === id);
        if (idx === -1) return sendJson(res, 404, { ok: false, error: 'Booking not found.' });

        const body = await readBody(req);
        const existing = state.bookings[idx];
        const title = body.title !== undefined ? cleanText(body.title, 80) : existing.title;
        const person = body.person !== undefined ? cleanText(body.person, 50) : existing.person;
        const date = body.date !== undefined ? cleanText(body.date, 10) : existing.date;
        const start = body.start !== undefined ? cleanText(body.start, 5) : existing.start;
        const end = body.end !== undefined ? cleanText(body.end, 5) : existing.end;
        const notes = body.notes !== undefined ? cleanText(body.notes, 200) : existing.notes;

        if (!title || !person || !isValidDate(date) || !isValidTime(start) || !isValidTime(end)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid booking details.' });
        }
        const conflict = validateBookingConflict(state, date, start, end, id);
        if (conflict) return sendJson(res, conflict.status, { ok: false, error: conflict.error });

        state.bookings[idx] = { ...existing, title, person, date, start, end, notes, updatedAt: new Date().toISOString() };
        state.bookings.sort((a, b) => `${a.date || ''} ${a.start || ''}`.localeCompare(`${b.date || ''} ${b.start || ''}`));
        await saveState(state);
        return sendJson(res, 200, { ok: true, booking: state.bookings.find((b) => b.id === id) });
      }

      if (req.method === 'DELETE') {
        if (!verifyAdminRequest(req)) return sendJson(res, 401, { ok: false, error: 'Admin sign-in required to delete bookings.' });
        if (!id) return sendJson(res, 400, { ok: false, error: 'Missing booking ID.' });
        const before = state.bookings.length;
        state.bookings = state.bookings.filter((b) => b.id !== id);
        if (state.bookings.length === before) return sendJson(res, 404, { ok: false, error: 'Booking not found.' });
        await saveState(state);
        return sendJson(res, 200, { ok: true, deletedId: id });
      }
    }

    if (route === 'meetings') {
      const state = await loadState();
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, meetings: state.meetings });

      if (req.method === 'POST') {
        const body = await readBody(req);
        const title = cleanText(body.title, 80);
        const date = cleanText(body.date, 10);
        const time = cleanText(body.time, 5);
        const durationMin = Math.max(5, Math.min(480, Number(body.durationMin) || 30));
        const remindBeforeMin = Math.max(0, Math.min(120, Number(body.remindBeforeMin) || 10));
        const notes = cleanText(body.notes, 200);

        if (!title || !isValidDate(date) || !isValidTime(time)) {
          return sendJson(res, 400, { ok: false, error: 'Please enter a meeting title, valid date, and start time.' });
        }

        const item = {
          id: `mt_${crypto.randomBytes(4).toString('hex')}`,
          title,
          date,
          time,
          end: addMinutes(time, durationMin),
          durationMin,
          remindBeforeMin,
          notes,
          createdAt: new Date().toISOString()
        };
        state.meetings.push(item);
        state.meetings.sort((a, b) => `${a.date || ''} ${a.time || ''}`.localeCompare(`${b.date || ''} ${b.time || ''}`));
        await saveState(state);
        return sendJson(res, 201, { ok: true, meeting: item });
      }

      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (!verifyAdminRequest(req)) return sendJson(res, 401, { ok: false, error: 'Admin sign-in required to edit meetings.' });
        if (!id) return sendJson(res, 400, { ok: false, error: 'Missing meeting ID.' });
        const idx = state.meetings.findIndex((m) => m.id === id);
        if (idx === -1) return sendJson(res, 404, { ok: false, error: 'Meeting not found.' });

        const body = await readBody(req);
        const existing = state.meetings[idx];
        const title = body.title !== undefined ? cleanText(body.title, 80) : existing.title;
        const date = body.date !== undefined ? cleanText(body.date, 10) : existing.date;
        const time = body.time !== undefined ? cleanText(body.time, 5) : existing.time;
        const durationMin = Math.max(5, Math.min(480, Number(body.durationMin ?? existing.durationMin) || 30));
        const remindBeforeMin = Math.max(0, Math.min(120, Number(body.remindBeforeMin ?? existing.remindBeforeMin) || 10));
        const notes = body.notes !== undefined ? cleanText(body.notes, 200) : existing.notes;

        if (!title || !isValidDate(date) || !isValidTime(time)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid meeting details.' });
        }

        state.meetings[idx] = {
          ...existing,
          title,
          date,
          time,
          end: addMinutes(time, durationMin),
          durationMin,
          remindBeforeMin,
          notes,
          updatedAt: new Date().toISOString()
        };
        state.meetings.sort((a, b) => `${a.date || ''} ${a.time || ''}`.localeCompare(`${b.date || ''} ${b.time || ''}`));
        await saveState(state);
        return sendJson(res, 200, { ok: true, meeting: state.meetings.find((m) => m.id === id) });
      }

      if (req.method === 'DELETE') {
        if (!verifyAdminRequest(req)) return sendJson(res, 401, { ok: false, error: 'Admin sign-in required to delete meetings.' });
        if (!id) return sendJson(res, 400, { ok: false, error: 'Missing meeting ID.' });
        const before = state.meetings.length;
        state.meetings = state.meetings.filter((m) => m.id !== id);
        if (state.meetings.length === before) return sendJson(res, 404, { ok: false, error: 'Meeting not found.' });
        await saveState(state);
        return sendJson(res, 200, { ok: true, deletedId: id });
      }
    }

    if (route === 'admin-blocks') {
      const state = await loadState();
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, blocks: state.blocks });
      if (!verifyAdminRequest(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });

      if (req.method === 'POST') {
        const body = await readBody(req);
        const title = cleanText(body.title, 80);
        const date = cleanText(body.date, 10);
        const start = cleanText(body.start, 5);
        const end = cleanText(body.end, 5);
        const reason = cleanText(body.reason, 120);
        const recurringDaily = Boolean(body.recurringDaily);

        if (!title || (!recurringDaily && !isValidDate(date)) || !isValidTime(start) || !isValidTime(end)) {
          return sendJson(res, 400, { ok: false, error: 'Fill title, start/end time, and date (unless recurring daily).' });
        }
        if (toMinutes(start) >= toMinutes(end)) {
          return sendJson(res, 400, { ok: false, error: 'End time must be after start time.' });
        }

        const item = {
          id: `bl_${crypto.randomBytes(4).toString('hex')}`,
          title,
          date: recurringDaily ? 'DAILY' : date,
          start,
          end,
          reason,
          recurringDaily,
          createdAt: new Date().toISOString()
        };
        state.blocks.push(item);
        await saveState(state);
        return sendJson(res, 201, { ok: true, block: item });
      }

      if (req.method === 'DELETE') {
        if (!id) return sendJson(res, 400, { ok: false, error: 'Missing block ID.' });
        const before = state.blocks.length;
        state.blocks = state.blocks.filter((b) => b.id !== id);
        if (state.blocks.length === before) return sendJson(res, 404, { ok: false, error: 'Block not found.' });
        await saveState(state);
        return sendJson(res, 200, { ok: true, deletedId: id });
      }
    }

    if (route === 'admin-status' && req.method === 'POST') {
      if (!verifyAdminRequest(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const body = await readBody(req);
      const nextStatus = cleanText(body.deskStatus, 16).toUpperCase();
      if (!VALID_STATUSES.has(nextStatus)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid desk status.' });
      }
      const state = await loadState();
      state.deskStatus = nextStatus;
      state.currentUser = cleanText(body.currentUser, 50);
      state.statusNote = cleanText(body.statusNote, 64) || 'Updated by admin';
      await saveState(state);
      return sendJson(res, 200, { ok: true, ...computeSnapshot(state) });
    }

    if (route === 'admin-buzzer' && req.method === 'POST') {
      if (!verifyAdminRequest(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const body = await readBody(req);
      const pattern = cleanText(body.pattern, 16).toLowerCase();
      if (!VALID_BUZZER.has(pattern)) return sendJson(res, 400, { ok: false, error: 'Invalid buzzer pattern.' });
      const state = await loadState();
      state.buzzerAlert = {
        pattern,
        nonce: (state.buzzerAlert.nonce || 0) + 1,
        updatedAt: new Date().toISOString()
      };
      await saveState(state);
      return sendJson(res, 200, { ok: true, buzzerAlert: state.buzzerAlert });
    }

    if (route === 'admin-clear' && req.method === 'POST') {
      if (!verifyAdminRequest(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const body = await readBody(req);
      const target = cleanText(body.target, 32);
      const state = await loadState();
      const today = getLocalClock().date;
      let removed = 0;

      if (target === 'past-bookings') {
        const before = state.bookings.length;
        state.bookings = state.bookings.filter((b) => b.date >= today);
        removed = before - state.bookings.length;
      } else if (target === 'all-bookings') {
        removed = state.bookings.length;
        state.bookings = [];
      } else if (target === 'past-meetings') {
        const before = state.meetings.length;
        state.meetings = state.meetings.filter((m) => m.date >= today);
        removed = before - state.meetings.length;
      } else if (target === 'all-meetings') {
        removed = state.meetings.length;
        state.meetings = [];
      } else {
        return sendJson(res, 400, { ok: false, error: 'Invalid clear target.' });
      }

      await saveState(state);
      return sendJson(res, 200, { ok: true, target, removed });
    }

    return sendJson(res, 404, { ok: false, error: `Unknown API route: ${route}` });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message || 'Internal server error' });
  }
};
