import crypto from 'node:crypto';

const DB_KEY = 'deskmate:v4:db';
const TZ_NAME = 'Asia/Colombo';
const TZ_OFFSET_MIN = 330; // UTC+05:30 (no DST)
const TZ_OFFSET_MS = TZ_OFFSET_MIN * 60 * 1000;
const MAX_LOGS = 200;
const BUZZER_TTL_MS = 25 * 1000;

/* ----------------------------- Helpers ----------------------------- */

function cleanEnv(val) {
  if (val == null) return '';
  return String(val).trim().replace(/^['"]+|['"]+$/g, '');
}

function getRedisConfig() {
  const url = cleanEnv(process.env.UPSTASH_REDIS_REST_URL).replace(/\/+$/, '');
  const token = cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN);
  return { url, token };
}

function getAdminPassword() {
  return cleanEnv(process.env.ADMIN_PASSWORD || process.env.ADMIN_PIN);
}

function getTokenSecret() {
  const explicit = cleanEnv(process.env.ADMIN_TOKEN_SECRET);
  if (explicit) return explicit;
  const fallbackSeed = `${getAdminPassword()}|${getRedisConfig().token}|deskmate-v4`;
  return crypto.createHash('sha256').update(fallbackSeed).digest('hex');
}

function getDeviceApiKey() {
  return cleanEnv(process.env.DEVICE_API_KEY);
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.end(JSON.stringify(payload));
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Device-Key');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || '')).digest();
  const hb = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function b64urlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function b64urlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

function createAdminToken() {
  const now = Date.now();
  const payload = {
    role: 'admin',
    iat: now,
    exp: now + 24 * 60 * 60 * 1000
  };
  const body = b64urlEncode(JSON.stringify(payload));
  const sig = crypto
    .createHmac('sha256', getTokenSecret())
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

function extractBearer(req) {
  const auth = String(req.headers?.authorization || '').trim();
  if (!auth) return '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return auth;
}

function verifyAdminToken(req) {
  const token = extractBearer(req);
  if (!token || !token.includes('.')) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [body, sig] = parts;
  const expected = crypto
    .createHmac('sha256', getTokenSecret())
    .update(body)
    .digest('base64url');
  if (!safeEqual(sig, expected)) return false;
  try {
    const payload = JSON.parse(b64urlDecode(body));
    return payload?.role === 'admin' && Number(payload?.exp) > Date.now();
  } catch {
    return false;
  }
}

function verifyDeviceAuth(req) {
  const configuredKey = getDeviceApiKey();
  if (!configuredKey) return true; // Optional key: open if unset
  const headerKey = String(req.headers?.['x-device-key'] || '').trim();
  const bearer = extractBearer(req);
  if (headerKey && safeEqual(headerKey, configuredKey)) return true;
  if (bearer && safeEqual(bearer, configuredKey)) return true;
  if (verifyAdminToken(req)) return true; // Allow Admin Mirror too
  return false;
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      const txt = req.body.toString('utf8').trim();
      if (!txt) return {};
      try { return JSON.parse(txt); } catch { return { __parseError: true }; }
    }
    if (typeof req.body === 'string') {
      const txt = req.body.trim();
      if (!txt) return {};
      try { return JSON.parse(txt); } catch { return { __parseError: true }; }
    }
    if (typeof req.body === 'object') return req.body;
  }

  return await new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { resolve({ __parseError: true }); }
    });
    req.on('error', () => resolve({ __parseError: true }));
  });
}

