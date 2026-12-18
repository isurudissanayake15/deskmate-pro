(function () {
  const TZ = 'Asia/Colombo';
  const DEVICE_ONLINE_WINDOW_MS = 20000;
  const CHECKIN_EARLY_MIN = 15;
  const WORKDAY_START_MIN = 8 * 60;  // 08:00
  const WORKDAY_END_MIN = 20 * 60;   // 20:00
  const RING_RADIUS = 74;
  const RING_CIRC = 2 * Math.PI * RING_RADIUS;

  let state = {
    deskStatus: 'FREE',
    effectiveStatus: 'FREE',
    statusSubtitle: 'Ready',
    currentUser: '',
    bookings: [],
    meetings: [],
    blocks: [],
    pendingReminder: null,
    buzzerAlert: { pattern: 'none', nonce: 0 },
    lastDeviceSync: null,
    deviceInfo: null,
    deviceSession: null
  };
  let lastFetchOk = false;
  let lastFetchError = '';
  let serverClockOffsetMs = 0;
  let lastBuzzerNonce = 0;
  let lastReminderKey = '';
  let webSoundMuted = false;
  let adminToken = sessionStorage.getItem('dm_admin_token') || '';
  let calView = 'month';
  let calCursor = getColomboTodayObj();
  let admFilter = 'all';
  let admSearch = '';
  let editCtx = null;

  const $ = (id) => document.getElementById(id);

  function on(id, event, handler) {
    const el = $(id);
    if (!el) return null;
    el.addEventListener(event, handler);
    return el;
  }

  function setText(id, text) {
    const el = $(id);
    if (el) el.textContent = text;
  }

  function setValue(id, value) {
    const el = $(id);
    if (el) el.value = value;
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function toMinutes(t, fallback = 0) {
    if (typeof t !== 'string' || !t.includes(':')) return fallback;
    const [h, m] = t.trim().split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return fallback;
    return h * 60 + m;
  }

  function minutesToHHMM(total) {
    const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(total)));
    return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
  }

  function colomboYmdHmToMs(ymd, hm) {
    if (!ymd || !hm || !ymd.includes('-') || !hm.includes(':')) return 0;
    const [y, mo, d] = ymd.split('-').map(Number);
    const [h, mi] = hm.split(':').map(Number);
    if (![y, mo, d, h, mi].every(Number.isFinite)) return 0;
    // Asia/Colombo is fixed UTC+05:30 (no DST)
    return Date.UTC(y, mo - 1, d, h, mi, 0) - (5 * 60 + 30) * 60 * 1000;
  }

  function formatTimerClock(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
    return `${pad2(m)}:${pad2(s)}`;
  }

  function formatDurationMins(diff) {
    if (diff <= 0) return 'Invalid time';
    const h = Math.floor(diff / 60);
    const m = diff % 60;
    if (h && m) return `${h}h ${m}m`;
    if (h) return `${h}h`;
    return `${m}m`;
  }

  function formatDuration(start, end) {
    const diff = toMinutes(end) - toMinutes(start);
    if (diff <= 0) return 'Invalid time';
    const h = Math.floor(diff / 60);
    const m = diff % 60;
    if (h && m) return `${h} hr ${m} min`;
    if (h) return `${h} hr${h > 1 ? 's' : ''}`;
    return `${m} min`;
  }

  function formatAgo(ms) {
    if (!Number.isFinite(ms) || ms < 0) return 'just now';
    const sec = Math.floor(ms / 1000);
    if (sec < 5) return 'just now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
  }

  function getServerNowMs() {
    return Date.now() + serverClockOffsetMs;
  }

  function getColomboDateStr(d = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
  }

  function getColomboTimeStr(d = new Date()) {
    const raw = new Intl.DateTimeFormat('en-GB', {
      timeZone: TZ,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    }).format(d);
    return raw.startsWith('24:') ? `00:${raw.slice(3)}` : raw;
  }

  function getColomboClock() {
    const nowMs = getServerNowMs();
    const now = new Date(nowMs);
    const date = getColomboDateStr(now);
    const fullTime = getColomboTimeStr(now);
    const time = fullTime.slice(0, 5);
    return { nowMs, date, time, fullTime, minutes: toMinutes(time, 0) };
  }

  function getColomboTodayObj() {
    const [y, m, d] = getColomboDateStr().split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function toYMD(dateObj) {
    return `${dateObj.getFullYear()}-${pad2(dateObj.getMonth() + 1)}-${pad2(dateObj.getDate())}`;
  }

  function addDaysYMD(ymd, days) {
    const [y, m, d] = ymd.split('-').map(Number);
    return toYMD(new Date(y, m - 1, d + days));
  }

  function formatShortDate(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short'
    });
  }

  function formatIsoColomboHHMM(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return getColomboTimeStr(d).slice(0, 5);
  }

  function isRedundantSubtitle(raw, status) {
    if (!raw) return true;
    const low = raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const stLow = String(status || '').toLowerCase().trim();
    if (!low) return true;
    const redundantSet = new Set([
      stLow,
      `set to ${stLow}`,
      `status ${stLow}`,
      `desk ${stLow}`,
      `desk is ${stLow}`,
      `updated by admin`,
      `ready`,
      `ready for booking`
    ]);
    return redundantSet.has(low);
  }

  function toast(msg, kind = 'ok') {
    const box = $('toastContainer');
    if (!box) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  function playWebBeep(times = 2, freq = 880, durationMs = 140) {
    if (webSoundMuted) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      for (let i = 0; i < times; i++) {
        const startAt = ctx.currentTime + i * 0.24;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, startAt);
        gain.gain.setValueAtTime(0.12, startAt);
        gain.gain.exponentialRampToValueAtTime(0.001, startAt + durationMs / 1000);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(startAt);
        osc.stop(startAt + durationMs / 1000);
      }
      setTimeout(() => ctx.close().catch(() => {}), times * 260 + 200);
    } catch {
      // Browser autoplay policy may block until user interaction
    }
  }

  function normalizeMeeting(m) {
    const startMin = toMinutes(m.time, -1);
    const dur = Math.max(5, Number(m.durationMin) || 30);
    const endMin = startMin >= 0 ? Math.min(23 * 60 + 59, startMin + dur) : -1;
    const end = m.end && m.end.includes(':') ? m.end : endMin >= 0 ? minutesToHHMM(endMin) : '';
    return {
      ...m,
      durationMin: dur,
      remindBeforeMin: Math.max(0, Number(m.remindBeforeMin ?? 10)),
      startMin,
      endMin,
      end
    };
  }

  function getMatchingSession(activeKind, activeId, data) {
    const ds = data.deviceSession;
    if (!ds || activeKind === 'none') {
      return { arrived: false, tempOut: false, arrivalAt: null, tempOutAt: null, tempOutCount: 0, lastEnded: ds?.lastEnded || null };
    }
    const matches = ds.activeId && activeId
      ? ds.activeId === activeId
      : (ds.activeKind === activeKind);
    if (!matches) {
      return { arrived: false, tempOut: false, arrivalAt: null, tempOutAt: null, tempOutCount: 0, lastEnded: ds.lastEnded || null };
    }
    return {
      arrived: Boolean(ds.arrived),
      tempOut: Boolean(ds.tempOut),
      arrivalAt: ds.arrivalAt || null,
      tempOutAt: ds.tempOutAt || null,
      tempOutCount: Number(ds.tempOutCount || 0),
      lastEnded: ds.lastEnded || null
    };
  }

  function computeLiveView(data) {
    const clock = getColomboClock();
    const today = clock.date;
    const nowMin = clock.minutes;
    const nowMs = clock.nowMs;
    const tomorrow = addDaysYMD(today, 1);

    const blocks = (data.blocks || [])
      .filter(Boolean)
      .map((b) => ({
        ...b,
        startMin: toMinutes(b.start, -1),
        endMin: toMinutes(b.end, -1)
      }))
      .filter((b) => b.startMin >= 0 && b.endMin > b.startMin);

    const meetings = (data.meetings || [])
      .filter(Boolean)
      .map(normalizeMeeting)
      .filter((m) => m.startMin >= 0 && m.endMin > m.startMin);

    const bookings = (data.bookings || [])
      .filter(Boolean)
      .map((bk) => ({
        ...bk,
        startMin: toMinutes(bk.start, -1),
        endMin: toMinutes(bk.end, -1)
      }))
      .filter((bk) => bk.startMin >= 0 && bk.endMin > bk.startMin);

    const activeBlock = blocks.find(
      (b) => (b.recurringDaily || b.date === today) && nowMin >= b.startMin && nowMin < b.endMin
    );
    const activeMeeting = meetings.find(
      (m) => m.date === today && nowMin >= m.startMin && nowMin < m.endMin
    );
    const activeBooking = bookings.find(
      (bk) => bk.date === today && nowMin >= bk.startMin && nowMin < bk.endMin
    );

    const upcomingMeetings = meetings
      .filter((m) => m.date > today || (m.date === today && m.startMin > nowMin))
      .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);

    const upcomingBookings = bookings
      .filter((bk) => bk.date > today || (bk.date === today && bk.startMin > nowMin))
      .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);

    const preStartBooking = !activeBlock && !activeMeeting && !activeBooking
      ? upcomingBookings.find((bk) => {
          const startMs = colomboYmdHmToMs(bk.date, bk.start);
          return startMs > nowMs && (startMs - nowMs) <= CHECKIN_EARLY_MIN * 60 * 1000;
        })
      : null;

    const sessionKind = activeBlock
      ? 'block'
      : activeMeeting
        ? 'meeting'
        : activeBooking
          ? 'booking'
          : preStartBooking
            ? 'booking'
            : 'none';
    const sessionObj = activeBlock || activeMeeting || activeBooking || preStartBooking || null;
    const session = getMatchingSession(sessionKind, sessionObj?.id || '', data);

    const pendingReminder =
      meetings.find((m) => {
        if (m.date !== today) return false;
        const remindAt = Math.max(0, m.startMin - m.remindBeforeMin);
        return nowMin >= remindAt && nowMin < m.startMin;
      }) ||
      data.pendingReminder ||
      null;

    const rawDeskStatus = String(data.deskStatus || data.effectiveStatus || 'FREE').toUpperCase();
    const rawSub = String(data.statusNote || data.statusSubtitle || '').trim();

    let effectiveStatus = rawDeskStatus;
    let isManualOverride = false;
    if (activeBlock) effectiveStatus = 'BLOCKED';
    else if (session.tempOut && (activeMeeting || activeBooking)) effectiveStatus = 'AWAY';
    else if (activeMeeting) effectiveStatus = 'MEETING';
    else if (activeBooking) effectiveStatus = 'OCCUPIED';
    else isManualOverride = rawDeskStatus !== 'FREE';

    // Upcoming items for TODAY (hero hint & OLED line 3)
    const todayUpcoming = [];
    for (const b of blocks) {
      if ((b.recurringDaily || b.date === today) && b.startMin > nowMin) {
        todayUpcoming.push({ kind: 'Block', start: b.start, end: b.end, startMin: b.startMin, title: b.title || 'Blocked' });
      }
    }
    for (const m of meetings) {
      if (m.date === today && m.startMin > nowMin) {
        todayUpcoming.push({ kind: 'Meeting', start: m.time, end: m.end, startMin: m.startMin, title: m.title || 'Meeting' });
      }
    }
    for (const bk of bookings) {
      if (bk.date === today && bk.startMin > nowMin) {
        todayUpcoming.push({
          kind: 'Booking',
          start: bk.start,
          end: bk.end,
          startMin: bk.startMin,
          title: `${bk.person || 'Guest'} — ${bk.title || 'Booking'}`
        });
      }
    }
    todayUpcoming.sort((a, b) => a.startMin - b.startMin);

    const todayBookings = bookings.filter((bk) => bk.date === today);
    const todayBookingsRemaining = todayBookings.filter((bk) => bk.endMin > nowMin);
    const todayBookingsEnded = todayBookings.filter((bk) => bk.endMin <= nowMin);

    const activeBlockRulesCount = blocks.filter(
      (b) => b.recurringDaily || b.date > today || (b.date === today && b.endMin > nowMin)
    ).length;

    // Hero Pill + Subtitle
    const pillLabels = {
      FREE: 'Available Now',
      OCCUPIED: session.arrived ? 'Checked In · At Desk' : 'Booked · Awaiting Arrival',
      AWAY: 'Temp Out · Stepped Away',
      MEETING: 'In a Meeting',
      BLOCKED: 'Desk Blocked'
    };
    const heroPillText = pillLabels[effectiveStatus] || `Desk: ${effectiveStatus}`;

    let heroSub = '';
    if (activeBlock) {
      const left = formatDurationMins(activeBlock.endMin - nowMin);
      heroSub = `${activeBlock.reason || activeBlock.title || 'Scheduled blackout'} · until ${activeBlock.end} (${left} left).`;
    } else if (session.tempOut && (activeMeeting || activeBooking)) {
      const awayHHMM = formatIsoColomboHHMM(session.tempOutAt);
      heroSub = `Stepped away${awayHHMM ? ` at ${awayHHMM}` : ''} — press B1 upon return to mark arrival again.`;
    } else if (activeMeeting) {
      const left = formatDurationMins(activeMeeting.endMin - nowMin);
      heroSub = `"${activeMeeting.title}" in progress · ends at ${activeMeeting.end} (${left} left).`;
    } else if (activeBooking) {
      const left = formatDurationMins(activeBooking.endMin - nowMin);
      heroSub = session.arrived
        ? `Checked in (${activeBooking.person || 'Guest'}) · until ${activeBooking.end} (${left} left).`
        : `Reserved by ${activeBooking.person || 'Guest'} — press B1 at the desk to confirm arrival.`;
    } else if (!isRedundantSubtitle(rawSub, effectiveStatus)) {
      heroSub = rawSub;
    } else if (effectiveStatus === 'FREE') {
      heroSub = todayUpcoming.length
        ? `Open right now — grab a quick slot before ${todayUpcoming[0].start}.`
        : 'Wide open for the rest of today. Pick any slot to reserve.';
    } else if (effectiveStatus === 'BLOCKED') {
      heroSub = 'Manually locked by Admin — no scheduled block rule active.';
    } else if (effectiveStatus === 'AWAY') {
      heroSub = 'Temporarily stepped out — desk remains held.';
    } else if (effectiveStatus === 'MEETING') {
      heroSub = 'Currently in a session — please hold walk-up bookings.';
    } else if (effectiveStatus === 'OCCUPIED') {
      heroSub = data.currentUser ? `In use by ${data.currentUser} — check calendar for open gaps.` : 'Currently in use.';
    }

    // KPI Card 1: Today's Bookings
    let kpiBookingsText = '0';
    if (todayBookings.length > 0) {
      kpiBookingsText =
        todayBookingsEnded.length === 0
          ? `${todayBookings.length}`
          : `${todayBookingsRemaining.length} left · ${todayBookingsEnded.length} done`;
    }

    // KPI Card 2: Next Meeting (fallback to next upcoming booking)
    let kpiMeetingLabel = 'Next Meeting';
    let kpiMeetingText = 'All clear';
    if (activeMeeting) {
      kpiMeetingLabel = session.tempOut ? 'Meeting · Temp Out' : 'Active Meeting';
      kpiMeetingText = `Live · ends ${activeMeeting.end}`;
    } else if (upcomingMeetings.length > 0) {
      const nm = upcomingMeetings[0];
      const dayLabel = nm.date === today ? '' : nm.date === tomorrow ? 'Tmrw ' : `${formatShortDate(nm.date)} `;
      kpiMeetingLabel = 'Next Meeting';
      kpiMeetingText = `${dayLabel}${nm.time} · ${nm.title}`;
    } else if (upcomingBookings.length > 0) {
      const nb = upcomingBookings[0];
      const dayLabel = nb.date === today ? '' : nb.date === tomorrow ? 'Tmrw ' : `${formatShortDate(nb.date)} `;
      const nbLabel = nb.person && nb.title ? `${nb.person} — ${nb.title}` : nb.person || nb.title || 'Booking';
      kpiMeetingLabel = 'Next Upcoming';
      kpiMeetingText = `${dayLabel}${nb.start} · ${nbLabel}`;
    }

    // KPI Card 3: Admin Blocks
    const kpiBlocksText =
      activeBlockRulesCount === 0 && effectiveStatus === 'BLOCKED' && isManualOverride
        ? 'Manual lock'
        : String(activeBlockRulesCount);

    // Circular Countdown Ring Model (updated smoothly every second!)
    const ring = computeRingState(clock, {
      effectiveStatus,
      activeBlock,
      activeMeeting,
      activeBooking,
      preStartBooking,
      upcomingMeetings,
      upcomingBookings,
      session,
      data
    });

    // OLED preview lines
    const nextDistinct = todayUpcoming.find((ev) => !heroSub.includes(ev.title)) || todayUpcoming[0] || null;
    let oledLine1 = effectiveStatus;
    let oledLine2 = heroSub;
    let oledLine3 = nextDistinct ? `NEXT ${nextDistinct.start} ${nextDistinct.title}` : 'NO MORE EVENTS TODAY';

    if (activeBlock) {
      oledLine1 = 'ADMIN BLOCK';
      oledLine2 = activeBlock.title || 'Blocked';
    } else if (session.tempOut && (activeMeeting || activeBooking)) {
      oledLine1 = 'TEMP OUT';
      oledLine2 = 'Press B1 to return';
    } else if (activeMeeting) {
      oledLine1 = 'IN MEETING';
      oledLine2 = activeMeeting.title || 'Meeting';
    } else if (activeBooking) {
      oledLine1 = session.arrived ? 'IN DESK' : 'ARRIVE? B1';
      oledLine2 = `${activeBooking.person || ''} ${activeBooking.start}`.trim();
    } else if (effectiveStatus === 'FREE') {
      oledLine1 = 'DESK FREE';
      oledLine2 = 'Available now';
    }

    return {
      clock,
      effectiveStatus,
      heroPillText,
      heroSub,
      kpiBookingsText,
      kpiMeetingLabel,
      kpiMeetingText,
      kpiBlocksText,
      pendingReminder,
      activeBlock,
      activeMeeting,
      activeBooking,
      preStartBooking,
      sessionKind,
      sessionObj,
      session,
      ring,
      oledLine1: String(oledLine1).slice(0, 20),
      oledLine2: String(oledLine2).slice(0, 20),
      oledLine3: String(oledLine3).slice(0, 20)
    };
  }

  function computeRingState(clock, ctx) {
    const nowMs = clock.nowMs;
    const {
      effectiveStatus,
      activeBlock,
      activeMeeting,
      activeBooking,
      preStartBooking,
      upcomingMeetings,
      upcomingBookings,
      session
    } = ctx;

    const result = {
      mode: 'idle',
      color: '#10b981',
      dashed: false,
      pulse: false,
      progress: 1,
      mainText: 'OPEN',
      subText: 'DESK FREE',
      percentLabel: '100%',
      badgeText: 'Available Now',
      badgeCls: 'FREE',
      title: 'Desk is free right now',
      windowText: 'No active booking or meeting',
      chips: [],
      keyHints: [
        { key: 'B1', label: 'Walk-Up Book (30m–4h)' },
        { key: 'Hold B1', label: 'Quick 1h Book' }
      ],
      actions: []
    };

    if (activeBlock) {
      const startMs = colomboYmdHmToMs(activeBlock.recurringDaily ? clock.date : activeBlock.date, activeBlock.start);
      const endMs = colomboYmdHmToMs(activeBlock.recurringDaily ? clock.date : activeBlock.date, activeBlock.end);
      const remMs = Math.max(0, endMs - nowMs);
      const totalMs = Math.max(1000, endMs - startMs);
      const frac = Math.max(0, Math.min(1, remMs / totalMs));
      return {
        ...result,
        mode: 'block',
        color: '#ef4444',
        progress: frac,
        mainText: formatTimerClock(remMs),
        subText: 'BLOCKED LEFT',
        percentLabel: `${Math.round(frac * 100)}% left`,
        badgeText: 'Desk Blocked',
        badgeCls: 'BLOCKED',
        title: activeBlock.title || 'Scheduled Blackout',
        windowText: `${activeBlock.start}–${activeBlock.end}${activeBlock.reason ? ` · ${activeBlock.reason}` : ''}`,
        chips: [{ text: 'Admin block active', cls: 'warn' }],
        keyHints: [{ key: 'B2', label: 'Sync Status' }],
        actions: []
      };
    }

    if (activeMeeting) {
      const startMs = colomboYmdHmToMs(activeMeeting.date, activeMeeting.time);
      const endMs = colomboYmdHmToMs(activeMeeting.date, activeMeeting.end);
      const remMs = Math.max(0, endMs - nowMs);
      const totalMs = Math.max(1000, endMs - startMs);
      const frac = Math.max(0, Math.min(1, remMs / totalMs));

      if (session.tempOut) {
        const awayMs = session.tempOutAt ? Math.max(0, nowMs - new Date(session.tempOutAt).getTime()) : 0;
        const awayLabel = formatTimerClock(awayMs);
        const chips = [
          { text: `Stepped out ${formatIsoColomboHHMM(session.tempOutAt) || ''}`.trim(), cls: 'away' },
          { text: `Away ${awayLabel}`, cls: 'away' }
        ];
        if (session.tempOutCount > 1) chips.push({ text: `${session.tempOutCount} temp-outs`, cls: 'muted' });
        return {
          ...result,
          mode: 'tempout',
          color: '#f59e0b',
          dashed: true,
          pulse: true,
          progress: frac,
          mainText: formatTimerClock(remMs),
          subText: 'TEMP OUT · LEFT',
          percentLabel: `Away ${awayLabel}`,
          badgeText: 'Meeting · Temp Out',
          badgeCls: 'AWAY',
          title: activeMeeting.title || 'Meeting',
          windowText: `${activeMeeting.time}–${activeMeeting.end} (${activeMeeting.durationMin}m)`,
          chips,
          keyHints: [
            { key: 'B1', label: 'Arrival Again' },
            { key: 'B2', label: 'End Meeting? (Yes/No)' }
          ],
          actions: [
            { action: 'return_desk', label: 'Return to Desk', cls: 'btn-primary btn-sm' },
            { action: 'end_session', label: 'End Meeting', cls: 'btn-outline-danger btn-sm' }
          ]
        };
      }

      const chips = [{ text: 'At desk · Meeting live', cls: 'ok' }];
      if (session.tempOutCount > 0) chips.push({ text: `${session.tempOutCount} temp-out${session.tempOutCount > 1 ? 's' : ''}`, cls: 'muted' });
      return {
        ...result,
        mode: 'meeting',
        color: remMs < 5 * 60 * 1000 ? '#ef4444' : '#7c3aed',
        progress: frac,
        mainText: formatTimerClock(remMs),
        subText: 'MEETING LEFT',
        percentLabel: `${Math.round(frac * 100)}% left`,
        badgeText: 'In a Meeting',
        badgeCls: 'MEETING',
        title: activeMeeting.title || 'Meeting',
        windowText: `${activeMeeting.time}–${activeMeeting.end} (${activeMeeting.durationMin}m)`,
        chips,
        keyHints: [
          { key: 'B1', label: 'Temp Out' },
          { key: 'B2', label: 'End Meeting? (Yes/No)' }
        ],
        actions: [
          { action: 'temp_out', label: 'Temp Out', cls: 'btn-soft btn-sm' },
          { action: 'end_session', label: 'End Meeting', cls: 'btn-outline-danger btn-sm' }
        ]
      };
    }

    if (activeBooking) {
      const startMs = colomboYmdHmToMs(activeBooking.date, activeBooking.start);
      const endMs = colomboYmdHmToMs(activeBooking.date, activeBooking.end);
      const remMs = Math.max(0, endMs - nowMs);
      const totalMs = Math.max(1000, endMs - startMs);
      const frac = Math.max(0, Math.min(1, remMs / totalMs));
      const labelTitle = activeBooking.person ? `${activeBooking.person} — ${activeBooking.title || 'Booking'}` : (activeBooking.title || 'Desk Booking');

      if (session.tempOut) {
        const awayMs = session.tempOutAt ? Math.max(0, nowMs - new Date(session.tempOutAt).getTime()) : 0;
        const awayLabel = formatTimerClock(awayMs);
        const chips = [
          { text: `Stepped out ${formatIsoColomboHHMM(session.tempOutAt) || ''}`.trim(), cls: 'away' },
          { text: `Away ${awayLabel}`, cls: 'away' }
        ];
        if (session.arrivalAt) chips.unshift({ text: `Arrived ${formatIsoColomboHHMM(session.arrivalAt)}`, cls: 'ok' });
        return {
          ...result,
          mode: 'tempout',
          color: '#f59e0b',
          dashed: true,
          pulse: true,
          progress: frac,
          mainText: formatTimerClock(remMs),
          subText: 'TEMP OUT · LEFT',
          percentLabel: `Away ${awayLabel}`,
          badgeText: 'Temp Out · Stepped Away',
          badgeCls: 'AWAY',
          title: labelTitle,
          windowText: `${activeBooking.start}–${activeBooking.end}`,
          chips,
          keyHints: [
            { key: 'B1', label: 'Arrival Again' },
            { key: 'B2', label: 'End Booking? (Yes/No)' }
          ],
          actions: [
            { action: 'return_desk', label: 'Arrival Again', cls: 'btn-primary btn-sm' },
            { action: 'end_session', label: 'End Booking', cls: 'btn-outline-danger btn-sm' }
          ]
        };
      }

      if (!session.arrived) {
        return {
          ...result,
          mode: 'await_arrival',
          color: '#f59e0b',
          pulse: true,
          progress: frac,
          mainText: formatTimerClock(remMs),
          subText: 'TIME LEFT · WAIT',
          percentLabel: 'Press B1 to arrive',
          badgeText: 'Booked · Awaiting Arrival',
          badgeCls: 'AWAY',
          title: labelTitle,
          windowText: `${activeBooking.start}–${activeBooking.end}`,
          chips: [{ text: 'Waiting for B1 arrival check-in', cls: 'away' }],
          keyHints: [
            { key: 'B1', label: 'Confirm Arrival' },
            { key: 'B2', label: 'End Booking? (Yes/No)' }
          ],
          actions: [
            { action: 'confirm_arrival', label: 'Confirm Arrival', cls: 'btn-primary btn-sm' },
            { action: 'end_session', label: 'End Booking', cls: 'btn-outline-danger btn-sm' }
          ]
        };
      }

      const arrTime = formatIsoColomboHHMM(session.arrivalAt);
      const chips = [{ text: arrTime ? `Arrived at ${arrTime}` : 'Checked in at desk', cls: 'ok' }];
      if (session.tempOutCount > 0) chips.push({ text: `${session.tempOutCount} temp-out${session.tempOutCount > 1 ? 's' : ''}`, cls: 'muted' });
      return {
        ...result,
        mode: 'active_booking',
        color: remMs < 10 * 60 * 1000 ? '#f59e0b' : '#10b981',
        progress: frac,
        mainText: formatTimerClock(remMs),
        subText: 'TIME LEFT',
        percentLabel: `${Math.round(frac * 100)}% left`,
        badgeText: 'Checked In · At Desk',
        badgeCls: 'FREE',
        title: labelTitle,
        windowText: `${activeBooking.start}–${activeBooking.end}`,
        chips,
        keyHints: [
          { key: 'B1', label: 'Temp Out' },
          { key: 'B2', label: 'End Booking? (Yes/No)' }
        ],
        actions: [
          { action: 'temp_out', label: 'Temp Out', cls: 'btn-soft btn-sm' },
          { action: 'end_session', label: 'End Booking', cls: 'btn-outline-danger btn-sm' }
        ]
      };
    }

    // Upcoming event before start (filling countdown ring!)
    if (preStartBooking) {
      const startMs = colomboYmdHmToMs(preStartBooking.date, preStartBooking.start);
      const waitMs = Math.max(0, startMs - nowMs);
      const frac = Math.max(0, Math.min(1, 1 - waitMs / (CHECKIN_EARLY_MIN * 60 * 1000)));
      const labelTitle = preStartBooking.person
        ? `${preStartBooking.person} — ${preStartBooking.title || 'Booking'}`
        : preStartBooking.title || 'Booked Slot';
      const arrTime = formatIsoColomboHHMM(session.arrivalAt);
      const chips = session.arrived
        ? [{ text: arrTime ? `Checked in early (${arrTime})` : 'Checked in early', cls: 'ok' }]
        : [{ text: 'Check-in open · Press B1 on arrival', cls: 'info' }];
      return {
        ...result,
        mode: 'prestart',
        color: session.arrived ? '#10b981' : '#6366f1',
        progress: frac,
        mainText: formatTimerClock(waitMs),
        subText: 'BEFORE START',
        percentLabel: session.arrived ? 'Arrived early' : 'Check-in open',
        badgeText: session.arrived ? 'Checked In · Starting Soon' : 'Starting Soon · Press B1',
        badgeCls: session.arrived ? 'FREE' : 'MEETING',
        title: labelTitle,
        windowText: `${preStartBooking.start}–${preStartBooking.end}`,
        chips,
        keyHints: session.arrived
          ? [
              { key: 'B1', label: 'Temp Out' },
              { key: 'B2', label: 'End Booking? (Yes/No)' }
            ]
          : [
              { key: 'B1', label: 'Confirm Arrival' },
              { key: 'B2', label: 'End Booking? (Yes/No)' }
            ],
        actions: session.arrived
          ? [
              { action: 'temp_out', label: 'Temp Out', cls: 'btn-soft btn-sm' },
              { action: 'end_session', label: 'End Booking', cls: 'btn-outline-danger btn-sm' }
            ]
          : [
              { action: 'confirm_arrival', label: 'Confirm Arrival', cls: 'btn-primary btn-sm' },
              { action: 'end_session', label: 'End Booking', cls: 'btn-outline-danger btn-sm' }
            ]
      };
    }

    // Manual override with no active block/booking/meeting
    if (effectiveStatus === 'BLOCKED') {
      return {
        ...result,
        mode: 'manual_block',
        color: '#ef4444',
        progress: 1,
        mainText: 'LOCKED',
        subText: 'MANUAL BLOCK',
        percentLabel: 'Admin lock',
        badgeText: 'Desk Blocked',
        badgeCls: 'BLOCKED',
        title: 'Manually locked by Admin',
        windowText: 'No scheduled end time',
        chips: [{ text: 'Admin override active', cls: 'warn' }],
        keyHints: [{ key: 'B2', label: 'Sync Status' }],
        actions: []
      };
    }

    // Pick earliest upcoming meeting or booking for "Before Start" ring
    const nextCandidates = [];
    if (upcomingMeetings.length) {
      const m = upcomingMeetings[0];
      nextCandidates.push({
        kind: 'Meeting',
        startMs: colomboYmdHmToMs(m.date, m.time),
        date: m.date,
        start: m.time,
        end: m.end,
        title: m.title || 'Meeting'
      });
    }
    if (upcomingBookings.length) {
      const b = upcomingBookings[0];
      nextCandidates.push({
        kind: 'Booking',
        startMs: colomboYmdHmToMs(b.date, b.start),
        date: b.date,
        start: b.start,
        end: b.end,
        title: b.person ? `${b.person} — ${b.title || 'Booking'}` : b.title || 'Booking'
      });
    }
    nextCandidates.sort((a, b) => a.startMs - b.startMs);

    if (nextCandidates.length) {
      const nx = nextCandidates[0];
      const waitMs = Math.max(0, nx.startMs - nowMs);
      const scaleMs = waitMs <= 3600000 ? 3600000 : waitMs <= 43200000 ? 43200000 : 86400000;
      const frac = Math.max(0.06, Math.min(1, 1 - waitMs / scaleMs));
      const dayLabel = nx.date === clock.date ? 'Today' : nx.date === addDaysYMD(clock.date, 1) ? 'Tomorrow' : formatShortDate(nx.date);
      const chips = [{ text: `Next ${nx.kind}: ${dayLabel} ${nx.start}`, cls: 'info' }];
      if (session.lastEnded && session.lastEnded.at) {
        chips.push({ text: `Last ended ${formatIsoColomboHHMM(session.lastEnded.at)}`, cls: 'muted' });
      }
      return {
        ...result,
        mode: 'upcoming',
        color: '#6366f1',
        progress: frac,
        mainText: formatTimerClock(waitMs),
        subText: 'BEFORE START',
        percentLabel: dayLabel,
        badgeText: 'Available Now',
        badgeCls: 'FREE',
        title: nx.title,
        windowText: `${nx.kind} · ${dayLabel} ${nx.start}–${nx.end}`,
        chips,
        keyHints: [
          { key: 'B1', label: 'Walk-Up Book' },
          { key: 'Hold B1', label: 'Quick 1h Book' }
        ],
        actions: []
      };
    }

    if (session.lastEnded && session.lastEnded.at) {
      result.chips.push({
        text: `Last session ended ${formatIsoColomboHHMM(session.lastEnded.at)}`,
        cls: 'muted'
      });
    }
    return result;
  }

  // ---------------- Self-Injected Home Page Live Circular Timer Card ----------------
  function injectLiveTimerStyles() {
    if ($('dmLiveTimerStyles')) return;
    const style = document.createElement('style');
    style.id = 'dmLiveTimerStyles';
    style.textContent = `
      .dm-live-card {
        display: flex;
        align-items: center;
        gap: 1.5rem;
        margin: 1rem 0 1.25rem;
        padding: 1.25rem 1.5rem;
        border-radius: 18px;
        background: rgba(255, 255, 255, 0.92);
        border: 1px solid rgba(15, 23, 42, 0.08);
        box-shadow: 0 10px 30px rgba(15, 23, 42, 0.06);
        backdrop-filter: blur(8px);
      }
      [data-theme="dark"] .dm-live-card {
        background: rgba(15, 23, 42, 0.85);
        border-color: rgba(148, 163, 184, 0.16);
        box-shadow: 0 14px 34px rgba(0, 0, 0, 0.35);
      }
      .dm-ring-wrap {
        position: relative;
        width: 170px;
        height: 170px;
        flex-shrink: 0;
        display: grid;
        place-items: center;
      }
      .dm-ring-svg {
        width: 170px;
        height: 170px;
        transform: rotate(-90deg);
      }
      .dm-ring-track {
        fill: none;
        stroke: rgba(148, 163, 184, 0.22);
        stroke-width: 12;
      }
      [data-theme="dark"] .dm-ring-track {
        stroke: rgba(148, 163, 184, 0.18);
      }
      .dm-ring-prog {
        fill: none;
        stroke-width: 12;
        stroke-linecap: round;
        transition: stroke-dashoffset 0.65s ease, stroke 0.3s ease;
      }
      .dm-ring-wrap.pulse .dm-ring-prog {
        animation: dmPulseRing 1.8s ease-in-out infinite;
      }
      @keyframes dmPulseRing {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.45; }
      }
      .dm-ring-center {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        text-align: center;
        pointer-events: none;
        padding: 0 12px;
      }
      .dm-ring-time {
        font-size: 1.55rem;
        font-weight: 800;
        font-variant-numeric: tabular-nums;
        letter-spacing: -0.02em;
        line-height: 1.1;
        color: #0f172a;
      }
      [data-theme="dark"] .dm-ring-time {
        color: #f8fafc;
      }
      .dm-ring-sub {
        margin-top: 4px;
        font-size: 0.66rem;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: #64748b;
      }
      [data-theme="dark"] .dm-ring-sub {
        color: #94a3b8;
      }
      .dm-ring-pct {
        margin-top: 5px;
        font-size: 0.68rem;
        font-weight: 600;
        color: #475569;
        background: rgba(148, 163, 184, 0.16);
        padding: 2px 8px;
        border-radius: 999px;
      }
      [data-theme="dark"] .dm-ring-pct {
        color: #cbd5e1;
        background: rgba(148, 163, 184, 0.16);
      }
      .dm-live-info {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 0.55rem;
      }
      .dm-live-title {
        margin: 0;
        font-size: 1.25rem;
        font-weight: 800;
        color: #0f172a;
        line-height: 1.25;
      }
      [data-theme="dark"] .dm-live-title {
        color: #f8fafc;
      }
      .dm-live-window {
        margin: 0;
        font-size: 0.88rem;
        color: #64748b;
      }
      [data-theme="dark"] .dm-live-window {
        color: #94a3b8;
      }
      .dm-chip-row, .dm-hint-row, .dm-action-row {
        display: flex;
        flex-wrap: wrap;
        gap: 0.45rem;
        align-items: center;
      }
      .dm-chip {
        font-size: 0.74rem;
        font-weight: 600;
        padding: 4px 10px;
        border-radius: 999px;
        background: rgba(148, 163, 184, 0.15);
        color: #334155;
      }
      [data-theme="dark"] .dm-chip {
        color: #e2e8f0;
      }
      .dm-chip.ok { background: rgba(16, 185, 129, 0.14); color: #047857; }
      .dm-chip.away { background: rgba(245, 158, 11, 0.16); color: #b45309; }
      .dm-chip.warn { background: rgba(239, 68, 68, 0.14); color: #b91c1c; }
      .dm-chip.info { background: rgba(99, 102, 241, 0.14); color: #4338ca; }
      [data-theme="dark"] .dm-chip.ok { color: #6ee7b7; }
      [data-theme="dark"] .dm-chip.away { color: #fcd34d; }
      [data-theme="dark"] .dm-chip.warn { color: #fca5a5; }
      [data-theme="dark"] .dm-chip.info { color: #a5b4fc; }
      .dm-keycap {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        font-size: 0.75rem;
        color: #475569;
        padding: 4px 9px;
        border-radius: 8px;
        border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(248, 250, 252, 0.8);
      }
      [data-theme="dark"] .dm-keycap {
        color: #cbd5e1;
        background: rgba(30, 41, 59, 0.7);
        border-color: rgba(148, 163, 184, 0.22);
      }
      .dm-keycap kbd {
        font-family: ui-monospace, SFMono-Regular, monospace;
        font-size: 0.68rem;
        font-weight: 700;
        padding: 1px 6px;
        border-radius: 5px;
        background: #0f172a;
        color: #f8fafc;
      }
      [data-theme="dark"] .dm-keycap kbd {
        background: #e2e8f0;
        color: #0f172a;
      }
      @media (max-width: 640px) {
        .dm-live-card {
          flex-direction: column;
          text-align: center;
          padding: 1.25rem 1rem;
        }
        .dm-chip-row, .dm-hint-row, .dm-action-row {
          justify-content: center;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function ensureLiveTimerCard() {
    if ($('dmLiveRingCard')) return $('dmLiveRingCard');
    injectLiveTimerStyles();

    const anchor =
      $('heroStatusPill')?.closest('section, .hero, .hero-card, .card') ||
      document.querySelector('#tab-overview, #tab-home, main');
    if (!anchor) return null;

    const card = document.createElement('div');
    card.id = 'dmLiveRingCard';
    card.className = 'dm-live-card';
    card.innerHTML = `
      <div class="dm-ring-wrap" id="dmRingWrap">
        <svg class="dm-ring-svg" viewBox="0 0 180 180" aria-hidden="true">
          <circle class="dm-ring-track" cx="90" cy="90" r="${RING_RADIUS}"></circle>
          <circle class="dm-ring-prog" id="dmRingProg" cx="90" cy="90" r="${RING_RADIUS}"
            stroke-dasharray="${RING_CIRC.toFixed(2)}" stroke-dashoffset="0"></circle>
        </svg>
        <div class="dm-ring-center">
          <div class="dm-ring-time" id="dmRingTime">--:--</div>
          <div class="dm-ring-sub" id="dmRingSub">LOADING</div>
          <div class="dm-ring-pct" id="dmRingPct">Syncing</div>
        </div>
      </div>
      <div class="dm-live-info">
        <div><span class="live-pill FREE" id="dmLiveBadge"><span id="dmLiveBadgeText">Available Now</span></span></div>
        <h3 class="dm-live-title" id="dmLiveTitle">Desk Status</h3>
        <p class="dm-live-window" id="dmLiveWindow">Fetching schedule…</p>
        <div class="dm-chip-row" id="dmLiveChips"></div>
        <div class="dm-hint-row" id="dmLiveHints"></div>
        <div class="dm-action-row hidden" id="dmLiveActions"></div>
      </div>
    `;

    if (anchor.tagName === 'MAIN' || anchor.classList.contains('tab-panel')) {
      anchor.insertBefore(card, anchor.firstChild);
    } else {
      anchor.parentNode?.insertBefore(card, anchor.nextSibling);
    }
    return card;
  }

  function renderLiveTimerCard(precomputedView = null) {
    const card = ensureLiveTimerCard();
    if (!card) return;
    const view = precomputedView || computeLiveView(state);
    const r = view.ring;

    const wrap = $('dmRingWrap');
    if (wrap) wrap.classList.toggle('pulse', Boolean(r.pulse));

    const prog = $('dmRingProg');
    if (prog) {
      prog.style.stroke = r.color;
      if (r.dashed) {
        prog.setAttribute('stroke-dasharray', '12 9');
        prog.setAttribute('stroke-dashoffset', String(-((Date.now() / 120) % 21)));
      } else {
        prog.setAttribute('stroke-dasharray', RING_CIRC.toFixed(2));
        prog.setAttribute('stroke-dashoffset', (RING_CIRC * (1 - r.progress)).toFixed(2));
      }
    }

    setText('dmRingTime', r.mainText);
    setText('dmRingSub', r.subText);
    setText('dmRingPct', r.percentLabel);

    const badge = $('dmLiveBadge');
    if (badge) badge.className = `live-pill ${r.badgeCls}`;
    setText('dmLiveBadgeText', r.badgeText);
    setText('dmLiveTitle', r.title);
    setText('dmLiveWindow', r.windowText);

    const chipBox = $('dmLiveChips');
    if (chipBox) {
      chipBox.innerHTML = r.chips
        .map((c) => `<span class="dm-chip ${esc(c.cls || '')}">${esc(c.text)}</span>`)
        .join('');
    }

    const hintBox = $('dmLiveHints');
    if (hintBox) {
      hintBox.innerHTML = r.keyHints
        .map((h) => `<span class="dm-keycap"><kbd>${esc(h.key)}</kbd><span>${esc(h.label)}</span></span>`)
        .join('');
    }

    const actBox = $('dmLiveActions');
    if (actBox) {
      if (adminToken && r.actions.length > 0) {
        actBox.classList.remove('hidden');
        const sig = r.actions.map((a) => `${a.action}:${a.label}`).join('|');
        if (actBox.dataset.sig !== sig) {
          actBox.dataset.sig = sig;
          actBox.innerHTML = r.actions
            .map((a) => `<button type="button" class="btn ${esc(a.cls)}" data-session-action="${esc(a.action)}">${esc(a.label)}</button>`)
            .join('');
          actBox.querySelectorAll('[data-session-action]').forEach((btn) => {
            btn.addEventListener('click', () => triggerAdminSessionAction(btn.dataset.sessionAction));
          });
        }
      } else {
        actBox.classList.add('hidden');
        actBox.dataset.sig = '';
        actBox.innerHTML = '';
      }
    }
  }

  async function triggerAdminSessionAction(action) {
    const view = computeLiveView(state);
    if (action === 'end_session') {
      const noun = view.sessionKind === 'meeting' ? 'meeting' : 'booking';
      if (!window.confirm(`End this ${noun} now?`)) return;
    }
    const { res, data } = await apiFetch('/api/admin/session-action', {
      method: 'POST',
      body: JSON.stringify({
        action,
        kind: view.sessionKind,
        targetId: view.sessionObj?.id || ''
      })
    });
    if (!res.ok) return toast(data.error || 'Action failed (update api/desk.js)', 'err');
    const labels = {
      confirm_arrival: 'Arrival confirmed',
      temp_out: 'Marked Temp Out',
      return_desk: 'Marked back at desk',
      end_session: 'Session ended early'
    };
    toast(labels[action] || 'Updated');
    refreshState();
  }

  function computeFreeWindows(ymd, minGapMinutes = 30) {
    const clock = getColomboClock();
    const isToday = ymd === clock.date;
    if (ymd < clock.date) return [];

    const roundedNow = Math.ceil(clock.minutes / 15) * 15;
    const startBound = isToday ? Math.max(WORKDAY_START_MIN, roundedNow) : WORKDAY_START_MIN;
    const endBound = WORKDAY_END_MIN;
    if (startBound >= endBound) return [];

    const busy = eventsForDate(ymd)
      .map((e) => ({
        s: toMinutes(e.start, -1),
        e: e.end ? toMinutes(e.end, -1) : toMinutes(e.start, -1) + 30
      }))
      .filter((x) => x.s >= 0 && x.e > x.s)
      .sort((a, b) => a.s - b.s);

    const merged = [];
    for (const iv of busy) {
      if (!merged.length || iv.s > merged[merged.length - 1].e) merged.push({ ...iv });
      else merged[merged.length - 1].e = Math.max(merged[merged.length - 1].e, iv.e);
    }

    const gaps = [];
    let cursor = startBound;
    for (const iv of merged) {
      if (iv.e <= cursor) continue;
      if (iv.s > cursor) {
        const gapEnd = Math.min(iv.s, endBound);
        if (gapEnd - cursor >= minGapMinutes) {
          gaps.push({ start: minutesToHHMM(cursor), end: minutesToHHMM(gapEnd), duration: gapEnd - cursor });
        }
      }
      cursor = Math.max(cursor, iv.e);
      if (cursor >= endBound) break;
    }
    if (endBound - cursor >= minGapMinutes) {
      gaps.push({ start: minutesToHHMM(cursor), end: minutesToHHMM(endBound), duration: endBound - cursor });
    }
    return gaps.slice(0, 3);
  }

  function checkPendingReminderAlert(rem) {
    if (!rem) return;
    const key = `${rem.id || rem.title}_${rem.date}_${rem.time}`;
    if (key === lastReminderKey) return;
    lastReminderKey = key;

    const lead = rem.remindBeforeMin ?? 10;
    toast(`Reminder: "${rem.title}" at ${rem.time} (${lead}m heads-up)`, 'warn');
    playWebBeep(2, 880, 140);

    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(`DeskMate Reminder: ${rem.title}`, {
          body: `Starts at ${rem.time} on ${rem.date}`
        });
      } catch {
        // Ignore notification errors
      }
    }
  }

  function setFeedback(id, msg, kind = 'ok') {
    const el = $(id);
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.className = `feedback ${kind}`;
    el.textContent = msg;
  }

  async function apiFetch(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
    const isGet = !options.method || options.method.toUpperCase() === 'GET';
    const url = isGet ? `${path}${path.includes('?') ? '&' : '?'}_t=${Date.now()}` : path;
    const res = await fetch(url, { cache: 'no-store', ...options, headers });
    const dateHdr = res.headers.get('date');
    if (dateHdr) {
      const serverMs = new Date(dateHdr).getTime();
      if (Number.isFinite(serverMs) && serverMs > 0) serverClockOffsetMs = serverMs - Date.now();
    }
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (res.status === 401 && adminToken && path.startsWith('/api/admin/')) {
      adminToken = '';
      sessionStorage.removeItem('dm_admin_token');
      syncAdminView();
    }
    return { res, data };
  }

  function showBanner(msg) {
    const b = $('configBanner');
    if (!b) return;
    if (!msg) {
      b.classList.add('hidden');
      b.textContent = '';
    } else {
      b.textContent = msg;
      b.classList.remove('hidden');
    }
  }

  function setCloudBadge(text, cls, title = '') {
    const el = $('cloudBadge');
    if (!el) return;
    el.textContent = text;
    el.className = `sync-pill ${cls}`;
    if (title) el.title = title;
  }

  function updateDeviceBadgeFromState(data) {
    if (!lastFetchOk) {
      setCloudBadge(lastFetchError || 'Cloud Offline', 'err', 'Cannot reach /api/state on Vercel');
      return;
    }

    const rawSync = data && data.lastDeviceSync;
    const lastSyncMs = rawSync ? new Date(rawSync).getTime() : 0;
    const validMs = Number.isFinite(lastSyncMs) && lastSyncMs > 0;
    const ageMs = validMs ? Math.max(0, getServerNowMs() - lastSyncMs) : Infinity;
    const isOnline = validMs && ageMs < DEVICE_ONLINE_WINDOW_MS;

    const info = (data && data.deviceInfo) || {};
    const extra = info.ip && info.ip !== '-'
      ? ` · IP ${info.ip}${info.rssi != null ? ` · RSSI ${info.rssi} dBm` : ''}`
      : '';

    if (isOnline) {
      setCloudBadge('Device Online', 'ok', `ESP32 synced ${formatAgo(ageMs)}${extra}`);
    } else {
      setCloudBadge(
        'Device Offline',
        'warn',
        validMs ? `ESP32 last seen ${formatAgo(ageMs)}${extra}` : 'No ESP32 heartbeat received yet'
      );
    }

    setText(
      'admKpiSync',
      validMs
        ? `${formatAgo(ageMs)} (${new Date(lastSyncMs).toLocaleTimeString('en-GB', { timeZone: TZ, hourCycle: 'h23' })})`
        : 'Never'
    );
  }

  function eventsForDate(ymd) {
    const out = [];
    for (const b of state.blocks || []) {
      if (b.recurringDaily || b.date === ymd) {
        out.push({
          kind: 'block',
          id: b.id,
          date: ymd,
          start: b.start || '',
          end: b.end || '',
          title: b.title || 'Blocked',
          sub: b.reason || (b.recurringDaily ? 'Daily blackout' : 'Admin block'),
          label: `${b.start || ''} ${b.title || 'Blocked'}`
        });
      }
    }
    for (const rawM of state.meetings || []) {
      if (rawM.date === ymd) {
        const m = normalizeMeeting(rawM);
        out.push({
          kind: 'meeting',
          id: m.id,
          date: ymd,
          start: m.time || '',
          end: m.end || '',
          title: m.title || 'Meeting',
          sub: `${m.durationMin}m · Alert ${m.remindBeforeMin}m prior${m.endedEarly ? ' · Ended early' : ''}`,
          label: `${m.time || ''} ${m.title || 'Meeting'}`
        });
      }
    }
    for (const bk of state.bookings || []) {
      if (bk.date === ymd) {
        out.push({
          kind: 'booking',
          id: bk.id,
          date: ymd,
          start: bk.start || '',
          end: bk.end || '',
          title: `${bk.title || 'Booking'} — ${bk.person || ''}`,
          sub: `${bk.notes || 'Desk reservation'}${bk.endedEarly ? ' · Ended early' : ''}`,
          label: `${bk.start || ''} ${bk.person || bk.title || 'Booking'}`
        });
      }
    }
    return out.sort((a, b) => a.start.localeCompare(b.start));
  }

  function eventPhaseBadge(ev, clock) {
    if (ev.date < clock.date) return { text: 'ENDED', cls: 'muted', ended: true };
    if (ev.date > clock.date) return { text: 'SCHEDULED', cls: ev.kind, ended: false };
    const s = toMinutes(ev.start, 0);
    const e = ev.end ? toMinutes(ev.end, s + 30) : s + 30;
    if (clock.minutes >= e) return { text: 'ENDED', cls: 'muted', ended: true };
    if (clock.minutes >= s && clock.minutes < e) {
      return { text: `LIVE · ${formatDurationMins(e - clock.minutes)} left`, cls: 'block', ended: false };
    }
    return { text: `IN ${formatDurationMins(s - clock.minutes)}`, cls: ev.kind, ended: false };
  }

  function renderOverview() {
    const view = computeLiveView(state);
    const st = view.effectiveStatus;

    const pill = $('heroStatusPill');
    if (pill) pill.className = `live-pill ${st}`;
    setText('heroStatusText', view.heroPillText);
    setText('heroStatusSub', view.heroSub);

    const heroNextEl = $('heroNextEvent');
    if (heroNextEl) {
      heroNextEl.textContent = '';
      heroNextEl.classList.add('hidden');
      heroNextEl.style.display = 'none';
    }

    setText('statTodayCount', view.kpiBookingsText);

    const nextMeetingEl = $('statNextMeeting');
    if (nextMeetingEl) {
      nextMeetingEl.textContent = view.kpiMeetingText;
      const labelEl = nextMeetingEl.previousElementSibling;
      if (labelEl && /next|upcoming|active/i.test(labelEl.textContent || '')) {
        labelEl.textContent = view.kpiMeetingLabel;
      }
    }

    setText('statBlocksCount', view.kpiBlocksText);
    setText('admKpiBookings', String((state.bookings || []).length));
    setText('admKpiMeetings', String((state.meetings || []).length));
    setText('admKpiBlocks', String((state.blocks || []).length));

    updateDeviceBadgeFromState(state);
    renderLiveTimerCard(view);

    const titleState = view.pendingReminder
      ? 'Reminder Soon'
      : st === 'AWAY'
        ? 'Temp Out'
        : st === 'FREE'
          ? 'Free'
          : st.charAt(0) + st.slice(1).toLowerCase();
    document.title = `${view.pendingReminder ? '⏰' : '●'} ${titleState} · DeskMate`;

    if (window.DeskMateOLED) {
      window.DeskMateOLED.update({
        effectiveStatus: st,
        oledLine1: view.oledLine1,
        oledLine2: view.oledLine2,
        oledLine3: view.oledLine3,
        leds: { green: st === 'FREE' || st === 'AWAY', red: st !== 'FREE' },
        clock: { time: view.clock.time },
        suggestedBuzzer: view.pendingReminder
          ? 'meeting'
          : (state.buzzerAlert && state.buzzerAlert.pattern) || 'none'
      });

      const nonce = (state.buzzerAlert && state.buzzerAlert.nonce) || 0;
      if (nonce > lastBuzzerNonce && state.buzzerAlert.pattern && state.buzzerAlert.pattern !== 'none') {
        lastBuzzerNonce = nonce;
        window.DeskMateOLED.playBuzzer(state.buzzerAlert.pattern);
        playWebBeep(2, 920, 130);
      } else if (lastBuzzerNonce === 0) {
        lastBuzzerNonce = nonce;
      }
    }

    checkPendingReminderAlert(view.pendingReminder);
  }

  function renderDaySchedule() {
    const clock = getColomboClock();
    const selectedDate = $('bkDate')?.value || clock.date;
    setText(
      'dayScheduleHeading',
      selectedDate === clock.date ? "Today's Schedule" : `Schedule for ${formatShortDate(selectedDate)}`
    );

    const evs = eventsForDate(selectedDate);
    const activeOrNextCount = evs.filter((e) => !eventPhaseBadge(e, clock).ended).length;
    setText(
      'dayScheduleCount',
      evs.length === 0
        ? 'Wide open'
        : selectedDate === clock.date && activeOrNextCount !== evs.length
          ? `${activeOrNextCount} left · ${evs.length - activeOrNextCount} ended`
          : `${evs.length} item${evs.length === 1 ? '' : 's'}`
    );

    const list = $('dayScheduleList');
    if (!list) return;

    const freeGaps = computeFreeWindows(selectedDate, 30);
    const gapsHtml = freeGaps.length
      ? `<div class="list-item" style="flex-wrap:wrap;gap:0.5rem;align-items:center">
           <small class="muted" style="font-weight:600">Open slots:</small>
           <div class="btn-group" style="flex-wrap:wrap;gap:0.35rem">
             ${freeGaps
               .map(
                 (g) =>
                   `<button type="button" class="btn btn-soft btn-sm" data-fill-slot="${g.start}|${g.end}">${g.start}–${g.end} (${formatDurationMins(g.duration)})</button>`
               )
               .join('')}
           </div>
         </div>`
      : '';

    if (!evs.length) {
      list.innerHTML =
        gapsHtml +
        `<div class="list-item"><span>No bookings, meetings, or blocks on ${esc(selectedDate)}. Pick any open slot above or choose your own time.</span></div>`;
    } else {
      const itemsHtml = evs
        .map((e) => {
          const phase = eventPhaseBadge(e, clock);
          return `
            <div class="list-item"${phase.ended ? ' style="opacity:0.58"' : ''}>
              <div>
                <span class="cal-chip ${e.kind}" style="display:inline-block">${esc(e.kind.toUpperCase())}</span>
                <span class="cal-chip ${phase.ended ? '' : phase.cls}" style="display:inline-block;margin-left:0.25rem;${phase.ended ? 'opacity:0.7' : ''}">${esc(phase.text)}</span>
                <strong>${esc(e.title)}</strong>
                <small>${esc(e.start)}${e.end ? `–${esc(e.end)}` : ''} · ${esc(e.sub)}</small>
              </div>
            </div>`;
        })
        .join('');
      list.innerHTML = gapsHtml + itemsHtml;
    }

    list.querySelectorAll('[data-fill-slot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [s, e] = btn.dataset.fillSlot.split('|');
        setValue('bkStart', s);
        setValue('bkEnd', e);
        updateDurationBadge();
        toast(`Selected open slot ${s}–${e}`);
        $('bkPerson')?.focus();
      });
    });
  }

  function renderCalendar() {
    const container = $('calendarContainer');
    const heading = $('calHeading');
    if (!container || !heading) return;

    const todayStr = getColomboDateStr();

    if (calView === 'month') {
      const y = calCursor.getFullYear();
      const m = calCursor.getMonth();
      heading.textContent = calCursor.toLocaleString('en-US', { month: 'long', year: 'numeric' });
      const first = new Date(y, m, 1);
      const startOffset = (first.getDay() + 6) % 7;
      const start = new Date(y, m, 1 - startOffset);

      const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
      let html = `<div class="cal-grid">${days.map((d) => `<div class="cal-head">${d}</div>`).join('')}`;
      for (let i = 0; i < 42; i++) {
        const cur = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
        const ymd = toYMD(cur);
        const evs = eventsForDate(ymd);
        const chips = evs.slice(0, 3).map((e) => `<div class="cal-chip ${e.kind}">${esc(e.label)}</div>`).join('');
        const more = evs.length > 3 ? `<div class="muted" style="font-size:0.68rem">+${evs.length - 3} more</div>` : '';
        html += `<div class="cal-cell ${cur.getMonth() !== m ? 'other' : ''} ${ymd === todayStr ? 'today' : ''}" data-pick-date="${ymd}">
          <div class="cal-day-num">${cur.getDate()}</div>${chips}${more}
        </div>`;
      }
      html += '</div>';
      container.innerHTML = html;
      container.querySelectorAll('[data-pick-date]').forEach((el) => {
        el.addEventListener('click', () => {
          const [yy, mm, dd] = el.dataset.pickDate.split('-').map(Number);
          calCursor = new Date(yy, mm - 1, dd);
          calView = 'day';
          syncViewButtons();
          renderCalendar();
        });
      });
      return;
    }

    if (calView === 'week') {
      const dow = (calCursor.getDay() + 6) % 7;
      const monday = new Date(calCursor.getFullYear(), calCursor.getMonth(), calCursor.getDate() - dow);
      const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
      heading.textContent = `${toYMD(monday)} to ${toYMD(sunday)}`;
      let html = '<div class="cal-grid">';
      for (let i = 0; i < 7; i++) {
        const cur = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
        const ymd = toYMD(cur);
        const evs = eventsForDate(ymd);
        const title = cur.toLocaleString('en-US', { weekday: 'short', day: 'numeric' });
        html += `<div class="cal-cell ${ymd === todayStr ? 'today' : ''}" data-pick-date="${ymd}">
          <div class="cal-day-num">${esc(title)}</div>
          ${evs.map((e) => `<div class="cal-chip ${e.kind}">${esc(e.label)}</div>`).join('') || '<small class="muted">—</small>'}
        </div>`;
      }
      html += '</div>';
      container.innerHTML = html;
      container.querySelectorAll('[data-pick-date]').forEach((el) => {
        el.addEventListener('click', () => {
          const [yy, mm, dd] = el.dataset.pickDate.split('-').map(Number);
          calCursor = new Date(yy, mm - 1, dd);
          calView = 'day';
          syncViewButtons();
          renderCalendar();
        });
      });
      return;
    }

    const clock = getColomboClock();
    const ymd = toYMD(calCursor);
    heading.textContent = calCursor.toLocaleString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
    const evs = eventsForDate(ymd);
    if (!evs.length) {
      container.innerHTML = `<div class="list-item"><span>No bookings, meetings, or blocks on ${esc(ymd)}.</span><button class="btn btn-primary btn-sm" id="quickBookDay">Book This Day</button></div>`;
    } else {
      container.innerHTML = `<div class="list">${evs
        .map((e) => {
          const phase = eventPhaseBadge(e, clock);
          return `
        <div class="list-item"${phase.ended ? ' style="opacity:0.6"' : ''}>
          <div>
            <span class="cal-chip ${e.kind}" style="display:inline-block">${esc(e.kind.toUpperCase())}</span>
            <span class="cal-chip" style="display:inline-block;margin-left:0.25rem;opacity:0.8">${esc(phase.text)}</span>
            <strong>${esc(e.title)}</strong>
            <small>${esc(e.start)}${e.end ? ` – ${esc(e.end)}` : ''} · ${esc(e.sub)}</small>
          </div>
        </div>`;
        })
        .join('')}</div>
        <div style="margin-top:0.75rem"><button class="btn btn-primary btn-sm" id="quickBookDay">Add Booking on ${esc(ymd)}</button></div>`;
    }
    on('quickBookDay', 'click', () => {
      setValue('bkDate', ymd);
      renderDaySchedule();
      switchTab('book');
    });
  }

  function renderMeetingsPublic() {
    const mtList = $('meetingsList');
    if (!mtList) return;
    const clock = getColomboClock();
    const normalized = (state.meetings || []).map(normalizeMeeting);

    const activeOrUpcoming = normalized
      .filter((m) => m.date > clock.date || (m.date === clock.date && m.endMin > clock.minutes))
      .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);

    const ended = normalized
      .filter((m) => m.date < clock.date || (m.date === clock.date && m.endMin <= clock.minutes))
      .sort((a, b) => b.date.localeCompare(a.date) || b.startMin - a.startMin);

    const renderRow = (m, isEnded) => {
      const phase = eventPhaseBadge({ kind: 'meeting', date: m.date, start: m.time, end: m.end }, clock);
      return `
        <div class="list-item"${isEnded ? ' style="opacity:0.55"' : ''}>
          <div>
            <span class="cal-chip ${isEnded ? '' : phase.cls}" style="display:inline-block;margin-bottom:0.2rem">${esc(phase.text)}</span>
            <strong>${esc(m.title)}</strong>
            <small>${esc(m.date === clock.date ? 'Today' : formatShortDate(m.date))} · ${esc(m.time)}–${esc(m.end)} (${esc(m.durationMin)}m) · Alert ${esc(m.remindBeforeMin)}m prior${m.endedEarly ? ' · Ended early' : ''}${m.notes ? ` · ${esc(m.notes)}` : ''}</small>
          </div>
        </div>`;
    };

    if (!activeOrUpcoming.length && !ended.length) {
      mtList.innerHTML = '<p class="muted">No meetings scheduled yet.</p>';
      return;
    }

    let html = activeOrUpcoming.length
      ? activeOrUpcoming.map((m) => renderRow(m, false)).join('')
      : '<div class="list-item"><span class="muted">No upcoming meetings — you are clear ahead.</span></div>';

    if (ended.length) {
      html += `<div style="margin-top:0.85rem;margin-bottom:0.3rem"><small class="muted" style="font-weight:600;letter-spacing:0.04em">PAST MEETINGS (${ended.length})</small></div>`;
      html += ended.map((m) => renderRow(m, true)).join('');
    }
    mtList.innerHTML = html;
  }

  function renderAdminLists() {
    const today = getColomboDateStr();

    const bkWrap = $('admBookingsList');
    if (bkWrap) {
      let rows = [...(state.bookings || [])].sort((a, b) =>
        `${b.date} ${b.start}`.localeCompare(`${a.date} ${a.start}`)
      );
      if (admFilter === 'today') rows = rows.filter((b) => b.date === today);
      else if (admFilter === 'upcoming') rows = rows.filter((b) => b.date >= today);
      else if (admFilter === 'past') rows = rows.filter((b) => b.date < today);

      if (admSearch) {
        const q = admSearch.toLowerCase();
        rows = rows.filter((b) =>
          `${b.title || ''} ${b.person || ''} ${b.date || ''} ${b.notes || ''}`.toLowerCase().includes(q)
        );
      }

      bkWrap.innerHTML = rows.length
        ? rows
            .map(
              (b) => `
          <div class="list-item"${b.date < today ? ' style="opacity:0.6"' : ''}>
            <div>
              <strong>${esc(b.title)} — ${esc(b.person)}</strong>
              <small>${esc(b.date)} | ${esc(b.start)}–${esc(b.end)}${b.endedEarly ? ' · Ended early' : ''}${b.notes ? ` · ${esc(b.notes)}` : ''}</small>
            </div>
            <div class="btn-group">
              <button class="btn btn-soft btn-sm" data-edit-bk="${esc(b.id)}">Edit</button>
              <button class="btn btn-outline-danger btn-sm" data-del-bk="${esc(b.id)}">Delete</button>
            </div>
          </div>`
            )
            .join('')
        : '<p class="muted">No bookings match your filter.</p>';

      bkWrap.querySelectorAll('[data-edit-bk]').forEach((btn) => {
        btn.addEventListener('click', () => openEditModal('booking', btn.dataset.editBk));
      });
      bkWrap.querySelectorAll('[data-del-bk]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const { res, data } = await apiFetch(`/api/bookings/${encodeURIComponent(btn.dataset.delBk)}`, { method: 'DELETE' });
          if (!res.ok) return toast(data.error || 'Delete failed', 'err');
          toast('Booking deleted');
          refreshState();
        });
      });
    }

    const mtWrap = $('admMeetingsList');
    if (mtWrap) {
      const clock = getColomboClock();
      const rows = (state.meetings || [])
        .map(normalizeMeeting)
        .sort((a, b) => b.date.localeCompare(a.date) || b.startMin - a.startMin);

      mtWrap.innerHTML = rows.length
        ? rows
            .map((m) => {
              const isPast = m.date < clock.date || (m.date === clock.date && m.endMin <= clock.minutes);
              return `
          <div class="list-item"${isPast ? ' style="opacity:0.6"' : ''}>
            <div>
              <strong>${esc(m.title)}</strong>
              <small>${esc(m.date)} | ${esc(m.time)}–${esc(m.end)} (${esc(m.durationMin)}m) · Remind ${esc(m.remindBeforeMin)}m${m.endedEarly ? ' · Ended early' : ''}${isPast ? ' · Ended' : ''}</small>
            </div>
            <div class="btn-group">
              <button class="btn btn-soft btn-sm" data-edit-mt="${esc(m.id)}">Edit</button>
              <button class="btn btn-outline-danger btn-sm" data-del-mt="${esc(m.id)}">Delete</button>
            </div>
          </div>`;
            })
            .join('')
        : '<p class="muted">No meetings scheduled.</p>';

      mtWrap.querySelectorAll('[data-edit-mt]').forEach((btn) => {
        btn.addEventListener('click', () => openEditModal('meeting', btn.dataset.editMt));
      });
      mtWrap.querySelectorAll('[data-del-mt]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const { res, data } = await apiFetch(`/api/meetings/${encodeURIComponent(btn.dataset.delMt)}`, { method: 'DELETE' });
          if (!res.ok) return toast(data.error || 'Delete failed', 'err');
          toast('Meeting deleted');
          refreshState();
        });
      });
    }

    const blList = $('blocksList');
    if (blList) {
      blList.innerHTML = (state.blocks || []).length
        ? state.blocks
            .map(
              (b) => `
          <div class="list-item">
            <div>
              <strong>${esc(b.title)}</strong>
              <small>${b.recurringDaily ? 'Daily' : esc(b.date)} | ${esc(b.start)}–${esc(b.end)}${b.reason ? ` · ${esc(b.reason)}` : ''}</small>
            </div>
            <button class="btn btn-outline-danger btn-sm" data-del-bl="${esc(b.id)}">Delete</button>
          </div>`
            )
            .join('')
        : '<p class="muted">No admin blocks configured.</p>';

      blList.querySelectorAll('[data-del-bl]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const { res, data } = await apiFetch(`/api/admin/blocks/${encodeURIComponent(btn.dataset.delBl)}`, { method: 'DELETE' });
          if (!res.ok) return toast(data.error || 'Admin login required', 'err');
          toast('Block removed');
          refreshState();
        });
      });
    }
  }

  function openEditModal(kind, id) {
    const modal = $('editModal');
    const fields = $('editFormFields');
    if (!modal || !fields) return;
    setFeedback('editModalError', '');

    if (kind === 'booking') {
      const b = (state.bookings || []).find((x) => x.id === id);
      if (!b) return;
      editCtx = { kind, id };
      setText('editModalTitle', 'Edit Booking');
      fields.innerHTML = `
        <input id="edBkTitle" placeholder="Title" value="${esc(b.title || '')}" required />
        <input id="edBkPerson" placeholder="Person" value="${esc(b.person || '')}" required />
        <div class="row-3">
          <input id="edBkDate" type="date" value="${esc(b.date || '')}" required />
          <input id="edBkStart" type="time" value="${esc(b.start || '')}" required />
          <input id="edBkEnd" type="time" value="${esc(b.end || '')}" required />
        </div>
        <input id="edBkNotes" placeholder="Notes" value="${esc(b.notes || '')}" />`;
    } else {
      const m = (state.meetings || []).find((x) => x.id === id);
      if (!m) return;
      editCtx = { kind, id };
      setText('editModalTitle', 'Edit Meeting');
      fields.innerHTML = `
        <input id="edMtTitle" placeholder="Title" value="${esc(m.title || '')}" required />
        <div class="row-2">
          <input id="edMtDate" type="date" value="${esc(m.date || '')}" required />
          <input id="edMtTime" type="time" value="${esc(m.time || '')}" required />
        </div>
        <div class="row-2">
          <input id="edMtDur" type="number" min="5" max="480" value="${esc(m.durationMin || 30)}" required />
          <input id="edMtRem" type="number" min="0" max="120" value="${esc(m.remindBeforeMin ?? 10)}" required />
        </div>
        <input id="edMtNotes" placeholder="Notes" value="${esc(m.notes || '')}" />`;
    }
    modal.classList.remove('hidden');
  }

  function closeEditModal() {
    editCtx = null;
    $('editModal')?.classList.add('hidden');
  }

  function syncAdminView() {
    const loggedIn = Boolean(adminToken);
    $('adminLoginCard')?.classList.toggle('hidden', loggedIn);
    $('adminDashCard')?.classList.toggle('hidden', !loggedIn);
    $('adminNavDot')?.classList.toggle('hidden', !loggedIn);
    renderLiveTimerCard();
    if (loggedIn) loadDiagnostics();
  }

  async function loadDiagnostics(path = '/api/health') {
    const { data } = await apiFetch(path);
    const box = $('diagBox');
    if (box) box.textContent = JSON.stringify(data, null, 2);
  }

  function updateDurationBadge() {
    setText('bkDurationBadge', formatDuration($('bkStart')?.value || '09:00', $('bkEnd')?.value || '10:30'));
  }

  function syncThemeIcons(theme) {
    $('themeIconSun')?.classList.toggle('hidden', theme === 'dark');
    $('themeIconMoon')?.classList.toggle('hidden', theme !== 'dark');
  }

  function renderAll() {
    renderOverview();
    renderDaySchedule();
    renderCalendar();
    renderMeetingsPublic();
    renderAdminLists();
  }

  async function refreshState() {
    try {
      const { res, data } = await apiFetch('/api/state');
      if (!res.ok) {
        lastFetchOk = false;
        lastFetchError = data.configMissing ? 'Redis Missing' : 'Cloud Offline';
        setCloudBadge(lastFetchError, 'err', data.error || 'Could not reach /api/state');
        showBanner(data.error || 'Could not reach /api/state');
        return;
      }
      lastFetchOk = true;
      lastFetchError = '';
      showBanner('');
      state = data;
      renderAll();
    } catch (err) {
      lastFetchOk = false;
      lastFetchError = 'Cloud Offline';
      setCloudBadge('Cloud Offline', 'err', err.message);
      showBanner(`Network error: ${err.message}`);
    }
  }

  function switchTab(name) {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  }

  function syncViewButtons() {
    document.querySelectorAll('.view-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === calView));
  }

  function init() {
    const today = getColomboDateStr();
    setValue('bkDate', today);
    setValue('mtDate', today);
    setValue('blDate', today);
    updateDurationBadge();
    ensureLiveTimerCard();

    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }

    const savedTheme = localStorage.getItem('dm_theme') || 'light';
    document.documentElement.setAttribute('data-theme', savedTheme);
    syncThemeIcons(savedTheme);
    on('themeToggle', 'click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('dm_theme', next);
      syncThemeIcons(next);
    });

    const tickClock = () => setText('colomboClock', `${getColomboClock().time} IST`);
    tickClock();
    setInterval(tickClock, 1000);

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    document.querySelectorAll('[data-jump]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        switchTab(el.dataset.jump);
      });
    });
    on('btnHeroBook', 'click', () => {
      switchTab('book');
      $('bookingSection')?.scrollIntoView({ behavior: 'smooth' });
      $('bkPerson')?.focus();
    });
    on('btnViewFullCal', 'click', () => switchTab('calendar'));

    on('bkDate', 'change', renderDaySchedule);
    on('btnDateToday', 'click', () => { setValue('bkDate', getColomboDateStr()); renderDaySchedule(); });
    on('btnDateTomorrow', 'click', () => { setValue('bkDate', addDaysYMD(getColomboDateStr(), 1)); renderDaySchedule(); });
    on('bkStart', 'change', updateDurationBadge);
    on('bkEnd', 'change', updateDurationBadge);

    document.querySelectorAll('.slot-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const s = chip.dataset.slot;
        if (s === 'morning') { setValue('bkStart', '09:00'); setValue('bkEnd', '12:00'); }
        else if (s === 'afternoon') { setValue('bkStart', '13:00'); setValue('bkEnd', '17:00'); }
        else {
          const mins = s === '30m' ? 30 : s === '1h' ? 60 : 120;
          const startMin = toMinutes($('bkStart')?.value || '09:00');
          setValue('bkEnd', minutesToHHMM(Math.min(23 * 60 + 55, startMin + mins)));
        }
        updateDurationBadge();
      });
    });

    document.querySelectorAll('.remind-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('.remind-chip').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        setValue('mtRemind', chip.dataset.min);
      });
    });

    document.querySelectorAll('.view-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        calView = btn.dataset.view;
        syncViewButtons();
        renderCalendar();
      });
    });
    on('calPrevBtn', 'click', () => {
      if (calView === 'month') calCursor = new Date(calCursor.getFullYear(), calCursor.getMonth() - 1, 1);
      else if (calView === 'week') calCursor = new Date(calCursor.getFullYear(), calCursor.getMonth(), calCursor.getDate() - 7);
      else calCursor = new Date(calCursor.getFullYear(), calCursor.getMonth(), calCursor.getDate() - 1);
      renderCalendar();
    });
    on('calNextBtn', 'click', () => {
      if (calView === 'month') calCursor = new Date(calCursor.getFullYear(), calCursor.getMonth() + 1, 1);
      else if (calView === 'week') calCursor = new Date(calCursor.getFullYear(), calCursor.getMonth(), calCursor.getDate() + 7);
      else calCursor = new Date(calCursor.getFullYear(), calCursor.getMonth(), calCursor.getDate() + 1);
      renderCalendar();
    });
    on('calTodayBtn', 'click', () => {
      calCursor = getColomboTodayObj();
      renderCalendar();
    });

    on('bookingForm', 'submit', async (e) => {
      e.preventDefault();
      setFeedback('bkFeedback', '');
      const { res, data } = await apiFetch('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({
          title: $('bkTitle')?.value || '',
          person: $('bkPerson')?.value || '',
          date: $('bkDate')?.value || '',
          start: $('bkStart')?.value || '',
          end: $('bkEnd')?.value || '',
          notes: $('bkNotes')?.value || ''
        })
      });
      if (!res.ok) {
        setFeedback('bkFeedback', data.error || 'Booking failed', 'err');
        return toast(data.error || 'Booking failed', 'err');
      }
      e.target.reset();
      setValue('bkDate', getColomboDateStr());
      setValue('bkStart', '09:00');
      setValue('bkEnd', '10:30');
      updateDurationBadge();
      setFeedback('bkFeedback', 'Booking confirmed!', 'ok');
      toast('Booking confirmed');
      refreshState();
    });

    on('meetingForm', 'submit', async (e) => {
      e.preventDefault();
      setFeedback('mtFeedback', '');
      const { res, data } = await apiFetch('/api/meetings', {
        method: 'POST',
        body: JSON.stringify({
          title: $('mtTitle')?.value || '',
          date: $('mtDate')?.value || '',
          time: $('mtTime')?.value || '',
          durationMin: Number($('mtDuration')?.value || 30),
          remindBeforeMin: Number($('mtRemind')?.value || 10),
          notes: $('mtNotes')?.value || ''
        })
      });
      if (!res.ok) {
        setFeedback('mtFeedback', data.error || 'Meeting failed', 'err');
        return toast(data.error || 'Meeting failed', 'err');
      }
      e.target.reset();
      setValue('mtDate', getColomboDateStr());
      setValue('mtTime', '14:00');
      setValue('mtDuration', '30');
      setValue('mtRemind', '10');
      setFeedback('mtFeedback', 'Meeting reminder scheduled!', 'ok');
      toast('Meeting reminder scheduled');
      playWebBeep(1, 740, 90);
      refreshState();
    });

    on('adminLoginForm', 'submit', async (e) => {
      e.preventDefault();
      setFeedback('adminLoginError', '');
      const { res, data } = await apiFetch('/api/admin/login', {
        method: 'POST',
        body: JSON.stringify({
          username: $('adminUser')?.value || '',
          password: $('adminPass')?.value || ''
        })
      });
      if (!res.ok) {
        setFeedback('adminLoginError', data.error || 'Login failed', 'err');
        return;
      }
      adminToken = data.token;
      sessionStorage.setItem('dm_admin_token', adminToken);
      toast('Signed in as Admin');
      syncAdminView();
      renderAdminLists();
    });

    on('adminLogoutBtn', 'click', () => {
      adminToken = '';
      sessionStorage.removeItem('dm_admin_token');
      syncAdminView();
      toast('Signed out');
    });
    on('adminRefreshBtn', 'click', refreshState);

    on('admBookingSearch', 'input', (e) => {
      admSearch = e.target.value || '';
      renderAdminLists();
    });
    document.querySelectorAll('.adm-filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.adm-filter-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        admFilter = btn.dataset.filter;
        renderAdminLists();
      });
    });

    on('admClearPastBkBtn', 'click', async () => {
      const todayStr = getColomboDateStr();
      const past = (state.bookings || []).filter((b) => b.date < todayStr);
      await Promise.all(past.map((b) => apiFetch(`/api/bookings/${encodeURIComponent(b.id)}`, { method: 'DELETE' })));
      toast(`Cleared ${past.length} past booking(s)`);
      refreshState();
    });

    on('admClearPastMtBtn', 'click', async () => {
      const clock = getColomboClock();
      const past = (state.meetings || [])
        .map(normalizeMeeting)
        .filter((m) => m.date < clock.date || (m.date === clock.date && m.endMin <= clock.minutes));
      await Promise.all(past.map((m) => apiFetch(`/api/meetings/${encodeURIComponent(m.id)}`, { method: 'DELETE' })));
      toast(`Cleared ${past.length} ended meeting(s)`);
      refreshState();
    });

    on('blockForm', 'submit', async (e) => {
      e.preventDefault();
      setFeedback('blFeedback', '');
      const { res, data } = await apiFetch('/api/admin/blocks', {
        method: 'POST',
        body: JSON.stringify({
          title: $('blTitle')?.value || '',
          date: $('blDate')?.value || '',
          start: $('blStart')?.value || '',
          end: $('blEnd')?.value || '',
          reason: $('blReason')?.value || '',
          recurringDaily: Boolean($('blDaily')?.checked)
        })
      });
      if (!res.ok) {
        setFeedback('blFeedback', data.error || 'Block failed', 'err');
        return toast(data.error || 'Block failed', 'err');
      }
      e.target.reset();
      setValue('blDate', getColomboDateStr());
      setFeedback('blFeedback', 'Desk block saved!', 'ok');
      toast('Desk block saved');
      refreshState();
    });

    document.querySelectorAll('[data-set-status]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const { res, data } = await apiFetch('/api/admin/status', {
          method: 'POST',
          body: JSON.stringify({
            deskStatus: btn.dataset.setStatus,
            currentUser: $('admStatusUser')?.value || '',
            statusNote: $('admStatusNote')?.value || ''
          })
        });
        if (!res.ok) return toast(data.error || 'Status update failed', 'err');
        toast(`Status set to ${btn.dataset.setStatus}`);
        refreshState();
      });
    });

    document.querySelectorAll('[data-buzzer]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pat = btn.dataset.buzzer;
        const { res, data } = await apiFetch('/api/admin/buzzer', {
          method: 'POST',
          body: JSON.stringify({ pattern: pat })
        });
        if (!res.ok) return toast(data.error || 'Buzzer trigger failed', 'err');
        if (window.DeskMateOLED && pat !== 'none') window.DeskMateOLED.playBuzzer(pat);
        toast(`Buzzer: ${pat}`);
        refreshState();
      });
    });

    on('muteSoundBtn', 'click', () => {
      webSoundMuted = !webSoundMuted;
      setText('muteSoundBtn', webSoundMuted ? 'Unmute Sound' : 'Mute Sound');
      toast(webSoundMuted ? 'Web sound muted' : 'Web sound enabled');
    });

    on('diagHealthBtn', 'click', () => loadDiagnostics('/api/health'));
    on('diagStateBtn', 'click', () => loadDiagnostics('/api/state'));

    on('closeEditModal', 'click', closeEditModal);
    on('cancelEditModal', 'click', closeEditModal);
    on('editForm', 'submit', async (e) => {
      e.preventDefault();
      if (!editCtx) return;
      setFeedback('editModalError', '');

      if (editCtx.kind === 'booking') {
        const { res, data } = await apiFetch(`/api/bookings/${encodeURIComponent(editCtx.id)}`, {
          method: 'PUT',
          body: JSON.stringify({
            title: $('edBkTitle')?.value || '',
            person: $('edBkPerson')?.value || '',
            date: $('edBkDate')?.value || '',
            start: $('edBkStart')?.value || '',
            end: $('edBkEnd')?.value || '',
            notes: $('edBkNotes')?.value || ''
          })
        });
        if (!res.ok) {
          setFeedback('editModalError', data.error || 'Update failed', 'err');
          return;
        }
        toast('Booking updated');
      } else {
        const { res, data } = await apiFetch(`/api/meetings/${encodeURIComponent(editCtx.id)}`, {
          method: 'PUT',
          body: JSON.stringify({
            title: $('edMtTitle')?.value || '',
            date: $('edMtDate')?.value || '',
            time: $('edMtTime')?.value || '',
            durationMin: Number($('edMtDur')?.value || 30),
            remindBeforeMin: Number($('edMtRem')?.value || 10),
            notes: $('edMtNotes')?.value || ''
          })
        });
        if (!res.ok) {
          setFeedback('editModalError', data.error || 'Update failed', 'err');
          return;
        }
        toast('Meeting updated');
      }

      closeEditModal();
      refreshState();
    });

    syncAdminView();
    refreshState();
    setInterval(refreshState, 5000);
    setInterval(() => renderLiveTimerCard(), 1000);
    setInterval(() => updateDeviceBadgeFromState(state), 2000);
    setInterval(renderAll, 30000);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
