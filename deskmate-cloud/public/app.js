(function () {
  const TZ = 'Asia/Colombo';
  let state = {
    effectiveStatus: 'FREE',
    statusSubtitle: 'Loading...',
    bookings: [],
    meetings: [],
    blocks: [],
    buzzerAlert: { pattern: 'none', nonce: 0 }
  };
  let lastBuzzerNonce = 0;
  let adminToken = sessionStorage.getItem('dm_admin_token') || '';
  let calView = 'month';
  let calCursor = getColomboTodayObj();

  const $ = (id) => document.getElementById(id);

  // Safe listener helper — never crashes init() if an element ID is missing in index.html
  function on(id, event, handler) {
    const el = $(id);
    if (!el) {
      console.warn(`[DeskMate] Missing element #${id} in index.html`);
      return null;
    }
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

  function toast(msg, kind = 'ok') {
    const box = $('toastContainer');
    if (!box) {
      console.log(`[toast:${kind}]`, msg);
      return;
    }
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3500);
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
    el.className = `chip ${cls}`;
  }

  function renderOverview() {
    const st = state.effectiveStatus || 'FREE';
    const badge = $('statusTitle');
    if (badge) {
      badge.textContent = st;
      badge.className = `status-badge status-${st}`;
    }
    setText('statusSubtitle', state.statusSubtitle || 'Ready');
    setText(
      'nextEventText',
      state.nextEvent
        ? `Next: ${state.nextEvent.kind} at ${state.nextEvent.time} — ${state.nextEvent.title}`
        : 'No upcoming events remaining today'
    );
    const dev = state.deviceInfo || {};
    setText(
      'deviceMetaText',
      `Device FW: ${dev.fw || '-'} | IP: ${dev.ip || '-'} | RSSI: ${dev.rssi ?? '-'} dBm`
    );

    setText('kpiBookings', String((state.bookings || []).length));
    setText('kpiMeetings', String((state.meetings || []).length));
    setText('kpiBlocks', String((state.blocks || []).length));
    setText(
      'kpiLastSync',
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
      } else if (lastBuzzerNonce === 0) {
        lastBuzzerNonce = nonce;
      }
    }
  }

  function eventsForDate(ymd) {
    const out = [];
    for (const b of state.blocks || []) {
      if (b.recurringDaily || b.date === ymd) {
        out.push({ kind: 'block', id: b.id, start: b.start || '', end: b.end || '', label: `${b.start || ''} ${b.title || ''}` });
      }
    }
    for (const m of state.meetings || []) {
      if (m.date === ymd) {
        out.push({ kind: 'meeting', id: m.id, start: m.time || '', end: m.end || '', label: `${m.time || ''} ${m.title || ''}` });
      }
    }
    for (const bk of state.bookings || []) {
      if (bk.date === ymd) {
        out.push({ kind: 'booking', id: bk.id, start: bk.start || '', end: bk.end || '', label: `${bk.start || ''} ${bk.person || ''}` });
      }
    }
    return out.sort((a, b) => a.start.localeCompare(b.start));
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
      const startOffset = (first.getDay() + 6) % 7; // Mon start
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

    // Day view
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
      switchTab('bookings');
    });
  }

  function renderLists() {
    const bkList = $('bookingsList');
    if (bkList) {
      bkList.innerHTML = (state.bookings || []).length
        ? state.bookings.map((b) => `
          <div class="list-item">
            <div>
              <strong>${esc(b.title)} — ${esc(b.person)}</strong>
              <small>${esc(b.date)} | ${esc(b.start)}–${esc(b.end)}${b.notes ? ` · ${esc(b.notes)}` : ''}</small>
            </div>
            <button class="btn btn-ghost btn-sm" data-del-bk="${esc(b.id)}">Delete</button>
          </div>`).join('')
        : '<p class="muted">No bookings scheduled yet.</p>';

      bkList.querySelectorAll('[data-del-bk]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const { res, data } = await apiFetch(`/api/bookings/${encodeURIComponent(btn.dataset.delBk)}`, { method: 'DELETE' });
          if (!res.ok) return toast(data.error || 'Delete failed', 'err');
          toast('Booking removed');
          refreshState();
        });
      });
    }

    const mtList = $('meetingsList');
    if (mtList) {
      mtList.innerHTML = (state.meetings || []).length
        ? state.meetings.map((m) => `
          <div class="list-item">
            <div>
              <strong>${esc(m.title)}</strong>
              <small>${esc(m.date)} | ${esc(m.time)} (${esc(m.durationMin)}m) · Remind ${esc(m.remindBeforeMin)}m prior</small>
            </div>
            <button class="btn btn-ghost btn-sm" data-del-mt="${esc(m.id)}">Delete</button>
          </div>`).join('')
        : '<p class="muted">No meeting reminders yet.</p>';

      mtList.querySelectorAll('[data-del-mt]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const { res, data } = await apiFetch(`/api/meetings/${encodeURIComponent(btn.dataset.delMt)}`, { method: 'DELETE' });
          if (!res.ok) return toast(data.error || 'Delete failed', 'err');
          toast('Meeting removed');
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
            <button class="btn btn-ghost btn-sm" data-del-bl="${esc(b.id)}">Delete</button>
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

  function syncAdminView() {
    const loggedIn = Boolean(adminToken);
    const loginCard = $('adminLoginCard');
    const dashCard = $('adminDashCard');
    if (loginCard) loginCard.classList.toggle('hidden', loggedIn);
    if (dashCard) dashCard.classList.toggle('hidden', !loggedIn);
    if (loggedIn) loadDiagnostics();
  }

  async function loadDiagnostics() {
    const { data } = await apiFetch('/api/health');
    const box = $('diagBox');
    if (box) box.textContent = JSON.stringify(data, null, 2);
  }

  async function refreshState() {
    try {
      const { res, data } = await apiFetch('/api/state');
      if (!res.ok) {
        setCloudBadge(data.configMissing ? 'Redis Missing' : 'Offline', 'status-err');
        showBanner(data.error || 'Could not reach /api/state');
        return;
      }
      showBanner('');
      setCloudBadge('Cloud Synced', 'status-ok');
      state = data;
      renderOverview();
      renderCalendar();
      renderLists();
    } catch (err) {
      setCloudBadge('Offline', 'status-err');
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

    // Theme restore
    const savedTheme = localStorage.getItem('dm_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
    setText('themeToggle', savedTheme === 'dark' ? 'Light Mode' : 'Dark Mode');
    on('themeToggle', 'click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('dm_theme', next);
      setText('themeToggle', next === 'dark' ? 'Light Mode' : 'Dark Mode');
    });

    // Live Colombo clock
    const tickClock = () => setText('colomboClock', `${getColomboTimeStr()} IST`);
    tickClock();
    setInterval(tickClock, 1000);

    // Tabs
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // OLED Controls
    on('muteBuzzerBtn', 'click', () => {
      if (!window.DeskMateOLED) return;
      const isMuted = window.DeskMateOLED.toggleMute();
      setText('muteBuzzerBtn', isMuted ? 'Sound: OFF' : 'Sound: ON');
    });
    on('btnTestBuzzer', 'click', () => window.DeskMateOLED && window.DeskMateOLED.playBuzzer('meeting'));
    on('btnRefreshState', 'click', refreshState);

    const statusBtns = $('statusButtons');
    if (statusBtns) {
      statusBtns.querySelectorAll('[data-status]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!adminToken) {
            toast('Sign in on the Admin Panel tab to change desk status', 'err');
            switchTab('admin');
            return;
          }
          const { res, data } = await apiFetch('/api/admin/status', {
            method: 'POST',
            body: JSON.stringify({ deskStatus: btn.dataset.status, statusNote: `Set to ${btn.dataset.status}` })
          });
          if (!res.ok) return toast(data.error || 'Failed to update status', 'err');
          toast(`Status set to ${btn.dataset.status}`);
          refreshState();
        });
      });
    }

    // Calendar Controls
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

    // Forms
    on('bookingForm', 'submit', async (e) => {
      e.preventDefault();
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
      if (!res.ok) return toast(data.error || 'Booking failed', 'err');
      e.target.reset();
      setValue('bkDate', getColomboDateStr());
      setValue('bkStart', '09:00');
      setValue('bkEnd', '10:30');
      toast('Booking added');
      refreshState();
    });

    on('meetingForm', 'submit', async (e) => {
      e.preventDefault();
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
      if (!res.ok) return toast(data.error || 'Meeting failed', 'err');
      e.target.reset();
      setValue('mtDate', getColomboDateStr());
      setValue('mtTime', '14:00');
      setValue('mtDuration', '30');
      setValue('mtRemind', '10');
      toast('Meeting reminder scheduled');
      refreshState();
    });

    on('adminLoginForm', 'submit', async (e) => {
      e.preventDefault();
      const errEl = $('adminLoginError');
      if (errEl) errEl.classList.add('hidden');
      const { res, data } = await apiFetch('/api/admin/login', {
        method: 'POST',
        body: JSON.stringify({
          username: $('adminUser')?.value || '',
          password: $('adminPass')?.value || ''
        })
      });
      if (!res.ok) {
        if (errEl) {
          errEl.textContent = data.error || 'Login failed';
          errEl.classList.remove('hidden');
        }
        return;
      }
      adminToken = data.token;
      sessionStorage.setItem('dm_admin_token', adminToken);
      toast('Signed in as Admin');
      syncAdminView();
    });

    on('adminLogoutBtn', 'click', () => {
      adminToken = '';
      sessionStorage.removeItem('dm_admin_token');
      syncAdminView();
      toast('Signed out');
    });

    on('blockForm', 'submit', async (e) => {
      e.preventDefault();
      const { res, data } = await apiFetch('/api/admin/blocks', {
        method: 'POST',
        body: JSON.stringify({
          title: $('blTitle')?.value || '',
          date: $('blDate')?.value || '',
          start: $('blStart')?.value || '',
          end: $('blEnd')?.value || '',
          recurringDaily: Boolean($('blRecurring')?.checked),
          reason: $('blReason')?.value || ''
        })
      });
      if (!res.ok) return toast(data.error || 'Failed to add block', 'err');
      e.target.reset();
      setValue('blDate', getColomboDateStr());
      setValue('blStart', '12:00');
      setValue('blEnd', '13:00');
      toast('Blackout block added');
      refreshState();
    });

    on('adminStatusForm', 'submit', async (e) => {
      e.preventDefault();
      const { res, data } = await apiFetch('/api/admin/status', {
        method: 'POST',
        body: JSON.stringify({
          deskStatus: $('admDeskStatus')?.value || 'FREE',
          currentUser: $('admDeskUser')?.value || '',
          statusNote: $('admDeskNote')?.value || ''
        })
      });
      if (!res.ok) return toast(data.error || 'Failed to update status', 'err');
      toast('Desk status updated');
      refreshState();
    });

    on('admBuzzerBtn', 'click', async () => {
      const pattern = $('admBuzzerSelect')?.value || 'short';
      const { res, data } = await apiFetch('/api/admin/buzzer', {
        method: 'POST',
        body: JSON.stringify({ pattern })
      });
      if (!res.ok) return toast(data.error || 'Failed to send buzzer pattern', 'err');
      if (window.DeskMateOLED) window.DeskMateOLED.playBuzzer(pattern);
      toast(`Buzzer set: ${pattern}`);
    });

    on('admTestSyncBtn', 'click', async () => {
      const { data } = await apiFetch('/api/device/sync');
      const box = $('diagBox');
      if (box) box.textContent = JSON.stringify(data, null, 2);
      toast('Checked /api/device/sync');
    });

    if (window.DeskMateOLED && typeof window.DeskMateOLED.startLoop === 'function') {
      window.DeskMateOLED.startLoop();
    }
    syncAdminView();
    refreshState();
    setInterval(refreshState, 5000);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
