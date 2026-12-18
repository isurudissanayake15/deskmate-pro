'use strict';

const crypto = require('crypto');

const STATE_KEY = 'deskmate:pro:state:v2';
const DM_COLOMBO_OFFSET_SEC = 5 * 3600 + 30 * 60; // UTC+05:30 (no DST)
const CHECKIN_EARLY_SEC = 900; // 15 min before booking start
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const HM_RE = /^\d{2}:\d{2}$/;

// ---------------- Time & Session Helpers ----------------

function dmYmdHmToEpochSec(ymd, hm) {
  if (typeof ymd !== 'string' || typeof hm !== 'string') return 0;
  const dParts = ymd.trim().split('-').map(Number);
  const tParts = hm.trim().split(':').map(Number);
  if (dParts.length !== 3 || tParts.length < 2) return 0;
  const y = dParts[0], mo = dParts[1], d = dParts[2];
  const h = tParts[0], mi = tParts[1];
  if (
    !Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d) ||
    !Number.isFinite(h) || !Number.isFinite(mi)
  ) return 0;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h < 0 || h > 23 || mi < 0 || mi > 59) return 0;
  return Math.floor(Date.UTC(y, mo - 1, d, h, mi, 0) / 1000) - DM_COLOMBO_OFFSET_SEC;
}

function dmGetColomboNow() {
  const nowMs = Date.now();
  const c = new Date(nowMs + DM_COLOMBO_OFFSET_SEC * 1000);
  const y = c.getUTCFullYear();
  const mo = String(c.getUTCMonth() + 1).padStart(2, '0');
  const d = String(c.getUTCDate()).padStart(2, '0');
  const h = c.getUTCHours();
  const mi = c.getUTCMinutes();
  return {
    iso: new Date(nowMs).toISOString(),
    epochSec: Math.floor(nowMs / 1000),
    date: y + '-' + mo + '-' + d,
    time: String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0'),
    minutes: h * 60 + mi
  };
}

function dmToMin(hm) {
  if (typeof hm !== 'string' || hm.indexOf(':') === -1) return -1;
  const parts = hm.trim().split(':').map(Number);
  if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return -1;
  if (parts[0] < 0 || parts[0] > 23 || parts[1] < 0 || parts[1] > 59) return -1;
  return parts[0] * 60 + parts[1];
}

function dmMinToHm(total) {
  const n = Number(total);
  const c = Math.max(0, Math.min(23 * 60 + 59, Math.round(Number.isFinite(n) ? n : 0)));
  return String(Math.floor(c / 60)).padStart(2, '0') + ':' + String(c % 60).padStart(2, '0');
}

function dmSafeEpochFromIso(iso) {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
}

function dmEmptySession() {
  return {
    activeKind: 'none',
    activeId: '',
    arrived: false,
    arrivalAt: null,
    tempOut: false,
    tempOutAt: null,
    tempOutCount: 0,
    lastEventId: '',
    lastEnded: null
  };
}

function dmEnsureSession(state) {
  if (!state || typeof state !== 'object') return dmEmptySession();
  if (!state.deviceSession || typeof state.deviceSession !== 'object') {
    state.deviceSession = dmEmptySession();
  }
  return state.deviceSession;
}

function dmDefaultState() {
  return {
    deskStatus: 'FREE',
    currentUser: '',
    statusNote: '',
    bookings: [],
    meetings: [],
    blocks: [],
    buzzerAlert: { pattern: 'none', nonce: 0, at: null },
    lastDeviceSync: null,
    deviceInfo: null,
    deviceSession: dmEmptySession()
  };
}

function dmNormalizeState(raw) {
  const base = dmDefaultState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    deskStatus: typeof raw.deskStatus === 'string' && raw.deskStatus ? raw.deskStatus.toUpperCase() : 'FREE',
    currentUser: typeof raw.currentUser === 'string' ? raw.currentUser : '',
    statusNote: typeof raw.statusNote === 'string' ? raw.statusNote : '',
    bookings: Array.isArray(raw.bookings) ? raw.bookings.filter(Boolean) : [],
    meetings: Array.isArray(raw.meetings) ? raw.meetings.filter(Boolean) : [],
    blocks: Array.isArray(raw.blocks) ? raw.blocks.filter(Boolean) : [],
    buzzerAlert: raw.buzzerAlert && typeof raw.buzzerAlert === 'object'
      ? {
          pattern: typeof raw.buzzerAlert.pattern === 'string' ? raw.buzzerAlert.pattern : 'none',
          nonce: Number.isFinite(Number(raw.buzzerAlert.nonce)) ? Number(raw.buzzerAlert.nonce) : 0,
          at: raw.buzzerAlert.at || null
        }
      : { pattern: 'none', nonce: 0, at: null },
    lastDeviceSync: raw.lastDeviceSync || null,
    deviceInfo: raw.deviceInfo && typeof raw.deviceInfo === 'object' ? raw.deviceInfo : null,
    deviceSession: raw.deviceSession && typeof raw.deviceSession === 'object'
      ? Object.assign(dmEmptySession(), raw.deviceSession)
      : dmEmptySession()
  };
}

function dmNormalizeMeetings(rawMeetings) {
  const out = [];
  const arr = Array.isArray(rawMeetings) ? rawMeetings.filter(Boolean) : [];
  for (let i = 0; i < arr.length; i++) {
    const m = arr[i];
    const startMin = dmToMin(m.time);
    if (startMin < 0) continue;
    const dur = Math.max(5, Number(m.durationMin) || 30);
    const endStr = m.end && dmToMin(m.end) > startMin ? m.end : dmMinToHm(startMin + dur);
    out.push(Object.assign({}, m, {
      durationMin: dur,
      remindBeforeMin: Math.max(0, Number(m.remindBeforeMin !== undefined ? m.remindBeforeMin : 10)),
      end: endStr,
      startMin: startMin,
      endMin: dmToMin(endStr)
    }));
  }
  return out;
}

