/* DeskMate Pro — Animated UI Client (v3.1) */
(function () {
  'use strict';

  const COLOMBO_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
  const TOKEN_KEY = 'dm_admin_token_v2';
  const THEME_KEY = 'dm_theme_v2';
  const RING_CIRC = 2 * Math.PI * 92; // 578.05
  const OLED_CIRC = 2 * Math.PI * 13; // 81.68

  const MOUTH_PATHS = {
    FREE:     'M51 94 C61 104, 79 104, 89 94',
    OCCUPIED: 'M53 96 C63 99, 77 99, 87 96',
    AWAY:     'M57 96 C65 92, 75 100, 83 96',
    MEETING:  'M54 96 Q70 107 86 96',
    BLOCKED:  'M54 99 L86 99'
  };

  let state = null;
  let adminToken = safeGet(TOKEN_KEY) || '';
  let selectedAdminStatus = 'FREE';
  let activeTab = 'bookings';
  let editCtx = null;

  const $ = (id) => document.getElementById(id);

  function safeGet(k) {
    try { return localStorage.getItem(k); } catch (_) { return null; }
  }
  function safeSet(k, v) {
    try { localStorage.setItem(k, v); } catch (_) {}
  }
  function safeDel(k) {
    try { localStorage.removeItem(k); } catch (_) {}
  }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function colomboNow() {
    const nowMs = Date.now();
    const d = new Date(nowMs + COLOMBO_OFFSET_MS);
    const y = d.getUTCFullYear();
    const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    const h = d.getUTCHours();
    const mi = d.getUTCMinutes();
    const s = d.getUTCSeconds();
    return {
      epochSec: Math.floor(nowMs / 1000),
      date: `${y}-${mo}-${day}`,
      hm: `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`,
      hms: `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${String(s).padStart(2, '0')}`,
      minutes: h * 60 + mi,
      labelDate: d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' })
    };
  }

  function toMin(hm) {
    if (typeof hm !== 'string' || hm.indexOf(':') === -1) return -1;
    const [h, m] = hm.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return -1;
    return h * 60 + m;
  }

  function minToHm(total) {
    const c = Math.max(0, Math.min(23 * 60 + 59, Math.round(total)));
    return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`;
  }

  function ymdHmToEpoch(ymd, hm) {
    if (!ymd || !hm) return 0;
    const [y, mo, d] = ymd.split('-').map(Number);
    const [h, mi] = hm.split(':').map(Number);
    if (![y, mo, d, h, mi].every(Number.isFinite)) return 0;
    return Math.floor(Date.UTC(y, mo - 1, d, h, mi, 0) / 1000) - (5 * 3600 + 30 * 60);
  }

  function fmtCountdown(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function fmtShortRing(sec) {
    sec = Math.max(0, Math.floor(sec));
    if (sec < 60) return `${sec}s`;
    if (sec < 3600) return `${Math.ceil(sec / 60)}m`;
    return `${Math.min(99, Math.floor(sec / 3600))}h`;
  }

  function fmtAgo(iso) {
    if (!iso) return 'Never';
    const ms = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(ms) || ms < 0) return 'Just now';
    const sec = Math.floor(ms / 1000);
    if (sec < 5) return 'Just now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    return `${Math.floor(min / 60)}h ago`;
  }

  function toast(msg, isErr) {
    const host = $('toastHost');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast' + (isErr ? ' err' : '');
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateY(8px)'; el.style.transition = 'all 0.25s'; }, 2900);
    setTimeout(() => el.remove(), 3200);
  }

  async function api(path, opts = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (opts.auth && adminToken) headers.Authorization = 'Bearer ' + adminToken;
    const resp = await fetch(path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store'
    });
    const data = await resp.json().catch(() => ({ ok: false, error: 'Bad server response' }));
    if (resp.status === 401 && opts.auth) {
      adminToken = '';
      safeDel(TOKEN_KEY);
      syncAdminUi();
    }
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  /* ---------- Theme ---------- */
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    safeSet(THEME_KEY, t);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t === 'dark' ? '#0c0f10' : '#f1f5f3');
  }

  /* ---------- Mascot Blinking, Mouse Tracking & Click Boop ---------- */
  function initMascot() {
    const stage = $('heroMascot');
    const eyes = $('faceEyesGroup');
    if (stage) {
      stage.addEventListener('click', () => {
        stage.classList.remove('boop');
        void stage.offsetWidth;
        stage.classList.add('boop');
        setTimeout(() => stage.classList.remove('boop'), 550);
      });

      const blinkLoop = () => {
        const wait = 2600 + Math.random() * 2800;
        setTimeout(() => {
          stage.classList.add('blinking');
          setTimeout(() => stage.classList.remove('blinking'), 155);
          blinkLoop();
        }, wait);
      };
      blinkLoop();
    }

    window.addEventListener('pointermove', (e) => {
      if (!eyes || !stage) return;
      const st = document.documentElement.getAttribute('data-status');
      if (st === 'AWAY') return;
      const r = stage.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const dx = Math.max(-1, Math.min(1, (e.clientX - cx) / 260));
      const dy = Math.max(-1, Math.min(1, (e.clientY - cy) / 220));
      eyes.style.transform = `translate(${(dx * 5.2).toFixed(1)}px, ${(dy * 3.8).toFixed(1)}px)`;
    }, { passive: true });
  }

  /* ---------- Default Form Values ---------- */
  function seedFormDefaults() {
    const now = colomboNow();
    const startMin = Math.min(23 * 60, Math.ceil((now.minutes + 1) / 5) * 5);
    if ($('bkDate')) $('bkDate').value = now.date;
    if ($('bkStart')) $('bkStart').value = minToHm(startMin);
    if ($('bkEnd')) $('bkEnd').value = minToHm(Math.min(23 * 60 + 59, startMin + 60));
    if ($('mtDate')) $('mtDate').value = now.date;
    if ($('mtTime')) $('mtTime').value = minToHm(Math.min(23 * 60 + 50, startMin + 30));
    if ($('blDate')) $('blDate').value = now.date;
  }

  /* ---------- Compute Active & Next Slot Locally for Smooth 1s Ticks ---------- */
  function computeLive(st) {
    const now = colomboNow();
    const bookings = Array.isArray(st.bookings) ? st.bookings : [];
    const meetings = Array.isArray(st.meetings) ? st.meetings.map((m) => {
      const s = toMin(m.time);
      const dur = Math.max(5, Number(m.durationMin) || 30);
      const end = m.end || minToHm(s + dur);
      return Object.assign({}, m, { startMin: s, endMin: toMin(end), end });
    }) : [];
    const blocks = Array.isArray(st.blocks) ? st.blocks : [];

    const activeBlock = blocks.find((b) => (b.recurringDaily || b.date === now.date) && now.minutes >= toMin(b.start) && now.minutes < toMin(b.end));
    const activeMeeting = meetings.find((m) => m.date === now.date && now.minutes >= m.startMin && now.minutes < m.endMin);
    const activeBooking = bookings.find((bk) => bk.date === now.date && now.minutes >= toMin(bk.start) && now.minutes < toMin(bk.end));

    const upcoming = [];
    for (const m of meetings) {
      const sEp = ymdHmToEpoch(m.date, m.time);
      if (sEp > now.epochSec) upcoming.push({ kind: 'meeting', title: m.title, start: m.time, end: m.end, date: m.date, startEp: sEp, endEp: ymdHmToEpoch(m.date, m.end) });
    }
    for (const bk of bookings) {
      const sEp = ymdHmToEpoch(bk.date, bk.start);
      if (sEp > now.epochSec) upcoming.push({ kind: 'booking', title: `${bk.person || ''} — ${bk.title || ''}`.trim(), start: bk.start, end: bk.end, date: bk.date, startEp: sEp, endEp: ymdHmToEpoch(bk.date, bk.end) });
    }
    upcoming.sort((a, b) => a.startEp - b.startEp);
    const next = upcoming[0] || null;

    let active = null;
    if (activeBlock) {
      const d = activeBlock.recurringDaily ? now.date : activeBlock.date;
      active = { kind: 'block', title: activeBlock.title, sub: activeBlock.reason || 'Blocked by admin', startEp: ymdHmToEpoch(d, activeBlock.start), endEp: ymdHmToEpoch(d, activeBlock.end) };
    } else if (activeMeeting) {
      active = { kind: 'meeting', title: activeMeeting.title, sub: `${activeMeeting.time} – ${activeMeeting.end}`, startEp: ymdHmToEpoch(activeMeeting.date, activeMeeting.time), endEp: ymdHmToEpoch(activeMeeting.date, activeMeeting.end) };
    } else if (activeBooking) {
      active = { kind: 'booking', title: activeBooking.person ? `${activeBooking.person}` : activeBooking.title, sub: `${activeBooking.title} · ${activeBooking.start} – ${activeBooking.end}`, startEp: ymdHmToEpoch(activeBooking.date, activeBooking.start), endEp: ymdHmToEpoch(activeBooking.date, activeBooking.end) };
    }
    return { now, active, next };
  }

  /* ---------- Render Hero, Mascot, OLED Twin & Clocks ---------- */
  function renderLiveHeader() {
    const now = colomboNow();
    if ($('liveClock')) $('liveClock').textContent = now.hms;
    if ($('liveDate')) $('liveDate').textContent = `${now.labelDate} · Colombo`;
    if ($('oledTime')) $('oledTime').textContent = now.hm;

    if (!state) return;

    const eff = String(state.effectiveStatus || state.deskStatus || 'FREE').toUpperCase();
    document.documentElement.setAttribute('data-status', eff);

    const mouth = $('faceMouth');
    if (mouth) mouth.setAttribute('d', MOUTH_PATHS[eff] || MOUTH_PATHS.FREE);

    const { active, next } = computeLive(state);
    if ($('heroStatusLabel')) $('heroStatusLabel').textContent = eff;

    const headlines = {
      FREE: 'Desk is Free',
      OCCUPIED: active ? active.title : (state.currentUser || 'Desk Occupied'),
      AWAY: 'Temporarily Away',
      MEETING: active ? active.title : 'In a Meeting',
      BLOCKED: active ? active.title : 'Desk Blocked'
    };
    const subs = {
      FREE: 'Available right now — reserve a slot or press B1 on the desk.',
      OCCUPIED: active ? active.sub : (state.statusNote || 'Currently checked in at desk.'),
      AWAY: state.statusNote || 'Stepped out briefly — press B1 on return.',
      MEETING: active ? active.sub : (state.statusNote || 'Meeting in progress.'),
      BLOCKED: active ? active.sub : (state.statusNote || 'Unavailable.')
    };
    if ($('heroHeadline')) $('heroHeadline').textContent = headlines[eff] || eff;
    if ($('heroSubtitle')) $('heroSubtitle').textContent = subs[eff] || '';

    // Countdown Ring & OLED Mirror
    let ringProg = 1;
    let ringTxt = 'OK';
    const timerWrap = $('heroTimerWrap');
    if (active && active.endEp > now.epochSec) {
      const rem = active.endEp - now.epochSec;
      const tot = Math.max(60, active.endEp - active.startEp);
      ringProg = Math.min(1, Math.max(0, rem / tot));
      ringTxt = fmtShortRing(rem);
      timerWrap.classList.remove('hidden');
      $('heroCountdownLabel').textContent = eff === 'AWAY' ? 'Slot left' : 'Remaining';
      $('heroCountdown').textContent = fmtCountdown(rem);
    } else if (eff === 'FREE' && next && next.startEp > now.epochSec) {
      const wait = next.startEp - now.epochSec;
      const win = wait <= 3600 ? 3600 : (wait <= 43200 ? 43200 : 86400);
      ringProg = Math.min(1, Math.max(0, 1 - wait / win));
      ringTxt = fmtShortRing(wait);
      timerWrap.classList.remove('hidden');
      $('heroCountdownLabel').textContent = 'Next in';
      $('heroCountdown').textContent = fmtCountdown(wait);
    } else {
      timerWrap.classList.add('hidden');
    }

    const faceRing = $('faceRingProgress');
    if (faceRing) faceRing.style.strokeDashoffset = String(RING_CIRC * (1 - ringProg));
    const oledArc = $('oledRingArc');
    if (oledArc) oledArc.style.strokeDashoffset = String(OLED_CIRC * (1 - ringProg));
    if ($('oledRingTxt')) $('oledRingTxt').textContent = eff === 'AWAY' ? 'OUT' : ringTxt;

    // Next slot text
    if ($('heroNextText')) {
      if (next) {
        const dayTag = next.date === now.date ? '' : `${next.date} `;
        $('heroNextText').textContent = `${dayTag}${next.start} — ${next.title}`;
      } else {
        $('heroNextText').textContent = 'No upcoming events scheduled';
      }
    }

    // Device heartbeat status
    const syncMs = state.lastDeviceSync ? (Date.now() - new Date(state.lastDeviceSync).getTime()) : Infinity;
    const online = Number.isFinite(syncMs) && syncMs < 45000;
    const pill = $('devicePill');
    if (pill) {
      pill.classList.toggle('online', online);
      pill.classList.toggle('offline', !online);
    }
    if ($('devicePillText')) $('devicePillText').textContent = online ? 'Device Online' : 'Device Offline';
    if ($('oledConn')) $('oledConn').textContent = online ? 'CLOUD' : 'WAIT';
    if ($('oledL1')) $('oledL1').textContent = state.oledLine1 || eff;
    if ($('oledL2')) $('oledL2').textContent = state.oledLine2 || 'Available now';
    if ($('oledL3')) $('oledL3').textContent = state.oledLine3 || 'No events';
    if ($('oledFooter')) {
      $('oledFooter').textContent = (eff === 'FREE') ? 'B1:BOOK   HOLD B1:1H' : (eff === 'AWAY' ? 'B1:BACK     B2:END?' : 'B1:TMP OUT  B2:END?');
    }

    // Hardware LEDs mirror
    const ledG = $('ledGreenDot');
    const ledR = $('ledRedDot');
    if (ledG && ledR) {
      const gOn = online && (eff === 'FREE' || eff === 'AWAY');
      const rOn = online && (eff !== 'FREE');
      ledG.className = 'hw-led green' + (gOn ? ' on' : '');
      ledR.className = 'hw-led red' + (rOn ? ' on' : '') + (online && eff === 'AWAY' ? ' blink' : (!online ? ' blink on' : ''));
    }

    const di = state.deviceInfo;
    if ($('deviceMetaLine')) {
      $('deviceMetaLine').textContent = di
        ? `${di.fw || 'ESP32'} · ${di.rssi != null ? di.rssi + ' dBm' : '—'} · ${fmtAgo(state.lastDeviceSync)}`
        : 'Waiting for hardware heartbeat…';
    }
    if ($('kpiSyncAgo')) $('kpiSyncAgo').textContent = fmtAgo(state.lastDeviceSync);
  }

  /* ---------- Render Lists & Reminder ---------- */
  function renderLists() {
    if (!state) return;
    const now = colomboNow();
    const isAdmin = Boolean(adminToken);

    // KPIs
    $('kpiBookings').textContent = (state.bookings || []).length;
    $('kpiMeetings').textContent = (state.meetings || []).length;
    $('kpiBlocks').textContent = (state.blocks || []).length;

    // Reminder banner
    const rem = state.pendingReminder;
    if (rem) {
      $('reminderBanner').classList.remove('hidden');
      $('reminderText').textContent = `${rem.title} at ${rem.time} (${rem.durationMin || 30} min)`;
    } else {
      $('reminderBanner').classList.add('hidden');
    }

    // Bookings
    const bList = (state.bookings || []).slice().sort((a, b) => (`${a.date}${a.start}`).localeCompare(`${b.date}${b.start}`));
    $('bookingsList').innerHTML = bList.length ? bList.map((bk) => {
      const live = bk.date === now.date && now.minutes >= toMin(bk.start) && now.minutes < toMin(bk.end);
      return `<div class="item-card${live ? ' is-live' : ''}">
        <div class="item-main">
          <div class="item-title">
            ${esc(bk.title)}
            ${live ? '<span class="badge">LIVE</span>' : ''}
            ${bk.endedEarly ? '<span class="badge ended">ENDED EARLY</span>' : ''}
          </div>
          <div class="item-meta">${esc(bk.date)} · ${esc(bk.start)}–${esc(bk.end)} · ${esc(bk.person)}</div>
          ${bk.notes ? `<div class="item-note">${esc(bk.notes)}</div>` : ''}
        </div>
        ${isAdmin ? `<div class="item-actions">
          <button class="item-btn" data-edit="booking" data-id="${esc(bk.id)}">Edit</button>
          <button class="item-btn del" data-del="booking" data-id="${esc(bk.id)}">Delete</button>
        </div>` : ''}
      </div>`;
    }).join('') : `<div class="empty-state">No desk bookings yet. Grab a quick slot above!</div>`;

    // Meetings
    const mList = (state.meetings || []).slice().sort((a, b) => (`${a.date}${a.time}`).localeCompare(`${b.date}${b.time}`));
    $('meetingsList').innerHTML = mList.length ? mList.map((mt) => {
      const end = mt.end || minToHm(toMin(mt.time) + (Number(mt.durationMin) || 30));
      const live = mt.date === now.date && now.minutes >= toMin(mt.time) && now.minutes < toMin(end);
      return `<div class="item-card${live ? ' is-live' : ''}">
        <div class="item-main">
          <div class="item-title">
            ${esc(mt.title)}
            ${live ? '<span class="badge">LIVE</span>' : ''}
            ${mt.endedEarly ? '<span class="badge ended">ENDED</span>' : ''}
          </div>
          <div class="item-meta">${esc(mt.date)} · ${esc(mt.time)}–${esc(end)} (${esc(mt.durationMin || 30)}m) · Remind ${esc(mt.remindBeforeMin ?? 10)}m before</div>
          ${mt.notes ? `<div class="item-note">${esc(mt.notes)}</div>` : ''}
        </div>
        ${isAdmin ? `<div class="item-actions">
          <button class="item-btn" data-edit="meeting" data-id="${esc(mt.id)}">Edit</button>
          <button class="item-btn del" data-del="meeting" data-id="${esc(mt.id)}">Delete</button>
        </div>` : ''}
      </div>`;
    }).join('') : `<div class="empty-state">No meetings scheduled yet.</div>`;

    // Blocks
    const blList = state.blocks || [];
    const blHtml = blList.length ? blList.map((b) => `
      <div class="item-card">
        <div class="item-main">
          <div class="item-title">${esc(b.title)} ${b.recurringDaily ? '<span class="badge">DAILY</span>' : ''}</div>
          <div class="item-meta">${b.recurringDaily ? 'Every day' : esc(b.date)} · ${esc(b.start)}–${esc(b.end)}</div>
          ${b.reason ? `<div class="item-note">${esc(b.reason)}</div>` : ''}
        </div>
        ${isAdmin ? `<div class="item-actions">
          <button class="item-btn del" data-del="block" data-id="${esc(b.id)}">Remove</button>
        </div>` : ''}
      </div>`).join('') : `<div class="empty-state">No admin time blocks configured.</div>`;
    $('blocksList').innerHTML = blHtml;
    if ($('admBlocksList')) $('admBlocksList').innerHTML = isAdmin ? blHtml : '';

    // Highlight active status in Admin panel
    selectedAdminStatus = state.deskStatus || 'FREE';
    document.querySelectorAll('.status-pick').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.status === selectedAdminStatus);
    });
    if ($('admCurrentUser') && document.activeElement !== $('admCurrentUser')) $('admCurrentUser').value = state.currentUser || '';
    if ($('admStatusNote') && document.activeElement !== $('admStatusNote')) $('admStatusNote').value = state.statusNote || '';
  }

  function syncAdminUi() {
    const logged = Boolean(adminToken);
    $('adminBadge').textContent = logged ? 'Admin ✓' : 'Admin';
    $('adminOpenBtn').classList.toggle('logged-in', logged);
    $('adminLoginView').classList.toggle('hidden', logged);
    $('adminPanelView').classList.toggle('hidden', !logged);
    $('sessionQuickRow').classList.toggle('hidden', !logged);
    if (state) renderLists();
  }

  async function refreshState(silent = true) {
    try {
      const data = await api('/api/state?_t=' + Date.now());
      state = data;
      renderLiveHeader();
      renderLists();
      if (!silent) toast('Refreshed live state');
    } catch (e) {
      if (!silent) toast(e.message, true);
    }
  }

  /* ---------- Edit Modal ---------- */
  function openEdit(kind, id) {
    if (!state) return;
    const item = kind === 'booking'
      ? (state.bookings || []).find((x) => x.id === id)
      : (state.meetings || []).find((x) => x.id === id);
    if (!item) return;
    editCtx = { kind, id };
    $('editModalTitle').textContent = kind === 'booking' ? 'Edit Booking' : 'Edit Meeting';
    $('editFields').innerHTML = kind === 'booking' ? `
      <label>Person <input name="person" value="${esc(item.person)}" required /></label>
      <label>Title <input name="title" value="${esc(item.title)}" required /></label>
      <div class="field-row three">
        <label>Date <input name="date" type="date" value="${esc(item.date)}" required /></label>
        <label>Start <input name="start" type="time" value="${esc(item.start)}" required /></label>
        <label>End <input name="end" type="time" value="${esc(item.end)}" required /></label>
      </div>
      <label>Notes <input name="notes" value="${esc(item.notes || '')}" /></label>
    ` : `
      <label>Title <input name="title" value="${esc(item.title)}" required /></label>
      <div class="field-row three">
        <label>Date <input name="date" type="date" value="${esc(item.date)}" required /></label>
        <label>Time <input name="time" type="time" value="${esc(item.time)}" required /></label>
        <label>Duration (min) <input name="durationMin" type="number" min="5" max="480" value="${esc(item.durationMin || 30)}" required /></label>
      </div>
      <label>Remind Before (min) <input name="remindBeforeMin" type="number" min="0" max="120" value="${esc(item.remindBeforeMin ?? 10)}" required /></label>
      <label>Notes <input name="notes" value="${esc(item.notes || '')}" /></label>
    `;
    $('editModal').classList.remove('hidden');
  }

  /* ---------- Event Wiring ---------- */
  function bindEvents() {
    $('themeToggle').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });

    $('refreshBtn').addEventListener('click', () => refreshState(false));

    // Quick duration pills
    document.querySelectorAll('.dur-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.dur-pill').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const mins = Number(btn.dataset.mins) || 60;
        const s = toMin($('bkStart').value);
        if (s >= 0) $('bkEnd').value = minToHm(Math.min(23 * 60 + 59, s + mins));
      });
    });

    // Tabs
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + activeTab));
      });
    });

    // Book desk form
    $('bookingForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('bkSubmitBtn');
      btn.disabled = true;
      try {
        await api('/api/bookings', {
          method: 'POST',
          body: {
            person: $('bkPerson').value.trim(),
            title: $('bkTitle').value.trim(),
            date: $('bkDate').value,
            start: $('bkStart').value,
            end: $('bkEnd').value,
            notes: $('bkNotes').value.trim()
          }
        });
        toast('Desk slot booked!');
        $('bkTitle').value = '';
        $('bkNotes').value = '';
        await refreshState(true);
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    // Schedule meeting form
    $('meetingForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('mtSubmitBtn');
      btn.disabled = true;
      try {
        await api('/api/meetings', {
          method: 'POST',
          body: {
            title: $('mtTitle').value.trim(),
            date: $('mtDate').value,
            time: $('mtTime').value,
            durationMin: Number($('mtDuration').value) || 30,
            remindBeforeMin: Number($('mtRemind').value) || 10,
            notes: $('mtNotes').value.trim()
          }
        });
        toast('Meeting reminder added!');
        $('mtTitle').value = '';
        $('mtNotes').value = '';
        await refreshState(true);
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    // Modal open/close
    $('adminOpenBtn').addEventListener('click', () => {
      syncAdminUi();
      $('adminModal').classList.remove('hidden');
    });
    $('adminCloseBtn').addEventListener('click', () => $('adminModal').classList.add('hidden'));
    $('editCloseBtn').addEventListener('click', () => $('editModal').classList.add('hidden'));
    $('editCancelBtn').addEventListener('click', () => $('editModal').classList.add('hidden'));
    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', () => $(bd.dataset.close).classList.add('hidden'));
    });

    // Admin login
    $('adminLoginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('adminLoginErr').classList.add('hidden');
      try {
        const res = await api('/api/admin/login', {
          method: 'POST',
          body: { username: $('adminUser').value.trim(), password: $('adminPass').value }
        });
        adminToken = res.token;
        safeSet(TOKEN_KEY, adminToken);
        $('adminPass').value = '';
        syncAdminUi();
        toast('Signed in as Admin');
      } catch (err) {
        $('adminLoginErr').textContent = err.message;
        $('adminLoginErr').classList.remove('hidden');
      }
    });

    $('adminLogoutBtn').addEventListener('click', () => {
      adminToken = '';
      safeDel(TOKEN_KEY);
      syncAdminUi();
      $('adminModal').classList.add('hidden');
      toast('Signed out');
    });

    // Status override
    document.querySelectorAll('.status-pick').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedAdminStatus = btn.dataset.status;
        document.querySelectorAll('.status-pick').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });

    $('admSaveStatusBtn').addEventListener('click', async () => {
      try {
        await api('/api/admin/status', {
          method: 'POST',
          auth: true,
          body: {
            deskStatus: selectedAdminStatus,
            currentUser: $('admCurrentUser').value.trim(),
            statusNote: $('admStatusNote').value.trim()
          }
        });
        toast(`Status updated to ${selectedAdminStatus}`);
        await refreshState(true);
      } catch (err) {
        toast(err.message, true);
      }
    });

    // Remote Session Actions (works from Hero quick bar & Admin modal)
    document.querySelectorAll('.session-act').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.action;
        try {
          await api('/api/admin/session-action', {
            method: 'POST',
            auth: true,
            body: { action }
          });
          toast(`Action sent: ${action.replace('_', ' ')}`);
          await refreshState(true);
        } catch (err) {
          toast(err.message, true);
        }
      });
    });

    // Buzzer alerts
    document.querySelectorAll('.buzz-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api('/api/admin/buzzer', {
            method: 'POST',
            auth: true,
            body: { pattern: btn.dataset.pattern }
          });
          toast(`Buzzer: ${btn.dataset.pattern}`);
        } catch (err) {
          toast(err.message, true);
        }
      });
    });

    // Admin Time Blocks
    $('blRecurring').addEventListener('change', () => {
      $('blDateWrap').style.opacity = $('blRecurring').checked ? '0.4' : '1';
      $('blDate').disabled = $('blRecurring').checked;
    });

    $('blockForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/blocks', {
          method: 'POST',
          auth: true,
          body: {
            title: $('blTitle').value.trim(),
            reason: $('blReason').value.trim(),
            recurringDaily: $('blRecurring').checked,
            date: $('blDate').value,
            start: $('blStart').value,
            end: $('blEnd').value
          }
        });
        $('blTitle').value = '';
        $('blReason').value = '';
        toast('Time block added');
        await refreshState(true);
      } catch (err) {
        toast(err.message, true);
      }
    });

    // Delegated Edit / Delete buttons
    document.body.addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) {
        openEdit(editBtn.dataset.edit, editBtn.dataset.id);
        return;
      }
      const delBtn = e.target.closest('[data-del]');
      if (delBtn) {
        const kind = delBtn.dataset.del;
        const id = delBtn.dataset.id;
        if (!confirm(`Delete this ${kind}?`)) return;
        const url = kind === 'booking'
          ? `/api/bookings/${encodeURIComponent(id)}`
          : kind === 'meeting'
            ? `/api/meetings/${encodeURIComponent(id)}`
            : `/api/admin/blocks/${encodeURIComponent(id)}`;
        try {
          await api(url, { method: 'DELETE', auth: true });
          toast(`${kind} deleted`);
          await refreshState(true);
        } catch (err) {
          toast(err.message, true);
        }
      }
    });

    // Save Edit Modal
    $('editForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!editCtx) return;
      const fd = new FormData(e.target);
      const body = Object.fromEntries(fd.entries());
      if (editCtx.kind === 'meeting') {
        body.durationMin = Number(body.durationMin) || 30;
        body.remindBeforeMin = Number(body.remindBeforeMin) || 10;
      }
      const url = editCtx.kind === 'booking'
        ? `/api/bookings/${encodeURIComponent(editCtx.id)}`
        : `/api/meetings/${encodeURIComponent(editCtx.id)}`;
      try {
        await api(url, { method: 'PUT', auth: true, body });
        $('editModal').classList.add('hidden');
        toast('Changes saved');
        await refreshState(true);
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  /* ---------- Init ---------- */
  applyTheme(safeGet(THEME_KEY) || 'dark');
  seedFormDefaults();
  initMascot();
  bindEvents();
  syncAdminUi();
  refreshState(true);
  setInterval(renderLiveHeader, 1000);
  setInterval(() => refreshState(true), 5000);
})();
