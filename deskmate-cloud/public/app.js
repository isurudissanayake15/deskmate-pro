(() => {
  const TZ_OFFSET_MS = 330 * 60 * 1000; // Asia/Colombo UTC+05:30
  let adminToken = localStorage.getItem('deskmate_admin_token') || '';
  let currentState = null;
  let currentBookings = [];
  let cachedLogs = [];
  let serverOffsetMs = 0;
  let lastTickBlink = false;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg, isErr = false) {
    const el = $('toast');
    el.textContent = msg;
    el.className = `toast ${isErr ? 'err' : 'ok'}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 5000);
  }

  function nowMs() {
    return Date.now() + serverOffsetMs;
  }

  function formatColomboTime(ms) {
    const d = new Date(ms + TZ_OFFSET_MS);
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  }

  function toDatetimeLocalColombo(ms) {
    const d = new Date(ms + TZ_OFFSET_MS);
    const yyyy = d.getUTCFullYear();
    const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `${yyyy}-${mo}-${dd}T${hh}:${mm}`;
  }

  function parseColomboLocal(inputVal) {
    if (!inputVal) return NaN;
    // Always treat datetime-local input as Asia/Colombo (+05:30)
    const normalized = inputVal.length === 16 ? `${inputVal}:00+05:30` : `${inputVal}+05:30`;
    return Date.parse(normalized);
  }

  async function apiFetch(url, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
    const resp = await fetch(url, { ...options, headers });
    const raw = await resp.text();
    let data;
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      throw new Error(`Server returned non-JSON (HTTP ${resp.status})`);
    }
    if (!resp.ok || data.ok === false) {
      if (resp.status === 401 && url.includes('/api/admin/')) {
        adminToken = '';
        localStorage.removeItem('deskmate_admin_token');
        updateAdminVisibility();
      }
      const msg = data.error
        ? `${data.error}${data.code ? ` [${data.code}]` : ''}`
        : `Server error (HTTP ${resp.status})`;
      throw new Error(msg);
    }
    return data;
  }

  /* -------- Local real-time expiry/arrival guard (zero stale UI) -------- */
  function getEffectiveState() {
    if (!currentState) return null;
    const now = nowMs();
    const s = { ...currentState };

    if (s.endAt && now >= s.endAt) {
      // Booking or meeting duration ended -> strictly FREE, nothing left behind
      s.status = 'FREE';
      s.headline = 'FREE';
      s.name = '';
      s.purpose = '';
      s.tempOut = false;
      s.tempOutReason = '';
      s.returnAt = null;
      s.returnLabel = '';
      s.meetingActive = false;
      s.awaitingCheckIn = false;
      s.promptB1 = false;
      s.promptText = '';
      s.remainingMin = 0;
      return s;
    }

    if (s.status === 'TEMP_OUT' && s.returnAt && now >= s.returnAt) {
      s.status = 'OCCUPIED';
      s.headline = 'OCCUPIED';
      s.tempOut = false;
      s.tempOutReason = '';
      s.returnAt = null;
      s.returnLabel = '';
      s.meetingActive = false;
    }

    if (s.status === 'FREE' && s.nextBooking && now >= s.nextBooking.startAt && now < s.nextBooking.endAt) {
      if (s.nextBooking.type === 'MEETING') {
        s.status = 'MEETING';
        s.headline = 'MEETING';
        s.name = s.nextBooking.name;
        s.startAt = s.nextBooking.startAt;
        s.endAt = s.nextBooking.endAt;
        s.endLabel = s.nextBooking.endLabel;
        s.returnAt = s.nextBooking.endAt;
        s.returnLabel = s.nextBooking.endLabel;
        s.meetingActive = true;
      } else {
        s.status = 'AWAITING_CHECKIN';
        s.headline = 'ARRIVED?';
        s.name = s.nextBooking.name;
        s.startAt = s.nextBooking.startAt;
        s.endAt = s.nextBooking.endAt;
        s.startLabel = s.nextBooking.startLabel;
        s.endLabel = s.nextBooking.endLabel;
        s.awaitingCheckIn = true;
        s.promptB1 = true;
        s.promptText = 'PRESS B1 CONFIRM';
      }
    }

    if (s.status === 'TEMP_OUT' && s.returnAt) {
      s.remainingMin = Math.max(0, Math.ceil((s.returnAt - now) / 60000));
    } else if (s.endAt && s.status !== 'FREE') {
      s.remainingMin = Math.max(0, Math.ceil((s.endAt - now) / 60000));
    }

    return s;
  }

  /* -------------------- Render Status + OLED Mirror -------------------- */
  function drawOled(s) {
    const canvas = $('oledCanvas');
    if (!canvas || !s) return;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, 128, 64);

    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = '#38bdf8';
    ctx.textBaseline = 'top';

    const clk = formatColomboTime(nowMs());

    // Top bar
    ctx.font = 'bold 8px monospace';
    if (s.status === 'FREE') {
      ctx.fillText(clk, 4, 2);
      ctx.beginPath();
      ctx.arc(121, 6, 2.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillRect(0, 12, 128, 1);

      ctx.font = 'bold 22px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('FREE', 64, 22);
      ctx.textAlign = 'left';

      // Show bottom line ONLY if a future booking exists
      if (s.nextBooking) {
        ctx.fillRect(0, 51, 128, 1);
        ctx.font = '8px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(`NEXT ${s.nextBooking.startLabel}`, 64, 54);
        ctx.textAlign = 'left';
      }
      return;
    }

    if (s.status === 'AWAITING_CHECKIN') {
      if (lastTickBlink) {
        ctx.fillRect(0, 0, 128, 12);
        ctx.fillStyle = '#000000';
      }
      ctx.textAlign = 'center';
      ctx.fillText('ARRIVED?', 64, 2);
      ctx.fillStyle = '#38bdf8';
      ctx.font = 'bold 10px monospace';
      ctx.fillText((s.name || 'Reserved').slice(0, 16), 64, 18);
      ctx.font = '9px monospace';
      ctx.fillText(`${s.startLabel}-${s.endLabel}`, 64, 33);

      // Inverted bottom prompt
      ctx.fillRect(0, 49, 128, 15);
      ctx.fillStyle = '#000000';
      ctx.font = 'bold 9px monospace';
      ctx.fillText('PRESS B1 CONFIRM', 64, 53);
      ctx.textAlign = 'left';
      return;
    }

    if (s.status === 'MEETING') {
      ctx.fillText('MEETING', 4, 2);
      ctx.textAlign = 'right';
      ctx.fillText(`${s.remainingMin}m`, 124, 2);
      ctx.textAlign = 'center';
      ctx.fillRect(0, 12, 128, 1);

      ctx.font = 'bold 11px monospace';
      ctx.fillText((s.name || 'Meeting').slice(0, 15), 64, 17);
      ctx.font = 'bold 10px monospace';
      ctx.fillText(`RETURN AT ${s.returnLabel}`, 64, 32);

      // Progress bar
      const pct = s.endAt > s.startAt ? Math.min(1, Math.max(0, (nowMs() - s.startAt) / (s.endAt - s.startAt))) : 0;
      ctx.strokeRect(10, 44, 108, 5);
      ctx.fillRect(10, 44, Math.round(108 * pct), 5);

      ctx.font = '8px monospace';
      ctx.fillText('B1/B2: END MTG', 64, 54);
      ctx.textAlign = 'left';
      return;
    }

    if (s.status === 'TEMP_OUT') {
      ctx.fillText('TEMP OUT', 4, 2);
      ctx.textAlign = 'right';
      ctx.fillText((s.tempOutReason || 'AWAY').slice(0, 8), 124, 2);
      ctx.textAlign = 'center';
      ctx.fillRect(0, 12, 128, 1);

      ctx.font = 'bold 10px monospace';
      ctx.fillText(`RETURN AT ${s.returnLabel}`, 64, 21);
      ctx.font = '9px monospace';
      ctx.fillText(`${s.remainingMin}m LEFT`, 64, 35);

      ctx.fillRect(0, 51, 128, 1);
      ctx.font = '8px monospace';
      ctx.fillText('B1:BACK  B2:FREE', 64, 54);
      ctx.textAlign = 'left';
      return;
    }

    if (s.status === 'BLOCKED') {
      ctx.fillText('UNAVAILABLE', 4, 2);
      ctx.fillRect(0, 12, 128, 1);
      ctx.textAlign = 'center';
      ctx.font = 'bold 10px monospace';
      ctx.fillText((s.blackoutTitle || 'BLOCKED').slice(0, 15), 64, 24);
      ctx.font = '9px monospace';
      ctx.fillText(`UNTIL ${s.endLabel}`, 64, 39);
      ctx.textAlign = 'left';
      return;
    }

    // OCCUPIED
    ctx.fillText('OCCUPIED', 4, 2);
    ctx.textAlign = 'right';
    ctx.fillText(`${s.remainingMin}m`, 124, 2);
    ctx.textAlign = 'center';
    ctx.fillRect(0, 12, 128, 1);

    ctx.font = 'bold 12px monospace';
    ctx.fillText((s.name || 'User').slice(0, 14), 64, 18);
    ctx.font = '9px monospace';
    ctx.fillText(`UNTIL ${s.endLabel}`, 64, 33);

    const pct = s.endAt > s.startAt ? Math.min(1, Math.max(0, (nowMs() - s.startAt) / (s.endAt - s.startAt))) : 0;
    ctx.strokeRect(10, 44, 108, 5);
    ctx.fillRect(10, 44, Math.round(108 * pct), 5);

    ctx.font = '8px monospace';
    ctx.fillText('B1:+15m  B2:TEMP', 64, 54);
    ctx.textAlign = 'left';
  }

  function updateLeds(s) {
    const g = $('ledGreen');
    const r = $('ledRed');
    g.classList.remove('on');
    r.classList.remove('on');
    if (!s) return;
    if (s.status === 'FREE') {
      g.classList.add('on');
    } else if (s.status === 'AWAITING_CHECKIN') {
      if (lastTickBlink) g.classList.add('on');
      else r.classList.add('on');
    } else if (s.status === 'OCCUPIED') {
      r.classList.add('on');
    } else if (s.status === 'TEMP_OUT') {
      if (lastTickBlink) r.classList.add('on');
    } else if (s.status === 'MEETING') {
      r.classList.add('on');
      if (lastTickBlink) g.classList.add('on');
    } else if (s.status === 'BLOCKED') {
      if (lastTickBlink) r.classList.add('on');
    }
  }

  function renderUI() {
    const s = getEffectiveState();
    if (!s) return;

    $('deskTitle').textContent = s.deskName || 'DeskMate PRO';
    $('colomboClock').textContent = formatColomboTime(nowMs());
    $('deviceConn').textContent = s.deviceOnline ? 'Device: Online' : 'Device: Offline';
    $('liveDot').style.background = s.status === 'FREE' ? 'var(--secondary)' : s.status === 'AWAITING_CHECKIN' ? 'var(--warning)' : 'var(--danger)';

    const badge = $('statusBadge');
    badge.textContent = s.status;
    badge.className = 'badge';
    if (s.status === 'AWAITING_CHECKIN') badge.classList.add('awaiting');
    else if (s.status === 'OCCUPIED') badge.classList.add('occupied');
    else if (s.status === 'TEMP_OUT') badge.classList.add('temp');
    else if (s.status === 'MEETING') badge.classList.add('meeting');
    else if (s.status === 'BLOCKED') badge.classList.add('blocked');

    $('statusHeadline').textContent =
      s.status === 'AWAITING_CHECKIN'
        ? 'PRESS B1 TO CONFIRM'
        : s.status === 'MEETING'
          ? `MEETING · RETURN AT ${s.returnLabel}`
          : s.status === 'TEMP_OUT'
            ? `TEMP OUT · RETURN AT ${s.returnLabel}`
            : s.status;

    const meta = [];
    if (s.status === 'FREE') {
      $('statusDetail').textContent = 'Desk is completely free.';
      if (s.nextBooking) {
        meta.push(`Next: ${s.nextBooking.type} (${s.nextBooking.name}) at ${s.nextBooking.startLabel}-${s.nextBooking.endLabel}`);
      }
      $('publicB1Btn').textContent = 'B1: Walk-Up 30m';
    } else if (s.status === 'AWAITING_CHECKIN') {
      $('statusDetail').textContent = `${s.name} booking started (${s.startLabel}–${s.endLabel}). Press hardware B1 or Check In below.`;
      meta.push(`Window: ${s.startLabel}-${s.endLabel}`);
      $('publicB1Btn').textContent = 'B1: Confirm Arrival';
    } else if (s.status === 'MEETING') {
      $('statusDetail').textContent = `${s.name} · Auto-clears to FREE at ${s.returnLabel}.`;
      meta.push(`Return at: ${s.returnLabel}`, `Left: ${s.remainingMin}m`);
      $('publicB1Btn').textContent = 'B1: End Meeting';
    } else if (s.status === 'TEMP_OUT') {
      $('statusDetail').textContent = `${s.name} stepped out (${s.tempOutReason || 'AWAY'}).`;
      meta.push(`Return at: ${s.returnLabel}`, `Booking ends: ${s.endLabel}`);
      $('publicB1Btn').textContent = 'B1: I am Back';
    } else if (s.status === 'BLOCKED') {
      $('statusDetail').textContent = `Blocked: ${s.blackoutTitle} until ${s.endLabel}.`;
      $('publicB1Btn').textContent = 'B1: Walk-Up';
    } else {
      $('statusDetail').textContent = `${s.name} · ${s.purpose || 'In session'}`;
      meta.push(`Ends: ${s.endLabel}`, `Left: ${s.remainingMin}m`);
      $('publicB1Btn').textContent = 'B1: Extend +15m';
    }

    $('statusMeta').innerHTML = meta.map((m) => `<span class="meta-pill">${escHtml(m)}</span>`).join('');
    drawOled(s);
    updateLeds(s);
  }

  function renderSchedule(bookings) {
    currentBookings = bookings || [];
    const tb = $('scheduleBody');
    if (!currentBookings.length) {
      tb.innerHTML = '<tr><td colspan="6" class="empty">No active or upcoming bookings.</td></tr>';
      return;
    }
    tb.innerHTML = currentBookings
      .map(
        (b) => `
      <tr>
        <td>${escHtml(b.type)}</td>
        <td>${escHtml(b.name)}</td>
        <td>${escHtml(b.startLabel || '')}</td>
        <td>${escHtml(b.endLabel || '')}</td>
        <td>${escHtml(b.status)}</td>
        <td><button class="btn btn-outline" data-cancel-id="${escHtml(b.id)}" type="button">Cancel</button></td>
      </tr>`
      )
      .join('');
  }

  async function refreshState() {
    try {
      const data = await apiFetch('/api/state', { method: 'GET' });
      currentState = data.state;
      serverOffsetMs = data.state.serverNow - Date.now();
      renderUI();
      renderSchedule(data.bookings || []);
      if (adminToken && !$('adminSection').classList.contains('hidden')) {
        await refreshAdminData();
      }
    } catch (e) {
      console.error(e);
      showToast(`Sync failed: ${e.message}`, true);
    }
  }

  async function refreshAdminData() {
    if (!adminToken) return;
    try {
      const data = await apiFetch('/api/admin/logs', { method: 'GET' });
      cachedLogs = data.logs || [];
      $('setDeskName').value = data.settings?.deskName || 'DeskMate PRO';
      $('setGraceMin').value = data.settings?.checkInGraceMin ?? 15;
      $('setWalkUpMin').value = data.settings?.defaultWalkUpMin ?? 30;
      $('setTempOutMin').value = data.settings?.defaultTempOutMin ?? 15;

      const blEl = $('blackoutList');
      const bls = data.blackouts || [];
      blEl.innerHTML = bls.length
        ? bls
            .map(
              (bl) => `
          <li>
            <span>${escHtml(bl.title)} (${formatColomboTime(bl.startAt)}–${formatColomboTime(bl.endAt)})</span>
            <button class="btn btn-ghost" data-del-bl="${escHtml(bl.id)}" type="button">Delete</button>
          </li>`
            )
            .join('')
        : '<li><span>No blackouts.</span></li>';

      $('logsBody').innerHTML = cachedLogs.length
        ? cachedLogs
            .slice(0, 60)
            .map(
              (l) => `
          <tr>
            <td>${escHtml(l.timeLabel || '')}</td>
            <td>${escHtml(l.actor)}</td>
            <td>${escHtml(l.event)}</td>
            <td>${escHtml(l.detail)}</td>
          </tr>`
            )
            .join('')
        : '<tr><td colspan="4" class="empty">No logs yet.</td></tr>';
    } catch (e) {
      showToast(`Admin fetch failed: ${e.message}`, true);
    }
  }

  function updateAdminVisibility() {
    const authed = Boolean(adminToken);
    $('adminLoginForm').classList.toggle('hidden', authed);
    $('adminBody').classList.toggle('hidden', !authed);
    $('adminLogoutBtn').classList.toggle('hidden', !authed);
  }

  async function sendMirrorAction(action, btn) {
    if (!adminToken) return showToast('Please unlock Admin Panel first.', true);
    const payload = {
      action,
      source: 'ADMIN_MIRROR',
      reason: $('mirrorReason').value.trim() || 'BREAK',
      minutes:
        action === 'TEMP_OUT'
          ? Number($('mirrorTempMin').value || 15)
          : action === 'MEETING'
            ? Number($('mirrorMeetingMin').value || 30)
            : action === 'EXTEND'
              ? 15
              : action === 'WALK_UP'
                ? Number($('setWalkUpMin').value || 30)
                : undefined
    };
    if (btn) btn.disabled = true;
    try {
      const data = await apiFetch('/api/admin/mirror', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      currentState = data.state;
      renderUI();
      showToast(data.message || `${action} done`);
      await refreshState();
    } catch (e) {
      showToast(e.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function setDefaultBookingInputs() {
    const start = nowMs() + 2 * 60000;
    const end = start + 30 * 60000;
    $('bkStart').value = toDatetimeLocalColombo(start);
    $('bkEnd').value = toDatetimeLocalColombo(end);
    $('blStart').value = toDatetimeLocalColombo(start);
    $('blEnd').value = toDatetimeLocalColombo(end + 30 * 60000);
  }

  function exportCsv() {
    if (!cachedLogs.length) return showToast('No logs to export yet.', true);
    const rows = [['Time (+05:30)', 'Actor', 'Event', 'Detail']];
    cachedLogs.forEach((l) => rows.push([l.timeLabel, l.actor, l.event, l.detail]));
    const csv = '\uFEFF' + rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'deskmate-logs.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /* -------------------------- Wire Events -------------------------- */
  function init() {
    const savedTheme = localStorage.getItem('deskmate_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
    $('themeToggle').textContent = savedTheme === 'dark' ? 'Light Mode' : 'Dark Mode';

    $('themeToggle').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('deskmate_theme', next);
      $('themeToggle').textContent = next === 'dark' ? 'Light Mode' : 'Dark Mode';
    });

    $('adminToggleBtn').addEventListener('click', () => {
      $('adminSection').classList.toggle('hidden');
      updateAdminVisibility();
      if (adminToken && !$('adminSection').classList.contains('hidden')) {
        refreshAdminData();
      }
    });

    $('refreshBtn').addEventListener('click', refreshState);

    document.querySelectorAll('[data-public-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const data = await apiFetch('/api/device/sync', {
            method: 'POST',
            body: JSON.stringify({ action: btn.dataset.publicAction })
          });
          currentState = data.state;
          renderUI();
          showToast(data.message || 'Updated');
          await refreshState();
        } catch (e) {
          showToast(e.message, true);
        } finally {
          btn.disabled = false;
        }
      });
    });

    $('bookingForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const startAt = parseColomboLocal($('bkStart').value);
      const endAt = parseColomboLocal($('bkEnd').value);
      try {
        const data = await apiFetch('/api/bookings', {
          method: 'POST',
          body: JSON.stringify({
            type: $('bkType').value,
            name: $('bkName').value.trim(),
            purpose: $('bkPurpose').value.trim(),
            startAt,
            endAt,
            startNow: false
          })
        });
        currentState = data.state;
        renderUI();
        showToast('Booking scheduled.');
        await refreshState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('startNowBtn').addEventListener('click', async () => {
      const startAt = nowMs();
      const endAt = parseColomboLocal($('bkEnd').value);
      try {
        const data = await apiFetch('/api/bookings', {
          method: 'POST',
          body: JSON.stringify({
            type: $('bkType').value,
            name: $('bkName').value.trim() || 'Isuru',
            purpose: $('bkPurpose').value.trim(),
            startAt,
            endAt: Number.isFinite(endAt) && endAt > startAt ? endAt : startAt + 30 * 60000,
            startNow: true
          })
        });
        currentState = data.state;
        renderUI();
        showToast('Session started immediately.');
        await refreshState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('scheduleBody').addEventListener('click', async (e) => {
      const id = e.target.dataset?.cancelId;
      if (!id) return;
      try {
        const data = await apiFetch(`/api/bookings/${encodeURIComponent(id)}`, { method: 'DELETE' });
        currentState = data.state;
        renderUI();
        showToast('Booking cancelled.');
        await refreshState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('adminLoginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const data = await apiFetch('/api/admin/login', {
          method: 'POST',
          body: JSON.stringify({ password: $('adminPasswordInput').value })
        });
        adminToken = data.token;
        localStorage.setItem('deskmate_admin_token', adminToken);
        $('adminPasswordInput').value = '';
        updateAdminVisibility();
        showToast('Admin unlocked.');
        await refreshAdminData();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('adminLogoutBtn').addEventListener('click', () => {
      adminToken = '';
      localStorage.removeItem('deskmate_admin_token');
      updateAdminVisibility();
      showToast('Logged out.');
    });

    document.querySelectorAll('[data-mirror]').forEach((btn) => {
      btn.addEventListener('click', () => sendMirrorAction(btn.dataset.mirror, btn));
    });

    $('settingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await apiFetch('/api/admin/settings', {
          method: 'POST',
          body: JSON.stringify({
            deskName: $('setDeskName').value.trim(),
            checkInGraceMin: Number($('setGraceMin').value),
            defaultWalkUpMin: Number($('setWalkUpMin').value),
            defaultTempOutMin: Number($('setTempOutMin').value)
          })
        });
        showToast('Settings saved.');
        await refreshState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('blackoutForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await apiFetch('/api/admin/blackouts', {
          method: 'POST',
          body: JSON.stringify({
            title: $('blTitle').value.trim(),
            startAt: parseColomboLocal($('blStart').value),
            endAt: parseColomboLocal($('blEnd').value)
          })
        });
        showToast('Blackout added.');
        await refreshState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('blackoutList').addEventListener('click', async (e) => {
      const id = e.target.dataset?.delBl;
      if (!id) return;
      try {
        await apiFetch(`/api/admin/blackouts?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast('Blackout removed.');
        await refreshState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('exportCsvBtn').addEventListener('click', exportCsv);
    $('printPdfBtn').addEventListener('click', () => window.print());

    setDefaultBookingInputs();
    updateAdminVisibility();
    refreshState();

    // Blink + live clock + instant expiry/check-in transition tick (500ms)
    setInterval(() => {
      lastTickBlink = !lastTickBlink;
      renderUI();
    }, 500);

    // Server sync poll (3s)
    setInterval(refreshState, 3000);
  }

  init();
})();