function dmComputeSessionContext(state) {
  const now = dmGetColomboNow();
  const safeState = state && typeof state === 'object' ? state : {};
  const bookings = Array.isArray(safeState.bookings) ? safeState.bookings.filter(Boolean) : [];
  const meetings = dmNormalizeMeetings(safeState.meetings);
  const blocks = Array.isArray(safeState.blocks) ? safeState.blocks.filter(Boolean) : [];

  let activeBlock = null;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const s = dmToMin(b.start);
    const e = dmToMin(b.end);
    if (s >= 0 && e > s && (b.recurringDaily || b.date === now.date) && now.minutes >= s && now.minutes < e) {
      activeBlock = b;
      break;
    }
  }

  let activeMeeting = null;
  for (let i = 0; i < meetings.length; i++) {
    const m = meetings[i];
    if (m.date === now.date && now.minutes >= m.startMin && now.minutes < m.endMin) {
      activeMeeting = m;
      break;
    }
  }

  let activeBooking = null;
  for (let i = 0; i < bookings.length; i++) {
    const bk = bookings[i];
    const s = dmToMin(bk.start);
    const e = dmToMin(bk.end);
    if (s >= 0 && e > s && bk.date === now.date && now.minutes >= s && now.minutes < e) {
      activeBooking = bk;
      break;
    }
  }

  let pendingReminder = null;
  for (let i = 0; i < meetings.length; i++) {
    const m = meetings[i];
    if (m.date !== now.date) continue;
    const remindAt = Math.max(0, m.startMin - m.remindBeforeMin);
    if (now.minutes >= remindAt && now.minutes < m.startMin) {
      pendingReminder = m;
      break;
    }
  }

  const upcoming = [];
  for (let i = 0; i < meetings.length; i++) {
    const m = meetings[i];
    const sEp = dmYmdHmToEpochSec(m.date, m.time);
    if (sEp > now.epochSec) {
      upcoming.push({
        kind: 'meeting',
        id: m.id || '',
        title: m.title || 'Meeting',
        start: m.time,
        end: m.end,
        startEp: sEp,
        endEp: dmYmdHmToEpochSec(m.date, m.end)
      });
    }
  }
  for (let i = 0; i < bookings.length; i++) {
    const bk = bookings[i];
    const sEp = dmYmdHmToEpochSec(bk.date, bk.start);
    if (sEp > now.epochSec) {
      upcoming.push({
        kind: 'booking',
        id: bk.id || '',
        title: ((bk.person || '') + ' ' + (bk.title || 'Booking')).trim(),
        start: bk.start,
        end: bk.end,
        startEp: sEp,
        endEp: dmYmdHmToEpochSec(bk.date, bk.end)
      });
    }
  }
  upcoming.sort(function (a, b) { return a.startEp - b.startEp; });
  const next = upcoming.length ? upcoming[0] : null;

  let active = { kind: 'none', id: '', title: '', startEp: 0, endEp: 0 };
  if (activeBlock) {
    const dStr = activeBlock.recurringDaily ? now.date : activeBlock.date;
    active = {
      kind: 'block',
      id: activeBlock.id || '',
      title: activeBlock.title || 'Blocked',
      startEp: dmYmdHmToEpochSec(dStr, activeBlock.start),
      endEp: dmYmdHmToEpochSec(dStr, activeBlock.end)
    };
  } else if (activeMeeting) {
    active = {
      kind: 'meeting',
      id: activeMeeting.id || '',
      title: activeMeeting.title || 'Meeting',
      startEp: dmYmdHmToEpochSec(activeMeeting.date, activeMeeting.time),
      endEp: dmYmdHmToEpochSec(activeMeeting.date, activeMeeting.end)
    };
  } else if (activeBooking) {
    active = {
      kind: 'booking',
      id: activeBooking.id || '',
      title: ((activeBooking.person || '') + ' ' + (activeBooking.title || 'Booking')).trim(),
      startEp: dmYmdHmToEpochSec(activeBooking.date, activeBooking.start),
      endEp: dmYmdHmToEpochSec(activeBooking.date, activeBooking.end)
    };
  }

  return {
    now: now,
    active: active,
    next: next,
    activeBlock: activeBlock,
    activeMeeting: activeMeeting,
    activeBooking: activeBooking,
    pendingReminder: pendingReminder
  };
}

function dmGetPreStartBooking(ctx) {
  const now = ctx.now;
  const next = ctx.next;
  if (
    ctx.active.kind === 'none' &&
    next &&
    (next.kind === 'booking' || next.kind === 'meeting') &&
    next.startEp > now.epochSec &&
    (next.startEp - now.epochSec) <= CHECKIN_EARLY_SEC
  ) {
    return next;
  }
  return null;
}

function dmSessionMatches(ds, ctx) {
  if (!ds) return false;
  const active = ctx.active;
  if (active.kind === 'booking' || active.kind === 'meeting') {
    if (ds.activeId && active.id) return ds.activeId === active.id;
    return !active.id && ds.activeKind === active.kind;
  }
  const preStart = dmGetPreStartBooking(ctx);
  if (preStart) {
    if (ds.activeId && preStart.id) return ds.activeId === preStart.id;
    return !preStart.id && ds.activeKind === preStart.kind;
  }
  return false;
}

