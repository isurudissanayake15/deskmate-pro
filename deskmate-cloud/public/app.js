(function () {
  const TZ = 'Asia/Colombo';
  const DEVICE_ONLINE_WINDOW_MS = 20000;
  let state = {
    effectiveStatus: 'FREE',
    statusSubtitle: 'Ready',
    bookings: [],
    meetings: [],
    blocks: [],
    pendingReminder: null,
    buzzerAlert: { pattern: 'none', nonce: 0 },
    lastDeviceSync: null
  };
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

  function toMinutes(t) {
    if (typeof t !== 'string' || !t.includes(':')) return 0;
    const [h, m] = t.trim().split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
    return h * 60 + m;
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

  function getColomboDateStr(d = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
  }

  function getColomboTimeStr(d = new Date()) {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: TZ,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(d);
  }

  function getColomboTodayObj() {
    const [y, m, d] = getColomboDateStr().split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function toYMD(dateObj) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}`;
  }

  function addDaysYMD(ymd, days) {
    const [y, m, d] = ymd.split('-').map(Number);
    return toYMD(new Date(y, m - 1, d + days));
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

  function checkPendingReminderAlert() {
    const rem = state.pendingReminder;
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
        // Ignore notification errors in restricted contexts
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
    const res = await fetch(path, { ...options, headers });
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

  function setCloudBadge(text, cls) {
    const el = $('cloudBadge');
    if (!el) return;
    el.textContent = text;
    el.className = `sync-pill ${cls}`;
  }

  function updateDeviceBadgeFromState(data) {
    const lastSyncMs = data && data.lastDeviceSync ? new Date(data.lastDeviceSync).getTime() : 0;
    const isFresh = lastSyncMs > 0 && (Date.now() - lastSyncMs) < DEVICE_ONLINE_WINDOW_MS;
    if (isFresh) {
      setCloudBadge('Online', 'ok');
    } else {
      setCloudBadge('Device Offline', 'warn');
    }
  }

  function eventsForDate(ymd) {
    const out = [];
    for (const b of state.blocks || []) {
      if (b.recurringDaily || b.date === ymd) {
        out.push({
          kind: 'block',
          id: b.id,
          start: b.start || '',
          end: b.end || '',
          title: b.title || 'Blocked',
          sub: b.reason || (b.recurringDaily ? 'Daily block' : 'Admin block'),
          label: `${b.start || ''} ${b.title || 'Blocked'}`
        });
      }
    }
    for (const m of state.meetings || []) {
      if (m.date === ymd) {
        out.push({
          kind: 'meeting',
          id: m.id,
          start: m.time || '',
          end: m.end || '',
          title: m.title || 'Meeting',
          sub: `${m.durationMin || 30}m · Remind ${m.remindBeforeMin ?? 10}m prior`,
          label: `${m.time || ''} ${m.title || 'Meeting'}`
        });
      }
    }
    for (const bk of state.bookings || []) {
      if (bk.date === ymd) {
        out.push({
          kind: 'booking',
          id: bk.id,
          start: bk.start || '',
          end: bk.end || '',
          title: `${bk.title || 'Booking'} — ${bk.person || ''}`,
          sub: bk.notes || 'Desk reservation',
          label: `${bk.start || ''} ${bk.person || bk.title || 'Booking'}`
        });
      }
    }
    return out.sort((a, b) => a.start.localeCompare(b.start));
  }

  function renderOverview() {
    const st = state.effectiveStatus || 'FREE';
    const today = getColomboDateStr();

    const pill = $('heroStatusPill');
    if (pill) pill.className = `live-pill ${st}`;
    setText('heroStatusText', st === 'FREE' ? 'Desk is Free Now' : `Desk: ${st}`);
    setText('heroStatusSub', state.statusSubtitle || 'Pick a date, choose a time slot, and reserve your spot effortlessly.');
    setText(
      'heroNextEvent',
      state.nextEvent
        ? `Next: ${state.nextEvent.kind} at ${state.nextEvent.time} — ${state.nextEvent.title}`
        : 'No upcoming events remaining today'
    );

    const todayBookings = (state.bookings || []).filter((b) => b.date === today);
    setText('statTodayCount', String(todayBookings.length));

    const todayMeetings = (state.meetings || [])
      .filter((m) => m.date === today)
      .sort((a, b) => (a.time || '').localeCompare(b.time || ''));
    setText(
      'statNextMeeting',
      todayMeetings.length ? `${todayMeetings[0].time} ${todayMeetings[0].title}` : 'None today'
    );
    setText('statBlocksCount', String((state.blocks || []).length));

    setText('admKpiBookings', String((state.bookings || []).length));
    setText('admKpiMeetings', String((state.meetings || []).length));
    setText('admKpiBlocks', String((state.blocks || []).length));
    setText(
      'admKpiSync',
      state.lastDeviceSync
        ? new Date(state.lastDeviceSync).toLocaleTimeString('en-GB', { timeZone: TZ })
        : 'Never'
    );

    if (window.DeskMateOLED) {
      window.DeskMateOLED.update({
        effectiveStatus: st,
        oledLine1: state.oledLine1 || st,
        oledLine2: state.oledLine2 || state.statusSubtitle || '',
        oledLine3: state.oledLine3 || '',
        leds: state.leds || { green: st === 'FREE', red: st !== 'FREE' && st !== 'AWAY' },
        clock: state.clock || { time: getColomboTimeStr().slice(0, 5) },
        suggestedBuzzer: state.suggestedBuzzer || 'none'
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

    checkPendingReminderAlert();
  }

  function renderDaySchedule() {
    const selectedDate = $('bkDate')?.value || getColomboDateStr();
    const today = getColomboDateStr();
    setText('dayScheduleHeading', selectedDate === today ? "Today's Schedule" : `Schedule for ${selectedDate}`);

    const evs = eventsForDate(selectedDate);
    setText('dayScheduleCount', `${evs.length} item${evs.length === 1 ? '' : 's'}`);

    const list = $('dayScheduleList');
    if (!list) return;
    if (!evs.length) {
      list.innerHTML = `<div class="list-item"><span>No bookings, meetings, or blocks on ${esc(selectedDate)}. The desk is wide open!</span></div>`;
      return;
    }
    list.innerHTML = evs
      .map(
        (e) => `
      <div class="list-item">
        <div>
          <span class="cal-chip ${e.kind}" style="display:inline-block">${esc(e.kind.toUpperCase())}</span>
          <strong>${esc(e.title)}</strong>
          <small>${esc(e.start)}${e.end ? `–${esc(e.end)}` : ''} · ${esc(e.sub)}</small>
        </div>
      </div>`
      )
      .join('');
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

    const ymd = toYMD(calCursor);
    heading.textContent = calCursor.toLocaleString('en-US', { weekday: 'long', year: 'numeric', month: 'short', day: 'numeric' });
    const evs = eventsForDate(ymd);
    if (!evs.length) {
      container.innerHTML = `<div class="list-item"><span>No bookings, meetings, or blocks on ${esc(ymd)}.</span><button class="btn btn-primary btn-sm" id="quickBookDay">Book This Day</button></div>`;
    } else {
      container.innerHTML = `<div class="list">${evs.map((e) => `
        <div class="list-item">
          <div>
            <span class="cal-chip ${e.kind}" style="display:inline-block">${esc(e.kind.toUpperCase())}</span>
            <strong>${esc(e.label)}</strong>
            <small>${esc(e.start)}${e.end ? ` – ${esc(e.end)}` : ''}</small>
          </div>
        </div>`).join('')}</div>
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
    const rows = [...(state.meetings || [])].sort((a, b) =>
      `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`)
    );
    mtList.innerHTML = rows.length
      ? rows.map((m) => `
        <div class="list-item">
          <div>
            <strong>${esc(m.title)}</strong>
            <small>${esc(m.date)} | ${esc(m.time)} (${esc(m.durationMin || 30)}m) · Remind ${esc(m.remindBeforeMin ?? 10)}m prior${m.notes ? ` · ${esc(m.notes)}` : ''}</small>
          </div>
        </div>`).join('')
      : '<p class="muted">No upcoming meetings scheduled.</p>';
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
        ? rows.map((b) => `
          <div class="list-item">
            <div>
              <strong>${esc(b.title)} — ${esc(b.person)}</strong>
              <small>${esc(b.date)} | ${esc(b.start)}–${esc(b.end)}${b.notes ? ` · ${esc(b.notes)}` : ''}</small>
            </div>
            <div class="btn-group">
              <button class="btn btn-soft btn-sm" data-edit-bk="${esc(b.id)}">Edit</button>
              <button class="btn btn-outline-danger btn-sm" data-del-bk="${esc(b.id)}">Delete</button>
            </div>
          </div>`).join('')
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
      const rows = [...(state.meetings || [])].sort((a, b) =>
        `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`)
      );
      mtWrap.innerHTML = rows.length
        ? rows.map((m) => `
          <div class="list-item">
            <div>
              <strong>${esc(m.title)}</strong>
              <small>${esc(m.date)} | ${esc(m.time)} (${esc(m.durationMin || 30)}m) · Remind ${esc(m.remindBeforeMin ?? 10)}m</small>
            </div>
            <div class="btn-group">
              <button class="btn btn-soft btn-sm" data-edit-mt="${esc(m.id)}">Edit</button>
              <button class="btn btn-outline-danger btn-sm" data-del-mt="${esc(m.id)}">Delete</button>
            </div>
          </div>`).join('')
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
        ? state.blocks.map((b) => `
          <div class="list-item">
            <div>
              <strong>${esc(b.title)}</strong>
              <small>${b.recurringDaily ? 'Daily' : esc(b.date)} | ${esc(b.start)}–${esc(b.end)}${b.reason ? ` · ${esc(b.reason)}` : ''}</small>
            </div>
            <button class="btn btn-outline-danger btn-sm" data-del-bl="${esc(b.id)}">Delete</button>
          </div>`).join('')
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

  async function refreshState() {
    try {
      const { res, data } = await apiFetch('/api/state');
      if (!res.ok) {
        setCloudBadge(data.configMissing ? 'Redis Missing' : 'Offline', 'err');
        showBanner(data.error || 'Could not reach /api/state');
        return;
      }
      showBanner('');
      state = data;
      updateDeviceBadgeFromState(data);
      renderOverview();
      renderDaySchedule();
      renderCalendar();
      renderMeetingsPublic();
      renderAdminLists();
    } catch (err) {
      setCloudBadge('Offline', 'err');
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

    const tickClock = () => setText('colomboClock', `${getColomboTimeStr().slice(0, 5)} IST`);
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
          const endMin = Math.min(23 * 60 + 55, startMin + mins);
          const pad = (n) => String(n).padStart(2, '0');
          setValue('bkEnd', `${pad(Math.floor(endMin / 60))}:${pad(endMin % 60)}`);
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
      for (const b of past) {
        await apiFetch(`/api/bookings/${encodeURIComponent(b.id)}`, { method: 'DELETE' });
      }
      toast(`Cleared ${past.length} past booking(s)`);
      refreshState();
    });
    on('admClearPastMtBtn', 'click', async () => {
      const todayStr = getColomboDateStr();
      const past = (state.meetings || []).filter((m) => m.date < todayStr);
      for (const m of past) {
        await apiFetch(`/api/meetings/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
      }
      toast(`Cleared ${past.length} past meeting(s)`);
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
        if (window.DeskMateOLED && pat !== 'none') {
          window.DeskMateOLED.playBuzzer(pat);
        }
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
    setInterval(() => {
      if (state && state.lastDeviceSync) {
        updateDeviceBadgeFromState(state);
      }
    }, 2000);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
