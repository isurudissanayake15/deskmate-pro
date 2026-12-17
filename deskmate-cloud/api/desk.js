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
  const shifted = new Date(nowMs + TZ_OFFSET_MIN * 60 * 1000);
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
  const total = Math.min(23 * 60 + 59, base + Math.max(1, Number(delta) || 30));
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
  const auth = req.headers.authorization || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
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
  const headerKey = (req.headers['x-device-api-key'] || '').trim();
  const auth = req.headers.authorization || '';
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  const candidate = headerKey || (bearer ? bearer[1].trim() : '') || String(queryObj.key || '').trim();
  return Boolean(candidate && safeEqual(candidate, DEVICE_API_KEY));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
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
  const url = new URL(req.url || '/', 'http://localhost');
  const q = req.query || {};
  const route = String(q.route || url.searchParams.get('route') || '').trim();
  const id = String(q.id || url.searchParams.get('id') || '').trim();
  return { route, id, query: Object.fromEntries(url.searchParams.entries()) };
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
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Device-API-Key');
    return res.status(204).end();
  }

  const { route, id, query } = parseRouteAndId(req);

  if (route === 'health' || route === '') {
    let redisConnected =