function dmResetSessionKeepMeta(state) {
  const ds = dmEnsureSession(state);
  state.deviceSession = Object.assign(dmEmptySession(), {
    lastEventId: ds.lastEventId || '',
    lastEnded: ds.lastEnded || null
  });
}

function dmReconcileExpiredSession(state, ctx) {
  const ds = dmEnsureSession(state);
  const matches = dmSessionMatches(ds, ctx);
  const hasSessionState = Boolean(
    ds.activeId ||
    (ds.activeKind && ds.activeKind !== 'none') ||
    ds.arrived ||
    ds.tempOut ||
    ds.tempOutAt ||
    Number(ds.tempOutCount) > 0
  );
  const hasStaleSessionNote =
    ctx.active.kind === 'none' &&
    /^(Arrived at |Temp out since |Returned at )/i.test(String(state.statusNote || '').trim());

  if (matches || (!hasSessionState && !hasStaleSessionNote)) return false;

  // Booking/meeting completed: clear arrival/return/temp-out and set desk FREE
  dmResetSessionKeepMeta(state);
  state.deskStatus = 'FREE';
  state.currentUser = '';
  state.statusNote = '';
  return true;
}

function dmApplySessionAction(state, evt) {
  if (!state || typeof state !== 'object' || !evt || typeof evt !== 'object' || !evt.action) {
    return false;
  }
  const id = evt.id ? String(evt.id) : '';
  const action = String(evt.action);
  const targetId = evt.targetId ? String(evt.targetId) : '';

  const ds = dmEnsureSession(state);
  if (id && ds.lastEventId === id) return false;

  const ctx = dmComputeSessionContext(state);
  const now = ctx.now;
  const active = ctx.active;
  const preStart = dmGetPreStartBooking(ctx);

  let slot = null;
  if (active.kind === 'booking' || active.kind === 'meeting') {
    slot = active;
  } else if (action === 'confirm_arrival' && preStart) {
    slot = preStart;
  } else if (
    (action === 'temp_out' || action === 'return_desk' || action === 'end_session') &&
    preStart &&
    ds.arrived &&
    dmSessionMatches(ds, ctx)
  ) {
    slot = preStart;
  }

  // Ignore late/stale events once the booked time has completed
  if (!slot || (targetId && slot.id && targetId !== slot.id)) {
    if (id) ds.lastEventId = id;
    return false;
  }

  const resolvedKind = slot.kind;
  const resolvedId = slot.id;

  if (action === 'confirm_arrival') {
    ds.activeKind = resolvedKind;
    ds.activeId = resolvedId;
    ds.arrived = true;
    ds.arrivalAt = now.iso;
    ds.tempOut = false;
    ds.tempOutAt = null;
    state.deskStatus = resolvedKind === 'meeting' ? 'MEETING' : 'OCCUPIED';
    state.statusNote = 'Arrived at ' + now.time + ' (B1)';
  } else if (action === 'temp_out') {
    ds.activeKind = resolvedKind;
    ds.activeId = resolvedId;
    ds.arrived = true;
    ds.tempOut = true;
    ds.tempOutAt = now.iso;
    ds.tempOutCount = (Number(ds.tempOutCount) || 0) + 1;
    state.deskStatus = 'AWAY';
    state.statusNote = 'Temp out since ' + now.time;
  } else if (action === 'return_desk') {
    ds.activeKind = resolvedKind;
    ds.activeId = resolvedId;
    ds.arrived = true;
    ds.tempOut = false;
    ds.tempOutAt = null;
    state.deskStatus = resolvedKind === 'meeting' ? 'MEETING' : 'OCCUPIED';
    state.statusNote = 'Returned at ' + now.time;
  } else if (action === 'end_session') {
    let endedTitle = active.title || resolvedKind;
    if (resolvedKind === 'booking' && Array.isArray(state.bookings)) {
      const idx = state.bookings.findIndex(function (b) { return b && b.id === resolvedId; });
      if (idx >= 0) {
        const bk = state.bookings[idx];
        const sMin = dmToMin(bk.start);
        const eMin = dmToMin(bk.end);
        endedTitle = ((bk.person || '') + ' — ' + (bk.title || 'Booking')).trim();
        if (bk.date === now.date && sMin >= 0 && now.minutes > sMin && (eMin < 0 || now.minutes < eMin)) {
          bk.end = now.time;
          bk.endedEarly = true;
        } else if (bk.date > now.date || (bk.date === now.date && (sMin < 0 || now.minutes <= sMin))) {
          state.bookings.splice(idx, 1);
        }
      }
    } else if (resolvedKind === 'meeting' && Array.isArray(state.meetings)) {
      const idx = state.meetings.findIndex(function (m) { return m && m.id === resolvedId; });
      if (idx >= 0) {
        const mt = state.meetings[idx];
        const sMin = dmToMin(mt.time);
        const origDur = Math.max(5, Number(mt.durationMin) || 30);
        const eMin = sMin >= 0 ? sMin + origDur : -1;
        endedTitle = mt.title || 'Meeting';
        if (mt.date === now.date && sMin >= 0 && now.minutes > sMin && now.minutes < eMin) {
          mt.durationMin = Math.max(1, now.minutes - sMin);
          mt.end = now.time;
          mt.endedEarly = true;
        } else if (mt.date > now.date || (mt.date === now.date && (sMin < 0 || now.minutes <= sMin))) {
          state.meetings.splice(idx, 1);
        }
      }
    }
    ds.activeKind = 'none';
    ds.activeId = '';
    ds.arrived = false;
    ds.arrivalAt = null;
    ds.tempOut = false;
    ds.tempOutAt = null;
    ds.tempOutCount = 0;
    ds.lastEnded = { kind: resolvedKind, title: endedTitle, at: now.iso };
    state.deskStatus = 'FREE';
    state.currentUser = '';
    state.statusNote = '';
  } else {
    return false;
  }

  if (id) ds.lastEventId = id;
  return true;
}

