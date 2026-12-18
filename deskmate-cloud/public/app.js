/* DeskMate PRO — Unified Spot Booking + Optional Editable Reminder,
   Calendar (.ics VALARM), OLED Mirror, Green/Blue LEDs & PDF/Excel Export */
(function () {
  'use strict';

  const COLOMBO_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
  const CHECKIN_EARLY_SEC = 900;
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
      label: 'Spot Active / In Desk',
      desc: 'Green LED OFF, Blue LED steady ON. Automatically frees up when slot finishes.',
      svg: `<svg viewBox="0 0 48 48" fill="none" class="anim-pulse">
        <rect x="8" y="12" width="32" height="20" rx="4" stroke="#2f8dff" stroke-width="3"/>
        <path d="M18 38h12M24 32v6" stroke="#2f8dff" stroke-width="3" stroke-linecap="round"/>
        <circle cx="24" cy="22" r="4" fill="#34f596"/>
      </svg>`
    },
    AWAY: {
      label: 'Temporarily Out',
      desc: 'Green LED ON, Blue LED fast blink. Press B1 upon return to resume spot.',
      svg: `<svg viewBox="0 0 48 48" fill="none">
        <path d="M19 14c0-3 3-3 3-6" stroke="#fbbf24" stroke-width="2.6" stroke-linecap="round" class="anim-steam"/>
        <path d="M27 14c0-3 3-3 3-6" stroke="#fbbf24" stroke-width="2.6" stroke-linecap="round" class="anim-steam d2"/>
        <path d="M11 20h21v12a8 8 0 0 1-8 8h-5a8 8 0 0 1-8-8V20z" stroke="#34f596" stroke-width="3"/>
        <path d="M32 23h3a4 4 0 0 1 0 8h-3" stroke="#34f596" stroke-width="3" stroke-linecap="round"/>
      </svg>`
    },
    MEETING: {
      label: 'Reminder Spot Active / Alert',
      desc: 'Green LED OFF, Blue LED steady ON. Reminder buzzer alert active for this slot.',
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
  let activeSubTab = 'spots';
  let spotFilter = 'all';
  let selectedDurMin = 60;
  let simMode = 'live';
  let editCtx = null;
  let calViewYear = null;
  let calViewMonth = null;
  let selectedCalDate = null;
  let currentBannerKey = '';
  const dismissedReminders = new Set();
  const soundedReminders = new Set();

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

  function fmtRemindAlertClock(startHm, remindMin) {
    const s = toMin(startHm);
    if (s < 0) return '—';
    const r = Math.max(0, Math.min(120, Math.round(Number(remindMin) || 0)));
    if (r === 0) return `${startHm} (exact start time)`;
    const diff = s - r;
    if (diff < 0) {
      const prev = ((diff % 1440) + 1440) % 1440;
      return `${minToHm(prev)} (previous day, ${r}m before)`;
    }
    return `${minToHm(diff)} (${r}m before ${startHm})`;
  }

  function packMeetingNotes(person, notes) {
    const p = String(person || '').replace(/\|/g, ' ').trim();
    const n = String(notes || '').trim();
    if (p && n) return `By: ${p} | ${n}`;
    if (p) return `By: ${p}`;
    return n;
  }

  function parseMeetingPersonNotes(mt) {
    const raw = String((mt && mt.notes) || '');
    const match = raw.match(/^By:\s*([^|]+?)(?:\s*\|\s*(.*))?$/);
    if (match) return { person: match[1].trim(), notes: (match[2] || '').trim() };
    return { person: '', notes: raw.trim() };
  }

  /* Normalized unified spots list (combines regular spots + reminder spots seamlessly) */
  function getUnifiedSpots(st = state) {
    if (!st) return [];
    const list = [];

    (st.bookings || []).forEach((bk) => {
      const s = toMin(bk.start);
      const e = toMin(bk.end);
      list.push({
        kind: 'booking',
        id: bk.id,
        hasReminder: false,
        remindBeforeMin: 0,
        person: bk.person || '',
        title: bk.title || 'Desk Spot',
        date: bk.date || '',
        start: bk.start || '',
        end: bk.end || '',
        durationMin: (s >= 0 && e > s) ? (e - s) : 0,
        notes: bk.notes || '',
        endedEarly: Boolean(bk.endedEarly)
      });
    });

    (st.meetings || []).forEach((mt) => {
      const s = toMin(mt.time);
      const dur = Math.max(5, Number(mt.durationMin) || 30);
      const end = mt.end || (s >= 0 ? minToHm(s + dur) : '');
      const parsed = parseMeetingPersonNotes(mt);
      list.push({
        kind: 'meeting',
        id: mt.id,
        hasReminder: true,
        remindBeforeMin: Math.max(0, Math.min(120, Number(mt.remindBeforeMin ?? 10))),
        person: parsed.person,
        title: mt.title || 'Desk Spot',
        date: mt.date || '',
        start: mt.time || '',
        end,
        durationMin: dur,
        notes: parsed.notes,
        endedEarly: Boolean(mt.endedEarly)
      });
    });

    list.sort((a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`));
    return list;
  }

  function playSoftChime() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const now = ctx.currentTime;
      [660, 880].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + i * 0.16);
        gain.gain.setValueAtTime(0.001, now + i * 0.16);
        gain.gain.exponentialRampToValueAtTime(0.07, now + i * 0.16 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.16 + 0.24);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.16);
        osc.stop(now + i * 0.16 + 0.26);
      });
      setTimeout(() => ctx.close().catch(() => {}), 700);
    } catch (_) {}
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
    const rawText = await resp.text();
    let data;
    try {
      data = rawText ? JSON.parse(rawText) : { ok: false, error: `Empty response (HTTP ${resp.status})` };
    } catch (_) {
      const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 140);
      data = { ok: false, error: `HTTP ${resp.status}: ${snippet || 'Non-JSON response'}` };
    }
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
    if (tab === 'book') { renderBookBusyList(); updateRemindPreview(); }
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

  function setReminderToggleUI(enabled) {
    if ($('spRemindToggle')) $('spRemindToggle').checked = Boolean(enabled);
    if ($('spRemindOptions')) $('spRemindOptions').classList.toggle('hidden', !enabled);
    const box = document.querySelector('.remind-box');
    if (box) box.classList.toggle('is-on', Boolean(enabled));
    if ($('spSubmitBtn')) $('spSubmitBtn').textContent = enabled ? 'Book Spot + Set Reminder' : 'Book Desk Spot';
    updateRemindPreview();
  }

  function syncRemPills(val) {
    document.querySelectorAll('.rem-pill').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.rem) === Number(val));
    });
  }

  function updateRemindPreview() {
    if (!$('spRemindPreview') || !$('spStart') || !$('spRemindMin')) return;
    $('spRemindPreview').textContent = fmtRemindAlertClock($('spStart').value, $('spRemindMin').value);
  }

  function seedFormDefaults() {
    const now = colomboNow();
    const startMin = Math.min(23 * 60, Math.ceil((now.minutes + 1) / 5) * 5);
    if ($('spDate')) $('spDate').value = now.date;
    if ($('spStart')) $('spStart').value = minToHm(startMin);
    if ($('spEnd')) $('spEnd').value = minToHm(Math.min(23 * 60 + 59, startMin + selectedDurMin));
    if ($('blDate')) $('blDate').value = now.date;
    setReminderToggleUI(false);
    updateRemindPreview();
  }

  function computeLive(st) {
    const now = colomboNow();
    const spots = getUnifiedSpots(st).filter((sp) => !sp.endedEarly);
    const blocks = Array.isArray(st.blocks) ? st.blocks : [];

    const activeBlock = blocks.find((b) => (b.recurringDaily || b.date === now.date) && now.minutes >= toMin(b.start) && now.minutes < toMin(b.end));
    const activeReminder = spots.find((sp) => sp.hasReminder && sp.date === now.date && now.minutes >= toMin(sp.start) && now.minutes < toMin(sp.end));
    const activeSpot = spots.find((sp) => !sp.hasReminder && sp.date === now.date && now.minutes >= toMin(sp.start) && now.minutes < toMin(sp.end));

    const upcoming = [];
    for (const sp of spots) {
      const sEp = ymdHmToEpoch(sp.date, sp.start);
      if (sEp > now.epochSec) {
        const display = sp.person && sp.person !== sp.title ? `${sp.person} — ${sp.title}` : sp.title;
        upcoming.push({
          id: sp.id,
          kind: sp.hasReminder ? 'reminder' : 'spot',
          title: display,
          start: sp.start,
          end: sp.end,
          date: sp.date,
          hasReminder: sp.hasReminder,
          remindBeforeMin: sp.remindBeforeMin,
          startEp: sEp,
          endEp: ymdHmToEpoch(sp.date, sp.end)
        });
      }
    }
    upcoming.sort((a, b) => a.startEp - b.startEp);
    const next = upcoming[0] || null;

    let active = null;
    if (activeBlock) {
      const d = activeBlock.recurringDaily ? now.date : activeBlock.date;
      active = { kind: 'block', id: activeBlock.id, title: activeBlock.title, sub: activeBlock.reason || 'Blocked by admin', startEp: ymdHmToEpoch(d, activeBlock.start), endEp: ymdHmToEpoch(d, activeBlock.end) };
    } else if (activeReminder) {
      const head = activeReminder.person ? `${activeReminder.person} — ${activeReminder.title}` : activeReminder.title;
      active = { kind: 'meeting', id: activeReminder.id, title: head, sub: `Reminder (${activeReminder.remindBeforeMin}m) · ${activeReminder.start} – ${activeReminder.end}`, startEp: ymdHmToEpoch(activeReminder.date, activeReminder.start), endEp: ymdHmToEpoch(activeReminder.date, activeReminder.end) };
    } else if (activeSpot) {
      active = { kind: 'booking', id: activeSpot.id, title: activeSpot.person || activeSpot.title, sub: `${activeSpot.title} · ${activeSpot.start} – ${activeSpot.end}`, startEp: ymdHmToEpoch(activeSpot.date, activeSpot.start), endEp: ymdHmToEpoch(activeSpot.date, activeSpot.end) };
    }
    return { now, active, next, spots };
  }

  /* ---------- Early Web Reminder Banner & Soft Chime ---------- */
  function updateReminderBanner(now, spots) {
    const banner = $('reminderBanner');
    if (!banner) return;

    const candidates = spots.filter((sp) => sp.hasReminder && !sp.endedEarly).map((sp) => {
      const startEp = ymdHmToEpoch(sp.date, sp.start);
      const endEp = ymdHmToEpoch(sp.date, sp.end);
      const triggerEp = startEp - sp.remindBeforeMin * 60;
      return { sp, startEp, endEp, triggerEp, key: `${sp.id}:${sp.date}:${sp.start}:${sp.remindBeforeMin}` };
    }).filter((c) => now.epochSec >= c.triggerEp && now.epochSec < c.endEp && !dismissedReminders.has(c.key));

    candidates.sort((a, b) => a.startEp - b.startEp);
    if (candidates.length > 0) {
      const c = candidates[0];
      currentBannerKey = c.key;
      const label = c.sp.person ? `${c.sp.person} — ${c.sp.title}` : c.sp.title;
      if (now.epochSec < c.startEp) {
        $('reminderTitle').textContent = `Upcoming Reminder (${c.sp.remindBeforeMin}m prior)`;
        $('reminderText').textContent = `${label} starts at ${c.sp.start} · in ${fmtCountdown(c.startEp - now.epochSec)}`;
      } else {
        $('reminderTitle').textContent = 'Spot Reminder Active';
        $('reminderText').textContent = `${label} (${c.sp.start}–${c.sp.end}) · ends in ${fmtCountdown(c.endEp - now.epochSec)}`;
      }
      banner.classList.remove('hidden');
      if (!soundedReminders.has(c.key)) {
        soundedReminders.add(c.key);
        playSoftChime();
      }
      return;
    }

    const rem = state && state.pendingReminder;
    if (rem) {
      const key = `srv:${rem.id || rem.title}:${rem.time}`;
      if (!dismissedReminders.has(key)) {
        currentBannerKey = key;
        $('reminderTitle').textContent = 'Spot Reminder Active';
        $('reminderText').textContent = `${rem.title} at ${rem.time} (${rem.durationMin || 30} min)`;
        banner.classList.remove('hidden');
        return;
      }
    }

    currentBannerKey = '';
    banner.classList.add('hidden');
  }

  function isSessionMatched(ds, now, active, next) {
    if (!ds) return false;
    if (active && (active.kind === 'booking' || active.kind === 'meeting')) {
      if (ds.activeId && active.id) return ds.activeId === active.id;
      return !active.id && ds.activeKind === active.kind;
    }
    const isPreStart = Boolean(
      !active &&
      next &&
      (next.kind === 'spot' || next.kind === 'reminder') &&
      next.startEp > now.epochSec &&
      (next.startEp - now.epochSec) <= CHECKIN_EARLY_SEC
    );
    if (isPreStart) {
      if (ds.activeId && next.id) return ds.activeId === next.id;
      const expectedKind = next.kind === 'reminder' ? 'meeting' : 'booking';
      return !next.id && ds.activeKind === expectedKind;
    }
    return false;
  }

  /* ---------- Render Hero & Admin OLED Mirror ---------- */
  function renderLive() {
    const now = colomboNow();
    if ($('liveClock')) $('liveClock').textContent = now.hms;
    if ($('liveDate')) $('liveDate').textContent = `${now.labelDate} · Colombo`;
    if (!state) return;

    const { active, next, spots } = computeLive(state);
    updateReminderBanner(now, spots);

    const ds = state.deviceSession || {};
    const hasSession = Boolean(
      ds.activeId ||
      (ds.activeKind && ds.activeKind !== 'none') ||
      ds.arrived ||
      ds.tempOut ||
      Number(ds.tempOutCount) > 0
    );
    const hasStaleSessionNote = /^(Arrived at |Temp out since |Returned at )/i.test(String(state.statusNote || '').trim());
    const sessionMatches = isSessionMatched(ds, now, active, next);
    const liveDs = sessionMatches
      ? ds
      : { arrived: false, tempOut: false, tempOutCount: 0, lastEnded: ds.lastEnded, lastEventId: ds.lastEventId };

    // Flip straight to FREE when the booked slot completes
    let eff = String(state.effectiveStatus || state.deskStatus || 'FREE').toUpperCase();
    if (!active && !sessionMatches && (hasSession || hasStaleSessionNote)) {
      eff = 'FREE';
    }
    document.documentElement.setAttribute('data-status', eff);

    const mouth = $('faceMouth');
    if (mouth) mouth.setAttribute('d', MOUTH_PATHS[eff] || MOUTH_PATHS.FREE);

    if ($('heroStatusLabel')) $('heroStatusLabel').textContent = eff === 'MEETING' ? 'REMINDER' : eff;

    const headlines = {
      FREE: 'Desk is Free',
      OCCUPIED: active ? active.title : (state.currentUser || 'Spot Booked'),
      AWAY: 'Temporarily Away',
      MEETING: active ? active.title : 'Reminder Active',
      BLOCKED: active ? active.title : 'Desk Blocked'
    };
    const subs = {
      FREE: 'Available right now — book a spot online or press B1 on the desk unit. It returns to Free automatically when your slot ends.',
      OCCUPIED: active ? active.sub : (state.statusNote || 'Currently checked in at desk.'),
      AWAY: state.statusNote || 'Stepped out briefly — press B1 on return.',
      MEETING: active ? active.sub : (state.statusNote || 'Reminder spot in progress.'),
      BLOCKED: active ? active.sub : (state.statusNote || 'Unavailable.')
    };
    if ($('heroHeadline')) $('heroHeadline').textContent = headlines[eff] || eff;
    if ($('heroSubtitle')) $('heroSubtitle').textContent = subs[eff] || '';

    const metaRow = $('heroSessionMeta');
    if (metaRow) {
      const chips = [];
      if (active && (active.kind === 'booking' || active.kind === 'meeting')) {
        if (liveDs.arrived) chips.push('<span class="badge">ARRIVED (B1)</span>');
        else if (eff !== 'AWAY') chips.push('<span class="badge">WAITING ARRIVAL (B1)</span>');
      }
      if (active && active.kind === 'meeting') chips.push('<span class="badge purple">REMINDER ON</span>');
      if (liveDs.tempOut) chips.push('<span class="badge blue">TEMP OUT</span>');
      if (liveDs.tempOutCount > 0) chips.push(`<span class="badge ended">TEMP OUT ×${Number(liveDs.tempOutCount)}</span>`);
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
      $('heroCountdownLabel').textContent = eff === 'AWAY' ? 'Slot left' : 'Free in';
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
        ? `${next.date === now.date ? '' : next.date + ' '}${next.start} — ${next.title}${next.hasReminder ? ` (🔔 ${next.remindBeforeMin}m)` : ''}`
        : 'No upcoming spots booked';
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

    renderOledMirror(now, eff, active, next, liveDs, online, ringProg, ringTxt);
  }

  function renderOledMirror(now, eff, active, next, ds, online, liveProg, liveRingTxt) {
    if (!$('oledScreen')) return;
    $('oledTime').textContent = now.hm;

    let scenario = 'FREE';
    let l1 = (!active && eff === 'FREE') ? 'DESK FREE' : (state.oledLine1 || eff);
    let l2 = (!active && eff === 'FREE') ? 'Available now' : (state.oledLine2 || 'Available now');
    let l3 = (!active && eff === 'FREE')
      ? (next ? `NEXT ${next.start} ${next.title}` : 'NO MORE EVENTS')
      : (state.oledLine3 || 'No events');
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
        l1 = 'DESK FREE'; l2 = 'Available now'; l3 = 'Next 14:00 Spot'; rProg = 1; rTxt = 'OK'; footer = 'B1:BOOK   HOLD B1:1H';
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
        l1 = 'REMINDER'; l2 = 'Lab Call'; l3 = 'Left 18:40'; rProg = 0.62; rTxt = '19m'; footer = 'B1:TMP OUT  B2:END?';
        bClass += ' on'; bText = 'ON';
      } else if (simMode === 'BLOCKED') {
        l1 = 'BLOCKED'; l2 = 'Lunch Break'; l3 = 'Left 25:00'; rProg = 0.42; rTxt = '25m'; footer = 'B2:SYNC STATE';
        bClass += ' on'; bText = 'ON';
      }
      $('previewModeBadge').textContent = 'PREVIEW: ' + (simMode === 'MEETING' ? 'REMINDER' : simMode);
      $('previewModeBadge').className = 'badge blue';
    } else {
      const waitingArrive = Boolean(
        active &&
        (active.kind === 'booking' || active.kind === 'meeting') &&
        !ds.arrived &&
        eff !== 'AWAY'
      );
      if (waitingArrive) {
        l1 = 'ARRIVE? B1';
        l2 = active.title || l2;
      }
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

  /* ---------- Unified Spot & Block Cards ---------- */
  function buildSpotHtml(sp, now, showAdminBtns) {
    const live = !sp.endedEarly && sp.date === now.date && now.minutes >= toMin(sp.start) && now.minutes < toMin(sp.end);
    const remTxt = sp.hasReminder ? `${sp.remindBeforeMin}m before` : '';
    const who = sp.person ? ` · ${esc(sp.person)}` : '';
    return `<div class="item-card${live ? ' is-live' : ''}">
      <div class="item-main">
        <div class="item-title">
          ${esc(sp.title)}
          ${sp.hasReminder ? `<span class="badge purple">🔔 ${esc(remTxt)}</span>` : '<span class="badge blue">SPOT</span>'}
          ${live ? '<span class="badge">LIVE</span>' : ''}
          ${sp.endedEarly ? '<span class="badge ended">ENDED EARLY</span>' : ''}
        </div>
        <div class="item-meta">${esc(sp.date)} · ${esc(sp.start)}–${esc(sp.end)} (${sp.durationMin}m)${who}</div>
        ${sp.notes ? `<div class="item-note">${esc(sp.notes)}</div>` : ''}
      </div>
      ${showAdminBtns ? `<div class="item-actions">
        <button class="item-btn" data-edit="${esc(sp.kind)}" data-id="${esc(sp.id)}">Edit</button>
        <button class="item-btn del" data-del="${esc(sp.kind)}" data-id="${esc(sp.id)}">Delete</button>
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
    const targetDate = ($('spDate') && $('spDate').value) || colomboNow().date;
    if ($('bookBusyDateLabel')) $('bookBusyDateLabel').textContent = targetDate;

    const entries = [];
    (state.blocks || []).filter((b) => b.recurringDaily || b.date === targetDate).forEach((b) => {
      entries.push({ start: b.start, html: `<div class="item-card"><div class="item-main"><div class="item-title">${esc(b.title)} <span class="badge ended">BLOCKED</span></div><div class="item-meta">${esc(b.start)}–${esc(b.end)}</div></div></div>` });
    });
    getUnifiedSpots().filter((sp) => sp.date === targetDate && !sp.endedEarly).forEach((sp) => {
      const badge = sp.hasReminder
        ? `<span class="badge purple">🔔 ${sp.remindBeforeMin}m</span>`
        : '<span class="badge blue">BOOKED</span>';
      const label = sp.person ? `${esc(sp.person)} — ${esc(sp.title)}` : esc(sp.title);
      entries.push({ start: sp.start, html: `<div class="item-card"><div class="item-main"><div class="item-title">${label} ${badge}</div><div class="item-meta">${esc(sp.start)}–${esc(sp.end)}</div></div></div>` });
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

    const spots = getUnifiedSpots();
    const reminderCount = spots.filter((sp) => sp.hasReminder).length;
    const blocks = state.blocks || [];

    if ($('kpiSpots')) $('kpiSpots').textContent = spots.length;
    if ($('kpiReminders')) $('kpiReminders').textContent = reminderCount;
    if ($('kpiBlocks')) $('kpiBlocks').textContent = blocks.length;
    if ($('countSpots')) $('countSpots').textContent = spots.length;
    if ($('countBlocks')) $('countBlocks').textContent = blocks.length;

    const todayItems = [];
    blocks.filter((b) => b.recurringDaily || b.date === now.date).forEach((b) => todayItems.push({ t: b.start, html: buildBlockHtml(b, false) }));
    spots.filter((sp) => sp.date === now.date).forEach((sp) => todayItems.push({ t: sp.start, html: buildSpotHtml(sp, now, false) }));
    todayItems.sort((a, b) => a.t.localeCompare(b.t));
    $('todayAgendaList').innerHTML = todayItems.length
      ? todayItems.map((x) => x.html).join('')
      : `<div class="empty-state">Clear schedule today — desk is free all day.</div>`;

    const filteredSpots = spots.filter((sp) => {
      if (spotFilter === 'reminder') return sp.hasReminder;
      if (spotFilter === 'spot') return !sp.hasReminder;
      return true;
    });
    if ($('spotsList')) {
      $('spotsList').innerHTML = filteredSpots.length
        ? filteredSpots.map((sp) => buildSpotHtml(sp, now, isAdmin)).join('')
        : `<div class="empty-state">No spots match this filter yet.</div>`;
    }
    if ($('blocksList')) {
      $('blocksList').innerHTML = blocks.length
        ? blocks.map((b) => buildBlockHtml(b, isAdmin)).join('')
        : `<div class="empty-state">No admin time blocks configured.</div>`;
    }

    if ($('admBlocksList')) $('admBlocksList').innerHTML = blocks.length ? blocks.map((b) => buildBlockHtml(b, true)).join('') : `<div class="empty-state">No blackout blocks set.</div>`;
    if ($('admSpotsList')) $('admSpotsList').innerHTML = spots.length ? spots.map((sp) => buildSpotHtml(sp, now, true)).join('') : `<div class="empty-state">No booked spots yet.</div>`;

    selectedAdminStatus = state.deskStatus || 'FREE';
    document.querySelectorAll('.status-pick').forEach((btn) => btn.classList.toggle('active', btn.dataset.status === selectedAdminStatus));
    if ($('admCurrentUser') && document.activeElement !== $('admCurrentUser')) $('admCurrentUser').value = state.currentUser || '';
    if ($('admStatusNote') && document.activeElement !== $('admStatusNote')) $('admStatusNote').value = state.statusNote || '';

    renderBookBusyList();
    renderCalendar();
    updateExportPreview();
  }

  /* ---------- Calendar & .ics Export (with VALARM reminders) ---------- */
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
    const spots = getUnifiedSpots();
    if (!spots.length) { toast('No booked spots to export', true); return; }
    const stamp = epochToIcsUtc(Math.floor(Date.now() / 1000));
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//DeskMate PRO//Portal//EN', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:DeskMate PRO'];
    let count = 0;

    spots.forEach((sp) => {
      const startEp = ymdHmToEpoch(sp.date, sp.start);
      let endEp = ymdHmToEpoch(sp.date, sp.end);
      if (!startEp) return;
      if (endEp <= startEp) endEp = startEp + Math.max(5, sp.durationMin || 60) * 60;
      const summary = `[Desk] ${sp.person ? sp.person + ' - ' : ''}${sp.title}`;
      lines.push(
        'BEGIN:VEVENT',
        `UID:${icsEsc(sp.id || `${sp.date}-${sp.start}-${sp.kind}`)}@deskmate-pro`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${epochToIcsUtc(startEp)}`,
        `DTEND:${epochToIcsUtc(endEp)}`,
        `SUMMARY:${icsEsc(summary)}`,
        `DESCRIPTION:${icsEsc(sp.notes || 'Desk reservation via DeskMate PRO')}`
      );
      if (sp.hasReminder) {
        const trigger = sp.remindBeforeMin > 0 ? `-PT${sp.remindBeforeMin}M` : 'PT0S';
        lines.push(
          'BEGIN:VALARM',
          `TRIGGER:${trigger}`,
          'ACTION:DISPLAY',
          `DESCRIPTION:${icsEsc(summary)}`,
          'END:VALARM'
        );
      }
      lines.push('END:VEVENT');
      count++;
    });

    lines.push('END:VCALENDAR');
    triggerDownload(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar;charset=utf-8' }), 'deskmate-pro-schedule.ics');
    toast(`Exported ${count} spot${count === 1 ? '' : 's'} to .ics`);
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
    getUnifiedSpots().filter((sp) => sp.date === selectedCalDate).forEach((sp) => {
      items.push({ t: sp.start || '00:00', html: buildSpotHtml(sp, now, isAdmin) });
    });
    items.sort((a, b) => a.t.localeCompare(b.t));

    if ($('calDayCount')) $('calDayCount').textContent = items.length ? `${items.length} scheduled item${items.length === 1 ? '' : 's'}` : 'Open all day';
    $('calDayList').innerHTML = items.length ? items.map((x) => x.html).join('') : `<div class="empty-state">No spots or blocks on ${esc(selectedCalDate)}.</div>`;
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
      getUnifiedSpots().forEach((sp) => bump(sp.date, sp.hasReminder ? 'mt' : 'bk'));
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
        if (c.bk) pills.push(`<span class="cal-pill bk" title="${c.bk} spot(s)">${c.bk}</span>`);
        if (c.mt) pills.push(`<span class="cal-pill mt" title="${c.mt} reminder spot(s)">${c.mt}</span>`);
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
  function deriveEventStatus(sp, now) {
    if (sp.endedEarly) return 'Ended Early';
    const s = toMin(sp.start);
    const e = toMin(sp.end);
    if (sp.date === now.date && s >= 0 && e >= 0 && now.minutes >= s && now.minutes < e) return 'Live';
    if (sp.date < now.date || (sp.date === now.date && e >= 0 && now.minutes >= e)) return 'Completed';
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

    const allSpots = getUnifiedSpots().map((sp) => Object.assign({}, sp, {
      status: deriveEventStatus(sp, now),
      reminderLabel: sp.hasReminder ? `Yes (${sp.remindBeforeMin}m before)` : 'No'
    }));

    const spots = allSpots.filter((sp) => {
      if (!inRange(sp.date)) return false;
      if (scope === 'all') return true;
      if (scope === 'reminders') return sp.hasReminder;
      if (scope === 'spots') return !sp.hasReminder;
      return false;
    });

    const rawBlocks = ((state && state.blocks) || []).slice().sort((a, b) => `${a.recurringDaily ? '0' : (a.date || '')}${a.start}`.localeCompare(`${b.recurringDaily ? '0' : (b.date || '')}${b.start}`));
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

    const totalSpotMin = spots.reduce((sum, sp) => sum + (sp.durationMin || 0), 0);
    const reminderSpotCount = spots.filter((sp) => sp.hasReminder).length;
    const rangeLabel = (from || to) ? `${from || 'Start'} to ${to || 'Latest'}` : 'All Dates';
    return { now, scope, from, to, rangeLabel, spots, blocks, totalSpotMin, reminderSpotCount };
  }

  function updateExportPreview() {
    const badge = $('expPreviewStats');
    if (!badge) return;
    const d = getFilteredReportData();
    const parts = [];
    if (d.scope !== 'blocks') parts.push(`${d.spots.length} Spot${d.spots.length === 1 ? '' : 's'} (${d.reminderSpotCount} 🔔)`);
    if (d.scope === 'all' || d.scope === 'blocks') parts.push(`${d.blocks.length} Block${d.blocks.length === 1 ? '' : 's'}`);
    badge.textContent = parts.join(' · ');
  }

  function buildPrintReportHtml(d) {
    const logoSvg = `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="2" width="60" height="60" rx="16" fill="#0c0f10"/><rect x="8" y="8" width="48" height="48" rx="15" fill="#121617" stroke="#f8fafc" stroke-width="2.5"/><rect x="20" y="20" width="9" height="15" rx="4.5" fill="#34f596"/><rect x="35" y="20" width="9" height="15" rx="4.5" fill="#34f596"/><path d="M25 43c4.2 3.2 9.8 3.2 14 0" fill="none" stroke="#34f596" stroke-width="3.2" stroke-linecap="round"/></svg>`;
    const di = (state && state.deviceInfo) || {};
    const totalHrs = (d.totalSpotMin / 60).toFixed(1);

    const spotTable = d.scope !== 'blocks' ? `
      <div class="pr-section">
        <h2>Booked Spots (${d.spots.length})</h2>
        ${d.spots.length ? `<table class="pr-table">
          <thead><tr><th>Date</th><th>Time</th><th>Min</th><th>Person</th><th>Label</th><th>Reminder</th><th>Status</th><th>Notes</th></tr></thead>
          <tbody>${d.spots.map((sp) => `<tr>
            <td>${esc(sp.date)}</td>
            <td>${esc(sp.start)}–${esc(sp.end)}</td>
            <td>${sp.durationMin}</td>
            <td>${esc(sp.person || '—')}</td>
            <td><strong>${esc(sp.title)}</strong></td>
            <td>${esc(sp.reminderLabel)}</td>
            <td>${esc(sp.status)}</td>
            <td>${esc(sp.notes || '—')}</td>
          </tr>`).join('')}</tbody>
        </table>` : '<div class="pr-empty">No booked spots match the selected filter.</div>'}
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
            <p class="pr-sub">Desk Spot Reservations, Reminders &amp; Blackout Summary</p>
          </div>
        </div>
        <div class="pr-meta">
          <div><strong>Range:</strong> ${esc(d.rangeLabel)}</div>
          <div><strong>Generated:</strong> ${esc(d.now.fullStamp)}</div>
          <div><strong>Desk Status:</strong> ${esc((state && state.effectiveStatus) || 'FREE')}</div>
        </div>
      </div>

      <div class="pr-kpis">
        <div class="pr-kpi"><span>Booked Spots</span><strong>${d.spots.length}</strong></div>
        <div class="pr-kpi"><span>With Reminder</span><strong>${d.reminderSpotCount}</strong></div>
        <div class="pr-kpi"><span>Total Hours</span><strong>${totalHrs} h</strong></div>
        <div class="pr-kpi"><span>Time Blocks</span><strong>${d.blocks.length}</strong></div>
      </div>

      ${spotTable}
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
    root.innerHTML = buildPrintReportHtml(getFilteredReportData());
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
      ['Report', 'DeskMate PRO Spot & Reminder Report'],
      ['Generated (Asia/Colombo)', d.now.fullStamp],
      ['Date Filter', d.rangeLabel],
      ['Scope', d.scope.toUpperCase()],
      ['Current Desk Status', state.effectiveStatus || state.deskStatus || 'FREE'],
      ['Total Booked Spots', d.spots.length],
      ['Spots With Reminder', d.reminderSpotCount],
      ['Total Booked Hours', Number((d.totalSpotMin / 60).toFixed(2))],
      ['Total Time Blocks', d.blocks.length],
      ['ESP32-C3 Firmware', di.fw || 'N/A'],
      ['ESP32-C3 IP', di.ip || 'N/A'],
      ['Last Hardware Sync', state.lastDeviceSync || 'Never']
    ];

    const sheets = [buildXmlSheet('Summary', [200, 300], ['Metric', 'Value'], summaryRows)];
    if (d.scope !== 'blocks') {
      sheets.push(buildXmlSheet(
        'Spots',
        [95, 86, 58, 58, 66, 125, 175, 108, 76, 90, 210],
        ['ID', 'Date', 'Start', 'End', 'Dur (min)', 'Person', 'Label', 'Reminder', 'Remind (min)', 'Status', 'Notes'],
        d.spots.map((sp) => [sp.id, sp.date, sp.start, sp.end, sp.durationMin, sp.person, sp.title, sp.hasReminder ? 'Yes' : 'No', sp.hasReminder ? sp.remindBeforeMin : '', sp.status, sp.notes])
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
    const rows = [['Type', 'Date', 'Start', 'End', 'DurationMin', 'PersonOrRule', 'Label', 'Reminder', 'RemindBeforeMin', 'Status', 'Notes']];

    d.spots.forEach((sp) => rows.push(['Spot', sp.date, sp.start, sp.end, sp.durationMin, sp.person, sp.title, sp.hasReminder ? 'Yes' : 'No', sp.hasReminder ? sp.remindBeforeMin : '', sp.status, sp.notes]));
    d.blocks.forEach((b) => rows.push(['Time Block', b.date, b.start, b.end, '', b.type, b.title, 'No', '', 'Active', b.reason]));

    if (rows.length === 1) { toast('No records match this filter', true); return; }
    const csvText = '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
    const filename = `deskmate-pro-report-${d.now.date}.csv`;
    triggerDownload(new Blob([csvText], { type: 'text/csv;charset=utf-8' }), filename);
    toast(`Downloaded ${filename}`);
  }

  /* ---------- Admin Sync, Fetch & Unified Edit Modal ---------- */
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

  function buildEditBackupPayload(item) {
    if (item.kind === 'meeting') {
      return {
        url: '/api/meetings',
        body: {
          title: item.title,
          date: item.date,
          time: item.start,
          durationMin: Math.max(5, item.durationMin || 30),
          remindBeforeMin: item.remindBeforeMin,
          notes: packMeetingNotes(item.person, item.notes)
        }
      };
    }
    return {
      url: '/api/bookings',
      body: {
        person: item.person || 'Guest',
        title: item.title,
        date: item.date,
        start: item.start,
        end: item.end,
        notes: item.notes
      }
    };
  }

  function syncEditRemPreview() {
    const pv = $('editRemPreview');
    const st = $('editStart');
    const rm = $('editRemindMin');
    if (pv && st && rm) pv.textContent = fmtRemindAlertClock(st.value, rm.value);
  }

  function openEdit(kind, id) {
    if (!state) return;
    const item = getUnifiedSpots().find((x) => x.kind === kind && x.id === id);
    if (!item) return;
    editCtx = Object.assign({}, item);

    $('editModalTitle').textContent = 'Edit Desk Spot & Reminder';
    $('editFields').innerHTML = `
      <div class="field-row">
        <label>Person <input name="person" value="${esc(item.person)}" placeholder="e.g. Isuru" required /></label>
        <label>Purpose / Label <input name="title" value="${esc(item.title)}" placeholder="Desk Spot" /></label>
      </div>
      <div class="field-row three">
        <label>Date <input name="date" type="date" value="${esc(item.date)}" required /></label>
        <label>Start <input id="editStart" name="start" type="time" value="${esc(item.start)}" required /></label>
        <label>End <input name="end" type="time" value="${esc(item.end)}" required /></label>
      </div>
      <label>Notes <input name="notes" value="${esc(item.notes)}" placeholder="Optional" /></label>
      <div class="remind-box${item.hasReminder ? ' is-on' : ''}" id="editRemindBox">
        <label class="switch-row" for="editRemindToggle">
          <span class="switch-copy">
            <strong class="switch-title">Reminder alert</strong>
            <span class="switch-sub">Toggle ON/OFF or edit minutes before start</span>
          </span>
          <span class="switch-wrap">
            <input id="editRemindToggle" name="hasReminder" type="checkbox" class="switch-input"${item.hasReminder ? ' checked' : ''} />
            <span class="switch-track"><span class="switch-thumb"></span></span>
          </span>
        </label>
        <div id="editRemindOptions" class="remind-options${item.hasReminder ? '' : ' hidden'}">
          <div class="dur-pills">
            ${[0, 5, 10, 15, 30].map((m) => `<button type="button" class="edit-rem-pill${item.remindBeforeMin === m ? ' active' : ''}" data-erem="${m}">${m === 0 ? 'At start' : m + 'm'}</button>`).join('')}
          </div>
          <div class="field-row">
            <label>Remind before (min)
              <input id="editRemindMin" name="remindBeforeMin" type="number" min="0" max="120" value="${esc(item.hasReminder ? item.remindBeforeMin : 10)}" />
            </label>
            <div class="rem-preview-box">
              <span class="rem-preview-tag">ALERT TIME</span>
              <strong id="editRemPreview" class="mono">—</strong>
            </div>
          </div>
        </div>
      </div>
    `;

    $('editRemindToggle').addEventListener('change', () => {
      const on = $('editRemindToggle').checked;
      $('editRemindOptions').classList.toggle('hidden', !on);
      $('editRemindBox').classList.toggle('is-on', on);
      syncEditRemPreview();
    });
    $('editStart').addEventListener('input', syncEditRemPreview);
    $('editRemindMin').addEventListener('input', () => {
      const v = Number($('editRemindMin').value);
      document.querySelectorAll('.edit-rem-pill').forEach((b) => b.classList.toggle('active', Number(b.dataset.erem) === v));
      syncEditRemPreview();
    });
    $('editFields').querySelectorAll('.edit-rem-pill').forEach((b) => {
      b.addEventListener('click', () => {
        $('editRemindMin').value = b.dataset.erem;
        document.querySelectorAll('.edit-rem-pill').forEach((x) => x.classList.toggle('active', x === b));
        syncEditRemPreview();
      });
    });

    syncEditRemPreview();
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
    $('goBookBtn').addEventListener('click', () => { switchTab('book'); $('spPerson').focus(); });
    $('goCalBtn').addEventListener('click', () => switchTab('calendar'));
    $('goScheduleBtn').addEventListener('click', () => switchTab('schedule'));

    $('reminderDismissBtn').addEventListener('click', () => {
      if (currentBannerKey) dismissedReminders.add(currentBannerKey);
      $('reminderBanner').classList.add('hidden');
    });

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

    document.querySelectorAll('.filter-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        spotFilter = btn.dataset.filter;
        document.querySelectorAll('.filter-chip').forEach((b) => b.classList.toggle('active', b === btn));
        renderLists();
      });
    });

    // Quick Duration Pills & Start-Time Auto-Shift
    document.querySelectorAll('.dur-pill[data-mins]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.dur-pill[data-mins]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        selectedDurMin = Number(btn.dataset.mins) || 60;
        const s = toMin($('spStart').value);
        if (s >= 0) $('spEnd').value = minToHm(Math.min(23 * 60 + 59, s + selectedDurMin));
      });
    });
    $('spStart').addEventListener('change', () => {
      if (selectedDurMin > 0) {
        const s = toMin($('spStart').value);
        if (s >= 0) $('spEnd').value = minToHm(Math.min(23 * 60 + 59, s + selectedDurMin));
      }
      updateRemindPreview();
    });
    $('spStart').addEventListener('input', updateRemindPreview);
    $('spEnd').addEventListener('change', () => {
      const s = toMin($('spStart').value);
      const e = toMin($('spEnd').value);
      selectedDurMin = (s >= 0 && e > s) ? (e - s) : 0;
      document.querySelectorAll('.dur-pill[data-mins]').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.mins) === selectedDurMin);
      });
    });
    $('spDate').addEventListener('change', renderBookBusyList);

    // Optional Reminder Switch & Prior-Time Controls
    $('spRemindToggle').addEventListener('change', () => {
      setReminderToggleUI($('spRemindToggle').checked);
    });
    document.querySelectorAll('.rem-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('spRemindMin').value = btn.dataset.rem;
        syncRemPills(btn.dataset.rem);
        updateRemindPreview();
      });
    });
    $('spRemindMin').addEventListener('input', () => {
      syncRemPills($('spRemindMin').value);
      updateRemindPreview();
    });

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
      $('spDate').value = selectedCalDate;
      setReminderToggleUI(false);
      switchTab('book');
      $('spPerson').focus();
    });
    $('calRemindDayBtn').addEventListener('click', () => {
      ensureCalInit();
      $('spDate').value = selectedCalDate;
      setReminderToggleUI(true);
      switchTab('book');
      $('spPerson').focus();
    });

    // Unified Spot Booking Form Submit
    $('spotForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const person = $('spPerson').value.trim();
      const titleInput = $('spTitle').value.trim();
      const title = titleInput || (person ? `${person}'s Desk Spot` : 'Desk Spot');
      const date = $('spDate').value;
      const start = $('spStart').value;
      const end = $('spEnd').value;
      const notes = $('spNotes').value.trim();
      const withReminder = $('spRemindToggle').checked;

      const sMin = toMin(start);
      const eMin = toMin(end);
      if (sMin < 0 || eMin < 0 || eMin <= sMin) {
        toast('End time must be after start time', true);
        return;
      }
      const durMin = eMin - sMin;
      if (durMin < 5) {
        toast('Minimum booking duration is 5 minutes', true);
        return;
      }
      if (withReminder && durMin > 480) {
        toast('Slots with reminder support up to 8 hours (480 min)', true);
        return;
      }

      const btn = $('spSubmitBtn'); btn.disabled = true;
      try {
        if (withReminder) {
          const remindBeforeMin = Math.max(0, Math.min(120, Math.round(Number($('spRemindMin').value) || 0)));
          await api('/api/meetings', {
            method: 'POST',
            body: { title, date, time: start, durationMin: durMin, remindBeforeMin, notes: packMeetingNotes(person, notes) }
          });
          toast(`Spot booked with ${remindBeforeMin}m reminder!`);
        } else {
          await api('/api/bookings', {
            method: 'POST',
            body: { person, title, date, start, end, notes }
          });
          toast('Desk spot booked!');
        }
        $('spTitle').value = '';
        $('spNotes').value = '';
        setReminderToggleUI(false);
        await refreshState(true);
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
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
        const label = kind === 'block' ? 'time block' : 'spot';
        if (!confirm(`Delete this ${label}?`)) return;
        const url = kind === 'booking'
          ? `/api/bookings/${encodeURIComponent(id)}`
          : kind === 'meeting'
            ? `/api/meetings/${encodeURIComponent(id)}`
            : `/api/admin/blocks/${encodeURIComponent(id)}`;
        try {
          await api(url, { method: 'DELETE', auth: true });
          toast(`${label} deleted`);
          await refreshState(true);
        } catch (err) { toast(err.message, true); }
      }
    });

    $('editForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!editCtx) return;
      const fd = new FormData(e.target);
      const person = String(fd.get('person') || '').trim();
      const rawTitle = String(fd.get('title') || '').trim();
      const title = rawTitle || (person ? `${person}'s Desk Spot` : 'Desk Spot');
      const date = String(fd.get('date') || '');
      const start = String(fd.get('start') || '');
      const end = String(fd.get('end') || '');
      const notes = String(fd.get('notes') || '').trim();
      const wantReminder = $('editRemindToggle').checked;
      const remindBeforeMin = Math.max(0, Math.min(120, Math.round(Number(fd.get('remindBeforeMin')) || 0)));

      const sMin = toMin(start);
      const eMin = toMin(end);
      if (sMin < 0 || eMin < 0 || eMin <= sMin) { toast('End time must be after start time', true); return; }
      const durMin = eMin - sMin;
      if (durMin < 5) { toast('Minimum booking duration is 5 minutes', true); return; }
      if (wantReminder && durMin > 480) { toast('Slots with reminder support up to 8 hours (480 min)', true); return; }

      try {
        if (wantReminder === editCtx.hasReminder) {
          if (wantReminder) {
            await api(`/api/meetings/${encodeURIComponent(editCtx.id)}`, {
              method: 'PUT', auth: true,
              body: { title, date, time: start, durationMin: durMin, remindBeforeMin, notes: packMeetingNotes(person, notes) }
            });
          } else {
            await api(`/api/bookings/${encodeURIComponent(editCtx.id)}`, {
              method: 'PUT', auth: true,
              body: { person, title, date, start, end, notes }
            });
          }
        } else {
          // Converted Reminder ON <-> OFF: delete old first to prevent 409 overlap, restore on failure
          const backup = buildEditBackupPayload(editCtx);
          const delUrl = editCtx.kind === 'meeting'
            ? `/api/meetings/${encodeURIComponent(editCtx.id)}`
            : `/api/bookings/${encodeURIComponent(editCtx.id)}`;
          await api(delUrl, { method: 'DELETE', auth: true });
          try {
            if (wantReminder) {
              await api('/api/meetings', {
                method: 'POST',
                body: { title, date, time: start, durationMin: durMin, remindBeforeMin, notes: packMeetingNotes(person, notes) }
              });
            } else {
              await api('/api/bookings', {
                method: 'POST',
                body: { person, title, date, start, end, notes }
              });
            }
          } catch (createErr) {
            await api(backup.url, { method: 'POST', body: backup.body }).catch(() => {});
            throw createErr;
          }
        }
        $('editModal').classList.add('hidden');
        toast('Spot updated');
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
  const initialHash = location.hash.replace('#', '').toLowerCase();
  if (VALID_TABS.includes(initialHash)) switchTab(initialHash, false);
  refreshState(true);
  setInterval(renderLive, 1000);
  setInterval(() => refreshState(true), 5000);
})();
