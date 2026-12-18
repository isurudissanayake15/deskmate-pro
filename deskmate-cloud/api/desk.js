const DM_COLOMBO_OFFSET_SEC = 5 * 3600 + 30 * 60;

function dmYmdHmToEpochSec(ymd, hm) {
  if (typeof ymd !== 'string' || typeof hm !== 'string') return 0;
  if (!ymd.includes('-') || !hm.includes(':')) return 0;
  const [y, mo, d] = ymd.split('-').map(Number);
  const [h, mi] = hm.split(':').map(Number);
  if (![y, mo, d, h, mi].every(Number.isFinite)) return 0;
  return Math.floor(Date.UTC(y, mo - 1, d, h, mi, 0) / 1000) - DM_COLOMBO_OFFSET_SEC;
}

function dmGetColomboNow() {
  const d = new Date();
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(d);
  const timeRaw = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Colombo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(d);
  const time = timeRaw.startsWith('24:') ? `00:${timeRaw.slice(3)}` : timeRaw;
  const [h, m] = time.split(':').map(Number);
  return {
    iso: d.toISOString(),
    epochSec: Math.floor(d.getTime() / 1000),
    date,
    time,
    minutes: (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0)
  };
}

function dmToMin(hm) {
  if (typeof hm !== 'string' || !hm.includes(':')) return 0;
  const [h, m] = hm.trim().split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

function dmMinToHm(total) {
  const c = Math.max(0, Math.min(23 * 60 + 59, Math.round(Number(total) || 0)));
  return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`;
}

function dmSafeEpochFromIso(iso) {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
}

function dmEnsureSession(state) {
  if (!state || typeof state !== 'object') {
    return {
      activeKind: 'none', activeId: '', arrived: false, arrivalAt: null,
      tempOut: false, tempOutAt: null, tempOutCount: 0, lastEventId: '', lastEnded: null
    };
  }
  if (!state.deviceSession || typeof state.deviceSession !== 'object') {
    state.deviceSession = {
      activeKind: 'none', activeId: '', arrived: false, arrivalAt: null,
      tempOut: false, tempOutAt: null, tempOutCount: 0, lastEventId: '', lastEnded: null
    };
  }
  return state.deviceSession;
}

function dmComputeSessionContext(state) {
  const now = dmGetColomboNow();
  const bookings = Array.isArray(state?.bookings) ? state.bookings.filter(Boolean) : [];
  const rawMeetings = Array.isArray(state?.meetings) ? state.meetings.filter(Boolean) : [];
  const meetings = rawMeetings.map((m) => {
    const startMin = dmToMin(m.time);
    const dur = Math.max(5, Number(m.durationMin) || 30);
    return { ...m, end: m.end || dmMinToHm(startMin + dur), startMin, endMin: startMin + dur };
  });
  const blocks = Array.isArray(state?.blocks) ? state.blocks.filter(Boolean) : [];

  const activeBlock = blocks.find(
    (b) => (b.recurringDaily || b.date === now.date) && now.minutes >= dmToMin(b.start) && now.minutes < dmToMin(b.end)
  );
  const activeMeeting = meetings.find(
    (m) => m.date === now.date && now.minutes >= m.startMin && now.minutes < m.endMin
  );
  const activeBooking = bookings.find(
    (bk) => bk.date === now.date && now.minutes >= dmToMin(bk.start) && now.minutes < dmToMin(bk.end)
  );

  const upcoming = [];
  for (const m of meetings) {
    const sEp = dmYmdHmToEpochSec(m.date, m.time);
    if (sEp > now.epochSec) {
      upcoming.push({ kind: 'meeting', id: m.id || '', title: m.title || 'Meeting', startEp: sEp, endEp: dmYmdHmToEpochSec(m.date, m.end) });
    }
  }
  for (const bk of bookings) {
    const sEp = dmYmdHmToEpochSec(bk.date, bk.start);
    if (sEp > now.epochSec) {
      upcoming.push({ kind: 'booking', id: bk.id || '', title: `${bk.person || ''} ${bk.title || 'Booking'}`.trim(), startEp: sEp, endEp: dmYmdHmToEpochSec(bk.date, bk.end) });
    }
  }
  upcoming.sort((a, b) => a.startEp - b.startEp);
  const next = upcoming[0] || null;

  let active = { kind: 'none', id: '', title: '', startEp: 0, endEp: 0 };
  if (activeBlock) {
    const dStr = activeBlock.recurringDaily ? now.date : activeBlock.date;
    active = { kind: 'block', id: activeBlock.id || '', title: activeBlock.title || 'Blocked', startEp: dmYmdHmToEpochSec(dStr, activeBlock.start), endEp: dmYmdHmToEpochSec(dStr, activeBlock.end) };
  } else if (activeMeeting) {
    active = { kind: 'meeting', id: activeMeeting.id || '', title: activeMeeting.title || 'Meeting', startEp: dmYmdHmToEpochSec(activeMeeting.date, activeMeeting.time), endEp: dmYmdHmToEpochSec(activeMeeting.date, activeMeeting.end) };
  } else if (activeBooking) {
    active = { kind: 'booking', id: activeBooking.id || '', title: `${activeBooking.person || ''} ${activeBooking.title || 'Booking'}`.trim(), startEp: dmYmdHmToEpochSec(activeBooking.date, activeBooking.start), endEp: dmYmdHmToEpochSec(activeBooking.date, activeBooking.end) };
  }
  return { now, active, next };
}

function dmApplySessionAction(state, evt) {
  if (!state || typeof state !== 'object' || !evt || typeof evt !== 'object' || !evt.action) return false;
  const { id = '', action, kind, targetId } = evt;
  const ds = dmEnsureSession(state);
  if (id && ds.lastEventId === id) return false;

  const { now, active, next } = dmComputeSessionContext(state);
  const resolvedKind = kind && kind !== 'none' ? kind : active.kind !== 'none' ? active.kind : (next?.kind || 'booking');
  const resolvedId = targetId || active.id || next?.id || '';

  if (action === 'confirm_arrival') {
    ds.activeKind = resolvedKind;
    ds.activeId = resolvedId;
    ds.arrived = true;
    ds.arrivalAt = now.iso;
    ds.tempOut = false;
    ds.tempOutAt = null;
    state.deskStatus = resolvedKind === 'meeting' ? 'MEETING' : 'OCCUPIED';
    state.statusNote = `Arrived at ${now.time} (B1)`;
  } else if (action === 'temp_out') {
    ds.activeKind = resolvedKind;
    ds.activeId = resolvedId;
    ds.arrived = true;
    ds.tempOut = true;
    ds.tempOutAt = now.iso;
    ds.tempOutCount = (ds.tempOutCount || 0) + 1;
    state.deskStatus = 'AWAY';
    state.statusNote = `Temp out since ${now.time}`;
  } else if (action === 'return_desk') {
    ds.activeKind = resolvedKind;
    ds.activeId = resolvedId;
    ds.arrived = true;
    ds.tempOut = false;
    ds.tempOutAt = null;
    state.deskStatus = resolvedKind === 'meeting' ? 'MEETING' : 'OCCUPIED';
    state.statusNote = `Returned at ${now.time}`;
  } else if (action === 'end_session') {
    let endedTitle = active.title || resolvedKind;
    if (resolvedKind === 'booking' && Array.isArray(state.bookings)) {
      const idx = state.bookings.findIndex((b) => b && b.id === resolvedId);
      if (idx >= 0) {
        const bk = state.bookings[idx];
        endedTitle = `${bk.person || ''} — ${bk.title || 'Booking'}`.trim();
        if (bk.date === now.date && now.minutes > dmToMin(bk.start)) {
          bk.end = now.time;
          bk.endedEarly = true;
        } else {
          state.bookings.splice(idx, 1);
        }
      }
    } else if (resolvedKind === 'meeting' && Array.isArray(state.meetings)) {
      const idx = state.meetings.findIndex((m) => m && m.id === resolvedId);
      if (idx >= 0) {
        const mt = state.meetings[idx];
        endedTitle = mt.title || 'Meeting';
        if (mt.date === now.date && now.minutes > dmToMin(mt.time)) {
          mt.durationMin = Math.max(1, now.minutes - dmToMin(mt.time));
          mt.end = now.time;
          mt.endedEarly = true;
        } else {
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
  }

  if (id) ds.lastEventId = id;
  return true;
}