// ---------------- Auth, Validation & Utility Helpers ----------------

function makeId(prefix) {
  return prefix + '_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
}

function b64urlEncode(str) {
  return Buffer.from(str, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function b64urlDecode(str) {
  let b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64').toString('utf8');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || '')).digest();
  const hb = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function getTokenSecret() {
  if (process.env.ADMIN_TOKEN_SECRET) return String(process.env.ADMIN_TOKEN_SECRET);
  return crypto.createHash('sha256')
    .update('deskmate-pro:' + String(process.env.ADMIN_PASSWORD || ''))
    .digest('hex');
}

function signAdminToken(username) {
  const payload = b64urlEncode(JSON.stringify({
    u: username,
    exp: Date.now() + TOKEN_TTL_MS
  }));
  const sig = b64urlEncode(
    crypto.createHmac('sha256', getTokenSecret()).update(payload).digest('base64')
  );
  return payload + '.' + sig;
}

function verifyAdmin(req) {
  const auth = String((req.headers && req.headers.authorization) || '');
  if (auth.indexOf('Bearer ') !== 0) return false;
  const token = auth.slice(7).trim();
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = b64urlEncode(
    crypto.createHmac('sha256', getTokenSecret()).update(payload).digest('base64')
  );
  if (!safeEqual(sig, expected)) return false;
  try {
    const parsed = JSON.parse(b64urlDecode(payload));
    return Boolean(parsed && parsed.exp && parsed.exp > Date.now());
  } catch (e) {
    return false;
  }
}

function verifyDeviceKey(req) {
  const expected = String(process.env.DEVICE_API_KEY || '').trim();
  if (!expected) return true;
  const provided = String((req.headers && (req.headers['x-device-api-key'] || req.headers['X-Device-API-Key'])) || '').trim();
  return safeEqual(provided, expected);
}

function parseRoute(req) {
  const rawUrl = req.url || '/';
  const u = new URL(rawUrl, 'http://localhost');
  let rawRoute = '';
  const qRoute = req.query && req.query.route;
  if (Array.isArray(qRoute)) {
    rawRoute = qRoute.join('/');
  } else if (typeof qRoute === 'string' && qRoute.length > 0) {
    rawRoute = qRoute;
  } else {
    rawRoute = u.searchParams.get('route') || u.pathname.replace(/^\/api\/?/, '');
  }
  const clean = String(rawRoute || '').replace(/^\/+|\/+$/g, '');

  const routeMap = {
    'device-sync': 'device/sync',
    'admin-login': 'admin/login',
    'admin-blocks': 'admin/blocks',
    'admin-block': 'admin/blocks',
    'admin-status': 'admin/status',
    'admin-buzzer': 'admin/buzzer',
    'admin-session-action': 'admin/session-action',
    'session-action': 'admin/session-action',
    'booking': 'bookings',
    'meeting': 'meetings'
  };

  let mapped = routeMap[clean] || clean;
  if (mapped.indexOf('admin-blocks/') === 0) {
    mapped = 'admin/blocks/' + mapped.slice('admin-blocks/'.length);
  } else if (mapped.indexOf('admin-block/') === 0) {
    mapped = 'admin/blocks/' + mapped.slice('admin-block/'.length);
  }

  const qId = (req.query && req.query.id) || u.searchParams.get('id') || '';
  const idStr = Array.isArray(qId) ? String(qId[0] || '') : String(qId || '');
  const method = String(req.method || 'GET').toUpperCase();
  if (idStr && (method === 'PUT' || method === 'DELETE')) {
    if (mapped === 'bookings' || mapped === 'meetings' || mapped === 'admin/blocks') {
      mapped = mapped + '/' + encodeURIComponent(idStr);
    }
  }

  return mapped;
}

async function parseBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch (e) { return {}; }
  }
  if (Buffer.isBuffer(req.body)) {
    try { return JSON.parse(req.body.toString('utf8')); } catch (e) { return {}; }
  }
  return new Promise(function (resolve) {
    let raw = '';
    req.on('data', function (chunk) {
      raw += chunk;
      if (raw.length > 262144) req.destroy();
    });
    req.on('end', function () {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { resolve({}); }
    });
    req.on('error', function () { resolve({}); });
  });
}

function findConflict(state, date, startMin, endMin, excludeId) {
  const blocks = state.blocks || [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.id === excludeId) continue;
    if (!b.recurringDaily && b.date !== date) continue;
    const bs = dmToMin(b.start);
    const be = dmToMin(b.end);
    if (bs >= 0 && be > bs && startMin < be && bs < endMin) {
      return 'Admin Block: ' + (b.title || 'Blocked') + ' (' + b.start + '–' + b.end + ')';
    }
  }
  const meetings = dmNormalizeMeetings(state.meetings);
  for (let i = 0; i < meetings.length; i++) {
    const m = meetings[i];
    if (m.id === excludeId || m.date !== date) continue;
    if (startMin < m.endMin && m.startMin < endMin) {
      return 'Meeting: ' + (m.title || 'Meeting') + ' (' + m.time + '–' + m.end + ')';
    }
  }
  const bookings = state.bookings || [];
  for (let i = 0; i < bookings.length; i++) {
    const bk = bookings[i];
    if (bk.id === excludeId || bk.date !== date) continue;
    const bs = dmToMin(bk.start);
    const be = dmToMin(bk.end);
    if (bs >= 0 && be > bs && startMin < be && bs < endMin) {
      return 'Booking: ' + (bk.person || 'Guest') + ' — ' + (bk.title || 'Slot') + ' (' + bk.start + '–' + bk.end + ')';
    }
  }
  return null;
}

