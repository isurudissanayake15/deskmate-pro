/**
 * DeskMate PRO v2.0 — Interactive Web Portal & Admin Controller
 * Syncs with /api/desk (Vercel + Upstash Redis) and includes a clearly-labeled
 * Local Demo Preview fallback if Upstash Redis is not yet configured.
 */
(() => {
  "use strict";

  const API_BASE = "/api/desk";
  const POLL_MS = 3500;
  const LONG_PRESS_MS = 780;

  // ---------- Utility Helpers ----------
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  const pad2 = (n) => String(n).padStart(2, "0");
  const toMin = (t) => {
    if (!t) return 0;
    if (t === "24:00") return 1440;
    const [h, m] = String(t).split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const minToTime = (m) => {
    const c = Math.max(0, Math.min(1440, Math.round(m)));
    if (c === 1440) return "24:00";
    return `${pad2(Math.floor(c / 60))}:${pad2(c % 60)}`;
  };
  const dateOfOffset = (baseDateStr, deltaDays) => {
    const d = new Date(baseDateStr + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + deltaDays);
    return d.toISOString().slice(0, 10);
  };
  const dowOf = (dateStr) => new Date(dateStr + "T12:00:00Z").getUTCDay();

  function toast(msg, type = "ok") {
    const stack = $("toastStack");
    if (!stack) return;
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transform = "translateY(8px)";
      setTimeout(() => el.remove(), 220);
    }, 3400);
  }

  function blockMatchesDate(blk, dateStr) {
    if (!blk || blk.active === false) return false;
    if (dateStr < blk.start_date) return false;
    if (!blk.recurrence || blk.recurrence === "none") return dateStr <= (blk.end_date || blk.start_date);
    if (blk.end_date && dateStr > blk.end_date) return false;
    const dow = dowOf(dateStr);
    if (blk.recurrence === "daily") return true;
    if (blk.recurrence === "weekdays") return dow >= 1 && dow <= 5;
    if (blk.recurrence === "weekly") return dow === dowOf(blk.start_date);
    return false;
  }

  function nowLocalObj(offsetMin = 330) {
    const d = new Date(Date.now() + offsetMin * 60000);
    const dateStr = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const timeStr = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
    const clockStr = `${timeStr}:${pad2(d.getUTCSeconds())}`;
    return { dateStr, timeStr, clockStr, minOfDay: d.getUTCHours() * 60 + d.getUTCMinutes() };
  }

  // ---------- Use Cases Catalog ----------
  const USE_CASES = [
    {
      id: "standard_office",
      img: "/assets/uc-hotdesk.svg",
      title: "Standard Office Hot-Desking",
      sim: "PRESENT",
      desc: "Employee reserves a desk slot on the web calendar, taps B1 on arrival, steps away with B2 (TEMP OUT keeps the booking locked), returns via B1, and checks out cleanly.",
      steps: ["Web Book", "B1 Arrive", "B2 Temp Out", "B1 Return", "+B2 End"],
      presetable: true,
    },
    {
      id: "exam_lockout",
      img: "/assets/uc-lockout.svg",
      title: "Exam / Lab Equipment Lockout",
      sim: "BLOCKED",
      desc: "Administrator blocks a specific date, date range, or time window with a reason. Web booking API rejects conflicts and the OLED displays an animated padlock shield blocking walk-ups.",
      steps: ["Admin Login", "Block Window", "API 409 Guard", "OLED Shield"],
      presetable: true,
    },
    {
      id: "meeting_sprint",
      img: "/assets/uc-meeting.svg",
      title: "5-Min Meeting Reminder & State Safety",
      sim: "REMINDER",
      desc: "Fires an animated bell alert + two short beeps (100ms ON, 150ms GAP, 100ms ON) five minutes before meetings. Acknowledging via B1 preserves TEMP_OUT and never falsely checks you back in.",
      steps: ["T-5m Alert", "2 Short Beeps", "B1 Ack", "TEMP_OUT Kept"],
      presetable: true,
    },
    {
      id: "walkup_focus",
      img: "/assets/uc-walkup.svg",
      title: "Walk-Up Quick Booking",
      sim: "PICKER",
      desc: "At a free desk, hold B1 for an instant 1-hour focus session or tap B1 to pick 30m–4h. Duration is auto-capped before the next scheduled booking or admin block.",
      steps: ["B1 Picker", "Auto-Cap", "Confirm", "Live Sync"],
      presetable: false,
    },
    {
      id: "maintenance_window",
      img: "/assets/uc-maintenance.svg",
      title: "Recurring Maintenance & Cleaning",
      sim: "BLOCKED",
      desc: "Schedule repeating daily, weekday, or weekly maintenance windows (e.g., 12:30–13:30 lunch check) across the calendar with automatic booking conflict prompts.",
      steps: ["Mon–Fri Repeat", "Conflict Check", "Override Option", "Auto-Unblock"],
      presetable: true,
    },
    {
      id: "offline_resilience",
      img: "/assets/uc-offline.svg",
      title: "Wi-Fi Outage & NVS Recovery",
      sim: "OFFLINE",
      desc: "If Wi-Fi or Vercel drops, DeskMate keeps rendering local bookings, firing reminders, and queueing B1/B2 button events in ESP32 NVS memory until reconnected.",
      steps: ["Cache Active", "Local Clock", "Queue Events", "Idempotent Sync"],
      presetable: false,
    },
    {
      id: "shared_lab",
      img: "/assets/uc-hybrid.svg",
      title: "Shared Hybrid / Research Desk",
      sim: "AWAITING_ARRIVAL",
      desc: "Multi-employee directory with configurable missed check-in grace period (e.g., 15 min) that automatically releases no-show bookings so others can use the desk.",
      steps: ["Directory", "Grace Timer", "Auto NO_SHOW", "Audit CSV"],
      presetable: true,
    },
  ];

  // ---------- Application State ----------
  let token = sessionStorage.getItem("dm_admin_token") || "";
  let adminSession = null;
  let demoMode = false;
  let state = null;
  let mirrorSimMode = "LIVE"; // "LIVE" or forced screen preview string
  let calView = "month";
  let calCursor = new Date();
  let selectedDate = null;
  let pendingBlockPayload = null;
  let localPickerMinutes = 60;
  let localConfirmTimer = null;
  let localConfirmPrev = "PRESENT";
  let localSimReminder = null;
  let lastAutoAlertKey = "";

  // Initialize OLED Mirror
  const mirror = new window.DeskMateOledMirror(
    "oledCanvas",
    $("mirrorLedGreen"),
    $("mirrorLedRed"),
    $("mirrorBuzzerBadge")
  );
  mirror.start();

  // ---------- Theme ----------
  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("dm_theme", theme);
    $("themeIconSun").classList.toggle("hidden", theme === "light");
    $("themeIconMoon").classList.toggle("hidden", theme !== "light");
  }
  applyTheme(localStorage.getItem("dm_theme") || "dark");
  $("themeToggleBtn").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    applyTheme(cur === "dark" ? "light" : "dark");
  });

  // ---------- Audio Toggle ----------
  $("audioBuzzerToggle").addEventListener("change", (e) => {
    mirror.audioEnabled = e.target.checked;
  });

  // ---------- Demo Fallback State (only used if Redis/API returns 503 or unreachable) ----------
  function makeDemoState() {
    const l = nowLocalObj(330);
    return {
      ok: true,
      is_admin: false,
      desk: {
        desk_id: "DESK-01",
        label: "Smart Desk 01 — Demo Preview",
        device_id: "ESP32C3-DEMO",
        firmware_version: "2.0.0",
        connectivity: "OFFLINE",
        wifi_rssi: -58,
        free_heap: 214500,
        uptime_sec: 4820,
        ip: "192.168.1.42",
        clock_valid: true,
        rtc_present: false,
        display_state: "PRESENT",
      },
      settings: {
        desk_id: "DESK-01",
        desk_label: "Smart Desk 01 — Demo Preview",
        timezone: "Asia/Colombo",
        tz_offset_minutes: 330,
        reminder_default_minutes: 5,
        late_meeting_policy: "immediate",
        missed_checkin_minutes: 0,
        allow_walkup_booking: true,
        require_admin_for_bookings: false,
        buzzer_enabled: true,
        buzzer_mode: "active",
        oled_brightness: 255,
        oled_burnin_shift: true,
      },
      employees: [
        { employee_id: "emp_isuru", display_name: "Isuru D.", department: "Physics & CS" },
        { employee_id: "emp_kasun", display_name: "Kasun P.", department: "Embedded Lab" },
      ],
      bookings: [
        {
          booking_id: "bk_demo1",
          employee_id: "emp_isuru",
          employee_name: "Isuru D.",
          date: l.dateStr,
          start_time: minToTime(Math.max(0, l.minOfDay - 30)),
          end_time: minToTime(Math.min(1439, l.minOfDay + 90)),
          status: "PRESENT",
          arrival_time: `${l.dateStr}T${minToTime(Math.max(0, l.minOfDay - 30))}:00`,
          source: "demo",
        },
      ],
      meetings: [
        {
          meeting_id: "mtg_demo1",
          title: "Design Sync",
          date: l.dateStr,
          start_time: minToTime(Math.min(1435, l.minOfDay + 25)),
          end_time: minToTime(Math.min(1439, l.minOfDay + 55)),
          reminder_offset_minutes: 5,
          reminder_fired: false,
          reminder_acked: false,
        },
      ],
      blocks: [
        {
          block_id: "blk_demo1",
          title: "Lunch Maintenance",
          category: "Maintenance",
          reason: "Daily desk calibration & cleaning",
          start_date: l.dateStr,
          end_date: dateOfOffset(l.dateStr, 7),
          all_day: false,
          start_time: "12:30",
          end_time: "13:30",
          recurrence: "weekdays",
          active: true,
        },
      ],
      events: [
        { event_id: "e1", event_type: "ARRIVAL", resulting_status: "PRESENT", actor: "device", event_time: `${l.dateStr}T${l.timeStr}:00`, note: "Isuru D. confirmed arrival (Demo Mode)" },
      ],
      computed: {
        local: { dateStr: l.dateStr, timeStr: l.timeStr, isoLocal: `${l.dateStr}T${l.clockStr}`, minutesOfDay: l.minOfDay },
        desk_state: "PRESENT",
        active_block: null,
        active_booking: null,
        next_booking: null,
        next_meeting: null,
        max_walkup_minutes: 120,
        is_device_online: false,
      },
    };
  }

  function recomputeDemoComputed(st) {
    const l = nowLocalObj(st.settings?.tz_offset_minutes ?? 330);
    const activeBlk = (st.blocks || []).find((blk) => {
      if (!blockMatchesDate(blk, l.dateStr)) return false;
      const s = blk.all_day ? 0 : toMin(blk.start_time);
      const e = blk.all_day ? 1440 : toMin(blk.end_time);
      return l.minOfDay >= s && l.minOfDay < e;
    }) || null;
    const activeBk = (st.bookings || []).find(
      (b) => b.date === l.dateStr && !["CANCELLED", "NO_SHOW", "CHECKED_OUT"].includes(b.status) && l.minOfDay >= toMin(b.start_time) && l.minOfDay < toMin(b.end_time)
    ) || null;
    const nextMtg = (st.meetings || []).find((m) => m.date > l.dateStr || (m.date === l.dateStr && toMin(m.start_time) >= l.minOfDay - 2)) || null;
    let ds = "UNASSIGNED";
    if (activeBlk) ds = "BLOCKED";
    else if (activeBk) ds = activeBk.status === "BOOKED" ? "AWAITING_ARRIVAL" : activeBk.status;
    st.computed = {
      local: { dateStr: l.dateStr, timeStr: l.timeStr, isoLocal: `${l.dateStr}T${l.clockStr}`, minutesOfDay: l.minOfDay },
      desk_state: ds,
      active_block: activeBlk ? { ...activeBlk, today_end: activeBlk.all_day ? "24:00" : activeBlk.end_time } : null,
      active_booking: activeBk,
      next_booking: null,
      next_meeting: nextMtg,
      max_walkup_minutes: activeBlk ? 0 : 120,
      is_device_online: false,
    };
  }

  // ---------- API Fetch Wrapper ----------
  async function apiCall(action, opts = {}) {
    const { method = "GET", body = null, query = "" } = opts;
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const url = `${API_BASE}?action=${encodeURIComponent(action)}${query ? "&" + query : ""}`;
    const res = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { message: text }; }
    return { status: res.status, ok: res.ok, data };
  }

  async function refreshStatus() {
    try {
      const r = await apiCall("status");
      if (r.status === 503 || r.data?.error === "REDIS_NOT_CONFIGURED") {
        if (!demoMode) {
          demoMode = true;
          state = makeDemoState();
          $("demoBannerText").textContent = "Upstash Redis env vars not set yet — showing Interactive Local Demo Preview.";
          $("demoBanner").classList.remove("hidden");
        }
        recomputeDemoComputed(state);
        renderAll();
        return;
      }
      if (r.ok && r.data?.ok) {
        demoMode = false;
        $("demoBanner").classList.add("hidden");
        state = r.data;
        if (!state.is_admin && token) {
          // expired token
          token = "";
          adminSession = null;
          sessionStorage.removeItem("dm_admin_token");
        }
        renderAll();
        return;
      }
    } catch {
      if (!state) {
        demoMode = true;
        state = makeDemoState();
        $("demoBanner").classList.remove("hidden");
      }
      recomputeDemoComputed(state);
      renderAll();
    }
  }

  // ---------- Check Auto 5-min Reminder in Browser Mirror ----------
  function checkMirrorAutoReminder() {
    if (!state || mirrorSimMode !== "LIVE" || localSimReminder) return;
    const l = nowLocalObj(state.settings?.tz_offset_minutes ?? 330);
    for (const m of state.meetings || []) {
      if (m.date !== l.dateStr || m.reminder_acked) continue;
      const startM = toMin(m.start_time);
      const offset = Number(m.reminder_offset_minutes ?? 5);
      const trigM = startM - offset;
      if (l.minOfDay >= trigM && l.minOfDay <= startM + 1) {
        const key = `${m.meeting_id}:${l.dateStr}`;
        if (lastAutoAlertKey !== key) {
          lastAutoAlertKey = key;
          localSimReminder = m;
          mirror.playReminderChime();
          toast(`Meeting reminder: "${m.title}" at ${m.start_time}!`, "warn");
        }
        break;
      }
    }
  }

  // ---------- Render Master ----------
  function renderAll() {
    if (!state) return;
    renderHeaderAndKpis();
    renderLiveControls();
    renderMirrorSync();
    renderActivityList();
    renderCalendar();
    renderSchedules();
    renderAdminIfOpen();
    updateAdminButtonUI();
  }

  function updateAdminButtonUI() {
    const btn = $("adminPortalBtn");
    const lbl = $("adminPortalLabel");
    if (token && (state?.is_admin || demoMode)) {
      btn.classList.add("logged-in");
      lbl.textContent = "Admin Open";
    } else {
      btn.classList.remove("logged-in");
      lbl.textContent = "Admin Panel";
    }
  }

  function renderHeaderAndKpis() {
    const c = state.computed || {};
    const online = Boolean(c.is_device_online);
    $("deskHeaderLabel").textContent = state.settings?.desk_label || state.desk?.label || "DeskMate PRO";
    $("liveConnDot").className = `pulse-dot ${online ? "online" : "offline"}`;
    $("liveConnText").textContent = demoMode ? "DEMO" : online ? "ONLINE" : "OFFLINE";

    // KPI 1: Attendance State
    const ds = c.desk_state || "UNASSIGNED";
    const badge = $("kpiDeskState");
    badge.className = `status-badge ${ds}`;
    badge.textContent = ds.replace(/_/g, " ");
    if (ds === "BLOCKED" && c.active_block) {
      $("kpiDeskMeta").textContent = `${c.active_block.title} (until ${c.active_block.today_end})`;
    } else if (c.active_booking) {
      $("kpiDeskMeta").textContent = `${c.active_booking.start_time}–${c.active_booking.end_time}`;
    } else {
      $("kpiDeskMeta").textContent = "No active session right now";
    }

    // KPI 2: Active User
    if (c.active_booking) {
      $("kpiActiveUser").textContent = c.active_booking.employee_name;
      $("kpiActiveHours").textContent = `Slot ${c.active_booking.start_time}–${c.active_booking.end_time} (${c.active_booking.source || "web"})`;
    } else if (c.next_booking) {
      $("kpiActiveUser").textContent = "Free Now";
      $("kpiActiveHours").textContent = `Next: ${c.next_booking.employee_name} ${c.next_booking.start_time}`;
    } else {
      $("kpiActiveUser").textContent = ds === "BLOCKED" ? "Locked" : "Available";
      $("kpiActiveHours").textContent = ds === "BLOCKED" ? "Blocked by Administrator" : "Walk-up B1 booking ready";
    }

    // KPI 3: Next Meeting
    if (c.next_meeting) {
      $("kpiNextMtg").textContent = c.next_meeting.title;
      $("kpiNextMtgMeta").textContent = `${c.next_meeting.date} • ${c.next_meeting.start_time} (alert -${c.next_meeting.reminder_offset_minutes ?? 5}m)`;
    } else {
      $("kpiNextMtg").textContent = "None scheduled";
      $("kpiNextMtgMeta").textContent = `Default alert: ${state.settings?.reminder_default_minutes ?? 5} min before`;
    }

    // KPI 4: Device Health
    $("kpiDeviceHealth").textContent = demoMode ? "DEMO PREVIEW" : online ? "CONNECTED" : "OFFLINE";
    const rssi = state.desk?.wifi_rssi != null ? `${state.desk.wifi_rssi} dBm` : "—";
    const clk = state.desk?.clock_valid === false ? "CLOCK INVALID!" : "Clock Valid";
    $("kpiDeviceMeta").textContent = `${clk} • RSSI ${rssi} • FW ${state.desk?.firmware_version || "2.0"}`;
  }

  function renderLiveControls() {
    const c = state.computed || {};
    const blkBox = $("activeBlockAlert");
    if (c.active_block) {
      blkBox.classList.remove("hidden");
      $("activeBlockTitle").textContent = `Blocked: ${c.active_block.title}`;
      $("activeBlockMeta").textContent = `${c.active_block.category} • Until ${c.active_block.today_end}${c.active_block.reason ? " • " + c.active_block.reason : ""}`;
    } else {
      blkBox.classList.add("hidden");
    }

    const box = $("activeSessionBox");
    const acts = $("liveActionButtons");
    const bk = c.active_booking;
    $("sessionSourceBadge").textContent = c.desk_state || "READY";

    if (!bk) {
      box.innerHTML = `<div class="session-name">${c.active_block ? "Desk Locked by Admin" : "Desk is Free"}</div>
        <div class="session-meta">${c.active_block ? "New bookings and walk-up B1 actions are paused until block ends." : "Reserve a slot online or press B1 on the DeskMate console below."}</div>`;
      acts.innerHTML = c.active_block
        ? `<button class="btn btn-sm btn-danger-soft" id="actOpenAdminBlk">Manage Block in Admin</button>`
        : `<button class="btn btn-sm btn-primary" id="actQuickBookNow">Quick Book Now (1h)</button>
           <button class="btn btn-sm btn-ghost" id="actOpenBookModal">Custom Slot</button>`;
      if ($("actOpenAdminBlk")) $("actOpenAdminBlk").onclick = () => openAdminEntry("blocks");
      if ($("actQuickBookNow")) $("actQuickBookNow").onclick = () => doWalkupBook(60);
      if ($("actOpenBookModal")) $("actOpenBookModal").onclick = () => openBookingModal();
      return;
    }

    const chips = [];
    if (bk.arrival_time) chips.push(`Arrived ${bk.arrival_time.slice(11, 16)}`);
    if (bk.temp_out_time) chips.push(`Out ${bk.temp_out_time.slice(11, 16)}`);
    if (bk.return_time) chips.push(`Returned ${bk.return_time.slice(11, 16)}`);
    if (bk.checkout_time) chips.push(`Checkout ${bk.checkout_time.slice(11, 16)}`);

    box.innerHTML = `
      <div class="session-name">${esc(bk.employee_name)}</div>
      <div class="session-meta">${esc(bk.date)} • ${esc(bk.start_time)}–${esc(bk.end_time)} • Status: <strong>${esc(bk.status)}</strong></div>
      <div class="ts-chips">${chips.map((t) => `<span class="ts-chip">${esc(t)}</span>`).join("") || '<span class="ts-chip">Awaiting arrival scan (B1)</span>'}</div>
    `;

    const btns = [];
    if (bk.status === "BOOKED") {
      btns.push(`<button class="btn btn-sm btn-primary" data-att="ARRIVAL">✓ I'm Here (B1)</button>`);
    } else if (bk.status === "PRESENT") {
      btns.push(`<button class="btn btn-sm btn-ghost" data-att="TEMP_OUT">☕ Temp Out (B2)</button>`);
      btns.push(`<button class="btn btn-sm btn-ghost" data-att="EXTEND_30M">+30m Extend</button>`);
      btns.push(`<button class="btn btn-sm btn-danger-soft" data-att="CHECKOUT">End / Checkout</button>`);
    } else if (bk.status === "TEMP_OUT") {
      btns.push(`<button class="btn btn-sm btn-primary" data-att="RETURN">↩ Return (B1)</button>`);
      btns.push(`<button class="btn btn-sm btn-danger-soft" data-att="CHECKOUT">End / Checkout</button>`);
    }
    if (localSimReminder) {
      btns.push(`<button class="btn btn-sm btn-admin" id="ackAlertBtn">🔔 Ack Reminder (${esc(localSimReminder.title)})</button>`);
    }
    acts.innerHTML = btns.join("");
    acts.querySelectorAll("[data-att]").forEach((b) => {
      b.onclick = () => sendAttendanceAction(b.dataset.att, bk.booking_id);
    });
    if ($("ackAlertBtn")) $("ackAlertBtn").onclick = () => ackCurrentReminder();
  }

  function renderMirrorSync() {
    const c = state.computed || {};
    const l = c.local || nowLocalObj(state.settings?.tz_offset_minutes ?? 330);
    let scr = "FREE";
    if (mirrorSimMode !== "LIVE") {
      scr = mirrorSimMode;
    } else if (localSimReminder) {
      scr = "REMINDER";
    } else if (localConfirmTimer) {
      scr = "CHECKOUT_CONFIRM";
    } else if (c.active_block) {
      scr = "BLOCKED";
    } else if (c.active_booking) {
      scr = c.active_booking.status === "BOOKED" ? "AWAITING_ARRIVAL" : c.active_booking.status;
    } else if (c.desk_state === "CHECKED_OUT") {
      scr = "CHECKED_OUT";
    } else if (!demoMode && !c.is_device_online) {
      scr = "FREE"; // still show desk state cleanly; offline badge visible in header
    }

    let progress = 0.4;
    let awaySec = 0;
    if (c.active_booking) {
      const s = toMin(c.active_booking.start_time);
      const e = toMin(c.active_booking.end_time);
      progress = Math.max(0.04, Math.min(1, (l.minutesOfDay - s) / Math.max(1, e - s)));
      if (c.active_booking.temp_out_since_ms) {
        awaySec = Math.max(0, Math.floor((Date.now() - c.active_booking.temp_out_since_ms) / 1000));
      }
    }

    const mtg = localSimReminder || c.next_meeting;
    const minUntil = mtg ? Math.max(0, toMin(mtg.start_time) - l.minutesOfDay) : 5;

    mirror.updateState({
      screen: scr,
      timeStr: l.timeStr,
      online: demoMode ? true : Boolean(c.is_device_online),
      name: c.active_booking?.employee_name || "Isuru D.",
      bookStart: c.active_booking?.start_time || "09:00",
      bookEnd: c.active_booking?.end_time || "17:00",
      progress,
      nextBooking: c.next_booking ? `${c.next_booking.employee_name} ${c.next_booking.start_time}` : "",
      nextMeeting: c.next_meeting ? `${c.next_meeting.title} ${c.next_meeting.start_time}` : "",
      meetingTitle: mtg?.title || "Standup",
      meetingStart: mtg?.start_time || "10:00",
      meetingInMin: mirrorSimMode === "REMINDER" ? 5 : minUntil,
      awaySec: mirrorSimMode === "TEMP_OUT" ? 135 : awaySec,
      blockTitle: c.active_block?.title || "Maintenance",
      blockEnd: c.active_block?.today_end || "13:30",
      pickerMinutes: localPickerMinutes,
      pickerMax: Math.max(30, c.max_walkup_minutes || 240),
      clockValid: state.desk?.clock_valid !== false,
    });

    // Contextual button hints
    const hints = {
      FREE: ["Tap: Book • Hold: +1h", "Tap: Info / Meetings"],
      PICKER: ["Tap: Confirm Slot", "Tap: Next Dur • Hold: Cancel"],
      BLOCKED: ["Blocked by Admin", "Blocked by Admin"],
      AWAITING_ARRIVAL: ["Tap: I'm Here!", "Tap: Details"],
      PRESENT: ["Tap: Info • Hold: +30m", "Tap: Temp Out • Hold: End"],
      TEMP_OUT: ["Tap: Return", "Tap: Info • Hold: End"],
      REMINDER: ["Tap: Ack (Keep State)", "Tap: Details"],
      CHECKOUT_CONFIRM: ["Tap: Yes End Now", "Tap: Cancel"],
    };
    const h = hints[scr] || hints.FREE;
    $("hwBtn1Hint").textContent = h[0];
    $("hwBtn2Hint").textContent = h[1];
  }

  function renderActivityList() {
    const ul = $("overviewActivityList");
    const items = (state.events || []).slice(0, 10);
    if (!items.length) {
      ul.innerHTML = `<li class="activity-item"><span class="card-sub">No activity recorded yet.</span></li>`;
      return;
    }
    ul.innerHTML = items.map((ev) => {
      const cls = ev.event_type.includes("BLOCK") ? "blk" : ev.event_type.includes("MEETING") ? "mtg" : "";
      return `<li class="activity-item">
        <span class="act-badge ${cls}">${esc(ev.event_type)}</span>
        <div><div>${esc(ev.note)}</div><div class="act-time">${esc(ev.event_time?.replace("T", " ").slice(0, 19))} • ${esc(ev.actor)}</div></div>
      </li>`;
    }).join("");
  }

  // ---------- Actions (Attendance / Walkup / Ack) ----------
  async function sendAttendanceAction(type, bookingId = null, meetingId = null) {
    if (demoMode) {
      const bk = state.computed.active_booking;
      const l = nowLocalObj(330);
      if (type === "ARRIVAL" && bk) { bk.status = "PRESENT"; bk.arrival_time = `${l.dateStr}T${l.timeStr}:00`; mirror.playConfirmBeep(); mirror.flashOverlay("CHECKED IN!", bk.employee_name); }
      else if (type === "TEMP_OUT" && bk) { bk.status = "TEMP_OUT"; bk.temp_out_time = `${l.dateStr}T${l.timeStr}:00`; bk.temp_out_since_ms = Date.now(); mirror.playAckTick(); mirror.flashOverlay("TEMP OUT", "Booking kept"); }
      else if (type === "RETURN" && bk) { bk.status = "PRESENT"; bk.return_time = `${l.dateStr}T${l.timeStr}:00`; bk.temp_out_since_ms = null; mirror.playConfirmBeep(); mirror.flashOverlay("WELCOME BACK", bk.employee_name); }
      else if (type === "CHECKOUT" && bk) { bk.status = "CHECKED_OUT"; bk.checkout_time = `${l.dateStr}T${l.timeStr}:00`; bk.released_early = true; mirror.playConfirmBeep(); mirror.flashOverlay("CHECKED OUT", "Desk released"); }
      else if (type === "EXTEND_30M" && bk) { bk.end_time = minToTime(Math.min(1439, toMin(bk.end_time) + 30)); mirror.playConfirmBeep(); mirror.flashOverlay("+30m EXTEND", `Ends ${bk.end_time}`); }
      recomputeDemoComputed(state);
      renderAll();
      toast(`Updated: ${type}`, "ok");
      return;
    }
    const r = await apiCall("attendance_action", {
      method: "POST",
      body: { type, booking_id: bookingId, meeting_id: meetingId },
    });
    if (!r.ok) {
      mirror.playErrorBeep();
      mirror.flashOverlay("BLOCKED!", r.data?.message || "Conflict");
      toast(r.data?.message || "Action failed", "err");
      return;
    }
    mirror.playConfirmBeep();
    mirror.flashOverlay(type.replace("_", " "), "Synced to cloud");
    toast(`Done: ${type.replace("_", " ")}`, "ok");
    await refreshStatus();
  }

  async function ackCurrentReminder() {
    if (!localSimReminder) return;
    const mtg = localSimReminder;
    localSimReminder = null;
    mirror.playAckTick();
    // Explicitly preserve prior state (TEMP_OUT stays TEMP_OUT!)
    mirror.flashOverlay("REMINDER ACK", "State preserved");
    if (!demoMode) {
      await apiCall("attendance_action", {
        method: "POST",
        body: { type: "MEETING_ACK", meeting_id: mtg.meeting_id },
      });
    } else {
      mtg.reminder_acked = true;
    }
    toast(`Acknowledged "${mtg.title}" (attendance unchanged)`, "ok");
    await refreshStatus();
  }

  async function doWalkupBook(durMin) {
    const l = nowLocalObj(state?.settings?.tz_offset_minutes ?? 330);
    const payload = {
      employee_id: "walkup",
      employee_name: "Walk-Up User",
      date: l.dateStr,
      start_time: l.timeStr,
      end_time: minToTime(Math.min(1439, l.minOfDay + durMin)),
      notes: `Walk-up ${durMin}m session`,
    };
    if (demoMode) {
      if (state.computed.active_block) {
        mirror.playErrorBeep();
        mirror.flashOverlay("BLOCKED!", "Admin lockout");
        toast("Desk is currently blocked by Admin!", "err");
        return;
      }
      state.bookings.push({ booking_id: "bk_" + Date.now(), ...payload, status: "PRESENT", source: "device", arrival_time: `${l.dateStr}T${l.timeStr}:00` });
      mirror.playConfirmBeep();
      mirror.flashOverlay("BOOKED!", `${durMin}m active`);
      recomputeDemoComputed(state);
      renderAll();
      toast(`Booked ${durMin}m walk-up slot`, "ok");
      return;
    }
    const r = await apiCall("bookings", { method: "POST", body: payload });
    if (!r.ok) {
      mirror.playErrorBeep();
      mirror.flashOverlay("CONFLICT!", "Slot blocked");
      toast(r.data?.message || "Cannot book slot", "err");
      return;
    }
    // Check-in immediately for walk-up
    await apiCall("attendance_action", {
      method: "POST",
      body: { type: "ARRIVAL", booking_id: r.data.booking.booking_id },
    });
    mirror.playConfirmBeep();
    mirror.flashOverlay("BOOKED!", `${durMin}m active`);
    toast(`Walk-up slot booked (${durMin}m)`, "ok");
    await refreshStatus();
  }

  // ---------- Interactive Hardware B1 / B2 Button Handlers ----------
  function bindHwButton(el, holdBarEl, onShort, onLong) {
    let downAt = 0;
    let raf = null;
    let firedLong = false;

    const clear = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = null;
      holdBarEl.style.width = "0%";
      mirror.setHold(0, "");
      downAt = 0;
    };

    el.addEventListener("pointerdown", () => {
      downAt = performance.now();
      firedLong = false;
      const step = () => {
        if (!downAt) return;
        const elapsed = performance.now() - downAt;
        const pct = Math.min(1, elapsed / LONG_PRESS_MS);
        holdBarEl.style.width = `${Math.round(pct * 100)}%`;
        if (pct > 0.12) mirror.setHold(pct, pct >= 1 ? "RELEASE" : "HOLD...");
        if (elapsed >= LONG_PRESS_MS && !firedLong) {
          firedLong = true;
          onLong();
        } else {
          raf = requestAnimationFrame(step);
        }
      };
      raf = requestAnimationFrame(step);
    });

    el.addEventListener("pointerup", () => {
      const wasLong = firedLong;
      clear();
      if (!wasLong) onShort();
    });
    el.addEventListener("pointerleave", clear);
    el.addEventListener("pointercancel", clear);
  }

  bindHwButton(
    $("hwBtn1"),
    $("hwBtn1Hold"),
    () => {
      // Short B1
      const scr = mirror.state.screen;
      if (scr === "REMINDER") { ackCurrentReminder(); mirrorSimMode = "LIVE"; syncSimPills(); return; }
      if (scr === "BLOCKED") { mirror.playErrorBeep(); mirror.flashOverlay("LOCKED", mirror.state.blockTitle); return; }
      if (scr === "PICKER") { mirrorSimMode = "LIVE"; syncSimPills(); doWalkupBook(localPickerMinutes); return; }
      if (scr === "CHECKOUT_CONFIRM") {
        clearTimeout(localConfirmTimer); localConfirmTimer = null;
        sendAttendanceAction("CHECKOUT");
        return;
      }
      if (scr === "FREE" || scr === "CHECKED_OUT") {
        localPickerMinutes = 60;
        mirrorSimMode = "PICKER";
        syncSimPills();
        renderMirrorSync();
        return;
      }
      if (scr === "AWAITING_ARRIVAL") { sendAttendanceAction("ARRIVAL"); return; }
      if (scr === "TEMP_OUT") { sendAttendanceAction("RETURN"); return; }
      if (scr === "PRESENT") { mirror.playAckTick(); mirror.flashOverlay("INFO", `Ends ${mirror.state.bookEnd}`); }
    },
    () => {
      // Long B1
      const scr = mirror.state.screen;
      if (scr === "FREE" || scr === "CHECKED_OUT") { doWalkupBook(60); }
      else if (scr === "PRESENT") { sendAttendanceAction("EXTEND_30M"); }
      else { mirror.playErrorBeep(); }
    }
  );

  bindHwButton(
    $("hwBtn2"),
    $("hwBtn2Hold"),
    () => {
      // Short B2
      const scr = mirror.state.screen;
      if (scr === "PICKER") {
        const opts = [30, 60, 120, 180, 240];
        const idx = opts.indexOf(localPickerMinutes);
        localPickerMinutes = opts[(idx + 1) % opts.length];
        mirror.playAckTick();
        renderMirrorSync();
        return;
      }
      if (scr === "CHECKOUT_CONFIRM") {
        clearTimeout(localConfirmTimer); localConfirmTimer = null;
        mirror.playAckTick();
        mirror.flashOverlay("CANCELLED", `Kept ${localConfirmPrev}`);
        renderMirrorSync();
        return;
      }
      if (scr === "PRESENT") { sendAttendanceAction("TEMP_OUT"); return; }
      if (scr === "BLOCKED") { mirror.playErrorBeep(); mirror.flashOverlay("ADMIN BLK", `Until ${mirror.state.blockEnd}`); return; }
      mirror.playAckTick();
      mirror.flashOverlay("STATUS", state?.computed?.next_meeting ? state.computed.next_meeting.title : "No meeting");
    },
    () => {
      // Long B2
      const scr = mirror.state.screen;
      if (scr === "PICKER") { mirrorSimMode = "LIVE"; syncSimPills(); mirror.playAckTick(); return; }
      if (scr === "PRESENT" || scr === "TEMP_OUT") {
        localConfirmPrev = scr;
        localConfirmTimer = setTimeout(() => { localConfirmTimer = null; renderMirrorSync(); }, 10000);
        mirror.playAckTick();
        renderMirrorSync();
      }
    }
  );

  // Mirror Preview Strip
  function syncSimPills() {
    document.querySelectorAll("[data-sim]").forEach((p) => p.classList.toggle("active", p.dataset.sim === mirrorSimMode));
  }
  document.querySelectorAll("[data-sim]").forEach((p) => {
    p.addEventListener("click", () => {
      mirrorSimMode = p.dataset.sim;
      syncSimPills();
      if (mirrorSimMode === "REMINDER") mirror.playReminderChime();
      renderMirrorSync();
    });
  });
  $("mirrorSimulateAlertBtn").addEventListener("click", () => {
    mirrorSimMode = "REMINDER";
    syncSimPills();
    mirror.playReminderChime();
    toast("Previewing 5-minute alert (2 short beeps: 100ms / 150ms / 100ms)", "warn");
  });

  // ---------- Calendar (Month / Week / Day) ----------
  function getDayItems(dateStr) {
    const blocks = (state.blocks || []).filter((blk) => blockMatchesDate(blk, dateStr));
    const bookings = (state.bookings || []).filter((b) => b.date === dateStr && b.status !== "CANCELLED");
    const meetings = (state.meetings || []).filter((m) => m.date === dateStr).sort((a, b) => toMin(a.start_time) - toMin(b.start_time));
    return { blocks, bookings, meetings };
  }

  function renderCalendar() {
    if (!state) return;
    const vp = $("calendarViewport");
    const todayStr = state.computed?.local?.dateStr || nowLocalObj(330).dateStr;
    const y = calCursor.getFullYear();
    const m = calCursor.getMonth();
    const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];

    if (calView === "month") {
      $("calPeriodTitle").textContent = `${monthNames[m]} ${y}`;
      const first = new Date(y, m, 1);
      const startDow = first.getDay();
      const startDate = new Date(y, m, 1 - startDow);
      const dows = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      let html = `<div class="cal-grid-month">${dows.map((d) => `<div class="cal-dow">${d}</div>`).join("")}`;
      for (let i = 0; i < 42; i++) {
        const cur = new Date(startDate);
        cur.setDate(startDate.getDate() + i);
        const ds = `${cur.getFullYear()}-${pad2(cur.getMonth() + 1)}-${pad2(cur.getDate())}`;
        const { blocks, bookings, meetings } = getDayItems(ds);
        const cls = ["cal-cell"];
        if (cur.getMonth() !== m) cls.push("other-month");
        if (ds === todayStr) cls.push("today");
        if (blocks.length) cls.push("has-block");
        const pills = [];
        blocks.slice(0, 2).forEach((blk) => pills.push(`<div class="cal-ev-pill blk">🔒 ${esc(blk.title)}</div>`));
        bookings.slice(0, 2).forEach((bk) => pills.push(`<div class="cal-ev-pill bk ${bk.status === "PRESENT" ? "present" : ""}">${esc(bk.start_time)} ${esc(bk.employee_name)}</div>`));
        meetings.slice(0, 1).forEach((mt) => pills.push(`<div class="cal-ev-pill mtg">🔔 ${esc(mt.start_time)} ${esc(mt.title)}</div>`));
        const more = blocks.length + bookings.length + meetings.length > 4 ? `<span class="card-sub">+more</span>` : "";
        html += `<div class="${cls.join(" ")}" data-date="${ds}"><div class="cal-day-num"><span>${cur.getDate()}</span>${blocks.length ? "🔒" : ""}</div>${pills.join("")}${more}</div>`;
      }
      html += `</div>`;
      vp.innerHTML = html;
    } else if (calView === "week") {
      const dow = calCursor.getDay();
      const wkStart = new Date(calCursor);
      wkStart.setDate(calCursor.getDate() - dow);
      const wkEnd = new Date(wkStart);
      wkEnd.setDate(wkStart.getDate() + 6);
      $("calPeriodTitle").textContent = `${wkStart.toLocaleDateString("en-US", { month: "short", day: "numeric" })} – ${wkEnd.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`;
      let html = `<div class="cal-grid-week">`;
      for (let i = 0; i < 7; i++) {
        const cur = new Date(wkStart);
        cur.setDate(wkStart.getDate() + i);
        const ds = `${cur.getFullYear()}-${pad2(cur.getMonth() + 1)}-${pad2(cur.getDate())}`;
        const { blocks, bookings, meetings } = getDayItems(ds);
        html += `<div class="week-col ${ds === todayStr ? "today" : ""}" data-date="${ds}">
          <strong>${cur.toLocaleDateString("en-US", { weekday: "short", day: "numeric" })}</strong>
          ${blocks.map((b) => `<div class="cal-ev-pill blk">🔒 ${b.all_day ? "All Day" : b.start_time + "-" + b.end_time} ${esc(b.title)}</div>`).join("")}
          ${bookings.map((b) => `<div class="cal-ev-pill bk ${b.status === "PRESENT" ? "present" : ""}">${esc(b.start_time)}–${esc(b.end_time)} ${esc(b.employee_name)}</div>`).join("")}
          ${meetings.map((mt) => `<div class="cal-ev-pill mtg">🔔 ${esc(mt.start_time)} ${esc(mt.title)}</div>`).join("")}
          ${!blocks.length && !bookings.length && !meetings.length ? `<span class="card-sub">Open</span>` : ""}
        </div>`;
      }
      html += `</div>`;
      vp.innerHTML = html;
    } else {
      const ds = `${calCursor.getFullYear()}-${pad2(calCursor.getMonth() + 1)}-${pad2(calCursor.getDate())}`;
      $("calPeriodTitle").textContent = calCursor.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
      const { blocks, bookings, meetings } = getDayItems(ds);
      const rows = [];
      blocks.forEach((b) => rows.push(`<div class="agenda-item blk"><div><strong>🔒 ${esc(b.title)} (${esc(b.category)})</strong><div class="card-sub">${b.all_day ? "All Day" : `${esc(b.start_time)}–${esc(b.end_time)}`} • ${esc(b.reason || "Admin block")}</div></div><span class="status-badge BLOCKED">BLOCKED</span></div>`));
      bookings.forEach((b) => rows.push(`<div class="agenda-item"><div><strong>${esc(b.employee_name)}</strong><div class="card-sub">${esc(b.start_time)}–${esc(b.end_time)} • ${esc(b.notes || "Desk reservation")}</div></div><span class="status-badge ${esc(b.status)}">${esc(b.status)}</span></div>`));
      meetings.forEach((mt) => rows.push(`<div class="agenda-item"><div><strong>🔔 ${esc(mt.title)}</strong><div class="card-sub">${esc(mt.start_time)}${mt.end_time ? "–" + esc(mt.end_time) : ""} • Alert -${mt.reminder_offset_minutes ?? 5}m • ${mt.reminder_acked ? "Acknowledged" : "Pending"}</div></div><button class="btn btn-xs btn-ghost" data-date="${ds}">Details</button></div>`));
      vp.innerHTML = `<div class="day-agenda">${rows.join("") || `<div class="agenda-item"><span class="card-sub">No bookings, meetings or blocks on ${ds}. Click below to schedule.</span><button class="btn btn-sm btn-primary" data-date="${ds}">Open Date</button></div>`}</div>`;
    }

    vp.querySelectorAll("[data-date]").forEach((el) => {
      el.addEventListener("click", () => openDateDrawer(el.dataset.date));
    });
  }

  $("calPrevBtn").onclick = () => {
    if (calView === "month") calCursor.setMonth(calCursor.getMonth() - 1);
    else if (calView === "week") calCursor.setDate(calCursor.getDate() - 7);
    else calCursor.setDate(calCursor.getDate() - 1);
    renderCalendar();
  };
  $("calNextBtn").onclick = () => {
    if (calView === "month") calCursor.setMonth(calCursor.getMonth() + 1);
    else if (calView === "week") calCursor.setDate(calCursor.getDate() + 7);
    else calCursor.setDate(calCursor.getDate() + 1);
    renderCalendar();
  };
  $("calTodayBtn").onclick = () => { calCursor = new Date(); renderCalendar(); };
  document.querySelectorAll("[data-calview]").forEach((b) => {
    b.onclick = () => {
      calView = b.dataset.calview;
      document.querySelectorAll("[data-calview]").forEach((x) => x.classList.toggle("active", x === b));
      renderCalendar();
    };
  });

  // ---------- Date Slide-Over Drawer ----------
  function openDateDrawer(dateStr) {
    selectedDate = dateStr;
    const { blocks, bookings, meetings } = getDayItems(dateStr);
    $("drawerDateTitle").textContent = dateStr;
    $("drawerDateSub").textContent = `${bookings.length} booking(s) • ${meetings.length} meeting(s) • ${blocks.length} block(s)`;
    const parts = [];
    blocks.forEach((b) => parts.push(`<div class="block-card"><h4>🔒 ${esc(b.title)}</h4><p>${b.all_day ? "All Day" : `${esc(b.start_time)}–${esc(b.end_time)}`} • ${esc(b.category)}<br/>${esc(b.reason || "")}</p></div>`));
    bookings.forEach((b) => {
      parts.push(`<div class="card-inner"><strong>${esc(b.employee_name)}</strong> <span class="status-badge ${esc(b.status)}">${esc(b.status)}</span>
        <div class="card-sub">${esc(b.start_time)}–${esc(b.end_time)} • Arr: ${b.arrival_time ? b.arrival_time.slice(11, 16) : "—"} • Out: ${b.temp_out_time ? b.temp_out_time.slice(11, 16) : "—"} • End: ${b.checkout_time ? b.checkout_time.slice(11, 16) : "—"}</div></div>`);
    });
    meetings.forEach((mt) => {
      parts.push(`<div class="card-inner"><strong>🔔 ${esc(mt.title)}</strong>
        <div class="card-sub">${esc(mt.start_time)} • Reminder -${mt.reminder_offset_minutes ?? 5}m • ${mt.reminder_acked ? "Acknowledged ✓" : "Waiting"}</div></div>`);
    });
    if (!parts.length) parts.push(`<div class="card-inner"><p class="card-sub">This date is completely open.</p></div>`);
    $("drawerBody").innerHTML = parts.join("");
    $("dateDrawerOverlay").classList.remove("hidden");
  }
  $("drawerCloseBtn").onclick = () => $("dateDrawerOverlay").classList.add("hidden");
  $("dateDrawerOverlay").addEventListener("click", (e) => { if (e.target.id === "dateDrawerOverlay") $("dateDrawerOverlay").classList.add("hidden"); });
  $("drawerNewBookingBtn").onclick = () => { $("dateDrawerOverlay").classList.add("hidden"); openBookingModal(null, selectedDate); };
  $("drawerNewMeetingBtn").onclick = () => { $("dateDrawerOverlay").classList.add("hidden"); openMeetingModal(null, selectedDate); };
  $("drawerBlockDateBtn").onclick = () => {
    $("dateDrawerOverlay").classList.add("hidden");
    openAdminEntry("blocks", selectedDate);
  };

  // ---------- Schedules Tables ----------
  function renderSchedules() {
    const q = ($("bookingSearch").value || "").toLowerCase();
    const stF = $("bookingStatusFilter").value;
    const bks = [...(state.bookings || [])]
      .filter((b) => (stF === "ALL" || b.status === stF))
      .filter((b) => !q || b.employee_name.toLowerCase().includes(q) || b.date.includes(q))
      .sort((a, b) => (a.date + a.start_time < b.date + b.start_time ? 1 : -1));

    $("bookingsTableBody").innerHTML = bks.length
      ? bks.map((b) => `<tr>
          <td><strong>${esc(b.date)}</strong><div class="card-sub">${esc(b.start_time)}–${esc(b.end_time)}</div></td>
          <td>${esc(b.employee_name)}<div class="card-sub">${esc(b.source || "web")}</div></td>
          <td><span class="status-badge ${esc(b.status)}">${esc(b.status)}</span></td>
          <td class="card-sub">In:${b.arrival_time ? b.arrival_time.slice(11, 16) : "—"} Out:${b.temp_out_time ? b.temp_out_time.slice(11, 16) : "—"}</td>
          <td>
            <button class="btn btn-xs btn-ghost" data-editbk="${esc(b.booking_id)}">Edit</button>
            ${b.status !== "CANCELLED" ? `<button class="btn btn-xs btn-danger-soft" data-delbk="${esc(b.booking_id)}">Cancel</button>` : ""}
          </td>
        </tr>`).join("")
      : `<tr><td colspan="5" class="card-sub">No bookings match your filter.</td></tr>`;

    $("bookingsTableBody").querySelectorAll("[data-editbk]").forEach((btn) => {
      btn.onclick = () => {
        const bk = state.bookings.find((x) => x.booking_id === btn.dataset.editbk);
        if (bk) openBookingModal(bk);
      };
    });
    $("bookingsTableBody").querySelectorAll("[data-delbk]").forEach((btn) => {
      btn.onclick = () => cancelBooking(btn.dataset.delbk);
    });

    const mtgs = [...(state.meetings || [])].sort((a, b) => (a.date + a.start_time > b.date + b.start_time ? 1 : -1));
    $("meetingsTableBody").innerHTML = mtgs.length
      ? mtgs.map((mt) => `<tr>
          <td><strong>${esc(mt.date)}</strong><div class="card-sub">${esc(mt.start_time)}${mt.end_time ? "–" + esc(mt.end_time) : ""}</div></td>
          <td>${esc(mt.title)}</td>
          <td>-${mt.reminder_offset_minutes ?? 5}m</td>
          <td><span class="status-badge ${mt.reminder_acked ? "PRESENT" : "BOOKED"}">${mt.reminder_acked ? "ACKED" : mt.reminder_fired ? "ALERTED" : "PENDING"}</span></td>
          <td>
            <button class="btn btn-xs btn-ghost" data-editmtg="${esc(mt.meeting_id)}">Edit</button>
            <button class="btn btn-xs btn-danger-soft" data-delmtg="${esc(mt.meeting_id)}">Del</button>
          </td>
        </tr>`).join("")
      : `<tr><td colspan="5" class="card-sub">No meetings scheduled yet.</td></tr>`;

    $("meetingsTableBody").querySelectorAll("[data-editmtg]").forEach((btn) => {
      btn.onclick = () => {
        const mt = state.meetings.find((x) => x.meeting_id === btn.dataset.editmtg);
        if (mt) openMeetingModal(mt);
      };
    });
    $("meetingsTableBody").querySelectorAll("[data-delmtg]").forEach((btn) => {
      btn.onclick = () => deleteMeeting(btn.dataset.delmtg);
    });

    // Public Blocks Strip
    const blks = state.blocks || [];
    $("publicBlocksStrip").innerHTML = blks.length
      ? blks.map((blk) => `<div class="block-card">
          <h4>🔒 ${esc(blk.title)}</h4>
          <p><strong>${esc(blk.category)}</strong> • ${esc(blk.start_date)}${blk.end_date !== blk.start_date ? " → " + esc(blk.end_date) : ""}<br/>
          ${blk.all_day ? "All Day" : `${esc(blk.start_time)}–${esc(blk.end_time)}`} • Repeat: ${esc(blk.recurrence || "none")}<br/>${esc(blk.reason || "")}</p>
        </div>`).join("")
      : `<p class="card-sub">No admin blackout dates/times active. Administrators can block maintenance windows, exams, or holidays inside the Admin Panel.</p>`;
  }
  $("bookingSearch").oninput = renderSchedules;
  $("bookingStatusFilter").onchange = renderSchedules;

  // ---------- Use Cases Gallery ----------
  function renderUseCases() {
    $("useCasesGrid").innerHTML = USE_CASES.map((uc) => `
      <article class="uc-card glass reveal">
        <img src="${uc.img}" alt="${esc(uc.title)}" class="uc-img" />
        <div class="uc-body">
          <h3>${esc(uc.title)}</h3>
          <p>${esc(uc.desc)}</p>
          <div class="uc-steps">${uc.steps.map((s) => `<span class="uc-step">${esc(s)}</span>`).join("")}</div>
          <div class="uc-actions">
            <button class="btn btn-sm btn-primary" data-ucsim="${uc.sim}">▶ Simulate OLED</button>
            ${uc.presetable ? `<button class="btn btn-sm btn-ghost" data-ucpreset="${uc.id}">Apply (Admin)</button>` : ""}
          </div>
        </div>
      </article>
    `).join("");

    $("useCasesGrid").querySelectorAll("[data-ucsim]").forEach((btn) => {
      btn.onclick = () => {
        switchTab("overview");
        mirrorSimMode = btn.dataset.ucsim;
        syncSimPills();
        if (mirrorSimMode === "REMINDER") mirror.playReminderChime();
        renderMirrorSync();
        toast(`Live OLED previewing: ${mirrorSimMode}`, "ok");
      };
    });
    $("useCasesGrid").querySelectorAll("[data-ucpreset]").forEach((btn) => {
      btn.onclick = () => {
        if (!token && !demoMode) {
          toast("Sign in as Admin to apply scenario presets", "warn");
          openAdminEntry("scenarios");
          return;
        }
        applyScenario(btn.dataset.ucpreset);
      };
    });
  }
  renderUseCases();

  // ---------- Booking Modal ----------
  function populateEmployeeSelect(selectedId = null) {
    const sel = $("bkEmployeeSelect");
    const emps = state?.employees || [];
    sel.innerHTML = emps.map((e) => `<option value="${esc(e.employee_id)}" data-name="${esc(e.display_name)}">${esc(e.display_name)} (${esc(e.department || "Staff")})</option>`).join("")
      + `<option value="custom">+ Custom / Guest Name</option>`;
    if (selectedId) sel.value = selectedId;
    $("bkCustomNameField").classList.toggle("hidden", sel.value !== "custom");
  }
  $("bkEmployeeSelect").onchange = () => $("bkCustomNameField").classList.toggle("hidden", $("bkEmployeeSelect").value !== "custom");

  function openBookingModal(editBk = null, presetDate = null) {
    $("bkErrorBox").classList.add("hidden");
    const l = nowLocalObj(state?.settings?.tz_offset_minutes ?? 330);
    populateEmployeeSelect(editBk?.employee_id);
    if (editBk) {
      $("bookingModalTitle").textContent = "Edit Booking";
      $("bkEditId").value = editBk.booking_id;
      $("bkDate").value = editBk.date;
      $("bkEndDateWrap").classList.add("hidden");
      $("bkStartTime").value = editBk.start_time;
      $("bkEndTime").value = editBk.end_time;
      $("bkNotes").value = editBk.notes || "";
      if (editBk.employee_id === "custom" || !state.employees.some((e) => e.employee_id === editBk.employee_id)) {
        $("bkEmployeeSelect").value = "custom";
        $("bkCustomNameField").classList.remove("hidden");
        $("bkCustomName").value = editBk.employee_name;
      }
    } else {
      $("bookingModalTitle").textContent = "New Desk Booking";
      $("bkEditId").value = "";
      $("bkDate").value = presetDate || l.dateStr;
      $("bkEndDateWrap").classList.remove("hidden");
      $("bkEndDate").value = presetDate || l.dateStr;
      const sm = Math.min(22 * 60, Math.ceil((l.minOfDay + 15) / 30) * 30);
      $("bkStartTime").value = minToTime(sm);
      $("bkEndTime").value = minToTime(Math.min(1439, sm + 60));
      $("bkNotes").value = "";
    }
    $("bookingModal").classList.remove("hidden");
  }

  $("bookingForm").onsubmit = async (e) => {
    e.preventDefault();
    const sel = $("bkEmployeeSelect");
    const isCustom = sel.value === "custom";
    const empName = isCustom ? $("bkCustomName").value.trim() : sel.selectedOptions[0]?.dataset?.name || "";
    const payload = {
      employee_id: sel.value,
      employee_name: empName,
      date: $("bkDate").value,
      end_date: $("bkEndDate").value || $("bkDate").value,
      start_time: $("bkStartTime").value,
      end_time: $("bkEndTime").value,
      notes: $("bkNotes").value.trim(),
    };
    const editId = $("bkEditId").value;

    if (demoMode) {
      if (editId) {
        const bk = state.bookings.find((x) => x.booking_id === editId);
        Object.assign(bk, payload);
      } else {
        state.bookings.push({ booking_id: "bk_" + Date.now(), ...payload, status: "BOOKED", source: "demo" });
      }
      $("bookingModal").classList.add("hidden");
      recomputeDemoComputed(state);
      renderAll();
      toast(editId ? "Booking updated (Demo)" : "Booking saved (Demo)", "ok");
      return;
    }

    const r = await apiCall(editId ? "booking" : "bookings", {
      method: editId ? "PUT" : "POST",
      query: editId ? `id=${encodeURIComponent(editId)}` : "",
      body: payload,
    });
    if (!r.ok) {
      $("bkErrorBox").textContent = r.data?.message || "Could not save booking.";
      $("bkErrorBox").classList.remove("hidden");
      return;
    }
    $("bookingModal").classList.add("hidden");
    toast(editId ? "Booking updated" : "Booking confirmed!", "ok");
    await refreshStatus();
  };

  async function cancelBooking(id) {
    if (demoMode) {
      const bk = state.bookings.find((x) => x.booking_id === id);
      if (bk) bk.status = "CANCELLED";
      renderAll();
      toast("Booking cancelled (Demo)", "ok");
      return;
    }
    const r = await apiCall("booking", { method: "DELETE", query: `id=${encodeURIComponent(id)}` });
    if (!r.ok) { toast(r.data?.message || "Cancel failed", "err"); return; }
    toast("Booking cancelled", "ok");
    await refreshStatus();
  }

  // ---------- Meeting Modal ----------
  function openMeetingModal(editMtg = null, presetDate = null) {
    $("mtgErrorBox").classList.add("hidden");
    const l = nowLocalObj(state?.settings?.tz_offset_minutes ?? 330);
    const bkSel = $("mtgBookingLink");
    bkSel.innerHTML = `<option value="">None (Standalone meeting)</option>`
      + (state.bookings || []).filter((b) => b.status !== "CANCELLED").map((b) => `<option value="${esc(b.booking_id)}">${esc(b.date)} ${esc(b.start_time)} • ${esc(b.employee_name)}</option>`).join("");
    if (editMtg) {
      $("meetingModalTitle").textContent = "Edit Meeting";
      $("mtgEditId").value = editMtg.meeting_id;
      $("mtgTitle").value = editMtg.title;
      $("mtgDate").value = editMtg.date;
      $("mtgStartTime").value = editMtg.start_time;
      $("mtgEndTime").value = editMtg.end_time || "";
      $("mtgReminderOffset").value = editMtg.reminder_offset_minutes ?? 5;
      bkSel.value = editMtg.booking_id || "";
    } else {
      $("meetingModalTitle").textContent = "Schedule Meeting";
      $("mtgEditId").value = "";
      $("mtgTitle").value = "";
      $("mtgDate").value = presetDate || l.dateStr;
      $("mtgStartTime").value = minToTime(Math.min(1430, l.minOfDay + 30));
      $("mtgEndTime").value = "";
      $("mtgReminderOffset").value = state?.settings?.reminder_default_minutes ?? 5;
    }
    $("meetingModal").classList.remove("hidden");
  }

  $("meetingForm").onsubmit = async (e) => {
    e.preventDefault();
    const payload = {
      title: $("mtgTitle").value.trim(),
      date: $("mtgDate").value,
      start_time: $("mtgStartTime").value,
      end_time: $("mtgEndTime").value,
      reminder_offset_minutes: parseInt($("mtgReminderOffset").value || "5", 10),
      booking_id: $("mtgBookingLink").value || null,
    };
    const editId = $("mtgEditId").value;
    if (demoMode) {
      if (editId) Object.assign(state.meetings.find((x) => x.meeting_id === editId), payload);
      else state.meetings.push({ meeting_id: "mtg_" + Date.now(), ...payload, reminder_fired: false, reminder_acked: false });
      $("meetingModal").classList.add("hidden");
      renderAll();
      toast("Meeting saved (Demo)", "ok");
      return;
    }
    const r = await apiCall(editId ? "meeting" : "meetings", {
      method: editId ? "PUT" : "POST",
      query: editId ? `id=${encodeURIComponent(editId)}` : "",
      body: payload,
    });
    if (!r.ok) {
      $("mtgErrorBox").textContent = r.data?.message || "Failed to save meeting";
      $("mtgErrorBox").classList.remove("hidden");
      return;
    }
    $("meetingModal").classList.add("hidden");
    toast("Meeting scheduled with reminder!", "ok");
    await refreshStatus();
  };

  async function deleteMeeting(id) {
    if (demoMode) { state.meetings = state.meetings.filter((x) => x.meeting_id !== id); renderAll(); return; }
    await apiCall("meeting", { method: "DELETE", query: `id=${encodeURIComponent(id)}` });
    toast("Meeting deleted", "ok");
    await refreshStatus();
  }

  // ---------- Admin Auth & Full Admin Panel ----------
  async function openAdminEntry(targetTab = "blocks", presetDate = null) {
    if (demoMode) {
      adminSession = { username: "admin (demo)", using_default_credentials: true };
      openAdminPanelModal(targetTab, presetDate);
      return;
    }
    if (token) {
      const check = await apiCall("admin_session");
      if (check.ok && check.data?.authenticated) {
        adminSession = check.data.session;
        openAdminPanelModal(targetTab, presetDate);
        return;
      }
      token = "";
      sessionStorage.removeItem("dm_admin_token");
    }
    $("loginErrorBox").classList.add("hidden");
    $("loginUsername").value = "";
    $("loginPassword").value = "";
    $("adminLoginModal").dataset.targetTab = targetTab;
    $("adminLoginModal").dataset.presetDate = presetDate || "";
    $("adminLoginModal").classList.remove("hidden");
    setTimeout(() => $("loginUsername").focus(), 100);
  }

  $("togglePwBtn").onclick = () => {
    const inp = $("loginPassword");
    inp.type = inp.type === "password" ? "text" : "password";
  };

  $("adminLoginForm").onsubmit = async (e) => {
    e.preventDefault();
    const u = $("loginUsername").value.trim();
    const p = $("loginPassword").value;
    $("loginSubmitBtn").textContent = "Verifying...";
    const r = await apiCall("admin_login", { method: "POST", body: { username: u, password: p } });
    $("loginSubmitBtn").textContent = "Sign In to Admin Panel";
    if (!r.ok) {
      $("loginErrorBox").textContent = r.data?.message || "Invalid credentials";
      $("loginErrorBox").classList.remove("hidden");
      const card = $("adminLoginCard");
      card.classList.remove("shake");
      void card.offsetWidth;
      card.classList.add("shake");
      return;
    }
    token = r.data.token;
    adminSession = r.data.session;
    sessionStorage.setItem("dm_admin_token", token);
    $("adminLoginModal").classList.add("hidden");
    toast(`Signed in as ${adminSession.username}`, "ok");
    await refreshStatus();
    openAdminPanelModal($("adminLoginModal").dataset.targetTab || "blocks", $("adminLoginModal").dataset.presetDate || null);
  };

  $("adminLogoutBtn").onclick = async () => {
    if (!demoMode && token) await apiCall("admin_logout", { method: "POST" });
    token = "";
    adminSession = null;
    sessionStorage.removeItem("dm_admin_token");
    $("adminPanelModal").classList.add("hidden");
    updateAdminButtonUI();
    toast("Signed out of Admin Panel", "ok");
  };

  function openAdminPanelModal(tabName = "blocks", presetDate = null) {
    $("adminPanelModal").classList.remove("hidden");
    $("adminSessionUser").textContent = adminSession?.username || "admin";
    $("defaultCredsWarn").classList.toggle("hidden", !adminSession?.using_default_credentials);
    const l = nowLocalObj(state?.settings?.tz_offset_minutes ?? 330);
    $("blkStartDate").value = presetDate || l.dateStr;
    $("blkEndDate").value = presetDate || l.dateStr;
    switchAdminTab(tabName);
    renderAdminIfOpen();
  }

  function switchAdminTab(tabName) {
    const headings = {
      blocks: "Block Dates & Times",
      scenarios: "Use-Case Scenario Presets",
      employees: "Employees Directory",
      settings: "Policies & Hardware Settings",
      health: "ESP32-C3 Device Health & Diagnostics",
      backup: "Backup, Restore & Audit Log",
    };
    $("adminTabHeading").textContent = headings[tabName] || "Admin Console";
    document.querySelectorAll(".admin-nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.atab === tabName));
    document.querySelectorAll(".admin-tab-body").forEach((b) => b.classList.toggle("active", b.id === `atab-${tabName}`));
    if (tabName === "settings") fillSettingsForm();
  }
  document.querySelectorAll(".admin-nav-btn").forEach((b) => b.onclick = () => switchAdminTab(b.dataset.atab));

  $("blkAllDay").onchange = (e) => {
    $("blkStartTimeField").classList.toggle("hidden", e.target.checked);
    $("blkEndTimeField").classList.toggle("hidden", e.target.checked);
  };

  // Quick Block Presets
  document.querySelectorAll("[data-quickblock]").forEach((btn) => {
    btn.onclick = () => {
      const l = nowLocalObj(state?.settings?.tz_offset_minutes ?? 330);
      const q = btn.dataset.quickblock;
      $("blkAllDay").checked = false;
      $("blkAllDay").dispatchEvent(new Event("change"));
      $("blkRecurrence").value = "none";
      if (q === "next2h") {
        $("blkTitle").value = "Quick Lockout";
        $("blkCategory").value = "Maintenance";
        $("blkStartDate").value = l.dateStr;
        $("blkEndDate").value = l.dateStr;
        $("blkStartTime").value = l.timeStr;
        $("blkEndTime").value = minToTime(Math.min(1439, l.minOfDay + 120));
      } else if (q === "lunch") {
        $("blkTitle").value = "Lunch Maintenance";
        $("blkCategory").value = "Maintenance";
        $("blkStartDate").value = l.dateStr;
        $("blkEndDate").value = dateOfOffset(l.dateStr, 14);
        $("blkStartTime").value = "12:30";
        $("blkEndTime").value = "13:30";
        $("blkRecurrence").value = "weekdays";
      } else if (q === "todayall") {
        $("blkTitle").value = "Full Day Closure";
        $("blkCategory").value = "Public Holiday";
        $("blkStartDate").value = l.dateStr;
        $("blkEndDate").value = l.dateStr;
        $("blkAllDay").checked = true;
        $("blkAllDay").dispatchEvent(new Event("change"));
      } else if (q === "tomorrow") {
        const tm = dateOfOffset(l.dateStr, 1);
        $("blkTitle").value = "Reserved VIP Day";
        $("blkCategory").value = "Reserved VIP";
        $("blkStartDate").value = tm;
        $("blkEndDate").value = tm;
        $("blkAllDay").checked = true;
        $("blkAllDay").dispatchEvent(new Event("change"));
      }
    };
  });

  async function submitBlock(payload) {
    if (demoMode) {
      state.blocks.push({ block_id: "blk_" + Date.now(), ...payload, active: true });
      recomputeDemoComputed(state);
      renderAll();
      toast("Block created (Demo Mode)", "ok");
      return;
    }
    const r = await apiCall("blocks", { method: "POST", body: payload });
    if (r.status === 409 && r.data?.error === "BLOCK_HAS_BOOKING_CONFLICTS") {
      pendingBlockPayload = payload;
      $("conflictList").innerHTML = (r.data.conflicts || []).map((c) => `<li>${esc(c.date)} ${esc(c.start_time)}–${esc(c.end_time)} • <strong>${esc(c.employee_name)}</strong> (${esc(c.status)})</li>`).join("");
      $("conflictModal").classList.remove("hidden");
      return;
    }
    if (!r.ok) { toast(r.data?.message || "Failed to create block", "err"); return; }
    toast(r.data.cancelled_count ? `Block active (${r.data.cancelled_count} conflicting bookings cancelled)` : "Date/time block created!", "ok");
    $("blkTitle").value = "";
    $("blkReason").value = "";
    await refreshStatus();
  }

  $("blockForm").onsubmit = async (e) => {
    e.preventDefault();
    const payload = {
      title: $("blkTitle").value.trim(),
      category: $("blkCategory").value,
      start_date: $("blkStartDate").value,
      end_date: $("blkEndDate").value || $("blkStartDate").value,
      all_day: $("blkAllDay").checked,
      start_time: $("blkStartTime").value,
      end_time: $("blkEndTime").value,
      recurrence: $("blkRecurrence").value,
      reason: $("blkReason").value.trim(),
    };
    await submitBlock(payload);
  };

  $("conflictCancelBtn").onclick = () => { $("conflictModal").classList.add("hidden"); pendingBlockPayload = null; };
  $("conflictKeepBtn").onclick = async () => {
    $("conflictModal").classList.add("hidden");
    if (pendingBlockPayload) await submitBlock({ ...pendingBlockPayload, force_keep: true });
    pendingBlockPayload = null;
  };
  $("conflictOverrideBtn").onclick = async () => {
    $("conflictModal").classList.add("hidden");
    if (pendingBlockPayload) await submitBlock({ ...pendingBlockPayload, cancel_conflicts: true });
    pendingBlockPayload = null;
  };

  async function applyScenario(presetId) {
    if (demoMode) { toast("Scenario preset requires live Vercel + Redis deployment.", "warn"); return; }
    const r = await apiCall("apply_scenario", { method: "POST", body: { preset_id: presetId } });
    if (!r.ok) { toast(r.data?.message || "Preset failed", "err"); return; }
    toast(r.data.message || "Scenario applied!", "ok");
    await refreshStatus();
  }

  function fillSettingsForm() {
    const s = state.settings || {};
    $("setDeskId").value = s.desk_id || "DESK-01";
    $("setDeskLabel").value = s.desk_label || "";
    $("setTzName").value = s.timezone || "Asia/Colombo";
    $("setTzOffset").value = s.tz_offset_minutes ?? 330;
    $("setRemMin").value = s.reminder_default_minutes ?? 5;
    $("setMissedMin").value = s.missed_checkin_minutes ?? 0;
    $("setLatePolicy").value = s.late_meeting_policy || "immediate";
    $("setBuzzerMode").value = s.buzzer_mode || "active";
    $("setOledBright").value = s.oled_brightness ?? 255;
    $("setOledBrightVal").textContent = String(s.oled_brightness ?? 255);
    $("setAllowWalkup").checked = Boolean(s.allow_walkup_booking);
    $("setRequireAdminBooking").checked = Boolean(s.require_admin_for_bookings);
    $("setBuzzerEnabled").checked = Boolean(s.buzzer_enabled);
    $("setBurninShift").checked = Boolean(s.oled_burnin_shift);
  }
  $("setOledBright").oninput = (e) => { $("setOledBrightVal").textContent = e.target.value; };

  $("settingsForm").onsubmit = async (e) => {
    e.preventDefault();
    const payload = {
      desk_id: $("setDeskId").value.trim(),
      desk_label: $("setDeskLabel").value.trim(),
      timezone: $("setTzName").value.trim(),
      tz_offset_minutes: parseInt($("setTzOffset").value, 10),
      reminder_default_minutes: parseInt($("setRemMin").value, 10),
      missed_checkin_minutes: parseInt($("setMissedMin").value, 10),
      late_meeting_policy: $("setLatePolicy").value,
      buzzer_mode: $("setBuzzerMode").value,
      oled_brightness: parseInt($("setOledBright").value, 10),
      allow_walkup_booking: $("setAllowWalkup").checked,
      require_admin_for_bookings: $("setRequireAdminBooking").checked,
      buzzer_enabled: $("setBuzzerEnabled").checked,
      oled_burnin_shift: $("setBurninShift").checked,
    };
    if (demoMode) { Object.assign(state.settings, payload); renderAll(); toast("Settings saved (Demo)", "ok"); return; }
    const r = await apiCall("settings", { method: "PUT", body: payload });
    if (!r.ok) { toast(r.data?.message || "Failed to save settings", "err"); return; }
    toast("Settings saved & queued for ESP32-C3 sync!", "ok");
    await refreshStatus();
  };

  $("testHwBuzzerBtn").onclick = async () => {
    mirror.playReminderChime();
    if (!demoMode) {
      const r = await apiCall("attendance_action", { method: "POST", body: { type: "TEST_BUZZER" } });
      if (r.ok) toast("Queued hardware buzzer test on ESP32-C3!", "ok");
    } else {
      toast("Played simulated buzzer chime (Demo Mode)", "ok");
    }
  };

  $("employeeForm").onsubmit = async (e) => {
    e.preventDefault();
    const name = $("empName").value.trim();
    const dept = $("empDept").value.trim();
    if (demoMode) { state.employees.push({ employee_id: "emp_" + Date.now(), display_name: name, department: dept }); $("empName").value = ""; $("empDept").value = ""; renderAdminIfOpen(); return; }
    const r = await apiCall("employees", { method: "POST", body: { display_name: name, department: dept } });
    if (!r.ok) { toast(r.data?.message || "Failed", "err"); return; }
    $("empName").value = ""; $("empDept").value = "";
    toast(`Added ${name}`, "ok");
    await refreshStatus();
  };

  function renderAdminIfOpen() {
    if ($("adminPanelModal").classList.contains("hidden")) return;

    // Blocks table
    $("adminBlocksTableBody").innerHTML = (state.blocks || []).length
      ? state.blocks.map((b) => `<tr>
          <td><strong>${esc(b.title)}</strong><div class="card-sub">${esc(b.category)}</div></td>
          <td>${esc(b.start_date)}${b.end_date !== b.start_date ? " → " + esc(b.end_date) : ""}</td>
          <td>${b.all_day ? "All Day" : `${esc(b.start_time)}–${esc(b.end_time)}`}</td>
          <td>${esc(b.recurrence || "none")}</td>
          <td><span class="status-badge ${b.active !== false ? "BLOCKED" : "CHECKED_OUT"}">${b.active !== false ? "ACTIVE" : "PAUSED"}</span></td>
          <td>
            <button class="btn btn-xs btn-ghost" data-toggleblk="${esc(b.block_id)}" data-active="${b.active !== false ? "0" : "1"}">${b.active !== false ? "Pause" : "Resume"}</button>
            <button class="btn btn-xs btn-danger-soft" data-delblk="${esc(b.block_id)}">Unblock</button>
          </td>
        </tr>`).join("")
      : `<tr><td colspan="6" class="card-sub">No blocks configured yet.</td></tr>`;

    $("adminBlocksTableBody").querySelectorAll("[data-toggleblk]").forEach((btn) => {
      btn.onclick = async () => {
        const active = btn.dataset.active === "1";
        if (demoMode) { state.blocks.find((x) => x.block_id === btn.dataset.toggleblk).active = active; recomputeDemoComputed(state); renderAll(); return; }
        await apiCall("block", { method: "PATCH", query: `id=${encodeURIComponent(btn.dataset.toggleblk)}`, body: { active } });
        await refreshStatus();
      };
    });
    $("adminBlocksTableBody").querySelectorAll("[data-delblk]").forEach((btn) => {
      btn.onclick = async () => {
        if (demoMode) { state.blocks = state.blocks.filter((x) => x.block_id !== btn.dataset.delblk); recomputeDemoComputed(state); renderAll(); return; }
        await apiCall("block", { method: "DELETE", query: `id=${encodeURIComponent(btn.dataset.delblk)}` });
        toast("Block removed", "ok");
        await refreshStatus();
      };
    });

    // Scenario Presets
    $("adminScenarioGrid").innerHTML = USE_CASES.filter((u) => u.presetable).map((u) => `
      <div class="preset-card">
        <strong>${esc(u.title)}</strong>
        <span class="card-sub">${esc(u.desc.slice(0, 105))}...</span>
        <button class="btn btn-sm btn-primary" data-applyscen="${u.id}">Apply Preset</button>
      </div>
    `).join("");
    $("adminScenarioGrid").querySelectorAll("[data-applyscen]").forEach((btn) => {
      btn.onclick = () => applyScenario(btn.dataset.applyscen);
    });

    // Employees
    $("adminEmployeesTableBody").innerHTML = (state.employees || []).map((e) => `<tr>
      <td><strong>${esc(e.display_name)}</strong></td><td>${esc(e.department || "—")}</td><td class="card-sub">${esc(e.employee_id)}</td>
      <td><button class="btn btn-xs btn-danger-soft" data-delemp="${esc(e.employee_id)}">Remove</button></td>
    </tr>`).join("");
    $("adminEmployeesTableBody").querySelectorAll("[data-delemp]").forEach((btn) => {
      btn.onclick = async () => {
        if (demoMode) { state.employees = state.employees.filter((x) => x.employee_id !== btn.dataset.delemp); renderAdminIfOpen(); return; }
        await apiCall("employee", { method: "DELETE", query: `id=${encodeURIComponent(btn.dataset.delemp)}` });
        await refreshStatus();
      };
    });

    // Device Health
    const d = state.desk || {};
    const heapKb = d.free_heap ? Math.round(d.free_heap / 1024) + " KB" : "—";
    const up = d.uptime_sec ? `${Math.floor(d.uptime_sec / 60)}m ${d.uptime_sec % 60}s` : "—";
    $("deviceHealthCards").innerHTML = [
      ["Connectivity", state.computed?.is_device_online ? "ONLINE" : "OFFLINE", d.last_sync_iso || "No sync yet"],
      ["Wi-Fi Signal", d.wifi_rssi != null ? `${d.wifi_rssi} dBm` : "—", d.ip || "Unknown IP"],
      ["Clock Status", d.clock_valid === false ? "INVALID" : "VALID", d.rtc_present ? "DS3231 RTC active" : "NTP Time Sync"],
      ["Free Heap RAM", heapKb, "ESP32-C3 SuperMini"],
      ["Uptime", up, `FW v${d.firmware_version || "2.0.0"}`],
      ["OLED Screen", d.display_state || "FREE", `Brightness ${state.settings?.oled_brightness ?? 255}`],
    ].map(([lbl, val, sub]) => `<div class="health-card"><div class="kpi-label">${esc(lbl)}</div><div class="val">${esc(val)}</div><div class="card-sub">${esc(sub)}</div></div>`).join("");

    // Audit Log
    $("adminAuditTableBody").innerHTML = (state.events || []).map((ev) => `<tr>
      <td class="card-sub">${esc(ev.event_time?.replace("T", " ").slice(0, 19))}</td>
      <td><strong>${esc(ev.event_type)}</strong></td>
      <td>${esc(ev.resulting_status)}</td>
      <td>${esc(ev.actor)}</td>
      <td>${esc(ev.note)}</td>
    </tr>`).join("");
  }

  // Export / Import / Clear Logs
  async function downloadAuthFile(action, query, fallbackName) {
    const r = await fetch(`${API_BASE}?action=${action}&${query}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) { toast("Export failed — check admin login", "err"); return; }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = fallbackName; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  $("exportJsonBtn").onclick = () => demoMode ? toast("Connect Redis to export cloud JSON", "warn") : downloadAuthFile("export", "format=json", "deskmate-backup.json");
  $("exportCsvBtn").onclick = () => demoMode ? toast("Connect Redis to export cloud CSV", "warn") : downloadAuthFile("export", "format=csv", "deskmate-attendance.csv");
  $("importJsonInput").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const r = await apiCall("import", { method: "POST", body: parsed });
      if (!r.ok) toast(r.data?.message || "Invalid backup", "err");
      else { toast("Backup restored!", "ok"); await refreshStatus(); }
    } catch { toast("Invalid JSON file", "err"); }
    e.target.value = "";
  };
  $("clearLogsBtn").onclick = async () => {
    if (demoMode) { state.events = []; renderAll(); return; }
    await apiCall("clear_logs", { method: "POST" });
    toast("Audit log cleared", "ok");
    await refreshStatus();
  };

  // ---------- Global Navigation & Modal Close ----------
  function switchTab(name) {
    document.querySelectorAll(".nav-tab").forEach((t) => {
      const active = t.dataset.tab === name;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${name}`));
    if (name === "calendar") renderCalendar();
  }
  document.querySelectorAll(".nav-tab").forEach((t) => t.onclick = () => switchTab(t.dataset.tab));
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.onclick = () => $(btn.dataset.close).classList.add("hidden");
  });

  $("newBookingTopBtn").onclick = () => openBookingModal();
  $("heroQuickBookBtn").onclick = () => openBookingModal();
  $("heroAddMeetingBtn").onclick = () => openMeetingModal();
  $("heroAdminBlockBtn").onclick = () => openAdminEntry("blocks");
  $("schedAddBookingBtn").onclick = () => openBookingModal();
  $("schedAddMeetingBtn").onclick = () => openMeetingModal();
  $("schedManageBlocksBtn").onclick = () => openAdminEntry("blocks");
  $("adminPortalBtn").onclick = () => openAdminEntry("blocks");
  $("viewAllLogsBtn").onclick = () => openAdminEntry("backup");
  $("demoDismissBtn").onclick = () => $("demoBanner").classList.add("hidden");

  // Live 1s Clock & Auto-reminder check
  setInterval(() => {
    const tzName = state?.settings?.timezone || "Asia/Colombo";
    const l = nowLocalObj(state?.settings?.tz_offset_minutes ?? 330);
    $("heroClock").textContent = `${tzName} • ${l.dateStr} ${l.clockStr}`;
    checkMirrorAutoReminder();
    if (state) renderMirrorSync();
  }, 1000);

  // Start Sync
  refreshStatus();
  setInterval(refreshStatus, POLL_MS);
})();