function formatColomboTime(ms) {
  if (!ms || !Number.isFinite(ms)) return '';
  const d = new Date(ms + TZ_OFFSET_MS);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatColomboDateTime(ms) {
  if (!ms || !Number.isFinite(ms)) return '';
  const d = new Date(ms + TZ_OFFSET_MS);
  const yyyy = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mo}-${dd} ${hh}:${mm}`;
}

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === 'string') {
    const s = val.trim();
    if (!s) return NaN;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return n < 1e12 ? n * 1000 : n;
    }
    // If string has no timezone indicator (e.g. "2026-12-18T11:30"), treat as Asia/Colombo (+05:30)
    const hasTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(s);
    const normalized = hasTz ? s : `${s.replace(' ', 'T')}${s.length === 16 ? ':00' : ''}+05:30`;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : NaN;
  }
  return NaN;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeText(val, maxLen = 48, fallback = '') {
  const s = String(val ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!s) return fallback;
  return s.slice(0, maxLen);
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

/* ----------------------- Upstash Redis REST ------------------------ */

async function redisCmd(commandArray) {
  const { url, token } = getRedisConfig();
  if (!url || !token) {
    const err = new Error('Upstash Redis is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in Vercel.');
    err.code = 'REDIS_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(commandArray),
      signal: AbortSignal.timeout(6000)
    });
  } catch (e) {
    const err = new Error(`Redis connection failed: ${e.message || 'timeout'}`);
    err.code = 'REDIS_UNREACHABLE';
    err.status = 502;
    throw err;
  }

  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    const err = new Error(`Redis returned invalid JSON (HTTP ${resp.status})`);
    err.code = 'REDIS_BAD_RESPONSE';
    err.status = 502;
    throw err;
  }

  if (!resp.ok || data?.error) {
    const err = new Error(data?.error || `Redis error (HTTP ${resp.status})`);
    err.code = 'REDIS_ERROR';
    err.status = 502;
    throw err;
  }

  return data.result;
}

function defaultDb() {
  return {
    version: 4,
    settings: {
      deskName: 'DeskMate PRO',
      timezone: TZ_NAME,
      timezoneOffsetMin: TZ_OFFSET_MIN,
      checkInGraceMin: 15,   // 0 = keep asking B1 for the full booking duration
      defaultWalkUpMin: 30,
      defaultTempOutMin: 15,
      defaultMeetingMin: 30,
      extendStepMin: 15,
      buzzerEnabled: true
    },
    bookings: [],
    blackouts: [],
    pendingBuzzer: null,
    logs: [],
    device: {
      lastSeenAt: null,
      rssi: null,
      fw: null
    }
  };
}

function normalizeDb(raw) {
  const base = defaultDb();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: 4,
    settings: {
      ...base.settings,
      ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {})
    },
    bookings: Array.isArray(raw.bookings) ? raw.bookings : [],
    blackouts: Array.isArray(raw.blackouts) ? raw.blackouts : [],
    pendingBuzzer: raw.pendingBuzzer && typeof raw.pendingBuzzer === 'object' ? raw.pendingBuzzer : null,
    logs: Array.isArray(raw.logs) ? raw.logs : [],
    device: {
      ...base.device,
      ...(raw.device && typeof raw.device === 'object' ? raw.device : {})
    }
  };
}

async function loadDb() {
  const result = await redisCmd(['GET', DB_KEY]);
  if (result == null) return defaultDb();
  if (typeof result === 'object') return normalizeDb(result);
  try {
    return normalizeDb(JSON.parse(String(result)));
  } catch {
    return defaultDb();
  }
}

async function saveDb(db) {
  if (db.logs.length > MAX_LOGS) {
    db.logs = db.logs.slice(-MAX_LOGS);
  }
  await redisCmd(['SET', DB_KEY, JSON.stringify(db)]);
}

function addLog(db, now, actor, event, detail = '') {
  db.logs.push({
    ts: now,
    timeLabel: formatColomboDateTime(now),
    actor,
    event,
    detail: sanitizeText(detail, 120)
  });
  if (db.logs.length > MAX_LOGS) {
    db.logs = db.logs.slice(-MAX_LOGS);
  }
}

/* ------------------ Authoritative State Machine -------------------- */

function isClosedBooking(b) {
  return b.status === 'COMPLETED' || b.status === 'CANCELLED' || b.status === 'NO_SHOW';
}

function clearTempOutFields(b) {
  b.tempOut = false;
  b.tempOutStartedAt = null;
  b.tempOutReason = '';
  b.returnAt = null;
}

function reconcileDb(db, now) {
  let dirty = false;
  const graceMin = clampInt(db.settings?.checkInGraceMin, 0, 120, 15);

  for (const b of db.bookings) {
    if (isClosedBooking(b)) {
      if (b.tempOut || b.returnAt || b.tempOutReason) {
        clearTempOutFields(b);
        dirty = true;
      }
      continue;
    }

    // 1. Booking or meeting duration completed -> wipe ALL tempOut/returnAt fields and complete
    if (now >= b.endAt) {
      b.status = 'COMPLETED';
      b.completedAt = b.completedAt || b.endAt;
      clearTempOutFields(b);
      b.updatedAt = now;
      addLog(
        db,
        now,
        'SYSTEM',
        b.type === 'MEETING' ? 'MEETING_COMPLETED' : 'BOOKING_COMPLETED',
        `${b.name || 'User'} (${formatColomboTime(b.startAt)}-${formatColomboTime(b.endAt)}) -> FREE`
      );
      dirty = true;
      continue;
    }

    // 2. Active booking has not started yet
    if (now < b.startAt) {
      if (b.status !== 'SCHEDULED') {
        b.status = 'SCHEDULED';
        dirty = true;
      }
      continue;
    }

    // 3. Inside active window (startAt <= now < endAt)
    if (b.type === 'MEETING') {
      // Meeting shows RETURN AT meeting.endAt until endAt completes
      if (b.status !== 'MEETING' || b.returnAt !== b.endAt || !b.tempOut) {
        b.status = 'MEETING';
        b.checkedIn = true;
        b.tempOut = true;
        b.tempOutReason = 'MEETING';
        b.returnAt = b.endAt;
        b.updatedAt = now;
        dirty = true;
      }
      continue;
    }

    // 4. DESK booking inside active window
    if (!b.checkedIn) {
      if (graceMin > 0 && now >= b.startAt + graceMin * 60000) {
        b.status = 'NO_SHOW';
        b.completedAt = now;
        clearTempOutFields(b);
        b.updatedAt = now;
        addLog(
          db,
          now,
          'SYSTEM',
          'NO_SHOW_RELEASED',
          `${b.name || 'User'} did not press B1 within ${graceMin}m -> FREE`
        );
        dirty = true;
        continue;
      }
      if (b.status !== 'AWAITING_CHECKIN' || b.tempOut || b.returnAt) {
        b.status = 'AWAITING_CHECKIN';
        clearTempOutFields(b);
        b.updatedAt = now;
        addLog(
          db,
          now,
          'SYSTEM',
          'AWAITING_CHECKIN',
          `${b.name || 'User'} reached start time (${formatColomboTime(b.startAt)}) - press B1`
        );
        dirty = true;
      }
      continue;
    }

    // 5. Checked-in DESK booking: check if TEMP_OUT / sub-meeting return time elapsed
    if (b.tempOut) {
      const effectiveReturn = b.returnAt ? Math.min(b.returnAt, b.endAt) : b.endAt;
      if (now >= effectiveReturn) {
        const reason = b.tempOutReason || 'TEMP_OUT';
        clearTempOutFields(b);
        b.status = 'OCCUPIED';
        b.updatedAt = now;
        addLog(db, now, 'SYSTEM', 'TEMP_OUT_ENDED', `${reason} ended -> OCCUPIED`);
        dirty = true;
      } else {
        if (b.returnAt !== effectiveReturn) {
          b.returnAt = effectiveReturn;
          dirty = true;
        }
        if (b.status !== 'TEMP_OUT') {
          b.status = 'TEMP_OUT';
          dirty = true;
        }
      }
    } else if (b.status !== 'OCCUPIED') {
      b.status = 'OCCUPIED';
      dirty = true;
    }
  }

  // Expire stale buzzer commands
  if (db.pendingBuzzer && now - Number(db.pendingBuzzer.triggeredAt || 0) > BUZZER_TTL_MS) {
    db.pendingBuzzer = null;
    dirty = true;
  }

  // Trim old closed bookings beyond latest 150 to keep Redis lean
  const activeOrFuture = db.bookings.filter((b) => !isClosedBooking(b));
  const closed = db.bookings.filter((b) => isClosedBooking(b)).sort((a, b) => b.endAt - a.endAt);
  if (closed.length > 150) {
    db.bookings = [...activeOrFuture, ...closed.slice(0, 150)];
    dirty = true;
  }

  return dirty;
}

function buildSnapshot(db, now) {
  const activeBlackout = db.blackouts.find((bl) => now >= bl.startAt && now < bl.endAt) || null;
  const activeBooking = db.bookings
    .filter((b) => !isClosedBooking(b) && now >= b.startAt && now < b.endAt)
    .sort((a, b) => a.startAt - b.startAt)[0] || null;

  const upcomingBookings = db.bookings
    .filter((b) => !isClosedBooking(b) && b.startAt > now)
    .sort((a, b) => a.startAt - b.startAt);
  const nextBooking = upcomingBookings[0] || null;

  const base = {
    serverNow: now,
    serverEpoch: Math.floor(now / 1000),
    serverTimeLabel: formatColomboTime(now),
    serverDateTimeLabel: formatColomboDateTime(now),
    timezone: TZ_NAME,
    deskName: db.settings.deskName,
    status: 'FREE',
    headline: 'FREE',
    bookingId: null,
    bookingType: null,
    name: '',
    purpose: '',
    startAt: null,
    endAt: null,
    startEpoch: 0,
    endEpoch: 0,
    startLabel: '',
    endLabel: '',
    checkedIn: false,
    awaitingCheckIn: false,
    promptB1: false,
    promptText: '',
    tempOut: false,
    tempOutReason: '',
    returnAt: null,
    returnEpoch: 0,
    returnLabel: '',
    meetingActive: false,
    remainingMin: 0,
    blackoutTitle: '',
    nextBooking: nextBooking
      ? {
          id: nextBooking.id,
          type: nextBooking.type,
          name: nextBooking.name || 'Reserved',
          purpose: nextBooking.purpose || '',
          startAt: nextBooking.startAt,
          endAt: nextBooking.endAt,
          startEpoch: Math.floor(nextBooking.startAt / 1000),
          endEpoch: Math.floor(nextBooking.endAt / 1000),
          startLabel: formatColomboTime(nextBooking.startAt),
          endLabel: formatColomboTime(nextBooking.endAt)
        }
      : null,
    buzzer: db.pendingBuzzer
      ? { id: db.pendingBuzzer.id, pattern: db.pendingBuzzer.pattern }
      : null,
    deviceOnline: Boolean(db.device?.lastSeenAt && now - db.device.lastSeenAt < 35000),
    deviceLastSeenAt: db.device?.lastSeenAt || null,
    settings: db.settings
  };

  if (activeBlackout) {
    return {
      ...base,
      status: 'BLOCKED',
      headline: 'UNAVAILABLE',
      blackoutTitle: activeBlackout.title || 'Blocked',
      startAt: activeBlackout.startAt,
      endAt: activeBlackout.endAt,
      startEpoch: Math.floor(activeBlackout.startAt / 1000),
      endEpoch: Math.floor(activeBlackout.endAt / 1000),
      startLabel: formatColomboTime(activeBlackout.startAt),
      endLabel: formatColomboTime(activeBlackout.endAt),
      remainingMin: Math.max(0, Math.ceil((activeBlackout.endAt - now) / 60000))
    };
  }

  // Strictly FREE: NO returnAt, NO meeting text, NO stale fields
  if (!activeBooking) {
    return base;
  }

  const remainingMin = Math.max(0, Math.ceil((activeBooking.endAt - now) / 60000));

  if (activeBooking.type === 'MEETING' || activeBooking.status === 'MEETING') {
    return {
      ...base,
      status: 'MEETING',
      headline: 'MEETING',
      bookingId: activeBooking.id,
      bookingType: 'MEETING',
      name: activeBooking.name || 'Meeting',
      purpose: activeBooking.purpose || 'Meeting',
      startAt: activeBooking.startAt,
      endAt: activeBooking.endAt,
      startEpoch: Math.floor(activeBooking.startAt / 1000),
      endEpoch: Math.floor(activeBooking.endAt / 1000),
      startLabel: formatColomboTime(activeBooking.startAt),
      endLabel: formatColomboTime(activeBooking.endAt),
      checkedIn: true,
      tempOut: true,
      tempOutReason: 'MEETING',
      returnAt: activeBooking.endAt,
      returnEpoch: Math.floor(activeBooking.endAt / 1000),
      returnLabel: formatColomboTime(activeBooking.endAt),
      meetingActive: true,
      remainingMin
    };
  }

  if (activeBooking.status === 'AWAITING_CHECKIN') {
    return {
      ...base,
      status: 'AWAITING_CHECKIN',
      headline: 'ARRIVED?',
      bookingId: activeBooking.id,
      bookingType: 'DESK',
      name: activeBooking.name || 'Reserved',
      purpose: activeBooking.purpose || '',
      startAt: activeBooking.startAt,
      endAt: activeBooking.endAt,
      startEpoch: Math.floor(activeBooking.startAt / 1000),
      endEpoch: Math.floor(activeBooking.endAt / 1000),
      startLabel: formatColomboTime(activeBooking.startAt),
      endLabel: formatColomboTime(activeBooking.endAt),
      checkedIn: false,
      awaitingCheckIn: true,
      promptB1: true,
      promptText: 'PRESS B1 CONFIRM',
      remainingMin
    };
  }

  if (activeBooking.status === 'TEMP_OUT' && activeBooking.returnAt && now < activeBooking.returnAt) {
    const returnMin = Math.max(0, Math.ceil((activeBooking.returnAt - now) / 60000));
    return {
      ...base,
      status: 'TEMP_OUT',
      headline: 'TEMP OUT',
      bookingId: activeBooking.id,
      bookingType: 'DESK',
      name: activeBooking.name || 'User',
      purpose: activeBooking.purpose || '',
      startAt: activeBooking.startAt,
      endAt: activeBooking.endAt,
      startEpoch: Math.floor(activeBooking.startAt / 1000),
      endEpoch: Math.floor(activeBooking.endAt / 1000),
      startLabel: formatColomboTime(activeBooking.startAt),
      endLabel: formatColomboTime(activeBooking.endAt),
      checkedIn: true,
      tempOut: true,
      tempOutReason: activeBooking.tempOutReason || 'AWAY',
      returnAt: activeBooking.returnAt,
      returnEpoch: Math.floor(activeBooking.returnAt / 1000),
      returnLabel: formatColomboTime(activeBooking.returnAt),
      meetingActive: activeBooking.tempOutReason === 'MEETING',
      remainingMin: returnMin
    };
  }

  return {
    ...base,
    status: 'OCCUPIED',
    headline: 'OCCUPIED',
    bookingId: activeBooking.id,
    bookingType: 'DESK',
    name: activeBooking.name || 'User',
    purpose: activeBooking.purpose || '',
    startAt: activeBooking.startAt,
    endAt: activeBooking.endAt,
    startEpoch: Math.floor(activeBooking.startAt / 1000),
    endEpoch: Math.floor(activeBooking.endAt / 1000),
    startLabel: formatColomboTime(activeBooking.startAt),
    endLabel: formatColomboTime(activeBooking.endAt),
    checkedIn: true,
    remainingMin
  };
}

function findConflict(db, startAt, endAt, excludeId = null) {
  const bConflict = db.bookings.find(
    (b) => !isClosedBooking(b) && b.id !== excludeId && startAt < b.endAt && endAt > b.startAt
  );
  if (bConflict) {
    return `Overlaps existing ${bConflict.type} (${formatColomboTime(bConflict.startAt)}-${formatColomboTime(bConflict.endAt)})`;
  }
  const blConflict = db.blackouts.find((bl) => startAt < bl.endAt && endAt > bl.startAt);
  if (blConflict) {
    return `Overlaps blackout "${blConflict.title}" (${formatColomboTime(blConflict.startAt)}-${formatColomboTime(blConflict.endAt)})`;
  }
  return null;
}

function getActiveBooking(db, now) {
  return (
    db.bookings
      .filter((b) => !isClosedBooking(b) && now >= b.startAt && now < b.endAt)
      .sort((a, b) => a.startAt - b.startAt)[0] || null
  );
}

/* ------------------ Unified Action Execution ----------------------- */

function normalizeAction(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  const map = {
    '': 'SYNC',
    SYNC: 'SYNC',
    PING: 'SYNC',
    HEARTBEAT: 'SYNC',
    B1: 'B1',
    BTN1: 'B1',
    BUTTON1: 'B1',
    PRIMARY: 'B1',
    B2: 'B2',
    BTN2: 'B2',
    BUTTON2: 'B2',
    SECONDARY: 'B2',
    B2_LONG: 'FREE',
    CHECK_IN: 'CHECK_IN',
    CHECKIN: 'CHECK_IN',
    ARRIVE: 'CHECK_IN',
    ARRIVAL: 'CHECK_IN',
    CONFIRM: 'CHECK_IN',
    CONFIRM_ARRIVAL: 'CHECK_IN',
    RETURN: 'RETURN',
    BACK: 'RETURN',
    RESUME: 'RETURN',
    TEMP_OUT: 'TEMP_OUT',
    TEMPOUT: 'TEMP_OUT',
    STEP_OUT: 'TEMP_OUT',
    STEPOUT: 'TEMP_OUT',
    AWAY: 'TEMP_OUT',
    BREAK: 'TEMP_OUT',
    MEETING: 'MEETING',
    START_MEETING: 'MEETING',
    END_MEETING: 'END_MEETING',
    WALK_UP: 'WALK_UP',
    WALKUP: 'WALK_UP',
    QUICK_BOOK: 'WALK_UP',
    EXTEND: 'EXTEND',
    EXTEND_15: 'EXTEND',
    FREE: 'FREE',
    RELEASE: 'FREE',
    CLEAR: 'FREE',
    CANCEL: 'FREE',
    CHECK_OUT: 'FREE',
    CHECKOUT: 'FREE',
    END: 'FREE',
    BUZZ: 'BUZZ',
    BUZZER: 'BUZZ',
    TEST_BUZZER: 'BUZZ'
  };
  return map[s] || s;
}

function executeAction(db, now, actor, rawAction, body = {}) {
  let action = normalizeAction(rawAction);
  let active = getActiveBooking(db, now);
  const blocked = db.blackouts.find((bl) => now >= bl.startAt && now < bl.endAt);

  if (action === 'SYNC') {
    return { ok: true, message: 'Synced' };
  }

  if (action === 'BUZZ') {
    const pattern = sanitizeText(body.pattern || 'ALERT', 20, 'ALERT').toUpperCase();
    db.pendingBuzzer = { id: makeId('bz'), pattern, triggeredAt: now };
    addLog(db, now, actor, 'BUZZER_QUEUED', pattern);
    return { ok: true, message: `Buzzer queued (${pattern})` };
  }

  // Context-aware physical button mapping (matches OLED labels!)
  if (action === 'B1') {
    if (!active) action = 'WALK_UP';
    else if (active.type === 'MEETING') action = 'END_MEETING';
    else if (!active.checkedIn) action = 'CHECK_IN';
    else if (active.tempOut) action = 'RETURN';
    else action = 'EXTEND';
  } else if (action === 'B2') {
    if (!active) action = 'MEETING';
    else if (active.type === 'MEETING') action = 'END_MEETING';
    else if (!active.checkedIn) action = 'FREE';
    else if (active.tempOut) action = 'FREE';
    else action = 'TEMP_OUT';
  }

  if (action === 'WALK_UP') {
    if (blocked && actor !== 'ADMIN') {
      return { ok: false, status: 409, code: 'DESK_BLOCKED', error: `Desk blocked: ${blocked.title}` };
    }
    if (active) {
      return { ok: false, status: 409, code: 'ALREADY_ACTIVE', error: 'Desk already has an active session.' };
    }
    const mins = clampInt(body.minutes, 5, 480, db.settings.defaultWalkUpMin || 30);
    const nextBk = db.bookings
      .filter((b) => !isClosedBooking(b) && b.startAt > now)
      .sort((a, b) => a.startAt - b.startAt)[0];
    let endAt = now + mins * 60000;
    if (nextBk && endAt > nextBk.startAt) {
      if (nextBk.startAt - now < 5 * 60000) {
        return {
          ok: false,
          status: 409,
          code: 'UPCOMING_CONFLICT',
          error: `Next booking starts at ${formatColomboTime(nextBk.startAt)}`
        };
      }
      endAt = nextBk.startAt;
    }
    const nb = {
      id: makeId('bk'),
      type: 'DESK',
      name: sanitizeText(body.name, 32, actor === 'ESP32' ? 'Walk-Up' : 'Admin Walk-Up'),
      purpose: sanitizeText(body.purpose, 48, 'Walk-Up Session'),
      startAt: now,
      endAt,
      status: 'OCCUPIED',
      checkedIn: true,
      checkedInAt: now,
      tempOut: false,
      tempOutStartedAt: null,
      tempOutReason: '',
      returnAt: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null
    };
    db.bookings.push(nb);
    addLog(db, now, actor, 'WALK_UP_START', `${nb.name} until ${formatColomboTime(nb.endAt)}`);
    return { ok: true, message: `Walk-up started until ${formatColomboTime(nb.endAt)}` };
  }

  if (action === 'CHECK_IN') {
    if (!active) {
      // Allow CHECK_IN when FREE to start a quick walk-up smoothly
      return executeAction(db, now, actor, 'WALK_UP', {
        ...body,
        minutes: body.minutes || db.settings.defaultWalkUpMin || 30
      });
    }
    if (active.type === 'MEETING') {
      // Checking in during a standalone meeting ends the meeting cleanly
      active.status = 'COMPLETED';
      active.completedAt = now;
      clearTempOutFields(active);
      active.updatedAt = now;
      addLog(db, now, actor, 'MEETING_ENDED', 'Ended via Check In -> FREE');
      return { ok: true, message: 'Meeting ended — desk is FREE' };
    }
    if (!active.checkedIn) {
      active.checkedIn = true;
      active.checkedInAt = now;
      clearTempOutFields(active);
      active.status = 'OCCUPIED';
      active.updatedAt = now;
      db.pendingBuzzer = { id: makeId('bz'), pattern: 'CONFIRM', triggeredAt: now };
      addLog(db, now, actor, 'ARRIVAL_CONFIRMED', `${active.name} checked in via ${actor}`);
      return { ok: true, message: `Arrival confirmed for ${active.name}` };
    }
    if (active.tempOut) {
      clearTempOutFields(active);
      active.status = 'OCCUPIED';
      active.updatedAt = now;
      db.pendingBuzzer = { id: makeId('bz'), pattern: 'CONFIRM', triggeredAt: now };
      addLog(db, now, actor, 'RETURNED', `${active.name} returned from TEMP OUT`);
      return { ok: true, message: 'Returned — desk is OCCUPIED' };
    }
    return { ok: true, message: 'Already checked in' };
  }

  if (action === 'RETURN') {
    if (!active) {
      return { ok: true, message: 'Desk is already FREE' };
    }
    if (active.type === 'MEETING') {
      active.status = 'COMPLETED';
      active.completedAt = now;
      clearTempOutFields(active);
      active.updatedAt = now;
      addLog(db, now, actor, 'MEETING_ENDED', 'Returned -> FREE');
      return { ok: true, message: 'Meeting ended — desk is FREE' };
    }
    clearTempOutFields(active);
    active.checkedIn = true;
    active.checkedInAt = active.checkedInAt || now;
    active.status = 'OCCUPIED';
    active.updatedAt = now;
    addLog(db, now, actor, 'RETURNED', `${active.name} back at desk`);
    return { ok: true, message: 'Returned — desk is OCCUPIED' };
  }

  if (action === 'TEMP_OUT') {
    const mins = clampInt(body.minutes, 1, 240, db.settings.defaultTempOutMin || 15);
    if (!active) {
      return {
        ok: false,
        status: 409,
        code: 'NO_ACTIVE_BOOKING',
        error: 'No active session. Click Walk-Up 30m (or B1) first to test TEMP OUT.'
      };
    }
    if (active.type === 'MEETING') {
      return { ok: true, message: `Already in meeting until ${formatColomboTime(active.endAt)}` };
    }
    if (!active.checkedIn) {
      active.checkedIn = true;
      active.checkedInAt = now;
    }
    const returnAt = Math.min(now + mins * 60000, active.endAt);
    active.tempOut = true;
    active.tempOutStartedAt = now;
    active.tempOutReason = sanitizeText(body.reason, 20, 'BREAK').toUpperCase();
    active.returnAt = returnAt;
    active.status = 'TEMP_OUT';
    active.updatedAt = now;
    addLog(
      db,
      now,
      actor,
      'TEMP_OUT_START',
      `${active.tempOutReason} - return at ${formatColomboTime(returnAt)}`
    );
    return { ok: true, message: `TEMP OUT until ${formatColomboTime(returnAt)}` };
  }

  if (action === 'MEETING') {
    const mins = clampInt(body.minutes, 1, 480, db.settings.defaultMeetingMin || 30);
    if (!active) {
      if (blocked && actor !== 'ADMIN') {
        return { ok: false, status: 409, code: 'DESK_BLOCKED', error: `Desk blocked: ${blocked.title}` };
      }
      const nextBk = db.bookings
        .filter((b) => !isClosedBooking(b) && b.startAt > now)
        .sort((a, b) => a.startAt - b.startAt)[0];
      let endAt = now + mins * 60000;
      if (nextBk && endAt > nextBk.startAt) {
        if (nextBk.startAt - now < 60000) {
          return {
            ok: false,
            status: 409,
            code: 'UPCOMING_CONFLICT',
            error: `Next booking starts at ${formatColomboTime(nextBk.startAt)}`
          };
        }
        endAt = nextBk.startAt;
      }
      const mtg = {
        id: makeId('mt'),
        type: 'MEETING',
        name: sanitizeText(body.name, 32, 'Meeting'),
        purpose: sanitizeText(body.purpose, 48, 'Meeting'),
        startAt: now,
        endAt,
        status: 'MEETING',
        checkedIn: true,
        checkedInAt: now,
        tempOut: true,
        tempOutStartedAt: now,
        tempOutReason: 'MEETING',
        returnAt: endAt,
        createdAt: now,
        updatedAt: now,
        completedAt: null
      };
      db.bookings.push(mtg);
      db.pendingBuzzer = { id: makeId('bz'), pattern: 'MEETING', triggeredAt: now };
      addLog(db, now, actor, 'MEETING_STARTED', `${mtg.name} until ${formatColomboTime(endAt)}`);
      return { ok: true, message: `Meeting started until ${formatColomboTime(endAt)}` };
    }
    if (active.type === 'MEETING') {
      return { ok: true, message: `Meeting active until ${formatColomboTime(active.endAt)}` };
    }
    // Ongoing DESK booking -> sub-meeting step-out capped at booking.endAt
    active.checkedIn = true;
    active.checkedInAt = active.checkedInAt || now;
    const returnAt = Math.min(now + mins * 60000, active.endAt);
    active.tempOut = true;
    active.tempOutStartedAt = now;
    active.tempOutReason = 'MEETING';
    active.returnAt = returnAt;
    active.status = 'TEMP_OUT';
    active.updatedAt = now;
    db.pendingBuzzer = { id: makeId('bz'), pattern: 'MEETING', triggeredAt: now };
    addLog(db, now, actor, 'MEETING_STEP_OUT', `Return at ${formatColomboTime(returnAt)}`);
    return { ok: true, message: `In meeting — return at ${formatColomboTime(returnAt)}` };
  }

  if (action === 'END_MEETING') {
    if (!active) return { ok: true, message: 'Desk is already FREE' };
    if (active.type === 'MEETING') {
      active.status = 'COMPLETED';
      active.completedAt = now;
      clearTempOutFields(active);
      active.updatedAt = now;
      addLog(db, now, actor, 'MEETING_ENDED', `${active.name} ended -> FREE`);
      return { ok: true, message: 'Meeting completed — desk is FREE' };
    }
    clearTempOutFields(active);
    active.status = active.checkedIn ? 'OCCUPIED' : 'AWAITING_CHECKIN';
    active.updatedAt = now;
    addLog(db, now, actor, 'MEETING_STEP_OUT_ENDED', 'Cleared RETURN AT -> back to desk');
    return { ok: true, message: 'Meeting cleared — back to OCCUPIED' };
  }

  if (action === 'EXTEND') {
    if (!active) {
      return { ok: false, status: 409, code: 'NO_ACTIVE_BOOKING', error: 'No active booking to extend.' };
    }
    const mins = clampInt(body.minutes, 5, 180, db.settings.extendStepMin || 15);
    const newEnd = active.endAt + mins * 60000;
    const conflict = findConflict(db, active.startAt, newEnd, active.id);
    if (conflict) {
      return { ok: false, status: 409, code: 'EXTEND_CONFLICT', error: conflict };
    }
    active.endAt = newEnd;
    if (active.type === 'MEETING') active.returnAt = newEnd;
    active.updatedAt = now;
    addLog(db, now, actor, 'EXTENDED', `+${mins}m -> until ${formatColomboTime(newEnd)}`);
    return { ok: true, message: `Extended until ${formatColomboTime(newEnd)}` };
  }

  if (action === 'FREE') {
    if (!active) return { ok: true, message: 'Desk is already FREE' };
    const wasMeeting = active.type === 'MEETING';
    active.status = 'COMPLETED';
    active.completedAt = now;
    clearTempOutFields(active);
    active.updatedAt = now;
    addLog(db, now, actor, wasMeeting ? 'MEETING_FREED' : 'DESK_FREED', `${active.name} released -> FREE`);
    return { ok: true, message: 'Desk cleared — FREE' };
  }

  return { ok: false, status: 400, code: 'UNKNOWN_ACTION', error: `Unknown action: ${rawAction}` };
}

/* ------------------------- HTTP Router ----------------------------- */

function resolveRoute(req) {
  const host = req.headers?.host || 'localhost';
  const parsed = new URL(req.url || '/api/desk', `http://${host}`);
  const qRoute = parsed.searchParams.get('route') || req.query?.route;
  let route = '';
  if (qRoute) {
    route = String(qRoute).replace(/^\/+|\/+$/g, '');
  } else {
    route = parsed.pathname.replace(/^\/api\/?/, '').replace(/^\/+|\/+$/g, '');
  }
  return { route, query: parsed.searchParams };
}

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  try {
    const { route, query } = resolveRoute(req);
    const now = Date.now();

    /* --- GET /api/health --- */
    if (route === 'health') {
      const redisCfg = getRedisConfig();
      let redisOk = false;
      let redisMsg = 'not configured';
      if (redisCfg.url && redisCfg.token) {
        try {
          await redisCmd(['PING']);
          redisOk = true;
          redisMsg = 'ok';
        } catch (e) {
          redisMsg = e.message;
        }
      }
      return sendJson(res, 200, {
        ok: true,
        version: '4.0.0',
        node: process.version,
        timezone: TZ_NAME,
        serverTimeLabel: formatColomboDateTime(now),
        redisConfigured: Boolean(redisCfg.url && redisCfg.token),
        redisOk,
        redisMsg,
        adminPasswordSet: Boolean(getAdminPassword()),
        deviceKeySet: Boolean(getDeviceApiKey())
      });
    }

    /* --- POST /api/admin/login --- */
    if (route === 'admin/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.__parseError) {
        return sendJson(res, 400, { ok: false, code: 'BAD_JSON', error: 'Invalid JSON request body.' });
      }
      const adminPass = getAdminPassword();
      if (!adminPass) {
        return sendJson(res, 503, {
          ok: false,
          code: 'ADMIN_PASSWORD_MISSING',
          error: 'Set ADMIN_PASSWORD in Vercel Environment Variables and redeploy.'
        });
      }
      if (!safeEqual(body.password || '', adminPass)) {
        return sendJson(res, 401, { ok: false, code: 'INVALID_PASSWORD', error: 'Wrong admin password.' });
      }
      return sendJson(res, 200, { ok: true, token: createAdminToken() });
    }

    /* --- Load & Reconcile DB --- */
    const db = await loadDb();
    let dirty = reconcileDb(db, now);

    /* --- GET /api/state or GET /api/desk --- */
    if ((route === 'state' || route === 'desk' || route === '') && req.method === 'GET') {
      if (dirty) await saveDb(db);
      const snapshot = buildSnapshot(db, now);
      const upcoming = db.bookings
        .filter((b) => !isClosedBooking(b) && b.endAt > now)
        .sort((a, b) => a.startAt - b.startAt);
      return sendJson(res, 200, {
        ok: true,
        state: snapshot,
        bookings: upcoming.map((b) => ({
          ...b,
          startLabel: formatColomboDateTime(b.startAt),
          endLabel: formatColomboDateTime(b.endAt),
          returnLabel: b.returnAt ? formatColomboTime(b.returnAt) : ''
        })),
        blackouts: db.blackouts.filter((bl) => bl.endAt > now).sort((a, b) => a.startAt - b.startAt)
      });
    }

    /* --- GET /api/bookings --- */
    if (route === 'bookings' && req.method === 'GET') {
      if (dirty) await saveDb(db);
      const includeAll = query.get('all') === '1';
      const list = (includeAll ? db.bookings : db.bookings.filter((b) => !isClosedBooking(b)))
        .slice()
        .sort((a, b) => b.startAt - a.startAt)
        .map((b) => ({
          ...b,
          startLabel: formatColomboDateTime(b.startAt),
          endLabel: formatColomboDateTime(b.endAt),
          returnLabel: b.returnAt ? formatColomboTime(b.returnAt) : ''
        }));
      return sendJson(res, 200, { ok: true, bookings: list });
    }

    /* --- POST /api/bookings (create booking or meeting) --- */
    if (route === 'bookings' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.__parseError) {
        return sendJson(res, 400, { ok: false, code: 'BAD_JSON', error: 'Invalid JSON request body.' });
      }
      const isAdmin = verifyAdminToken(req);
      const type = String(body.type || 'DESK').toUpperCase() === 'MEETING' ? 'MEETING' : 'DESK';
      const immediate = Boolean(body.startNow);

      let startAt = immediate ? now : parseTimestampMs(body.startAt);
      let endAt = parseTimestampMs(body.endAt);
      if (immediate && (!Number.isFinite(endAt) || endAt <= startAt)) {
        const mins = clampInt(
          body.minutes,
          1,
          480,
          type === 'MEETING' ? db.settings.defaultMeetingMin : db.settings.defaultWalkUpMin
        );
        endAt = startAt + mins * 60000;
      }

      if (!Number.isFinite(startAt) || !Number.isFinite(endAt)) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_TIME', error: 'Provide valid start and end times.' });
      }
      if (endAt <= startAt) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_RANGE', error: 'End time must be after start time.' });
      }
      if (endAt <= now) {
        return sendJson(res, 400, { ok: false, code: 'PAST_TIME', error: 'Booking end time is in the past.' });
      }

      // Allow slight clock drift when scheduling right at "now"
      if (startAt < now - 2 * 60000 && !isAdmin) {
        return sendJson(res, 400, { ok: false, code: 'PAST_START', error: 'Start time cannot be in the past.' });
      }

      const conflict = findConflict(db, startAt, endAt);
      if (conflict) {
        return sendJson(res, 409, { ok: false, code: 'CONFLICT', error: conflict });
      }

      const isActiveNow = now >= startAt && now < endAt;
      // Scheduled DESK booking waits for B1 confirmation; immediate Walk-Up checks in right away
      const autoCheckIn = type === 'MEETING' || (immediate && isActiveNow);
      const initialStatus =
        type === 'MEETING'
          ? isActiveNow
            ? 'MEETING'
            : 'SCHEDULED'
          : isActiveNow
            ? autoCheckIn
              ? 'OCCUPIED'
              : 'AWAITING_CHECKIN'
            : 'SCHEDULED';

      const booking = {
        id: makeId(type === 'MEETING' ? 'mt' : 'bk'),
        type,
        name: sanitizeText(body.name, 32, type === 'MEETING' ? 'Meeting' : 'Guest'),
        purpose: sanitizeText(body.purpose, 48, type === 'MEETING' ? 'Meeting' : 'Desk Session'),
        startAt,
        endAt,
        status: initialStatus,
        checkedIn: autoCheckIn,
        checkedInAt: autoCheckIn && isActiveNow ? now : null,
        tempOut: type === 'MEETING' && isActiveNow,
        tempOutStartedAt: type === 'MEETING' && isActiveNow ? now : null,
        tempOutReason: type === 'MEETING' && isActiveNow ? 'MEETING' : '',
        returnAt: type === 'MEETING' && isActiveNow ? endAt : null,
        createdAt: now,
        updatedAt: now,
        completedAt: null
      };

      db.bookings.push(booking);
      addLog(
        db,
        now,
        isAdmin ? 'ADMIN' : 'WEB',
        type === 'MEETING' ? 'MEETING_BOOKED' : 'BOOKING_CREATED',
        `${booking.name} (${formatColomboTime(startAt)}-${formatColomboTime(endAt)})`
      );
      reconcileDb(db, now);
      await saveDb(db);
      return sendJson(res, 201, { ok: true, booking, state: buildSnapshot(db, now) });
    }

    /* --- DELETE /api/bookings/:id --- */
    if (route.startsWith('bookings/') && req.method === 'DELETE') {
      const id = route.split('/')[1];
      const idx = db.bookings.findIndex((b) => b.id === id);
      if (idx === -1) {
        return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Booking not found.' });
      }
      const target = db.bookings[idx];
      target.status = 'CANCELLED';
      target.completedAt = now;
      clearTempOutFields(target);
      target.updatedAt = now;
      addLog(db, now, verifyAdminToken(req) ? 'ADMIN' : 'WEB', 'BOOKING_CANCELLED', `${target.name} (${formatColomboTime(target.startAt)})`);
      reconcileDb(db, now);
      await saveDb(db);
      return sendJson(res, 200, { ok: true, state: buildSnapshot(db, now) });
    }

    /* --- POST /api/device/sync (ESP32-C3 or Admin Mirror) --- */
    if ((route === 'device/sync' || route === 'desk') && (req.method === 'POST' || req.method === 'PUT')) {
      if (!verifyDeviceAuth(req)) {
        return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Invalid device API key or admin token.' });
      }
      const body = await readJsonBody(req);
      if (body.__parseError) {
        return sendJson(res, 400, { ok: false, code: 'BAD_JSON', error: 'Invalid JSON request body.' });
      }

      const actor = verifyAdminToken(req) && body.source === 'ADMIN_MIRROR' ? 'ADMIN' : 'ESP32';
      if (actor === 'ESP32') {
        db.device.lastSeenAt = now;
        if (body.rssi !== undefined) db.device.rssi = clampInt(body.rssi, -120, 0, null);
        if (body.fw) db.device.fw = sanitizeText(body.fw, 20);
        dirty = true;
      }

      if (body.ackBuzzerId && db.pendingBuzzer?.id === body.ackBuzzerId) {
        db.pendingBuzzer = null;
        dirty = true;
      }

      const rawAction = body.action ?? body.event ?? body.command ?? 'SYNC';
      let result = { ok: true, message: 'Synced' };
      if (normalizeAction(rawAction) !== 'SYNC') {
        result = executeAction(db, now, actor, rawAction, body);
        if (result.ok) {
          reconcileDb(db, now);
          dirty = true;
        }
      }

      if (dirty) await saveDb(db);
      const snapshot = buildSnapshot(db, now);
      if (!result.ok) {
        return sendJson(res, result.status || 400, {
          ok: false,
          code: result.code || 'ACTION_FAILED',
          error: result.error,
          state: snapshot
        });
      }
      return sendJson(res, 200, {
        ok: true,
        message: result.message,
        state: snapshot
      });
    }

    /* --- Protected Admin Routes (/api/admin/*) --- */
    if (route.startsWith('admin/')) {
      if (!verifyAdminToken(req)) {
        return sendJson(res, 401, { ok: false, code: 'ADMIN_UNAUTHORIZED', error: 'Admin login required or session expired.' });
      }

      /* POST /api/admin/mirror */
      if (route === 'admin/mirror' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.__parseError) {
          return sendJson(res, 400, { ok: false, code: 'BAD_JSON', error: 'Invalid JSON request body.' });
        }
        const rawAction = body.action ?? body.event ?? body.command ?? '';
        const result = executeAction(db, now, 'ADMIN', rawAction, body);
        reconcileDb(db, now);
        if (dirty || result.ok) await saveDb(db);

        const snapshot = buildSnapshot(db, now);
        if (!result.ok) {
          return sendJson(res, result.status || 400, {
            ok: false,
            code: result.code || 'ACTION_FAILED',
            error: result.error,
            state: snapshot
          });
        }
        return sendJson(res, 200, { ok: true, message: result.message, state: snapshot });
      }

      /* GET /api/admin/logs */
      if (route === 'admin/logs' && req.method === 'GET') {
        if (dirty) await saveDb(db);
        return sendJson(res, 200, {
          ok: true,
          logs: db.logs.slice().reverse(),
          bookings: db.bookings.slice().sort((a, b) => b.startAt - a.startAt).map((b) => ({
            ...b,
            startLabel: formatColomboDateTime(b.startAt),
            endLabel: formatColomboDateTime(b.endAt),
            returnLabel: b.returnAt ? formatColomboTime(b.returnAt) : ''
          })),
          blackouts: db.blackouts.slice().sort((a, b) => b.startAt - a.startAt),
          settings: db.settings,
          device: db.device
        });
      }

      /* POST /api/admin/settings */
      if (route === 'admin/settings' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.__parseError) {
          return sendJson(res, 400, { ok: false, code: 'BAD_JSON', error: 'Invalid JSON request body.' });
        }
        if (body.deskName !== undefined) db.settings.deskName = sanitizeText(body.deskName, 24, 'DeskMate PRO');
        if (body.checkInGraceMin !== undefined) db.settings.checkInGraceMin = clampInt(body.checkInGraceMin, 0, 120, 15);
        if (body.defaultWalkUpMin !== undefined) db.settings.defaultWalkUpMin = clampInt(body.defaultWalkUpMin, 5, 480, 30);
        if (body.defaultTempOutMin !== undefined) db.settings.defaultTempOutMin = clampInt(body.defaultTempOutMin, 1, 240, 15);
        if (body.defaultMeetingMin !== undefined) db.settings.defaultMeetingMin = clampInt(body.defaultMeetingMin, 1, 480, 30);
        if (body.extendStepMin !== undefined) db.settings.extendStepMin = clampInt(body.extendStepMin, 5, 180, 15);
        if (body.buzzerEnabled !== undefined) db.settings.buzzerEnabled = Boolean(body.buzzerEnabled);
        addLog(db, now, 'ADMIN', 'SETTINGS_UPDATED', `Grace=${db.settings.checkInGraceMin}m`);
        reconcileDb(db, now);
        await saveDb(db);
        return sendJson(res, 200, { ok: true, settings: db.settings, state: buildSnapshot(db, now) });
      }

      /* POST / DELETE /api/admin/blackouts */
      if (route === 'admin/blackouts' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.__parseError) {
          return sendJson(res, 400, { ok: false, code: 'BAD_JSON', error: 'Invalid JSON request body.' });
        }
        const startAt = parseTimestampMs(body.startAt);
        const endAt = parseTimestampMs(body.endAt);
        if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) {
          return sendJson(res, 400, { ok: false, code: 'INVALID_RANGE', error: 'Provide a valid blackout start and end time.' });
        }
        const bl = {
          id: makeId('bl'),
          title: sanitizeText(body.title, 36, 'Blocked'),
          startAt,
          endAt,
          createdAt: now
        };
        db.blackouts.push(bl);
        addLog(db, now, 'ADMIN', 'BLACKOUT_ADDED', `${bl.title} (${formatColomboDateTime(startAt)}-${formatColomboTime(endAt)})`);
        await saveDb(db);
        return sendJson(res, 201, { ok: true, blackout: bl, state: buildSnapshot(db, now) });
      }

      if (route === 'admin/blackouts' && req.method === 'DELETE') {
        const id = query.get('id');
        db.blackouts = db.blackouts.filter((bl) => bl.id !== id);
        addLog(db, now, 'ADMIN', 'BLACKOUT_REMOVED', id || '');
        await saveDb(db);
        return sendJson(res, 200, { ok: true, state: buildSnapshot(db, now) });
      }

      /* POST /api/admin/buzzer */
      if (route === 'admin/buzzer' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = executeAction(db, now, 'ADMIN', 'BUZZ', body);
        await saveDb(db);
        return sendJson(res, 200, { ...result, state: buildSnapshot(db, now) });
      }
    }

    return sendJson(res, 404, { ok: false, code: 'ROUTE_NOT_FOUND', error: `Route not found: /api/${route}` });
  } catch (err) {
    console.error('[DeskMate API Error]', err);
    return sendJson(res, err?.status || 500, {
      ok: false,
      code: err?.code || 'INTERNAL_ERROR',
      error: err?.message || 'Unexpected server error'
    });
  }
}