function buildLivePayload(state, ctx) {
  const ds = dmEnsureSession(state);
  const active = ctx.active;
  const next = ctx.next;

  const sessionMatches = dmSessionMatches(ds, ctx);
  const arrived = sessionMatches ? Boolean(ds.arrived) : false;
  const tempOut = sessionMatches ? Boolean(ds.tempOut) : false;

  let effectiveStatus = String(state.deskStatus || 'FREE').toUpperCase();
  if (active.kind === 'block') effectiveStatus = 'BLOCKED';
  else if (tempOut && (active.kind === 'meeting' || active.kind === 'booking')) effectiveStatus = 'AWAY';
  else if (active.kind === 'meeting') effectiveStatus = 'MEETING';
  else if (active.kind === 'booking') effectiveStatus = 'OCCUPIED';

  let line1 = effectiveStatus;
  let line2 = state.statusNote || 'Available now';
  let line3 = next ? ('NEXT ' + next.start + ' ' + next.title) : 'NO MORE EVENTS';

  if (active.kind === 'block') {
    line1 = 'BLOCKED';
    line2 = active.title || 'Admin lock';
  } else if (tempOut && (active.kind === 'meeting' || active.kind === 'booking')) {
    line1 = 'TEMP OUT';
    line2 = 'Press B1 to return';
  } else if (active.kind === 'meeting') {
    line1 = arrived ? 'IN MEETING' : 'ARRIVE? B1';
    line2 = active.title || 'Meeting';
  } else if (active.kind === 'booking') {
    line1 = arrived ? 'IN DESK' : 'ARRIVE? B1';
    line2 = active.title || 'Booked slot';
  } else if (effectiveStatus === 'FREE') {
    line1 = 'DESK FREE';
    line2 = 'Available now';
  }

  return {
    effectiveStatus: effectiveStatus,
    arrived: arrived,
    arrivalEpoch: arrived ? dmSafeEpochFromIso(ds.arrivalAt) : 0,
    tempOut: tempOut,
    tempOutEpoch: tempOut ? dmSafeEpochFromIso(ds.tempOutAt) : 0,
    line1: String(line1).slice(0, 20),
    line2: String(line2).slice(0, 20),
    line3: String(line3).slice(0, 20)
  };
}

// ---------------- Upstash Redis REST Client ----------------

