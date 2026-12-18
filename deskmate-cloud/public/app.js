/* DeskMate PRO — Full Client with Calendar, OLED Mirror, Green/Blue LEDs & PDF/Excel Export */
(function () {
  'use strict';

  const COLOMBO_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
  const TOKEN_KEY = 'dm_admin_token_v2';
  const THEME_KEY = 'dm_theme_v2';
  const RING_CIRC = 2 * Math.PI * 92;
  const OLED_CIRC = 2 * Math.PI * 13;
  const VALID_TABS = ['overview', 'book', 'calendar', 'schedule', 'admin'];

  const MOUTH_PATHS = {
    FREE:     'M51 94 C61 104, 79 104, 89 94',
    OCCUPIED: 'M53 96 C63 99, 77 99, 87 96',
    AWAY:     'M57 96 C65 92, 75 100, 83 96',
    MEETING:  'M54 96 Q70 107 86 96',
    BLOCKED:  'M54 99 L86 99'
  };

  const SCENARIO_SVGS = {
    FREE: {
      label: 'Desk Free & Ready',
      desc: 'Green LED steady ON, Blue LED OFF. Press B1 on device for walk-up booking.',
      svg: `<svg viewBox="0 0 48 48" fill="none" class="anim-pulse">
        <circle cx="24" cy="24" r="18" stroke="#34f596" stroke-width="3" opacity="0.35"/>
        <path d="M16 24.5l5.5 5.5 11-11.5" stroke="#34f596" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>`
    },
    ARRIVE: {
      label: 'Waiting for Arrival (B1)',
      desc: 'Green LED slow blink, Blue LED OFF. Tap B1 on the desk unit to check in.',
      svg: `<svg viewBox="0 0 48 48" fill="none" class="anim-bounce">
        <path d="M24 8v24M14 23l10 10 10-10" stroke="#34f596" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M12 40h24" stroke="#34f596" stroke-width="3" stroke-linecap="round" opacity="0.5"/>
      </svg>`
    },
    OCCUPIED: {
      label: 'Checked In / Occupied',
      desc: 'Green LED OFF, Blue LED steady ON. Active countdown ring shown on OLED.',
      svg: `<svg viewBox="0 0 48 48" fill="none" class="anim-pulse">
        <rect x="8" y="12" width="32" height="20" rx="4" stroke="#2f8dff" stroke-width="3"/>
        <path d="M18 38h12M24 32v6" stroke="#2f8dff" stroke-width="3" stroke-linecap="round"/>
        <circle cx="24" cy="22" r="4" fill="#34f596"/>
      </svg>`
    },
    AWAY: {
      label: 'Temporarily Out',
      desc: 'Green LED ON, Blue LED fast blink. Press B1 upon return to resume slot.',
      svg: `<svg viewBox="0 0 48 48" fill="none">
        <path d="M19 14c0-3 3-3 3-6" stroke="#fbbf24" stroke-width="2.6" stroke-linecap="round" class="anim-steam"/>
        <path d="M27 14c0-3 3-3 3-6" stroke="#fbbf24" stroke-width="2.6" stroke-linecap="round" class="anim-steam d2"/>
        <path d="M11 20h21v12a8 8 0 0 1-8 8h-5a8 8 0 0 1-8-8V20z" stroke="#34f596" stroke-width="3"/>
        <path d="M32 23h3a4 4 0 0 1 0 8h-3" stroke="#34f596" stroke-width="3" stroke-linecap="round"/>
      </svg>`
    },
    MEETING: {
      label: 'Meeting Active / Alert',
      desc: 'Green LED OFF, Blue LED steady ON. Buzzer alerts at start time.',
      svg: `<svg viewBox="0 0 48 48" fill="none" class="anim-swing">
        <path d="M24 7v4M14 31v-7a10 10 0 0 1 20 0v7l3 5H11l3-5z" stroke="#a78bfa" stroke-width="3" stroke-linejoin="round"/>
        <path d="M20 39a4 4 0 0 0 8 0" stroke="#34f596" stroke-width="3" stroke-linecap="round"/>
      </svg>`
    },
    BLOCKED: {
      label: 'Desk Blocked by Admin',
      desc: 'Green LED OFF, Blue LED steady ON. Walk-up and online bookings locked.',
      svg: `<svg viewBox="0 0 48 48" fill="none" class="anim-pulse">
        <rect x="11" y="21" width="26" height="19" rx="5" stroke="#fb923c" stroke-width="3"/>
        <path d="M16 21v-5a8 8 0 0 1 16 0v5" stroke="#fb923c" stroke-width="3" stroke-linecap="round"/>
        <circle cx="24" cy="30.5" r="2.8" fill="#34f596"/>
      </svg>`
    }
  };

  let state = null;
  let adminToken = safeGet(TOKEN_KEY) || '';
  let selectedAdminStatus = 'FREE';
  let activeTab = 'overview';
  let activeSubTab = 'bookings';
  let simMode = 'live';
  let editCtx = null;
  let calViewYear = null;
  let calViewMonth = null;
  let selectedCalDate = null;

  const $ = (id) => document.getElementById(id);

  function safeGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }
  function safeDel(k) { try { localStorage.removeItem(k); } catch (_) {} }

  function pad2(n) { return String(n).padStart(2, '0'); }
  function ymdOf(y, m, d) { return `${y}-${pad2(m + 1)}-${pad2(d)}`; }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function xmlEsc(str) {
    return String(str == null ? '' : str)
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function csvCell(val) {
    const s = String(val == null ? '' : val).replace(/\r?\n/g, ' ');
    return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function colomboNow() {
    const nowMs = Date.now();
    const d = new Date(nowMs + COLOMBO_OFFSET_MS);
    const y = d.getUTCFullYear();
    const mo = pad2(d.getUTCMonth() + 1);
    const day = pad2(d.getUTCDate());
    const h = d.getUTCHours();
    const mi = d.getUTCMinutes();
    const s = d.getUTCSeconds();
    return {
      epochSec: Math.floor(nowMs / 1000),
      year: y,
      month: d.getUTCMonth(),
      date: `${y}-${mo}-${day}`,
      hm: `${pad2(h)}:${pad2(mi)}`,
      hms: `${pad2(h)}:${pad2(mi)}:${pad2(s)}`,
      minutes: h * 60 + mi,
      labelDate: d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' }),
      fullStamp: `${y}-${mo}-${day} ${pad2(h)}:${pad2(mi)}:${pad2(s)} IST`
    };
  }

  function toMin(hm) {
    if (typeof hm !== 'string' || hm.indexOf(':') === -1) return -1;
    const [h, m] = hm.split(':').map(Number);
    return (Number.isFinite(h) && Number.isFinite(m)) ? h * 60 + m : -1;
  }

  function minToHm(total) {
    const c = Math.max(0, Math.min(23 * 60 + 59, Math.round(total)));
    return `${pad2(Math.floor(c / 60))}:${pad2(c % 60)}`;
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
    if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`;
    return `${pad2(m)}:${pad2(s)}`;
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

  function fmtUptime(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return '—';
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const s = Math.floor(n % 60);
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1200);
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
    if (!resp.ok || data.ok === false) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  /* ---------- Navigation & Theme ---------- */
  function switchTab(tab, updateHash = true) {
    if (!VALID_TABS.includes(tab)) tab = 'overview';
    activeTab = tab;
    document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-page').forEach((p) => p.classList.toggle('active', p.id === 'page-' + tab));
    if (updateHash) {
      try { history.replaceState(null, '', '#' + tab); } catch (_) {}
    }
    if (tab === 'admin') { syncAdminUi(); updateExportPreview(); }
    if (tab === 'book') renderBookBusyList();
    if (tab === 'calendar') renderCalendar();
    renderLive();
  }

  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    safeSet(THEME_KEY, t);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t === 'dark' ? '#0c0f10' : '#f1f5f3');
  }

  /* ---------- Animated Mascot ---------- */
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
        setTimeout(() => {
          stage.classList.add('blinking');
          setTimeout(() => stage.classList.remove('blinking'), 155);
          blinkLoop();
        }, 2600 + Math.random() * 2800);
      };
      blinkLoop();
    }

    window.addEventListener('pointermove', (e) => {
      if (!eyes || !stage) return;
      if (document.documentElement.getAttribute('data-status') === 'AWAY') return;
      const r = stage.getBoundingClientRect();
      if (!r.width) return;
      const dx = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / 260));
      const dy = Math.max(-1, Math.min(1, (e.clientY - (r.top + r.height / 2)) / 220));
      eyes.style.transform = `translate(${(dx * 5.2).toFixed(1)}px, ${(dy * 3.8).toFixed(1)}px)`;
    }, { passive: true });
  }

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
      active = { kind: 'block', id: activeBlock.id, title: activeBlock.title, sub: activeBlock.reason || 'Blocked by admin', startEp: ymdHmToEpoch(d, activeBlock.start), endEp: ymdHmToEpoch(d, activeBlock.end) };
    } else if (activeMeeting) {
      active = { kind: 'meeting', id: activeMeeting.id, title: activeMeeting.title, sub: `${activeMeeting.time} – ${activeMeeting.end}`, startEp: ymdHmToEpoch(activeMeeting.date, activeMeeting.time), endEp: ymdHmToEpoch(activeMeeting.date, activeMeeting.end) };
    } else if (activeBooking) {
      active = { kind: 'booking', id: activeBooking.id, title: activeBooking.person || activeBooking.title, sub: `${activeBooking.title} · ${activeBooking.start} – ${activeBooking.end}`, startEp: ymdHmToEpoch(activeBooking.date, activeBooking.start), endEp: ymdHmToEpoch(activeBooking.date, activeBooking.end) };
    }
    return { now, active, next };
  }

  /* ---------- Render Hero & Admin OLED Mirror ---------- */
  function renderLive() {
    const now = colomboNow();
    if ($('liveClock')) $('liveClock').textContent = now.hms;
    if ($('liveDate')) $('liveDate').textContent = `${now.labelDate} · Colombo`;
    if (!state) return;

    const eff = String(state.effectiveStatus || state.deskStatus || 'FREE').toUpperCase();
    document.documentElement.setAttribute('data-status', eff);

    const mouth = $('faceMouth');
    if (mouth) mouth.setAttribute('d', MOUTH_PATHS[eff] || MOUTH_PATHS.FREE);

    const { active, next } = computeLive(state);
    const ds = state.deviceSession || {};
    if ($('heroStatusLabel')) $('heroStatusLabel').textContent = eff;

    const headlines = {
      FREE: 'Desk is Free',
      OCCUPIED: active ? active.title : (state.currentUser || 'Desk Occupied'),
      AWAY: 'Temporarily Away',
      MEETING: active ? active.title : 'In a Meeting',
      BLOCKED: active ? active.title : 'Desk Blocked'
    };
    const subs = {
      FREE: 'Available right now — reserve a slot or press B1 on the desk unit.',
      OCCUPIED: active ? active.sub : (state.statusNote || 'Currently checked in at desk.'),
      AWAY: state.statusNote || 'Stepped out briefly — press B1 on return.',
      MEETING: active ? active.sub : (state.statusNote || 'Meeting in progress.'),
      BLOCKED: active ? active.sub : (state.statusNote || 'Unavailable.')
    };
    if ($('heroHeadline')) $('heroHeadline').textContent = headlines[eff] || eff;
    if ($('heroSubtitle')) $('heroSubtitle').textContent = subs[eff] || '';

    const metaRow = $('heroSessionMeta');
    if (metaRow) {
      const chips = [];
      if (active && active.kind === 'booking' && ds.arrived) chips.push('<span class="badge">ARRIVED (B1)</span>');
      if (ds.tempOut) chips.push('<span class="badge blue">TEMP OUT</span>');
      if (ds.tempOutCount > 0) chips.push(`<span class="badge ended">TEMP OUT ×${Number(ds.tempOutCount)}</span>`);
      metaRow.innerHTML = chips.join('');
      metaRow.classList.toggle('hidden', chips.length === 0);
    }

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

    if ($('faceRingProgress')) $('faceRingProgress').style.strokeDashoffset = String(RING_CIRC * (1 - ringProg));
    if ($('heroNextText')) {
      $('heroNextText').textContent = next
        ? `${next.date === now.date ? '' : next.date + ' '}${next.start} — ${next.title}`
        : 'No upcoming events scheduled';
    }

    const syncMs = state.lastDeviceSync ? (Date.now() - new Date(state.lastDeviceSync).getTime()) : Infinity;
    const online = Number.isFinite(syncMs) && syncMs < 45000;
    const pill = $('devicePill');
    if (pill) {
      pill.classList.toggle('online', online);
      pill.classList.toggle('offline', !online);
    }
    if ($('devicePillText')) $('devicePillText').textContent = online ? 'Device Online' : 'Device Offline';
    if ($('kpiSyncAgo')) $('kpiSyncAgo').textContent = fmtAgo(state.lastDeviceSync);

    renderOledMirror(now, eff, active, ds, online, ringProg, ringTxt);
  }

  function renderOledMirror(now, eff, active, ds, online, liveProg, liveRingTxt) {
    if (!$('oledScreen')) return;
    $('oledTime').textContent = now.hm;

    let scenario = 'FREE';
    let l1 = state.oledLine1 || eff;
    let l2 = state.oledLine2 || 'Available now';
    let l3 = state.oledLine3 || 'No events';
    let rProg = liveProg;
    let rTxt = eff === 'AWAY' ? 'OUT' : liveRingTxt;
    let footer = 'B1:BOOK   HOLD B1:1H';
    let gClass = 'hw-led green';
    let bClass = 'hw-led blue';
    let gText = 'OFF';
    let bText = 'OFF';
    let connText = online ? 'CLOUD' : 'WAIT';

    if (simMode !== 'live') {
      scenario = simMode;
      connText = 'PREVIEW';
      if (simMode === 'FREE') {
        l1 = 'DESK FREE'; l2 = 'Available now'; l3 = 'Next 14:00 Demo'; rProg = 1; rTxt = 'OK'; footer = 'B1:BOOK   HOLD B1:1H';
        gClass += ' on'; gText = 'ON';
      } else if (simMode === 'ARRIVE') {
        l1 = 'ARRIVE?'; l2 = 'Isuru Lab Work'; l3 = 'Left 58:12'; rProg = 0.85; rTxt = '58m'; footer = 'B1:ARRIVE  B2:END?';
        gClass += ' on blink-slow'; gText = 'BLINK';
      } else if (simMode === 'OCCUPIED') {
        l1 = 'IN DESK'; l2 = 'Isuru Lab Work'; l3 = 'Left 42:10'; rProg = 0.70; rTxt = '42m'; footer = 'B1:TMP OUT  B2:END?';
        bClass += ' on'; bText = 'ON';
      } else if (simMode === 'AWAY') {
        l1 = 'TEMP OUT'; l2 = 'Away 04:15'; l3 = 'Left 37:55'; rProg = 0.63; rTxt = 'OUT'; footer = 'B1:BACK     B2:END?';
        gClass += ' on'; bClass += ' on blink-fast'; gText = 'ON'; bText = 'FAST BLINK';
      } else if (simMode === 'MEETING') {
        l1 = 'MEETING'; l2 = 'Supervisor Sync'; l3 = 'Left 18:40'; rProg = 0.62; rTxt = '19m'; footer = 'B1:TMP OUT  B2:END?';
        bClass += ' on'; bText = 'ON';
      } else if (simMode === 'BLOCKED') {
        l1 = 'BLOCKED'; l2 = 'Lunch Break'; l3 = 'Left 25:00'; rProg = 0.42; rTxt = '25m'; footer = 'B2:SYNC STATE';
        bClass += ' on'; bText = 'ON';
      }
      $('previewModeBadge').textContent = 'PREVIEW: ' + simMode;
      $('previewModeBadge').className = 'badge blue';
    } else {
      const waitingArrive = Boolean(active && active.kind === 'booking' && !ds.arrived && eff !== 'AWAY');
      scenario = waitingArrive ? 'ARRIVE' : eff;
      footer = (eff === 'FREE') ? 'B1:BOOK   HOLD B1:1H'
             : (eff === 'BLOCKED') ? 'B2:SYNC STATE'
             : (eff === 'AWAY') ? 'B1:BACK     B2:END?'
             : waitingArrive ? 'B1:ARRIVE  B2:END?'
             : 'B1:TMP OUT  B2:END?';

      if (!online) { bClass += ' on blink-slow'; bText = 'BLINK'; }
      else if (waitingArrive) { gClass += ' on blink-slow'; gText = 'BLINK'; }
      else if (eff === 'FREE') { gClass += ' on'; gText = 'ON'; }
      else if (eff === 'AWAY') { gClass += ' on'; bClass += ' on blink-fast'; gText = 'ON'; bText = 'FAST BLINK'; }
      else { bClass += ' on'; bText = 'ON'; }

      $('previewModeBadge').textContent = online ? 'LIVE SYNC' : 'OFFLINE';
      $('previewModeBadge').className = online ? 'badge' : 'badge ended';
    }

    $('oledConn').textContent = connText;
    $('oledL1').textContent = l1;
    $('oledL2').textContent = l2;
    $('oledL3').textContent = l3;
    $('oledFooter').textContent = footer;
    $('oledRingArc').style.strokeDashoffset = String(OLED_CIRC * (1 - rProg));
    $('oledRingTxt').textContent = rTxt;
    $('ledGreenDot').className = gClass;
    $('ledBlueDot').className = bClass;
    $('ledGreenState').textContent = gText;
    $('ledBlueState').textContent = bText;

    const info = SCENARIO_SVGS[scenario] || SCENARIO_SVGS.FREE;
    if ($('oledAnimStage').dataset.sc !== scenario) {
      $('oledAnimStage').dataset.sc = scenario;
      $('oledAnimStage').innerHTML = info.svg;
    }
    $('oledAnimLabel').textContent = info.label;
    $('oledAnimDesc').textContent = info.desc;

    const di = state.deviceInfo || {};
    $('hwFw').textContent = di.fw || '—';
    $('hwIp').textContent = di.ip || '—';
    $('hwRssi').textContent = di.rssi != null ? `${di.rssi} dBm` : '—';
    $('hwUptime').textContent = fmtUptime(di.uptimeSec);
    $('hwSyncAgo').textContent = fmtAgo(state.lastDeviceSync);
    $('hwLastEvent').textContent = ds.lastEnded ? `Ended ${ds.lastEnded.kind}` : (ds.lastEventId ? ds.lastEventId.slice(0, 14) : 'None');
  }

  /* ---------- Lists ---------- */
  function buildBookingHtml(bk, now, showAdminBtns) {
    const live = bk.date === now.date && now.minutes >= toMin(bk.start) && now.minutes < toMin(bk.end);
    return `<div class="item-card${live ? ' is-live' : ''}">
      <div class="item-main">
        <div class="item-title">
          ${esc(bk.title)}
          <span class="badge blue">BOOKING</span>
          ${live ? '<span class="badge">LIVE</span>' : ''}
          ${bk.endedEarly ? '<span class="badge ended">ENDED EARLY</span>' : ''}
        </div>
        <div class="item-meta">${esc(bk.date)} · ${esc(bk.start)}–${esc(bk.end)} · ${esc(bk.person)}</div>
        ${bk.notes ? `<div class="item-note">${esc(bk.notes)}</div>` : ''}
      </div>
      ${showAdminBtns ? `<div class="item-actions">
        <button class="item-btn" data-edit="booking" data-id="${esc(bk.id)}">Edit</button>
        <button class="item-btn del" data-del="booking" data-id="${esc(bk.id)}">Delete</button>
      </div>` : ''}
    </div>`;
  }

  function buildMeetingHtml(mt, now, showAdminBtns) {
    const end = mt.end || minToHm(toMin(mt.time) + (Number(mt.durationMin) || 30));
    const live = mt.date === now.date && now.minutes >= toMin(mt.time) && now.minutes < toMin(end);
    return `<div class="item-card${live ? ' is-live' : ''}">
      <div class="item-main">
        <div class="item-title">
          ${esc(mt.title)}
          <span class="badge">MEETING</span>
          ${live ? '<span class="badge">LIVE</span>' : ''}
          ${mt.endedEarly ? '<span class="badge ended">ENDED</span>' : ''}
        </div>
        <div class="item-meta">${esc(mt.date)} · ${esc(mt.time)}–${esc(end)} (${esc(mt.durationMin || 30)}m) · Remind ${esc(mt.remindBeforeMin ?? 10)}m</div>
        ${mt.notes ? `<div class="item-note">${esc(mt.notes)}</div>` : ''}
      </div>
      ${showAdminBtns ? `<div class="item-actions">
        <button class="item-btn" data-edit="meeting" data-id="${esc(mt.id)}">Edit</button>
        <button class="item-btn del" data-del="meeting" data-id="${esc(mt.id)}">Delete</button>
      </div>` : ''}
    </div>`;
  }

  function buildBlockHtml(b, showAdminBtns) {
    return `<div class="item-card">
      <div class="item-main">
        <div class="item-title">
          ${esc(b.title)}
          ${b.recurringDaily ? '<span class="badge">DAILY</span>' : '<span class="badge ended">BLOCK</span>'}
        </div>
        <div class="item-meta">${b.recurringDaily ? 'Every day' : esc(b.date)} · ${esc(b.start)}–${esc(b.end)}</div>
        ${b.reason ? `<div class="item-note">${esc(b.reason)}</div>` : ''}
      </div>
      ${showAdminBtns ? `<div class="item-actions">
        <button class="item-btn del" data-del="block" data-id="${esc(b.id)}">Remove</button>
      </div>` : ''}
    </div>`;
  }

  function renderBookBusyList() {
    if (!state || !$('bookBusyList')) return;
    const targetDate = ($('bkDate') && $('bkDate').value) || colomboNow().date;
    if ($('bookBusyDateLabel')) $('bookBusyDateLabel').textContent = targetDate;

    const entries = [];
    (state.blocks || []).filter((b) => b.recurringDaily || b.date === targetDate).forEach((b) => {
      entries.push({ start: b.start, html: `<div class="item-card"><div class="item-main"><div class="item-title">${esc(b.title)} <span class="badge ended">BLOCKED</span></div><div class="item-meta">${esc(b.start)}–${esc(b.end)}</div></div></div>` });
    });
    (state.meetings || []).filter((m) => m.date === targetDate).forEach((m) => {
      const end = m.end || minToHm(toMin(m.time) + (Number(m.durationMin) || 30));
      entries.push({ start: m.time, html: `<div class="item-card"><div class="item-main"><div class="item-title">${esc(m.title)} <span class="badge">MEETING</span></div><div class="item-meta">${esc(m.time)}–${esc(end)}</div></div></div>` });
    });
    (state.bookings || []).filter((bk) => bk.date === targetDate).forEach((bk) => {
      entries.push({ start: bk.start, html: `<div class="item-card"><div class="item-main"><div class="item-title">${esc(bk.person)} — ${esc(bk.title)} <span class="badge blue">BOOKED</span></div><div class="item-meta">${esc(bk.start)}–${esc(bk.end)}</div></div></div>` });
    });
    entries.sort((a, b) => a.start.localeCompare(b.start));
    $('bookBusyList').innerHTML = entries.length
      ? entries.map((e) => e.html).join('')
      : `<div class="empty-state">All day is open on ${esc(targetDate)}.</div>`;
  }

  function renderLists() {
    if (!state) return;
    const now = colomboNow();
    const isAdmin = Boolean(adminToken);

    const bookings = (state.bookings || []).slice().sort((a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`));
    const meetings = (state.meetings || []).slice().sort((a, b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`));
    const blocks = state.blocks || [];

    $('kpiBookings').textContent = bookings.length;
    $('kpiMeetings').textContent = meetings.length;
    $('kpiBlocks').textContent = blocks.length;
    $('countBookings').textContent = bookings.length;
    $('countMeetings').textContent = meetings.length;
    $('countBlocks').textContent = blocks.length;

    const rem = state.pendingReminder;
    if (rem) {
      $('reminderBanner').classList.remove('hidden');
      $('reminderText').textContent = `${rem.title} at ${rem.time} (${rem.durationMin || 30} min)`;
    } else {
      $('reminderBanner').classList.add('hidden');
    }

    const todayItems = [];
    blocks.filter((b) => b.recurringDaily || b.date === now.date).forEach((b) => todayItems.push({ t: b.start, html: buildBlockHtml(b, false) }));
    meetings.filter((m) => m.date === now.date).forEach((m) => todayItems.push({ t: m.time, html: buildMeetingHtml(m, now, false) }));
    bookings.filter((bk) => bk.date === now.date).forEach((bk) => todayItems.push({ t: bk.start, html: buildBookingHtml(bk, now, false) }));
    todayItems.sort((a, b) => a.t.localeCompare(b.t));
    $('todayAgendaList').innerHTML = todayItems.length
      ? todayItems.map((x) => x.html).join('')
      : `<div class="empty-state">Clear schedule today — no bookings, meetings, or blocks yet.</div>`;

    $('bookingsList').innerHTML = bookings.length
      ? bookings.map((bk) => buildBookingHtml(bk, now, isAdmin)).join('')
      : `<div class="empty-state">No desk bookings yet. Head to Book to reserve a slot.</div>`;
    $('meetingsList').innerHTML = meetings.length
      ? meetings.map((mt) => buildMeetingHtml(mt, now, isAdmin)).join('')
      : `<div class="empty-state">No meetings scheduled yet.</div>`;
    $('blocksList').innerHTML = blocks.length
      ? blocks.map((b) => buildBlockHtml(b, isAdmin)).join('')
      : `<div class="empty-state">No admin time blocks configured.</div>`;

    if ($('admBlocksList')) $('admBlocksList').innerHTML = blocks.length ? blocks.map((b) => buildBlockHtml(b, true)).join('') : `<div class="empty-state">No blackout blocks set.</div>`;
    if ($('admBookingsList')) $('admBookingsList').innerHTML = bookings.length ? bookings.map((bk) => buildBookingHtml(bk, now, true)).join('') : `<div class="empty-state">No bookings.</div>`;
    if ($('admMeetingsList')) $('admMeetingsList').innerHTML = meetings.length ? meetings.map((mt) => buildMeetingHtml(mt, now, true)).join('') : `<div class="empty-state">No meetings.</div>`;

    selectedAdminStatus = state.deskStatus || 'FREE';
    document.querySelectorAll('.status-pick').forEach((btn) => btn.classList.toggle('active', btn.dataset.status === selectedAdminStatus));
    if ($('admCurrentUser') && document.activeElement !== $('admCurrentUser')) $('admCurrentUser').value = state.currentUser || '';
    if ($('admStatusNote') && document.activeElement !== $('admStatusNote')) $('admStatusNote').value = state.statusNote || '';

    renderBookBusyList();
    renderCalendar();
    updateExportPreview();
  }

  /* ---------- Calendar & .ics Export ---------- */
  function ensureCalInit() {
    const today = colomboNow().date;
    if (!selectedCalDate) selectedCalDate = today;
    if (calViewYear === null || calViewMonth === null) {
      const [y, m] = today.split('-').map(Number);
      calViewYear = y;
      calViewMonth = m - 1;
    }
  }

  function shiftCalMonth(delta) {
    ensureCalInit();
    const dt = new Date(Date.UTC(calViewYear, calViewMonth + delta, 1));
    calViewYear = dt.getUTCFullYear();
    calViewMonth = dt.getUTCMonth();
    renderCalendar();
  }

  function epochToIcsUtc(ep) {
    return new Date(ep * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  }

  function icsEsc(str) {
    return String(str == null ? '' : str)
      .replace(/\\/g, '\\\\')
      .replace(/\r?\n/g, '\\n')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,');
  }

  function exportIcs() {
    if (!state) { toast('No schedule loaded yet', true); return; }
    const bookings = state.bookings || [];
    const meetings = state.meetings || [];
    if (!bookings.length && !meetings.length) { toast('No bookings or meetings to export', true); return; }
    const stamp = epochToIcsUtc(Math.floor(Date.now() / 1000));
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//DeskMate PRO//Portal//EN', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:DeskMate PRO'];
    let count = 0;

    bookings.forEach((bk) => {
      const startEp = ymdHmToEpoch(bk.date, bk.start);
      let endEp = ymdHmToEpoch(bk.date, bk.end);
      if (!startEp) return;
      if (endEp <= startEp) endEp = startEp + 3600;
      lines.push('BEGIN:VEVENT', `UID:${icsEsc(bk.id || `${bk.date}-${bk.start}-bk`)}@deskmate-pro`, `DTSTAMP:${stamp}`, `DTSTART:${epochToIcsUtc(startEp)}`, `DTEND:${epochToIcsUtc(endEp)}`, `SUMMARY:${icsEsc(`[Desk] ${bk.person ? bk.person + ' - ' : ''}${bk.title || 'Booking'}`)}`, `DESCRIPTION:${icsEsc(bk.notes || 'Desk reservation')}`, 'END:VEVENT');
      count++;
    });

    meetings.forEach((mt) => {
      const startEp = ymdHmToEpoch(mt.date, mt.time);
      if (!startEp) return;
      const durMin = Math.max(5, Number(mt.durationMin) || 30);
      lines.push('BEGIN:VEVENT', `UID:${icsEsc(mt.id || `${mt.date}-${mt.time}-mt`)}@deskmate-pro`, `DTSTAMP:${stamp}`, `DTSTART:${epochToIcsUtc(startEp)}`, `DTEND:${epochToIcsUtc(startEp + durMin * 60)}`, `SUMMARY:${icsEsc(`[Meeting] ${mt.title || 'Meeting'}`)}`, `DESCRIPTION:${icsEsc(mt.notes || 'Scheduled meeting')}`, 'END:VEVENT');
      count++;
    });

    lines.push('END:VCALENDAR');
    triggerDownload(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar;charset=utf-8' }), 'deskmate-pro-schedule.ics');
    toast(`Exported ${count} event${count === 1 ? '' : 's'} to .ics`);
  }

  function renderCalDayPanel(now) {
    if (!$('calDayList')) return;
    ensureCalInit();
    const [sy, sm, sd] = selectedCalDate.split('-').map(Number);
    const dayLabel = new Date(Date.UTC(sy, sm - 1, sd)).toLocaleDateString('en-GB', {
      weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC'
    });
    if ($('calDayHeading')) $('calDayHeading').textContent = dayLabel;

    const isAdmin = Boolean(adminToken);
    const items = [];
    ((state && state.blocks) || []).filter((b) => b.recurringDaily || b.date === selectedCalDate).forEach((b) => {
      items.push({ t: b.start || '00:00', html: buildBlockHtml(b, isAdmin) });
    });
    ((state && state.meetings) || []).filter((m) => m.date === selectedCalDate).forEach((m) => {
      items.push({ t: m.time || '00:00', html: buildMeetingHtml(m, now, isAdmin) });
    });
    ((state && state.bookings) || []).filter((bk) => bk.date === selectedCalDate).forEach((bk) => {
      items.push({ t: bk.start || '00:00', html: buildBookingHtml(bk, now, isAdmin) });
    });
    items.sort((a, b) => a.t.localeCompare(b.t));

    if ($('calDayCount')) $('calDayCount').textContent = items.length ? `${items.length} scheduled item${items.length === 1 ? '' : 's'}` : 'Open all day';
    $('calDayList').innerHTML = items.length ? items.map((x) => x.html).join('') : `<div class="empty-state">No bookings, meetings, or blocks on ${esc(selectedCalDate)}.</div>`;
  }

  function renderCalendar() {
    if (!$('calGrid')) return;
    ensureCalInit();
    const now = colomboNow();
    const monthTitle = new Date(Date.UTC(calViewYear, calViewMonth, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    if ($('calMonthLabel')) $('calMonthLabel').textContent = monthTitle;

    const counts = {};
    const bump = (date, key) => {
      if (!date) return;
      if (!counts[date]) counts[date] = { bk: 0, mt: 0, bl: 0 };
      counts[date][key]++;
    };
    if (state) {
      (state.bookings || []).forEach((bk) => bump(bk.date, 'bk'));
      (state.meetings || []).forEach((m) => bump(m.date, 'mt'));
      (state.blocks || []).forEach((b) => { if (!b.recurringDaily && b.date) bump(b.date, 'bl'); });
    }

    const firstWeekday = new Date(Date.UTC(calViewYear, calViewMonth, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(calViewYear, calViewMonth + 1, 0)).getUTCDate();
    const totalCells = Math.ceil((firstWeekday + daysInMonth) / 7) * 7;

    let html = '';
    for (let i = 0; i < totalCells; i++) {
      const dt = new Date(Date.UTC(calViewYear, calViewMonth, 1 + i - firstWeekday));
      const ymd = ymdOf(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
      const outside = dt.getUTCMonth() !== calViewMonth;
      const c = counts[ymd];
      const pills = [];
      if (c) {
        if (c.bk) pills.push(`<span class="cal-pill bk" title="${c.bk} booking(s)">${c.bk}</span>`);
        if (c.mt) pills.push(`<span class="cal-pill mt" title="${c.mt} meeting(s)">${c.mt}</span>`);
        if (c.bl) pills.push(`<span class="cal-pill bl" title="${c.bl} block(s)">${c.bl}</span>`);
      }
      html += `<button type="button" class="cal-cell${outside ? ' is-outside' : ''}${ymd === now.date ? ' is-today' : ''}${ymd === selectedCalDate ? ' is-selected' : ''}" data-cal-date="${ymd}" aria-label="${ymd}">
        <span class="cal-num">${dt.getUTCDate()}</span>
        ${pills.length ? `<div class="cal-dots">${pills.join('')}</div>` : ''}
      </button>`;
    }
    $('calGrid').innerHTML = html;
    renderCalDayPanel(now);
  }

  /* ---------- Admin Reports & Export (PDF / Excel / CSV) ---------- */
  function deriveEventStatus(itemDate, startHm, endHm, endedEarly, now) {
    if (endedEarly) return 'Ended Early';
    const s = toMin(startHm);
    const e = toMin(endHm);
    if (itemDate === now.date && s >= 0 && e >= 0 && now.minutes >= s && now.minutes < e) return 'Live';
    if (itemDate < now.date || (itemDate === now.date && e >= 0 && now.minutes >= e)) return 'Completed';
    return 'Upcoming';
  }

  function getFilteredReportData() {
    const now = colomboNow();
    const scope = ($('expScope') && $('expScope').value) || 'all';
    const from = ($('expFrom') && $('expFrom').value) || '';
    const to = ($('expTo') && $('expTo').value) || '';
    const inRange = (d) => {
      if (!d) return !from && !to;
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    };

    const rawMeetings = ((state && state.meetings) || []).slice().sort((a, b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`));
    const rawBookings = ((state && state.bookings) || []).slice().sort((a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`));
    const rawBlocks = ((state && state.blocks) || []).slice().sort((a, b) => `${a.recurringDaily ? '0' : (a.date || '')}${a.start}`.localeCompare(`${b.recurringDaily ? '0' : (b.date || '')}${b.start}`));

    const meetings = (scope === 'all' || scope === 'meetings')
      ? rawMeetings.filter((m) => inRange(m.date)).map((m) => {
          const s = toMin(m.time);
          const dur = Math.max(5, Number(m.durationMin) || 30);
          const end = m.end || (s >= 0 ? minToHm(s + dur) : '');
          return {
            id: m.id || '',
            title: m.title || '',
            date: m.date || '',
            start: m.time || '',
            end,
            durationMin: dur,
            remindBeforeMin: Number(m.remindBeforeMin ?? 10),
            status: deriveEventStatus(m.date, m.time, end, Boolean(m.endedEarly), now),
            notes: m.notes || ''
          };
        })
      : [];

    const bookings = (scope === 'all' || scope === 'bookings')
      ? rawBookings.filter((bk) => inRange(bk.date)).map((bk) => {
          const s = toMin(bk.start);
          const e = toMin(bk.end);
          const dur = (s >= 0 && e > s) ? (e - s) : 0;
          return {
            id: bk.id || '',
            person: bk.person || '',
            title: bk.title || '',
            date: bk.date || '',
            start: bk.start || '',
            end: bk.end || '',
            durationMin: dur,
            status: deriveEventStatus(bk.date, bk.start, bk.end, Boolean(bk.endedEarly), now),
            notes: bk.notes || ''
          };
        })
      : [];

    const blocks = (scope === 'all' || scope === 'blocks')
      ? rawBlocks.filter((b) => b.recurringDaily || inRange(b.date)).map((b) => ({
          id: b.id || '',
          title: b.title || '',
          type: b.recurringDaily ? 'Daily Recurring' : 'Single Date',
          date: b.recurringDaily ? 'Every Day' : (b.date || ''),
          start: b.start || '',
          end: b.end || '',
          reason: b.reason || ''
        }))
      : [];

    const meetTotalMin = meetings.reduce((sum, m) => sum + m.durationMin, 0);
    const bookTotalMin = bookings.reduce((sum, b) => sum + b.durationMin, 0);
    const rangeLabel = (from || to) ? `${from || 'Start'} to ${to || 'Latest'}` : 'All Dates';
    return { now, scope, from, to, rangeLabel, meetings, bookings, blocks, meetTotalMin, bookTotalMin };
  }

  function updateExportPreview() {
    const badge = $('expPreviewStats');
    if (!badge) return;
    const d = getFilteredReportData();
    const parts = [];
    if (d.scope === 'all' || d.scope === 'meetings') parts.push(`${d.meetings.length} Meeting${d.meetings.length === 1 ? '' : 's'}`);
    if (d.scope === 'all' || d.scope === 'bookings') parts.push(`${d.bookings.length} Booking${d.bookings.length === 1 ? '' : 's'}`);
    if (d.scope === 'all' || d.scope === 'blocks') parts.push(`${d.blocks.length} Block${d.blocks.length === 1 ? '' : 's'}`);
    badge.textContent = parts.join(' · ');
  }

  function buildPrintReportHtml(d) {
    const logoSvg = `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="2" width="60" height="60" rx="16" fill="#0c0f10"/><rect x="8" y="8" width="48" height="48" rx="15" fill="#121617" stroke="#f8fafc" stroke-width="2.5"/><rect x="20" y="20" width="9" height="15" rx="4.5" fill="#34f596"/><rect x="35" y="20" width="9" height="15" rx="4.5" fill="#34f596"/><path d="M25 43c4.2 3.2 9.8 3.2 14 0" fill="none" stroke="#34f596" stroke-width="3.2" stroke-linecap="round"/></svg>`;
    const di = (state && state.deviceInfo) || {};
    const meetHrs = (d.meetTotalMin / 60).toFixed(1);
    const bookHrs = (d.bookTotalMin / 60).toFixed(1);

    const meetTable = (d.scope === 'all' || d.scope === 'meetings') ? `
      <div class="pr-section">
        <h2>Meetings (${d.meetings.length})</h2>
        ${d.meetings.length ? `<table class="pr-table">
          <thead><tr><th>Date</th><th>Time</th><th>Min</th><th>Meeting Title</th><th>Remind</th><th>Status</th><th>Notes</th></tr></thead>
          <tbody>${d.meetings.map((m) => `<tr>
            <td>${esc(m.date)}</td>
            <td>${esc(m.start)}–${esc(m.end)}</td>
            <td>${m.durationMin}</td>
            <td><strong>${esc(m.title)}</strong></td>
            <td>${m.remindBeforeMin}m</td>
            <td>${esc(m.status)}</td>
            <td>${esc(m.notes || '—')}</td>
          </tr>`).join('')}</tbody>
        </table>` : '<div class="pr-empty">No meetings match the selected filter.</div>'}
      </div>` : '';

    const bookTable = (d.scope === 'all' || d.scope === 'bookings') ? `
      <div class="pr-section">
        <h2>Desk Bookings (${d.bookings.length})</h2>
        ${d.bookings.length ? `<table class="pr-table">
          <thead><tr><th>Date</th><th>Time</th><th>Min</th><th>Person</th><th>Title</th><th>Status</th><th>Notes</th></tr></thead>
          <tbody>${d.bookings.map((b) => `<tr>
            <td>${esc(b.date)}</td>
            <td>${esc(b.start)}–${esc(b.end)}</td>
            <td>${b.durationMin}</td>
            <td><strong>${esc(b.person)}</strong></td>
            <td>${esc(b.title)}</td>
            <td>${esc(b.status)}</td>
            <td>${esc(b.notes || '—')}</td>
          </tr>`).join('')}</tbody>
        </table>` : '<div class="pr-empty">No desk bookings match the selected filter.</div>'}
      </div>` : '';

    const blockTable = (d.scope === 'all' || d.scope === 'blocks') ? `
      <div class="pr-section">
        <h2>Admin Blackout Blocks (${d.blocks.length})</h2>
        ${d.blocks.length ? `<table class="pr-table">
          <thead><tr><th>Type</th><th>Date</th><th>Time</th><th>Title</th><th>Reason</th></tr></thead>
          <tbody>${d.blocks.map((b) => `<tr>
            <td>${esc(b.type)}</td>
            <td>${esc(b.date)}</td>
            <td>${esc(b.start)}–${esc(b.end)}</td>
            <td><strong>${esc(b.title)}</strong></td>
            <td>${esc(b.reason || '—')}</td>
          </tr>`).join('')}</tbody>
        </table>` : '<div class="pr-empty">No time blocks match the selected filter.</div>'}
      </div>` : '';

    return `
      <div class="pr-header">
        <div class="pr-brand">
          ${logoSvg}
          <div>
            <h1 class="pr-title">DeskMate PRO — Schedule Report</h1>
            <p class="pr-sub">Meetings, Desk Reservations &amp; Blackout Summary</p>
          </div>
        </div>
        <div class="pr-meta">
          <div><strong>Range:</strong> ${esc(d.rangeLabel)}</div>
          <div><strong>Generated:</strong> ${esc(d.now.fullStamp)}</div>
          <div><strong>Desk Status:</strong> ${esc((state && state.effectiveStatus) || 'FREE')}</div>
        </div>
      </div>

      <div class="pr-kpis">
        <div class="pr-kpi"><span>Meetings</span><strong>${d.meetings.length}</strong></div>
        <div class="pr-kpi"><span>Meeting Hours</span><strong>${meetHrs} h</strong></div>
        <div class="pr-kpi"><span>Bookings</span><strong>${d.bookings.length}</strong></div>
        <div class="pr-kpi"><span>Booking Hours</span><strong>${bookHrs} h</strong></div>
        <div class="pr-kpi"><span>Time Blocks</span><strong>${d.blocks.length}</strong></div>
      </div>

      ${meetTable}
      ${bookTable}
      ${blockTable}

      <div class="pr-footer">
        <span>DeskMate PRO Admin Report · ESP32-C3 FW: ${esc(di.fw || 'N/A')} · IP: ${esc(di.ip || 'N/A')}</span>
        <span>Timezone: Asia/Colombo (UTC+5:30)</span>
      </div>`;
  }

  function printAdminPdf() {
    if (!adminToken) { toast('Admin sign-in required', true); return; }
    if (!state) { toast('Data not loaded yet', true); return; }
    const root = $('printReportRoot');
    if (!root) return;
    const d = getFilteredReportData();
    root.innerHTML = buildPrintReportHtml(d);
    document.body.classList.add('printing-admin-report');
    setTimeout(() => window.print(), 60);
  }

  function buildXmlSheet(sheetName, colWidths, headers, rows) {
    const cleanName = String(sheetName).replace(/[\\/?*[\]:]/g, '').slice(0, 31) || 'Sheet';
    const colsXml = colWidths.map((w) => `<Column ss:Width="${w}"/>`).join('');
    const headXml = `<Row ss:Height="22">${headers.map((h) => `<Cell ss:StyleID="Header"><Data ss:Type="String">${xmlEsc(h)}</Data></Cell>`).join('')}</Row>`;
    const bodyXml = rows.map((row) => `<Row>${row.map((val) => {
      const isNum = typeof val === 'number' && Number.isFinite(val);
      return `<Cell ss:StyleID="Cell"><Data ss:Type="${isNum ? 'Number' : 'String'}">${xmlEsc(val)}</Data></Cell>`;
    }).join('')}</Row>`).join('');
    return `<Worksheet ss:Name="${xmlEsc(cleanName)}"><Table>${colsXml}${headXml}${bodyXml}</Table></Worksheet>`;
  }

  function exportExcelWorkbook() {
    if (!adminToken) { toast('Admin sign-in required', true); return; }
    if (!state) { toast('Data not loaded yet', true); return; }
    const d = getFilteredReportData();
    const di = state.deviceInfo || {};

    const summaryRows = [
      ['Report', 'DeskMate PRO Schedule & Meeting Report'],
      ['Generated (Asia/Colombo)', d.now.fullStamp],
      ['Date Filter', d.rangeLabel],
      ['Scope', d.scope.toUpperCase()],
      ['Current Desk Status', state.effectiveStatus || state.deskStatus || 'FREE'],
      ['Total Meetings', d.meetings.length],
      ['Total Meeting Hours', Number((d.meetTotalMin / 60).toFixed(2))],
      ['Total Desk Bookings', d.bookings.length],
      ['Total Booking Hours', Number((d.bookTotalMin / 60).toFixed(2))],
      ['Total Time Blocks', d.blocks.length],
      ['ESP32-C3 Firmware', di.fw || 'N/A'],
      ['ESP32-C3 IP', di.ip || 'N/A'],
      ['Last Hardware Sync', state.lastDeviceSync || 'Never']
    ];

    const sheets = [buildXmlSheet('Summary', [200, 300], ['Metric', 'Value'], summaryRows)];
    if (d.scope === 'all' || d.scope === 'meetings') {
      sheets.push(buildXmlSheet(
        'Meetings',
        [100, 88, 60, 60, 68, 190, 82, 92, 220],
        ['ID', 'Date', 'Start', 'End', 'Dur (min)', 'Title', 'Remind (min)', 'Status', 'Notes'],
        d.meetings.map((m) => [m.id, m.date, m.start, m.end, m.durationMin, m.title, m.remindBeforeMin, m.status, m.notes])
      ));
    }
    if (d.scope === 'all' || d.scope === 'bookings') {
      sheets.push(buildXmlSheet(
        'Bookings',
        [100, 88, 60, 60, 68, 130, 180, 92, 220],
        ['ID', 'Date', 'Start', 'End', 'Dur (min)', 'Person', 'Title', 'Status', 'Notes'],
        d.bookings.map((b) => [b.id, b.date, b.start, b.end, b.durationMin, b.person, b.title, b.status, b.notes])
      ));
    }
    if (d.scope === 'all' || d.scope === 'blocks') {
      sheets.push(buildXmlSheet(
        'Time Blocks',
        [100, 110, 92, 60, 60, 180, 220],
        ['ID', 'Type', 'Date', 'Start', 'End', 'Title', 'Reason'],
        d.blocks.map((b) => [b.id, b.type, b.date, b.start, b.end, b.title, b.reason])
      ));
    }

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet" xmlns:x="urn:schemas-microsoft-com:office:excel">
 <Styles>
  <Style ss:ID="Default" ss:Name="Normal"><Font ss:FontName="Calibri" ss:Size="10"/></Style>
  <Style ss:ID="Header">
   <Font ss:Bold="1" ss:Color="#34F596" ss:FontName="Calibri" ss:Size="10"/>
   <Interior ss:Color="#0C0F10" ss:Pattern="Solid"/>
   <Alignment ss:Vertical="Center"/>
   <Borders><Border ss:Color="#34F596" ss:LineStyle="Continuous" ss:Position="Bottom" ss:Weight="1"/></Borders>
  </Style>
  <Style ss:ID="Cell">
   <Font ss:Color="#0F172A" ss:FontName="Calibri" ss:Size="10"/>
   <Alignment ss:Vertical="Center" ss:WrapText="1"/>
   <Borders>
    <Border ss:Color="#E2E8F0" ss:LineStyle="Continuous" ss:Position="Bottom" ss:Weight="1"/>
    <Border ss:Color="#E2E8F0" ss:LineStyle="Continuous" ss:Position="Right" ss:Weight="1"/>
   </Borders>
  </Style>
 </Styles>
 ${sheets.join('\n')}
</Workbook>`;

    const filename = `deskmate-pro-report-${d.now.date}.xls`;
    triggerDownload(new Blob([xml], { type: 'application/vnd.ms-excel;charset=utf-8' }), filename);
    toast(`Downloaded ${filename}`);
  }

  function exportCsvFile() {
    if (!adminToken) { toast('Admin sign-in required', true); return; }
    if (!state) { toast('Data not loaded yet', true); return; }
    const d = getFilteredReportData();
    const rows = [['Type', 'Date', 'Start', 'End', 'DurationMin', 'PersonOrRule', 'Title', 'RemindBeforeMin', 'Status', 'Notes']];

    d.meetings.forEach((m) => rows.push(['Meeting', m.date, m.start, m.end, m.durationMin, '', m.title, m.remindBeforeMin, m.status, m.notes]));
    d.bookings.forEach((b) => rows.push(['Booking', b.date, b.start, b.end, b.durationMin, b.person, b.title, '', b.status, b.notes]));
    d.blocks.forEach((b) => rows.push(['Time Block', b.date, b.start, b.end, '', b.type, b.title, '', 'Active', b.reason]));

    if (rows.length === 1) { toast('No records match this filter', true); return; }
    const csvText = '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
    const filename = `deskmate-pro-report-${d.now.date}.csv`;
    triggerDownload(new Blob([csvText], { type: 'text/csv;charset=utf-8' }), filename);
    toast(`Downloaded ${filename}`);
  }

  /* ---------- Admin Sync, Fetch & Edit Modal ---------- */
  function syncAdminUi() {
    const logged = Boolean(adminToken);
    if ($('adminNavBadge')) $('adminNavBadge').textContent = logged ? 'Admin ✓' : 'Admin';
    if ($('adminLoginCard')) $('adminLoginCard').classList.toggle('hidden', logged);
    if ($('adminConsole')) $('adminConsole').classList.toggle('hidden', !logged);
    if (state) renderLists();
  }

  async function refreshState(silent = true) {
    try {
      state = await api('/api/state?_t=' + Date.now());
      renderLive();
      renderLists();
      if (!silent) toast('Live state refreshed');
    } catch (e) {
      if (!silent) toast(e.message, true);
    }
  }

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
    window.addEventListener('afterprint', () => {
      document.body.classList.remove('printing-admin-report');
    });

    document.querySelectorAll('.nav-tab').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
    document.querySelector('.brand').addEventListener('click', () => switchTab('overview'));
    document.querySelector('.brand').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchTab('overview'); }
    });
    $('goBookBtn').addEventListener('click', () => { switchTab('book'); $('bkPerson').focus(); });
    $('goMeetingBtn').addEventListener('click', () => { switchTab('book'); $('mtTitle').focus(); });
    $('goScheduleBtn').addEventListener('click', () => switchTab('schedule'));

    $('themeToggle').addEventListener('click', () => {
      applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    });
    $('overviewRefreshBtn').addEventListener('click', () => refreshState(false));
    $('scheduleRefreshBtn').addEventListener('click', () => refreshState(false));

    document.querySelectorAll('.subtab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeSubTab = btn.dataset.subtab;
        document.querySelectorAll('.subtab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.subtab-panel').forEach((p) => p.classList.toggle('active', p.id === 'subtab-' + activeSubTab));
      });
    });

    document.querySelectorAll('.dur-pill[data-mins]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.dur-pill[data-mins]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const mins = Number(btn.dataset.mins) || 60;
        const s = toMin($('bkStart').value);
        if (s >= 0) $('bkEnd').value = minToHm(Math.min(23 * 60 + 59, s + mins));
      });
    });
    $('bkDate').addEventListener('change', renderBookBusyList);

    // Calendar Controls
    $('calPrevBtn').addEventListener('click', () => shiftCalMonth(-1));
    $('calNextBtn').addEventListener('click', () => shiftCalMonth(1));
    $('calTodayBtn').addEventListener('click', () => {
      const today = colomboNow().date;
      const [y, m] = today.split('-').map(Number);
      calViewYear = y; calViewMonth = m - 1; selectedCalDate = today;
      renderCalendar();
    });
    $('calExportIcsBtn').addEventListener('click', exportIcs);
    $('calGrid').addEventListener('click', (e) => {
      const cell = e.target.closest('[data-cal-date]');
      if (!cell) return;
      const ymd = cell.dataset.calDate;
      const [y, m] = ymd.split('-').map(Number);
      selectedCalDate = ymd; calViewYear = y; calViewMonth = m - 1;
      renderCalendar();
    });
    $('calBookDayBtn').addEventListener('click', () => {
      ensureCalInit();
      $('bkDate').value = selectedCalDate;
      switchTab('book');
      $('bkPerson').focus();
    });
    $('calMeetingDayBtn').addEventListener('click', () => {
      ensureCalInit();
      $('mtDate').value = selectedCalDate;
      $('bkDate').value = selectedCalDate;
      switchTab('book');
      $('mtTitle').focus();
    });

    // Forms
    $('bookingForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('bkSubmitBtn'); btn.disabled = true;
      try {
        await api('/api/bookings', {
          method: 'POST',
          body: { person: $('bkPerson').value.trim(), title: $('bkTitle').value.trim(), date: $('bkDate').value, start: $('bkStart').value, end: $('bkEnd').value, notes: $('bkNotes').value.trim() }
        });
        toast('Desk slot booked!');
        $('bkTitle').value = ''; $('bkNotes').value = '';
        await refreshState(true);
      } catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
    });

    $('meetingForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('mtSubmitBtn'); btn.disabled = true;
      try {
        await api('/api/meetings', {
          method: 'POST',
          body: { title: $('mtTitle').value.trim(), date: $('mtDate').value, time: $('mtTime').value, durationMin: Number($('mtDuration').value) || 30, remindBeforeMin: Number($('mtRemind').value) || 10, notes: $('mtNotes').value.trim() }
        });
        toast('Meeting reminder added!');
        $('mtTitle').value = ''; $('mtNotes').value = '';
        await refreshState(true);
      } catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
    });

    // Admin Auth
    $('adminLoginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('adminLoginErr').classList.add('hidden');
      try {
        const res = await api('/api/admin/login', { method: 'POST', body: { username: $('adminUser').value.trim(), password: $('adminPass').value } });
        adminToken = res.token; safeSet(TOKEN_KEY, adminToken); $('adminPass').value = '';
        syncAdminUi(); renderLive();
        toast('Signed in — Admin Controls unlocked');
      } catch (err) {
        $('adminLoginErr').textContent = err.message;
        $('adminLoginErr').classList.remove('hidden');
      }
    });
    $('adminLogoutBtn').addEventListener('click', () => {
      adminToken = ''; safeDel(TOKEN_KEY); simMode = 'live';
      syncAdminUi(); toast('Signed out');
    });

    // OLED Mirror & Remote Controls
    document.querySelectorAll('.sim-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        simMode = btn.dataset.sim;
        document.querySelectorAll('.sim-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderLive();
      });
    });

    document.querySelectorAll('.session-act').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.action;
        try {
          await api('/api/admin/session-action', { method: 'POST', auth: true, body: { action } });
          simMode = 'live';
          document.querySelectorAll('.sim-btn').forEach((b) => b.classList.toggle('active', b.dataset.sim === 'live'));
          toast(`Action sent: ${action.replace('_', ' ')}`);
          await refreshState(true);
        } catch (err) { toast(err.message, true); }
      });
    });

    document.querySelectorAll('.status-pick').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedAdminStatus = btn.dataset.status;
        document.querySelectorAll('.status-pick').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });
    $('admSaveStatusBtn').addEventListener('click', async () => {
      try {
        await api('/api/admin/status', { method: 'POST', auth: true, body: { deskStatus: selectedAdminStatus, currentUser: $('admCurrentUser').value.trim(), statusNote: $('admStatusNote').value.trim() } });
        toast(`Status updated to ${selectedAdminStatus}`);
        await refreshState(true);
      } catch (err) { toast(err.message, true); }
    });

    document.querySelectorAll('.buzz-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api('/api/admin/buzzer', { method: 'POST', auth: true, body: { pattern: btn.dataset.pattern } });
          toast(`Buzzer alert queued: ${btn.dataset.pattern}`);
        } catch (err) { toast(err.message, true); }
      });
    });

    $('healthCheckBtn').addEventListener('click', async () => {
      const out = $('healthOutput');
      out.classList.remove('hidden'); out.textContent = 'Checking /api/health...';
      try {
        const res = await fetch('/api/health?_t=' + Date.now(), { cache: 'no-store' });
        out.textContent = JSON.stringify(await res.json(), null, 2);
      } catch (err) { out.textContent = 'Error: ' + err.message; }
    });

    // Reports & Export Events
    const clearPresetActive = () => {
      ['expPresetAll', 'expPresetToday', 'expPresetMonth', 'expClearDates'].forEach((id) => {
        if ($(id)) $(id).classList.remove('active');
      });
    };
    ['expScope', 'expFrom', 'expTo'].forEach((id) => {
      if ($(id)) $(id).addEventListener('change', () => { clearPresetActive(); updateExportPreview(); });
    });
    $('expPresetAll').addEventListener('click', () => {
      $('expFrom').value = ''; $('expTo').value = '';
      clearPresetActive(); $('expPresetAll').classList.add('active'); updateExportPreview();
    });
    $('expClearDates').addEventListener('click', () => {
      $('expFrom').value = ''; $('expTo').value = '';
      clearPresetActive(); $('expPresetAll').classList.add('active'); updateExportPreview();
    });
    $('expPresetToday').addEventListener('click', () => {
      const today = colomboNow().date;
      $('expFrom').value = today; $('expTo').value = today;
      clearPresetActive(); $('expPresetToday').classList.add('active'); updateExportPreview();
    });
    $('expPresetMonth').addEventListener('click', () => {
      const now = colomboNow();
      const lastDay = new Date(Date.UTC(now.year, now.month + 1, 0)).getUTCDate();
      $('expFrom').value = ymdOf(now.year, now.month, 1);
      $('expTo').value = ymdOf(now.year, now.month, lastDay);
      clearPresetActive(); $('expPresetMonth').classList.add('active'); updateExportPreview();
    });
    $('expPrintPdfBtn').addEventListener('click', printAdminPdf);
    $('expExcelBtn').addEventListener('click', exportExcelWorkbook);
    $('expCsvBtn').addEventListener('click', exportCsvFile);

    // Blackout Blocks
    $('blRecurring').addEventListener('change', () => {
      $('blDateWrap').style.opacity = $('blRecurring').checked ? '0.4' : '1';
      $('blDate').disabled = $('blRecurring').checked;
    });
    $('blockForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/blocks', {
          method: 'POST', auth: true,
          body: { title: $('blTitle').value.trim(), reason: $('blReason').value.trim(), recurringDaily: $('blRecurring').checked, date: $('blDate').value, start: $('blStart').value, end: $('blEnd').value }
        });
        $('blTitle').value = ''; $('blReason').value = '';
        toast('Time block added');
        await refreshState(true);
      } catch (err) { toast(err.message, true); }
    });

    // Edit Modal & Delete Delegation
    $('editCloseBtn').addEventListener('click', () => $('editModal').classList.add('hidden'));
    $('editCancelBtn').addEventListener('click', () => $('editModal').classList.add('hidden'));
    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', () => $(bd.dataset.close).classList.add('hidden'));
    });

    document.body.addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) { openEdit(editBtn.dataset.edit, editBtn.dataset.id); return; }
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
        } catch (err) { toast(err.message, true); }
      }
    });

    $('editForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!editCtx) return;
      const body = Object.fromEntries(new FormData(e.target).entries());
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
      } catch (err) { toast(err.message, true); }
    });
  }

  /* ---------- Init ---------- */
  applyTheme(safeGet(THEME_KEY) || 'dark');
  seedFormDefaults();
  initMascot();
  bindEvents();
  syncAdminUi();
  const initialHash = location.hash.replace('#', '').toLowerCase();
  if (VALID_TABS.includes(initialHash)) switchTab(initialHash, false);
  refreshState(true);
  setInterval(renderLive, 1000);
  setInterval(() => refreshState(true), 5000);
})();
