const DM_COLOMBO_OFFSET_SEC = 5 * 3600 + 30 * 60; // UTC+05:30 (no DST)

function dmYmdHmToEpochSec(ymd, hm) {
  if (typeof ymd !== 'string' || typeof hm !== 'string') return 0;
  const dParts = ymd.trim().split('-').map(Number);
  const tParts = hm.trim().split(':').map(Number);
  if (dParts.length !== 3 || tParts.length < 2) return 0;
  const y = dParts[0], mo = dParts[1], d = dParts[2];
  const h = tParts[0], mi = tParts[1];
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d) ||
      !Number.isFinite(h) || !Number.isFinite(mi)) return 0;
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

function dmEnsureSession(state) {
  const empty = {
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
  if (!state || typeof state !== 'object') return empty;
  if (!state.deviceSession || typeof state.deviceSession !== 'object') {
    state.deviceSession = empty;
  }
  return state.deviceSession;
}

function dmComputeSessionContext(state) {
  const now = dmGetColomboNow();
  const safeState = state && typeof state === 'object' ? state : {};
  const bookings = Array.isArray(safeState.bookings) ? safeState.bookings.filter(Boolean) : [];
  const rawMeetings = Array.isArray(safeState.meetings) ? safeState.meetings.filter(Boolean) : [];
  const blocks = Array.isArray(safeState.blocks) ? safeState.blocks.filter(Boolean) : [];

  const meetings = [];
  for (let i = 0; i < rawMeetings.length; i++) {
    const m = rawMeetings[i];
    const startMin = dmToMin(m.time);
    if (startMin < 0) continue;
    const dur = Math.max(5, Number(m.durationMin) || 30);
    const endStr = m.end && dmToMin(m.end) > startMin ? m.end : dmMinToHm(startMin + dur);
    meetings.push(Object.assign({}, m, {
      end: endStr,
      startMin: startMin,
      endMin: dmToMin(endStr)
    }));
  }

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

  const upcoming = [];
  for (let i = 0; i < meetings.length; i++) {
    const m = meetings[i];
    const sEp = dmYmdHmToEpochSec(m.date, m.time);
    if (sEp > now.epochSec) {
      upcoming.push({
        kind: 'meeting',
        id: m.id || '',
        title: m.title || 'Meeting',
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

  return { now: now, active: active, next: next };
}

function dmApplySessionAction(state, evt) {
  if (!state || typeof state !== 'object' || !evt || typeof evt !== 'object' || !evt.action) {
    return false;
  }
  const id = evt.id ? String(evt.id) : '';
  const action = String(evt.action);
  const kind = evt.kind ? String(evt.kind) : '';
  const targetId = evt.targetId ? String(evt.targetId) : '';

  const ds = dmEnsureSession(state);
  if (id && ds.lastEventId === id) return false;

  const ctx = dmComputeSessionContext(state);
  const now = ctx.now;
  const active = ctx.active;
  const next = ctx.next;

  const resolvedKind = (kind && kind !== 'none')
    ? kind
    : (active.kind !== 'none' ? active.kind : (next ? next.kind : 'booking'));
  const resolvedId = targetId || active.id || (next ? next.id : '');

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
    state.statusNote = '';
  } else {
    return false;
  }

  if (id) ds.lastEventId = id;
  return true;
}