function getRedisConfig() {
  function cleanUrl(v) {
    return String(v || '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '');
  }
  function cleanToken(v) {
    return String(v || '').trim().replace(/^["']|["']$/g, '');
  }

  const upstashUrl = cleanUrl(process.env.UPSTASH_REDIS_REST_URL);
  const upstashToken = cleanToken(process.env.UPSTASH_REDIS_REST_TOKEN);
  if (upstashUrl && upstashToken) {
    return { url: upstashUrl, token: upstashToken, ok: true };
  }

  const kvUrl = cleanUrl(process.env.KV_REST_API_URL);
  const kvToken = cleanToken(process.env.KV_REST_API_TOKEN);
  if (kvUrl && kvToken) {
    return { url: kvUrl, token: kvToken, ok: true };
  }

  // Fallback for custom-prefixed Vercel integration keys (e.g. MYDB_KV_REST_API_URL)
  const keys = Object.keys(process.env || {});
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k.endsWith('_UPSTASH_REDIS_REST_URL') || k.endsWith('_KV_REST_API_URL')) {
      const tokenKey = k.replace(/_URL$/, '_TOKEN');
      const u = cleanUrl(process.env[k]);
      const t = cleanToken(process.env[tokenKey]);
      if (u && t && /^https?:\/\//i.test(u)) {
        return { url: u, token: t, ok: true };
      }
    }
  }

  return { url: '', token: '', ok: false };
}

async function redisExec(commandArray) {
  const cfg = getRedisConfig();
  if (!cfg.ok) {
    const err = new Error('Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN in Vercel Environment Variables.');
    err.code = 'REDIS_CONFIG_MISSING';
    throw err;
  }
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, 7000);
  try {
    const resp = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + cfg.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(commandArray),
      signal: controller.signal
    });
    const data = await resp.json().catch(function () { return null; });
    if (!resp.ok || !data || data.error) {
      throw new Error((data && data.error) ? String(data.error) : ('Upstash HTTP ' + resp.status));
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

async function loadState() {
  const raw = await redisExec(['GET', STATE_KEY]);
  if (raw === null || raw === undefined) return dmDefaultState();
  if (typeof raw === 'string') {
    return dmNormalizeState(JSON.parse(raw));
  }
  return dmNormalizeState(raw);
}

async function saveState(state) {
  await redisExec(['SET', STATE_KEY, JSON.stringify(state)]);
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

// ---------------- Main Vercel Serverless Handler ----------------

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Device-API-Key');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  try {
    const route = parseRoute(req);
    const method = String(req.method || 'GET').toUpperCase();

    // GET /api/health
    if (method === 'GET' && route === 'health') {
      const redisCfg = getRedisConfig();
      const now = dmGetColomboNow();
      let redisConnected = false;
      let redisError = '';
      let state = dmDefaultState();

      if (redisCfg.ok) {
        try {
          state = await loadState();
          redisConnected = true;
        } catch (e) {
          redisError = String(e.message || e);
        }
      }

      return sendJson(res, 200, {
        ok: redisCfg.ok && redisConnected,
        time: now.iso,
        colomboDate: now.date,
        colomboTime: now.time,
        redisKey: STATE_KEY,
        redisConfigured: redisCfg.ok,
        redisConnected: redisConnected,
        redisError: redisError || undefined,
        adminConfigured: Boolean(process.env.ADMIN_PASSWORD),
        tokenSecretConfigured: Boolean(process.env.ADMIN_TOKEN_SECRET),
        deviceApiKeyEnabled: Boolean(String(process.env.DEVICE_API_KEY || '').trim()),
        lastDeviceSync: state.lastDeviceSync,
        deviceInfo: state.deviceInfo,
        counts: {
          bookings: state.bookings.length,
          meetings: state.meetings.length,
          blocks: state.blocks.length
        }
      });
    }

    // POST /api/admin/login (no Redis needed)
    if (method === 'POST' && route === 'admin/login') {
      const expectedPass = String(process.env.ADMIN_PASSWORD || '');
      if (!expectedPass) {
        return sendJson(res, 500, {
          ok: false,
          error: 'ADMIN_PASSWORD is not configured in Vercel Environment Variables.'
        });
      }
      const expectedUser = String(process.env.ADMIN_USERNAME || 'admin');
      const body = await parseBody(req);
      const user = String(body.username || '').trim();
      const pass = String(body.password || '');
      if (!safeEqual(user, expectedUser) || !safeEqual(pass, expectedPass)) {
        return sendJson(res, 401, { ok: false, error: 'Invalid username or password.' });
      }
      return sendJson(res, 200, { ok: true, token: signAdminToken(expectedUser) });
    }

    // Load persistent state for all remaining routes
    const state = await loadState();

    // GET /api/state
    if (method === 'GET' && route === 'state') {
      const ctx = dmComputeSessionContext(state);
      if (dmReconcileExpiredSession(state, ctx)) {
        await saveState(state);
      }
      const live = buildLivePayload(state, ctx);
      return sendJson(res, 200, {
        ok: true,
        deskStatus: state.deskStatus,
        effectiveStatus: live.effectiveStatus,
        statusNote: state.statusNote,
        statusSubtitle: state.statusNote || live.effectiveStatus,
        currentUser: state.currentUser,
        bookings: state.bookings,
        meetings: state.meetings,
        blocks: state.blocks,
        pendingReminder: ctx.pendingReminder,
        buzzerAlert: state.buzzerAlert,
        lastDeviceSync: state.lastDeviceSync,
        deviceInfo: state.deviceInfo,
        deviceSession: dmEnsureSession(state),
        oledLine1: live.line1,
        oledLine2: live.line2,
        oledLine3: live.line3
      });
    }

    // POST / GET /api/device/sync
    if ((method === 'POST' || method === 'GET') && route === 'device/sync') {
      if (!verifyDeviceKey(req)) {
        return sendJson(res, 401, { ok: false, error: 'Invalid X-Device-API-Key' });
      }
      const nowPre = dmGetColomboNow();
      let changed = false;
      let ctx = dmComputeSessionContext(state);
      if (dmReconcileExpiredSession(state, ctx)) {
        changed = true;
      }

      if (method === 'POST') {
        const body = await parseBody(req);
        state.lastDeviceSync = nowPre.iso;
        state.deviceInfo = {
          fw: typeof body.fw === 'string' ? body.fw.slice(0, 40) : ((state.deviceInfo && state.deviceInfo.fw) || '-'),
          ip: typeof body.ip === 'string' ? body.ip.slice(0, 40) : ((state.deviceInfo && state.deviceInfo.ip) || '-'),
          rssi: Number.isFinite(Number(body.rssi)) ? Number(body.rssi) : null,
          uptimeSec: Number.isFinite(Number(body.uptimeSec)) ? Number(body.uptimeSec) : 0
        };
        changed = true;
        if (body.event && typeof body.event === 'object' && body.event.action) {
          dmApplySessionAction(state, body.event);
          ctx = dmComputeSessionContext(state);
        }
      }

      if (changed) {
        await saveState(state);
      }

      const live = buildLivePayload(state, ctx);
      const ds = dmEnsureSession(state);
      const alertPattern = ctx.pendingReminder
        ? 'meeting'
        : ((state.buzzerAlert && state.buzzerAlert.pattern) || 'none');

      return sendJson(res, 200, {
        ok: true,
        epochSec: ctx.now.epochSec,
        status: live.effectiveStatus,
        line1: live.line1,
        line2: live.line2,
        line3: live.line3,
        activeKind: ctx.active.kind,
        activeId: ctx.active.id,
        activeTitle: ctx.active.title,
        activeStartEpoch: ctx.active.startEp,
        activeEndEpoch: ctx.active.endEp,
        arrived: live.arrived,
        arrivalEpoch: live.arrivalEpoch,
        tempOut: live.tempOut,
        tempOutEpoch: live.tempOutEpoch,
        nextKind: ctx.next ? ctx.next.kind : 'none',
        nextTitle: ctx.next ? ctx.next.title : '',
        nextStartEpoch: ctx.next ? ctx.next.startEp : 0,
        nextEndEpoch: ctx.next ? ctx.next.endEp : 0,
        lastEventId: ds.lastEventId || '',
        ledGreen: live.effectiveStatus === 'FREE' || live.effectiveStatus === 'AWAY',
        ledRed: live.effectiveStatus !== 'FREE',
        buzzer: alertPattern,
        buzzerNonce: (state.buzzerAlert && state.buzzerAlert.nonce) || 0
      });
    }

    // POST /api/bookings
    if (method === 'POST' && route === 'bookings') {
      const body = await parseBody(req);
      const title = String(body.title || '').trim();
      const person = String(body.person || '').trim();
      const date = String(body.date || '').trim();
      const start = String(body.start || '').trim();
      const end = String(body.end || '').trim();
      const notes = String(body.notes || '').trim();

      if (!title || !person || !YMD_RE.test(date) || !HM_RE.test(start) || !HM_RE.test(end)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid booking fields.' });
      }
      const sMin = dmToMin(start);
      const eMin = dmToMin(end);
      if (sMin < 0 || eMin <= sMin) {
        return sendJson(res, 400, { ok: false, error: 'End time must be after start time.' });
      }
      const conflict = findConflict(state, date, sMin, eMin, '');
      if (conflict) {
        return sendJson(res, 409, { ok: false, error: 'Conflicts with ' + conflict });
      }
      const booking = { id: makeId('bk'), title: title, person: person, date: date, start: start, end: end, notes: notes };
      state.bookings.push(booking);
      await saveState(state);
      return sendJson(res, 201, { ok: true, booking: booking });
    }

    // PUT / DELETE /api/bookings/:id
    const bkMatch = route.match(/^bookings\/([^/]+)$/);
    if (bkMatch && (method === 'PUT' || method === 'DELETE')) {
      if (!verifyAdmin(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const id = decodeURIComponent(bkMatch[1]);
      const idx = state.bookings.findIndex(function (b) { return b && b.id === id; });
      if (idx < 0) return sendJson(res, 404, { ok: false, error: 'Booking not found.' });

      if (method === 'DELETE') {
        state.bookings.splice(idx, 1);
        const ds = dmEnsureSession(state);
        if (ds.activeId === id) {
          dmResetSessionKeepMeta(state);
          state.deskStatus = 'FREE';
          state.currentUser = '';
          state.statusNote = '';
        }
        await saveState(state);
        return sendJson(res, 200, { ok: true });
      }

      const body = await parseBody(req);
      const title = String(body.title || '').trim();
      const person = String(body.person || '').trim();
      const date = String(body.date || '').trim();
      const start = String(body.start || '').trim();
      const end = String(body.end || '').trim();
      const notes = String(body.notes || '').trim();
      const sMin = dmToMin(start);
      const eMin = dmToMin(end);
      if (!title || !person || !YMD_RE.test(date) || sMin < 0 || eMin <= sMin) {
        return sendJson(res, 400, { ok: false, error: 'Invalid booking update fields.' });
      }
      const conflict = findConflict(state, date, sMin, eMin, id);
      if (conflict) return sendJson(res, 409, { ok: false, error: 'Conflicts with ' + conflict });

      state.bookings[idx] = Object.assign({}, state.bookings[idx], {
        title: title, person: person, date: date, start: start, end: end, notes: notes
      });
      await saveState(state);
      return sendJson(res, 200, { ok: true, booking: state.bookings[idx] });
    }

    // POST /api/meetings
    if (method === 'POST' && route === 'meetings') {
      const body = await parseBody(req);
      const title = String(body.title || '').trim();
      const date = String(body.date || '').trim();
      const time = String(body.time || '').trim();
      const durationMin = Math.max(5, Math.min(480, Number(body.durationMin) || 30));
      const remindBeforeMin = Math.max(0, Math.min(120, Number(body.remindBeforeMin !== undefined ? body.remindBeforeMin : 10)));
      const notes = String(body.notes || '').trim();

      if (!title || !YMD_RE.test(date) || !HM_RE.test(time)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid meeting fields.' });
      }
      const sMin = dmToMin(time);
      const eMin = Math.min(23 * 60 + 59, sMin + durationMin);
      if (sMin < 0 || eMin <= sMin) {
        return sendJson(res, 400, { ok: false, error: 'Invalid meeting time.' });
      }
      const conflict = findConflict(state, date, sMin, eMin, '');
      if (conflict) return sendJson(res, 409, { ok: false, error: 'Conflicts with ' + conflict });

      const meeting = {
        id: makeId('mt'),
        title: title,
        date: date,
        time: time,
        end: dmMinToHm(eMin),
        durationMin: durationMin,
        remindBeforeMin: remindBeforeMin,
        notes: notes
      };
      state.meetings.push(meeting);
      await saveState(state);
      return sendJson(res, 201, { ok: true, meeting: meeting });
    }

    // PUT / DELETE /api/meetings/:id
    const mtMatch = route.match(/^meetings\/([^/]+)$/);
    if (mtMatch && (method === 'PUT' || method === 'DELETE')) {
      if (!verifyAdmin(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const id = decodeURIComponent(mtMatch[1]);
      const idx = state.meetings.findIndex(function (m) { return m && m.id === id; });
      if (idx < 0) return sendJson(res, 404, { ok: false, error: 'Meeting not found.' });

      if (method === 'DELETE') {
        state.meetings.splice(idx, 1);
        const ds = dmEnsureSession(state);
        if (ds.activeId === id) {
          dmResetSessionKeepMeta(state);
          state.deskStatus = 'FREE';
          state.currentUser = '';
          state.statusNote = '';
        }
        await saveState(state);
        return sendJson(res, 200, { ok: true });
      }

      const body = await parseBody(req);
      const title = String(body.title || '').trim();
      const date = String(body.date || '').trim();
      const time = String(body.time || '').trim();
      const durationMin = Math.max(5, Math.min(480, Number(body.durationMin) || 30));
      const remindBeforeMin = Math.max(0, Math.min(120, Number(body.remindBeforeMin !== undefined ? body.remindBeforeMin : 10)));
      const notes = String(body.notes || '').trim();
      const sMin = dmToMin(time);
      const eMin = Math.min(23 * 60 + 59, sMin + durationMin);
      if (!title || !YMD_RE.test(date) || sMin < 0 || eMin <= sMin) {
        return sendJson(res, 400, { ok: false, error: 'Invalid meeting update fields.' });
      }
      const conflict = findConflict(state, date, sMin, eMin, id);
      if (conflict) return sendJson(res, 409, { ok: false, error: 'Conflicts with ' + conflict });

      state.meetings[idx] = Object.assign({}, state.meetings[idx], {
        title: title,
        date: date,
        time: time,
        end: dmMinToHm(eMin),
        durationMin: durationMin,
        remindBeforeMin: remindBeforeMin,
        notes: notes
      });
      await saveState(state);
      return sendJson(res, 200, { ok: true, meeting: state.meetings[idx] });
    }

    // POST /api/admin/blocks
    if (method === 'POST' && route === 'admin/blocks') {
      if (!verifyAdmin(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const body = await parseBody(req);
      const title = String(body.title || '').trim();
      const recurringDaily = Boolean(body.recurringDaily);
      const date = String(body.date || '').trim();
      const start = String(body.start || '').trim();
      const end = String(body.end || '').trim();
      const reason = String(body.reason || '').trim();
      const sMin = dmToMin(start);
      const eMin = dmToMin(end);

      if (!title || (!recurringDaily && !YMD_RE.test(date)) || sMin < 0 || eMin <= sMin) {
        return sendJson(res, 400, { ok: false, error: 'Invalid block fields.' });
      }
      const block = {
        id: makeId('bl'),
        title: title,
        date: recurringDaily ? '' : date,
        start: start,
        end: end,
        reason: reason,
        recurringDaily: recurringDaily
      };
      state.blocks.push(block);
      await saveState(state);
      return sendJson(res, 201, { ok: true, block: block });
    }

    // DELETE /api/admin/blocks/:id
    const blMatch = route.match(/^admin\/blocks\/([^/]+)$/);
    if (blMatch && method === 'DELETE') {
      if (!verifyAdmin(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const id = decodeURIComponent(blMatch[1]);
      const idx = state.blocks.findIndex(function (b) { return b && b.id === id; });
      if (idx < 0) return sendJson(res, 404, { ok: false, error: 'Block not found.' });
      state.blocks.splice(idx, 1);
      await saveState(state);
      return sendJson(res, 200, { ok: true });
    }

    // POST /api/admin/status
    if (method === 'POST' && route === 'admin/status') {
      if (!verifyAdmin(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const body = await parseBody(req);
      const allowed = ['FREE', 'OCCUPIED', 'AWAY', 'MEETING', 'BLOCKED'];
      const st = String(body.deskStatus || '').toUpperCase();
      if (allowed.indexOf(st) === -1) {
        return sendJson(res, 400, { ok: false, error: 'Invalid desk status.' });
      }
      state.deskStatus = st;
      state.currentUser = String(body.currentUser || '').trim();
      state.statusNote = String(body.statusNote || '').trim();
      dmResetSessionKeepMeta(state);
      await saveState(state);
      return sendJson(res, 200, { ok: true, deskStatus: st });
    }

    // POST /api/admin/buzzer
    if (method === 'POST' && route === 'admin/buzzer') {
      if (!verifyAdmin(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const body = await parseBody(req);
      const allowed = ['none', 'short', 'double', 'meeting'];
      const pattern = String(body.pattern || 'short');
      if (allowed.indexOf(pattern) === -1) {
        return sendJson(res, 400, { ok: false, error: 'Invalid buzzer pattern.' });
      }
      const prevNonce = (state.buzzerAlert && Number(state.buzzerAlert.nonce)) || 0;
      state.buzzerAlert = {
        pattern: pattern,
        nonce: prevNonce + 1,
        at: dmGetColomboNow().iso
      };
      await saveState(state);
      return sendJson(res, 200, { ok: true, buzzerAlert: state.buzzerAlert });
    }

    // POST /api/admin/session-action
    if (method === 'POST' && route === 'admin/session-action') {
      if (!verifyAdmin(req)) return sendJson(res, 401, { ok: false, error: 'Admin login required.' });
      const ctx = dmComputeSessionContext(state);
      const reconciled = dmReconcileExpiredSession(state, ctx);
      const body = await parseBody(req);
      const ok = dmApplySessionAction(state, body);
      if (!ok) {
        if (reconciled) await saveState(state);
        return sendJson(res, 400, { ok: false, error: 'No active booking or meeting for this action.' });
      }
      await saveState(state);
      return sendJson(res, 200, { ok: true, deviceSession: dmEnsureSession(state) });
    }

    return sendJson(res, 404, { ok: false, error: 'Unknown route: ' + route });
  } catch (err) {
    return sendJson(res, 500, {
      ok: false,
      configMissing: err && err.code === 'REDIS_CONFIG_MISSING',
      error: String((err && err.message) || err)
    });
  }
};
