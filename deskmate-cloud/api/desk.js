/**
 * DeskMate PRO v2.0 — Unified Vercel Serverless API + Upstash Redis
 * Satisfies DeskMate_Complete_Project_Requirements.pdf (v1.0) +
 * Admin Authentication, Date/Time Blocking, Use-Case Presets,
 * Recurring Blackouts, Device Telemetry, Offline Event Flush & Audit Log.
 *
 * Compatible with Node 18+ on Vercel with zero external npm dependencies.
 */

const crypto = require("crypto");

const STATE_KEY = "deskmate:pro:state:v2";
const SESSION_PREFIX = "deskmate:pro:sess:";
const RL_PREFIX = "deskmate:pro:rl:";
const SESSION_TTL_SEC = 60 * 60 * 12; // 12 hours
const DEVICE_ONLINE_THRESHOLD_MS = 22000;
const MAX_EVENTS = 300;
const MAX_CLIENT_EVENT_IDS = 150;

// ---------- Environment & Security Helpers ----------
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "").replace(/\/+$/, "");
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";

const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "DeskMate@2026";
const USING_DEFAULT_CREDS = !process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD;
const DEVICE_API_KEY = process.env.DEVICE_API_KEY || "";
const DEFAULT_TZ_OFFSET = parseInt(process.env.DEFAULT_TZ_OFFSET_MINUTES || "330", 10); // UTC+5:30 Colombo
const DEFAULT_TZ_NAME = process.env.DEFAULT_TIMEZONE || "Asia/Colombo";

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str), "utf8").digest("hex");
}

function safeEqualStr(a, b) {
  const ha = crypto.createHash("sha256").update(String(a), "utf8").digest();
  const hb = crypto.createHash("sha256").update(String(b), "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

function sanitize(str, maxLen = 120) {
  if (typeof str !== "string") return "";
  return str.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, maxLen);
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) return fwd.split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

// ---------- Upstash Redis REST Client (Zero Dependency) ----------
function ensureRedisConfigured() {
  return Boolean(REDIS_URL && REDIS_TOKEN);
}

async function redisCmd(args) {
  const resp = await fetch(`${REDIS_URL}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => "");
    throw new Error(`Redis error ${resp.status}: ${txt.slice(0, 140)}`);
  }
  const data = await resp.json();
  if (data.error) throw new Error(`Redis cmd error: ${data.error}`);
  return data.result;
}

async function redisGetJson(key) {
  const raw = await redisCmd(["GET", key]);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function redisSetJson(key, value, ttlSec) {
  const serialized = JSON.stringify(value);
  if (ttlSec) {
    await redisCmd(["SET", key, serialized, "EX", String(ttlSec)]);
  } else {
    await redisCmd(["SET", key, serialized]);
  }
}

// ---------- Local Time Helpers (Offset-Aware, DST-safe for Asia/Colombo) ----------
function pad2(n) {
  return String(n).padStart(2, "0");
}

function nowLocal(tzOffsetMin = DEFAULT_TZ_OFFSET, nowMs = Date.now()) {
  const shifted = new Date(nowMs + tzOffsetMin * 60000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const dow = shifted.getUTCDay(); // 0=Sun..6=Sat
  const dateStr = `${year}-${pad2(month)}-${pad2(day)}`;
  const timeStr = `${pad2(hour)}:${pad2(minute)}`;
  const clockSecStr = `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
  return {
    nowMs,
    dateStr,
    timeStr,
    clockSecStr,
    minutesOfDay: hour * 60 + minute,
    dow,
    isoLocal: `${dateStr}T${clockSecStr}`,
  };
}

function isValidDate(d) {
  return typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
}

function isValidTime(t) {
  if (typeof t !== "string" || !/^\d{2}:\d{2}$/.test(t)) return false;
  const [hh, mm] = t.split(":").map(Number);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

function toMin(t) {
  if (t === "24:00") return 1440;
  const [hh, mm] = String(t).split(":").map(Number);
  return (hh || 0) * 60 + (mm || 0);
}

function minToTime(m) {
  const clamped = Math.max(0, Math.min(1440, Math.round(m)));
  if (clamped === 1440) return "24:00";
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
}

function dayOfWeekOfDate(dateStr) {
  const d = new Date(dateStr + "T12:00:00Z");
  return d.getUTCDay();
}

function compareDateTime(d1, t1, d2, t2) {
  if (d1 !== d2) return d1 < d2 ? -1 : 1;
  const m1 = toMin(t1);
  const m2 = toMin(t2);
  return m1 === m2 ? 0 : m1 < m2 ? -1 : 1;
}

function epochFromLocal(dateStr, timeStr, tzOffsetMin) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const [hh, mm] = timeStr.split(":").map(Number);
  return Date.UTC(y, mo - 1, d, hh, mm, 0) - tzOffsetMin * 60000;
}

function addMinutesLocal(dateStr, timeStr, addMin) {
  const base = Date.UTC(
    Number(dateStr.slice(0, 4)),
    Number(dateStr.slice(5, 7)) - 1,
    Number(dateStr.slice(8, 10)),
    Number(timeStr.slice(0, 2)),
    Number(timeStr.slice(3, 5))
  );
  const out = new Date(base + addMin * 60000);
  return {
    date: `${out.getUTCFullYear()}-${pad2(out.getUTCMonth() + 1)}-${pad2(out.getUTCDate())}`,
    time: `${pad2(out.getUTCHours())}:${pad2(out.getUTCMinutes())}`,
  };
}

// ---------- Admin Block Matching Engine ----------
function blockMatchesDate(block, dateStr) {
  if (!block || block.active === false) return false;
  if (dateStr < block.start_date) return false;
  if (block.recurrence === "none" || !block.recurrence) {
    return dateStr <= (block.end_date || block.start_date);
  }
  if (block.end_date && dateStr > block.end_date) return false;
  const dow = dayOfWeekOfDate(dateStr);
  if (block.recurrence === "daily") return true;
  if (block.recurrence === "weekdays") return dow >= 1 && dow <= 5;
  if (block.recurrence === "weekly") return dow === dayOfWeekOfDate(block.start_date);
  return false;
}

function blockWindowForDate(block, dateStr) {
  if (!blockMatchesDate(block, dateStr)) return null;
  if (block.all_day) return { startMin: 0, endMin: 1440, start_time: "00:00", end_time: "24:00" };
  return {
    startMin: toMin(block.start_time || "00:00"),
    endMin: toMin(block.end_time || "23:59"),
    start_time: block.start_time || "00:00",
    end_time: block.end_time || "23:59",
  };
}

function rangesOverlap(s1, e1, s2, e2) {
  return s1 < e2 && s2 < e1;
}

function findOverlappingBlock(state, dateStr, startMin, endMin, excludeBlockId = null) {
  for (const block of state.blocks || []) {
    if (excludeBlockId && block.block_id === excludeBlockId) continue;
    const win = blockWindowForDate(block, dateStr);
    if (win && rangesOverlap(startMin, endMin, win.startMin, win.endMin)) {
      return { block, win };
    }
  }
  return null;
}

function findOverlappingBooking(state, dateStr, startMin, endMin, excludeBookingId = null) {
  for (const b of state.bookings || []) {
    if (excludeBookingId && b.booking_id === excludeBookingId) continue;
    if (b.date !== dateStr) continue;
    if (["CANCELLED", "NO_SHOW"].includes(b.status)) continue;
    if (b.status === "CHECKED_OUT" && b.released_early) continue;
    const bs = toMin(b.start_time);
    const be = toMin(b.end_time);
    if (rangesOverlap(startMin, endMin, bs, be)) {
      return b;
    }
  }
  return null;
}

function findBookingConflictsForBlock(state, blockCandidate) {
  const conflicts = [];
  for (const b of state.bookings || []) {
    if (["CANCELLED", "NO_SHOW"].includes(b.status)) continue;
    if (b.status === "CHECKED_OUT" && b.released_early) continue;
    const win = blockWindowForDate(blockCandidate, b.date);
    if (win && rangesOverlap(toMin(b.start_time), toMin(b.end_time), win.startMin, win.endMin)) {
      conflicts.push(b);
    }
  }
  return conflicts;
}

// ---------- Initial Seed State ----------
function createInitialState() {
  const local = nowLocal(DEFAULT_TZ_OFFSET);
  const startMin = Math.min(22 * 60, Math.ceil((local.minutesOfDay + 30) / 30) * 30);
  const endMin = Math.min(23 * 60 + 30, startMin + 90);
  const mtgMin = Math.min(endMin - 5, startMin + 30);

  const bkId = uid("bk");
  return {
    schema_version: 2,
    desk: {
      desk_id: "DESK-01",
      label: "Smart Desk 01 — Lab Wing",
      device_id: "ESP32C3-DM01",
      firmware_version: "2.0.0",
      connectivity: "OFFLINE",
      last_seen_ms: 0,
      wifi_rssi: null,
      free_heap: null,
      uptime_sec: 0,
      ip: "",
      clock_valid: true,
      rtc_present: false,
      display_state: "FREE",
      last_sync_iso: null,
    },
    settings: {
      desk_id: "DESK-01",
      desk_label: "Smart Desk 01 — Lab Wing",
      timezone: DEFAULT_TZ_NAME,
      tz_offset_minutes: DEFAULT_TZ_OFFSET,
      reminder_default_minutes: 5,
      late_meeting_policy: "immediate", // "immediate" | "skip"
      missed_checkin_minutes: 0, // 0 = never auto-release; >0 = auto NO_SHOW grace
      end_of_booking_policy: "checkout", // "checkout" | "keep_history"
      allow_walkup_booking: true,
      require_admin_for_bookings: false,
      allow_meetings_outside_booking: true,
      buzzer_enabled: true,
      buzzer_mode: "active", // "active" | "passive"
      oled_brightness: 255,
      oled_burnin_shift: true,
      theme_default: "dark",
      active_scenario: "standard_office",
    },
    employees: [
      { employee_id: "emp_isuru", display_name: "Isuru D.", department: "Physics & CS", active: true },
      { employee_id: "emp_kasun", display_name: "Kasun P.", department: "Embedded Systems", active: true },
      { employee_id: "emp_nimal", display_name: "Nimal S.", department: "Operations", active: true },
    ],
    bookings: [
      {
        booking_id: bkId,
        employee_id: "emp_isuru",
        employee_name: "Isuru D.",
        desk_id: "DESK-01",
        date: local.dateStr,
        start_time: minToTime(startMin),
        end_time: minToTime(endMin),
        status: "BOOKED", // BOOKED | PRESENT | TEMP_OUT | CHECKED_OUT | CANCELLED | NO_SHOW
        source: "web",
        notes: "Sample booking created on first init",
        created_at: local.isoLocal,
        arrival_time: null,
        temp_out_time: null,
        temp_out_since_ms: null,
        return_time: null,
        checkout_time: null,
        released_early: false,
      },
    ],
    meetings: [
      {
        meeting_id: uid("mtg"),
        booking_id: bkId,
        employee_id: "emp_isuru",
        employee_name: "Isuru D.",
        title: "Design Sync",
        date: local.dateStr,
        start_time: minToTime(mtgMin),
        end_time: minToTime(Math.min(1439, mtgMin + 25)),
        reminder_offset_minutes: 5,
        reminder_fired: false,
        reminder_fired_at: null,
        reminder_acked: false,
        reminder_acked_at: null,
        notes: "5-minute OLED + 2-beep reminder test",
      },
    ],
    blocks: [],
    events: [
      {
        event_id: uid("ev"),
        booking_id: null,
        event_type: "SYSTEM_INIT",
        event_time: local.isoLocal,
        resulting_status: "FREE",
        actor: "system",
        note: "DeskMate PRO v2.0 database initialized",
      },
    ],
    processed_client_events: [],
    pending_command: null,
  };
}

function pushEvent(state, event_type, resulting_status, actor, note, booking_id = null, customTime = null) {
  const local = nowLocal(state.settings?.tz_offset_minutes ?? DEFAULT_TZ_OFFSET);
  state.events = state.events || [];
  state.events.unshift({
    event_id: uid("ev"),
    booking_id,
    event_type,
    event_time: customTime || local.isoLocal,
    resulting_status,
    actor: actor || "system",
    note: sanitize(note, 220),
  });
  if (state.events.length > MAX_EVENTS) state.events = state.events.slice(0, MAX_EVENTS);
}

// ---------- State Reconciliation ----------
function reconcileState(state) {
  const tz = state.settings?.tz_offset_minutes ?? DEFAULT_TZ_OFFSET;
  const local = nowLocal(tz);
  let mutated = false;

  // Connectivity check (never treat offline as available!)
  const isOnline = state.desk.last_seen_ms > 0 && (local.nowMs - state.desk.last_seen_ms) < DEVICE_ONLINE_THRESHOLD_MS;
  const nextConn = isOnline ? "ONLINE" : "OFFLINE";
  if (state.desk.connectivity !== nextConn) {
    state.desk.connectivity = nextConn;
    mutated = true;
  }

  // Reconcile bookings past end time / missed check-in
  const missedMin = Number(state.settings?.missed_checkin_minutes || 0);
  for (const b of state.bookings || []) {
    if (["CANCELLED", "CHECKED_OUT", "NO_SHOW"].includes(b.status)) continue;
    const isPastEnd =
      b.date < local.dateStr ||
      (b.date === local.dateStr && local.minutesOfDay >= toMin(b.end_time));

    if (isPastEnd) {
      b.status = "CHECKED_OUT";
      b.checkout_time = b.checkout_time || `${b.date}T${b.end_time}:00`;
      pushEvent(state, "AUTO_CHECKOUT", "CHECKED_OUT", "scheduler", `Booking ended for ${b.employee_name}`, b.booking_id);
      mutated = true;
      continue;
    }

    if (missedMin > 0 && b.status === "BOOKED" && b.date === local.dateStr) {
      if (local.minutesOfDay >= toMin(b.start_time) + missedMin) {
        b.status = "NO_SHOW";
        b.released_early = true;
        pushEvent(state, "MISSED_CHECKIN", "NO_SHOW", "scheduler", `Auto-released after ${missedMin}m missed check-in (${b.employee_name})`, b.booking_id);
        mutated = true;
      }
    }
  }

  // Find active block right now
  let activeBlock = null;
  for (const blk of state.blocks || []) {
    const win = blockWindowForDate(blk, local.dateStr);
    if (win && local.minutesOfDay >= win.startMin && local.minutesOfDay < win.endMin) {
      activeBlock = { ...blk, today_start: win.start_time, today_end: win.end_time };
      break;
    }
  }

  // Find active booking right now
  let activeBooking = null;
  for (const b of state.bookings || []) {
    if (b.date !== local.dateStr) continue;
    if (["CANCELLED", "NO_SHOW"].includes(b.status)) continue;
    if (b.status === "CHECKED_OUT" && b.released_early) continue;
    const s = toMin(b.start_time);
    const e = toMin(b.end_time);
    if (local.minutesOfDay >= s && local.minutesOfDay < e && b.status !== "CHECKED_OUT") {
      activeBooking = b;
      break;
    }
  }

  // Find next upcoming booking (today or future)
  const upcomingBookings = (state.bookings || [])
    .filter((b) => !["CANCELLED", "NO_SHOW", "CHECKED_OUT"].includes(b.status))
    .filter((b) => b.date > local.dateStr || (b.date === local.dateStr && toMin(b.start_time) > local.minutesOfDay))
    .sort((a, b) => compareDateTime(a.date, a.start_time, b.date, b.start_time));
  const nextBooking = upcomingBookings[0] || null;

  // Find next upcoming meeting (not yet ended)
  const upcomingMeetings = (state.meetings || [])
    .filter((m) => {
      if (m.date > local.dateStr) return true;
      if (m.date < local.dateStr) return false;
      const endM = m.end_time ? toMin(m.end_time) : toMin(m.start_time) + 15;
      return endM > local.minutesOfDay;
    })
    .sort((a, b) => compareDateTime(a.date, a.start_time, b.date, b.start_time));
  const nextMeeting = upcomingMeetings[0] || null;

  // Effective overall desk status (explicitly separate from connectivity!)
  let deskState = "UNASSIGNED";
  if (activeBlock) deskState = "BLOCKED";
  else if (activeBooking) {
    if (activeBooking.status === "BOOKED") deskState = "AWAITING_ARRIVAL";
    else deskState = activeBooking.status; // PRESENT | TEMP_OUT
  } else {
    const endedToday = (state.bookings || []).find(
      (b) => b.date === local.dateStr && b.status === "CHECKED_OUT" && !b.released_early
    );
    if (endedToday && local.minutesOfDay < toMin(endedToday.end_time) + 10) deskState = "CHECKED_OUT";
  }

  // Compute max walk-up duration cap from right now (prevents overlapping next booking OR block!)
  let maxWalkupMin = 240; // max 4h
  if (activeBlock) {
    maxWalkupMin = 0;
  } else {
    const curMin = local.minutesOfDay;
    for (const b of state.bookings || []) {
      if (b.date !== local.dateStr || ["CANCELLED", "NO_SHOW"].includes(b.status)) continue;
      if (b.status === "CHECKED_OUT" && b.released_early) continue;
      const s = toMin(b.start_time);
      if (s > curMin) maxWalkupMin = Math.min(maxWalkupMin, s - curMin);
    }
    for (const blk of state.blocks || []) {
      const win = blockWindowForDate(blk, local.dateStr);
      if (win && win.startMin > curMin) maxWalkupMin = Math.min(maxWalkupMin, win.startMin - curMin);
    }
  }

  return {
    mutated,
    computed: {
      local,
      desk_state: deskState,
      active_block: activeBlock,
      active_booking: activeBooking,
      next_booking: nextBooking,
      next_meeting: nextMeeting,
      max_walkup_minutes: Math.max(0, maxWalkupMin),
      is_device_online: isOnline,
      server_epoch_sec: Math.floor(local.nowMs / 1000),
    },
  };
}

// ---------- Admin Auth ----------
async function getAdminSession(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token || token.length < 24) return null;
  const sess = await redisGetJson(`${SESSION_PREFIX}${sha256Hex(token)}`);
  if (!sess || !sess.username) return null;
  return { ...sess, tokenHash: sha256Hex(token) };
}

function sendJson(res, status, payload) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.status(status).json(payload);
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "object") return req.body;
  try {
    return JSON.parse(req.body);
  } catch {
    return {};
  }
}

// ---------- Use Case Scenario Presets (Admin One-Click Scenarios) ----------
function applyScenarioPreset(state, presetId, actor) {
  const tz = state.settings?.tz_offset_minutes ?? DEFAULT_TZ_OFFSET;
  const local = nowLocal(tz);

  if (presetId === "standard_office") {
    state.settings.active_scenario = "standard_office";
    state.settings.allow_walkup_booking = true;
    state.settings.missed_checkin_minutes = 0;
    state.settings.require_admin_for_bookings = false;
    state.settings.reminder_default_minutes = 5;
    state.settings.late_meeting_policy = "immediate";
    pushEvent(state, "SCENARIO_APPLIED", "FREE", actor, "Applied Standard Office Hot-Desking policy");
    return "Standard Office Hot-Desking policy applied.";
  }

  if (presetId === "exam_lockout") {
    const startMin = Math.min(22 * 60, local.minutesOfDay);
    const blk = {
      block_id: uid("blk"),
      title: "Exam / Lab Lockout",
      category: "Reserved VIP",
      reason: "Locked for scheduled exam / restricted lab session",
      start_date: local.dateStr,
      end_date: local.dateStr,
      all_day: false,
      start_time: minToTime(startMin),
      end_time: minToTime(Math.min(1439, startMin + 120)),
      recurrence: "none",
      active: true,
      created_by: actor,
      created_at: local.isoLocal,
    };
    state.blocks.push(blk);
    state.settings.active_scenario = "exam_lockout";
    state.settings.allow_walkup_booking = false;
    pushEvent(state, "ADMIN_BLOCK", "BLOCKED", actor, `Applied Exam Lockout (${blk.start_time}–${blk.end_time})`);
    return `Exam / Lab Lockout block active (${blk.start_time}–${blk.end_time}).`;
  }

  if (presetId === "meeting_sprint") {
    const startMin = Math.max(0, local.minutesOfDay - 5);
    const endMin = Math.min(1439, local.minutesOfDay + 90);
    const mtgStart = Math.min(1434, local.minutesOfDay + 5);
    const bkId = uid("bk");
    // Cancel overlapping sample bookings for clean test
    state.bookings.forEach((b) => {
      if (b.date === local.dateStr && !["CANCELLED", "CHECKED_OUT"].includes(b.status)) {
        b.status = "CANCELLED";
      }
    });
    state.bookings.push({
      booking_id: bkId,
      employee_id: "emp_isuru",
      employee_name: "Isuru D.",
      desk_id: state.settings.desk_id,
      date: local.dateStr,
      start_time: minToTime(startMin),
      end_time: minToTime(endMin),
      status: "TEMP_OUT",
      source: "scenario",
      notes: "Meeting reminder test while TEMP_OUT",
      created_at: local.isoLocal,
      arrival_time: `${local.dateStr}T${minToTime(startMin)}:00`,
      temp_out_time: local.isoLocal,
      temp_out_since_ms: local.nowMs,
      return_time: null,
      checkout_time: null,
      released_early: false,
    });
    state.meetings.push({
      meeting_id: uid("mtg"),
      booking_id: bkId,
      employee_id: "emp_isuru",
      employee_name: "Isuru D.",
      title: "Sprint Review",
      date: local.dateStr,
      start_time: minToTime(mtgStart),
      end_time: minToTime(Math.min(1439, mtgStart + 30)),
      reminder_offset_minutes: 5,
      reminder_fired: false,
      reminder_fired_at: null,
      reminder_acked: false,
      reminder_acked_at: null,
      notes: "Ack must keep TEMP_OUT preserved!",
    });
    state.settings.active_scenario = "meeting_sprint";
    pushEvent(state, "SCENARIO_APPLIED", "TEMP_OUT", actor, `Loaded Meeting Sprint test (alert at ${minToTime(mtgStart)})`, bkId);
    return `Meeting Sprint loaded: TEMP_OUT active + 5-min alert triggers right away for ${minToTime(mtgStart)}.`;
  }

  if (presetId === "maintenance_window") {
    const blk = {
      block_id: uid("blk"),
      title: "Lunch Maintenance",
      category: "Maintenance",
      reason: "Recurring daily cleaning & hardware check",
      start_date: local.dateStr,
      end_date: addMinutesLocal(local.dateStr, "12:00", 60 * 24 * 30).date,
      all_day: false,
      start_time: "12:30",
      end_time: "13:30",
      recurrence: "weekdays",
      active: true,
      created_by: actor,
      created_at: local.isoLocal,
    };
    state.blocks.push(blk);
    state.settings.active_scenario = "maintenance_window";
    pushEvent(state, "ADMIN_BLOCK", "BLOCKED", actor, "Added recurring weekday maintenance block 12:30–13:30");
    return "Recurring weekday maintenance block added (12:30–13:30 for 30 days).";
  }

  if (presetId === "shared_lab") {
    state.settings.active_scenario = "shared_lab";
    state.settings.allow_walkup_booking = true;
    state.settings.missed_checkin_minutes = 15;
    state.settings.require_admin_for_bookings = false;
    state.settings.reminder_default_minutes = 5;
    pushEvent(state, "SCENARIO_APPLIED", "FREE", actor, "Applied Shared Hybrid Lab policy (15m auto-release)");
    return "Shared Hybrid Lab policy applied (15-min missed check-in auto-release enabled).";
  }

  throw new Error("Unknown scenario preset");
}

// ---------- Main Request Handler ----------
module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-device-key");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (!ensureRedisConfigured()) {
    return sendJson(res, 503, {
      error: "REDIS_NOT_CONFIGURED",
      message: "Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or Vercel KV env vars) in Project Settings.",
    });
  }

  const action = String(req.query?.action || "status").toLowerCase();
  const idParam = sanitize(String(req.query?.id || ""), 64);
  const body = parseBody(req);

  try {
    // -------- ADMIN LOGIN / SESSION / LOGOUT --------
    if (action === "admin_login" && req.method === "POST") {
      const ip = getClientIp(req);
      const rlKey = `${RL_PREFIX}${sha256Hex(ip)}`;
      const rl = (await redisGetJson(rlKey)) || { count: 0, until: 0 };
      if (rl.until && Date.now() < rl.until) {
        const waitSec = Math.ceil((rl.until - Date.now()) / 1000);
        return sendJson(res, 429, { error: "RATE_LIMITED", message: `Too many failed logins. Try again in ${waitSec}s.` });
      }

      const username = sanitize(body.username || "", 64);
      const password = String(body.password || "");
      const ok = safeEqualStr(username, ADMIN_USERNAME) && safeEqualStr(password, ADMIN_PASSWORD);

      if (!ok) {
        const count = (rl.count || 0) + 1;
        const nextRl = count >= 5 ? { count: 0, until: Date.now() + 60000 } : { count, until: 0 };
        await redisSetJson(rlKey, nextRl, 120);
        return sendJson(res, 401, {
          error: "INVALID_CREDENTIALS",
          message: count >= 5 ? "Locked for 60s due to repeated failures." : `Invalid username or password (${5 - count} attempts left).`,
        });
      }

      await redisCmd(["DEL", rlKey]).catch(() => {});
      const token = crypto.randomBytes(32).toString("hex");
      const sessionObj = {
        username: ADMIN_USERNAME,
        role: "admin",
        login_at: new Date().toISOString(),
        using_default_credentials: USING_DEFAULT_CREDS,
      };
      await redisSetJson(`${SESSION_PREFIX}${sha256Hex(token)}`, sessionObj, SESSION_TTL_SEC);
      return sendJson(res, 200, { ok: true, token, session: sessionObj, expires_in_sec: SESSION_TTL_SEC });
    }

    if (action === "admin_session" && req.method === "GET") {
      const sess = await getAdminSession(req);
      if (!sess) return sendJson(res, 401, { authenticated: false });
      return sendJson(res, 200, { authenticated: true, session: { username: sess.username, role: sess.role, login_at: sess.login_at, using_default_credentials: sess.using_default_credentials } });
    }

    if (action === "admin_logout" && req.method === "POST") {
      const sess = await getAdminSession(req);
      if (sess) await redisCmd(["DEL", `${SESSION_PREFIX}${sess.tokenHash}`]).catch(() => {});
      return sendJson(res, 200, { ok: true });
    }

    // Load or initialize main state
    let state = await redisGetJson(STATE_KEY);
    if (!state || !state.schema_version) {
      state = createInitialState();
      await redisSetJson(STATE_KEY, state);
    }

    const { mutated: autoMutated, computed } = reconcileState(state);
    let dirty = autoMutated;

    const requireAdmin = async () => {
      const sess = await getAdminSession(req);
      if (!sess) {
        sendJson(res, 401, { error: "ADMIN_REQUIRED", message: "Administrator login required." });
        return null;
      }
      return sess;
    };

    // -------- PUBLIC STATUS / FULL SNAPSHOT --------
    if (action === "status" && req.method === "GET") {
      if (dirty) await redisSetJson(STATE_KEY, state);
      const sess = await getAdminSession(req);
      return sendJson(res, 200, {
        ok: true,
        is_admin: Boolean(sess),
        desk: state.desk,
        settings: state.settings,
        computed,
        employees: state.employees,
        bookings: state.bookings,
        meetings: state.meetings,
        blocks: state.blocks,
        events: (state.events || []).slice(0, 120),
      });
    }

    // -------- DEVICE SYNC (ESP32-C3 SuperMini Heartbeat + Offline Queue) --------
    if (action === "device_sync" && (req.method === "POST" || req.method === "GET")) {
      if (DEVICE_API_KEY) {
        const provided = String(req.headers["x-device-key"] || req.query?.device_key || "");
        if (!safeEqualStr(provided, DEVICE_API_KEY)) {
          return sendJson(res, 401, { error: "INVALID_DEVICE_KEY" });
        }
      }

      const local = computed.local;
      if (req.method === "POST") {
        // Update telemetry
        state.desk.last_seen_ms = local.nowMs;
        state.desk.connectivity = "ONLINE";
        state.desk.last_sync_iso = local.isoLocal;
        if (typeof body.rssi === "number") state.desk.wifi_rssi = body.rssi;
        if (typeof body.free_heap === "number") state.desk.free_heap = body.free_heap;
        if (typeof body.uptime_sec === "number") state.desk.uptime_sec = body.uptime_sec;
        if (typeof body.ip === "string") state.desk.ip = sanitize(body.ip, 45);
        if (typeof body.firmware === "string") state.desk.firmware_version = sanitize(body.firmware, 24);
        if (typeof body.clock_valid === "boolean") state.desk.clock_valid = body.clock_valid;
        if (typeof body.rtc_present === "boolean") state.desk.rtc_present = body.rtc_present;
        if (typeof body.display_state === "string") state.desk.display_state = sanitize(body.display_state, 24);
        dirty = true;

        // Process offline / real-time button events idempotently
        const incomingEvents = Array.isArray(body.events) ? body.events : [];
        state.processed_client_events = state.processed_client_events || [];

        for (const ev of incomingEvents.slice(0, 20)) {
          const cid = sanitize(ev.client_event_id || "", 64);
          if (cid && state.processed_client_events.includes(cid)) continue;

          const evType = sanitize(ev.type || "", 32).toUpperCase();
          const evDate = isValidDate(ev.date) ? ev.date : local.dateStr;
          const evTime = isValidTime(ev.time) ? ev.time : local.timeStr;
          const evStamp = `${evDate}T${evTime}:00`;

          if (evType === "WALKUP_BOOK") {
            const durMin = Math.max(15, Math.min(240, parseInt(ev.duration_min || "60", 10)));
            const startMin = toMin(evTime);
            const endMin = Math.min(1439, startMin + durMin);
            const blkHit = findOverlappingBlock(state, evDate, startMin, endMin);
            const bkHit = findOverlappingBooking(state, evDate, startMin, endMin);
            if (!blkHit && !bkHit && state.settings.allow_walkup_booking) {
              const bkId = uid("bk");
              const empName = sanitize(ev.employee_name || "Walk-Up User", 60);
              state.bookings.push({
                booking_id: bkId,
                employee_id: "walkup",
                employee_name: empName,
                desk_id: state.settings.desk_id,
                date: evDate,
                start_time: minToTime(startMin),
                end_time: minToTime(endMin),
                status: "PRESENT",
                source: "device",
                notes: "Walk-up button booking",
                created_at: evStamp,
                arrival_time: evStamp,
                temp_out_time: null,
                temp_out_since_ms: null,
                return_time: null,
                checkout_time: null,
                released_early: false,
              });
              pushEvent(state, "WALKUP_BOOK", "PRESENT", "device", `${empName} booked on desk (${durMin}m)`, bkId, evStamp);
            } else {
              pushEvent(state, "WALKUP_REJECTED", blkHit ? "BLOCKED" : "CONFLICT", "device", `Walk-up blocked: ${blkHit ? blkHit.block.title : "slot busy"}`, null, evStamp);
            }
          } else if (evType === "ARRIVAL") {
            const bk = (ev.booking_id && state.bookings.find((b) => b.booking_id === ev.booking_id)) || computed.active_booking;
            if (bk && bk.status === "BOOKED") {
              bk.status = "PRESENT";
              bk.arrival_time = bk.arrival_time || evStamp;
              pushEvent(state, "ARRIVAL", "PRESENT", "device", `${bk.employee_name} confirmed arrival (B1)`, bk.booking_id, evStamp);
            }
          } else if (evType === "TEMP_OUT") {
            const bk = (ev.booking_id && state.bookings.find((b) => b.booking_id === ev.booking_id)) || computed.active_booking;
            if (bk && bk.status === "PRESENT") {
              bk.status = "TEMP_OUT";
              bk.temp_out_time = evStamp;
              bk.temp_out_since_ms = local.nowMs;
              pushEvent(state, "TEMP_OUT", "TEMP_OUT", "device", `${bk.employee_name} marked TEMP OUT (B2)`, bk.booking_id, evStamp);
            }
          } else if (evType === "RETURN") {
            const bk = (ev.booking_id && state.bookings.find((b) => b.booking_id === ev.booking_id)) || computed.active_booking;
            if (bk && bk.status === "TEMP_OUT") {
              bk.status = "PRESENT";
              bk.return_time = evStamp;
              bk.temp_out_since_ms = null;
              pushEvent(state, "RETURN", "PRESENT", "device", `${bk.employee_name} returned (B1)`, bk.booking_id, evStamp);
            }
          } else if (evType === "CHECKOUT") {
            const bk = (ev.booking_id && state.bookings.find((b) => b.booking_id === ev.booking_id)) || computed.active_booking;
            if (bk && ["PRESENT", "TEMP_OUT", "BOOKED"].includes(bk.status)) {
              bk.status = "CHECKED_OUT";
              bk.checkout_time = evStamp;
              bk.released_early = true;
              pushEvent(state, "CHECKOUT", "CHECKED_OUT", "device", `${bk.employee_name} checked out early (+B2)`, bk.booking_id, evStamp);
            }
          } else if (evType === "EXTEND_30M") {
            const bk = (ev.booking_id && state.bookings.find((b) => b.booking_id === ev.booking_id)) || computed.active_booking;
            if (bk && ["PRESENT", "TEMP_OUT"].includes(bk.status)) {
              const curEnd = toMin(bk.end_time);
              const newEnd = Math.min(1439, curEnd + 30);
              const blkHit = findOverlappingBlock(state, bk.date, curEnd, newEnd);
              const bkHit = findOverlappingBooking(state, bk.date, curEnd, newEnd, bk.booking_id);
              if (!blkHit && !bkHit && newEnd > curEnd) {
                bk.end_time = minToTime(newEnd);
                pushEvent(state, "EXTEND", bk.status, "device", `${bk.employee_name} extended booking to ${bk.end_time}`, bk.booking_id, evStamp);
              }
            }
          } else if (evType === "MEETING_FIRED") {
            const mtg = state.meetings.find((m) => m.meeting_id === ev.meeting_id);
            if (mtg && !mtg.reminder_fired) {
              mtg.reminder_fired = true;
              mtg.reminder_fired_at = evStamp;
              pushEvent(state, "MEETING_FIRED", computed.desk_state, "device", `Reminder alert emitted for "${mtg.title}"`, mtg.booking_id, evStamp);
            }
          } else if (evType === "MEETING_ACK") {
            // IMPORTANT: Acknowledging NEVER alters PRESENT/TEMP_OUT state!
            const mtg = state.meetings.find((m) => m.meeting_id === ev.meeting_id);
            if (mtg) {
              mtg.reminder_fired = true;
              mtg.reminder_acked = true;
              mtg.reminder_acked_at = evStamp;
              pushEvent(state, "MEETING_ACK", computed.desk_state, "device", `Reminder acknowledged for "${mtg.title}" (attendance preserved)`, mtg.booking_id, evStamp);
            }
          }

          if (cid) {
            state.processed_client_events.push(cid);
            if (state.processed_client_events.length > MAX_CLIENT_EVENT_IDS) {
              state.processed_client_events = state.processed_client_events.slice(-MAX_CLIENT_EVENT_IDS);
            }
          }
          dirty = true;
        }
      }

      // Recompute snapshot after applying device events
      const fresh = reconcileState(state);
      if (dirty || fresh.mutated) await redisSetJson(STATE_KEY, state);

      // Compact meetings list for today & next 24h (keeps ESP32-C3 RAM light)
      const fl = fresh.computed.local;
      const deviceMeetings = (state.meetings || [])
        .filter((m) => m.date === fl.dateStr)
        .sort((a, b) => compareDateTime(a.date, a.start_time, b.date, b.start_time))
        .slice(0, 6)
        .map((m) => ({
          id: m.meeting_id,
          t: m.title.slice(0, 28),
          s: m.start_time,
          e: m.end_time || "",
          rem: Number(m.reminder_offset_minutes ?? state.settings.reminder_default_minutes ?? 5),
          fired: Boolean(m.reminder_fired),
          acked: Boolean(m.reminder_acked),
        }));

      const cmd = state.pending_command || null;
      if (cmd) {
        state.pending_command = null;
        await redisSetJson(STATE_KEY, state);
      }

      return sendJson(res, 200, {
        ok: true,
        epoch: fresh.computed.server_epoch_sec,
        tz_off_min: state.settings.tz_offset_minutes,
        date: fl.dateStr,
        time: fl.timeStr,
        desk_id: state.settings.desk_id,
        state: fresh.computed.desk_state,
        max_walkup: fresh.computed.max_walkup_minutes,
        allow_walkup: Boolean(state.settings.allow_walkup_booking),
        buzzer_on: Boolean(state.settings.buzzer_enabled),
        buzzer_mode: state.settings.buzzer_mode || "active",
        oled_bright: Number(state.settings.oled_brightness ?? 255),
        burnin_shift: Boolean(state.settings.oled_burnin_shift),
        late_policy: state.settings.late_meeting_policy || "immediate",
        block: fresh.computed.active_block
          ? {
              id: fresh.computed.active_block.block_id,
              title: fresh.computed.active_block.title.slice(0, 24),
              cat: fresh.computed.active_block.category.slice(0, 18),
              end: fresh.computed.active_block.today_end,
            }
          : null,
        active: fresh.computed.active_booking
          ? {
              id: fresh.computed.active_booking.booking_id,
              name: fresh.computed.active_booking.employee_name.slice(0, 22),
              s: fresh.computed.active_booking.start_time,
              e: fresh.computed.active_booking.end_time,
              st: fresh.computed.active_booking.status,
              out_ms: fresh.computed.active_booking.temp_out_since_ms || 0,
            }
          : null,
        next: fresh.computed.next_booking
          ? {
              name: fresh.computed.next_booking.employee_name.slice(0, 20),
              d: fresh.computed.next_booking.date,
              s: fresh.computed.next_booking.start_time,
            }
          : null,
        meetings: deviceMeetings,
        cmd,
      });
    }

    // -------- ATTENDANCE ACTION FROM WEB / MIRROR --------
    if (action === "attendance_action" && req.method === "POST") {
      const evType = sanitize(body.type || "", 32).toUpperCase();
      const local = computed.local;

      if (evType === "ARRIVAL") {
        const bk = (body.booking_id && state.bookings.find((b) => b.booking_id === body.booking_id)) || computed.active_booking;
        if (!bk) return sendJson(res, 404, { error: "NO_ACTIVE_BOOKING", message: "No booking ready for check-in right now." });
        if (computed.active_block) return sendJson(res, 409, { error: "DESK_BLOCKED", message: `Desk blocked: ${computed.active_block.title}` });
        if (bk.status !== "BOOKED") return sendJson(res, 409, { error: "INVALID_STATE", message: `Booking already in state ${bk.status}.` });
        bk.status = "PRESENT";
        bk.arrival_time = local.isoLocal;
        pushEvent(state, "ARRIVAL", "PRESENT", "web", `${bk.employee_name} checked in via console`, bk.booking_id);
      } else if (evType === "TEMP_OUT") {
        const bk = (body.booking_id && state.bookings.find((b) => b.booking_id === body.booking_id)) || computed.active_booking;
        if (!bk || bk.status !== "PRESENT") return sendJson(res, 409, { error: "INVALID_STATE", message: "Must be PRESENT to mark TEMP OUT." });
        bk.status = "TEMP_OUT";
        bk.temp_out_time = local.isoLocal;
        bk.temp_out_since_ms = local.nowMs;
        pushEvent(state, "TEMP_OUT", "TEMP_OUT", "web", `${bk.employee_name} stepped away (TEMP OUT)`, bk.booking_id);
      } else if (evType === "RETURN") {
        const bk = (body.booking_id && state.bookings.find((b) => b.booking_id === body.booking_id)) || computed.active_booking;
        if (!bk || bk.status !== "TEMP_OUT") return sendJson(res, 409, { error: "INVALID_STATE", message: "Must be TEMP OUT to mark return." });
        bk.status = "PRESENT";
        bk.return_time = local.isoLocal;
        bk.temp_out_since_ms = null;
        pushEvent(state, "RETURN", "PRESENT", "web", `${bk.employee_name} returned to desk`, bk.booking_id);
      } else if (evType === "CHECKOUT") {
        const bk = (body.booking_id && state.bookings.find((b) => b.booking_id === body.booking_id)) || computed.active_booking;
        if (!bk) return sendJson(res, 404, { error: "NO_ACTIVE_BOOKING" });
        bk.status = "CHECKED_OUT";
        bk.checkout_time = local.isoLocal;
        bk.released_early = true;
        pushEvent(state, "CHECKOUT", "CHECKED_OUT", "web", `${bk.employee_name} checked out`, bk.booking_id);
      } else if (evType === "EXTEND_30M") {
        const bk = (body.booking_id && state.bookings.find((b) => b.booking_id === body.booking_id)) || computed.active_booking;
        if (!bk) return sendJson(res, 404, { error: "NO_ACTIVE_BOOKING" });
        const curEnd = toMin(bk.end_time);
        const newEnd = Math.min(1439, curEnd + 30);
        const blkHit = findOverlappingBlock(state, bk.date, curEnd, newEnd);
        const bkHit = findOverlappingBooking(state, bk.date, curEnd, newEnd, bk.booking_id);
        if (blkHit) return sendJson(res, 409, { error: "BLOCK_CONFLICT", message: `Cannot extend: blocked by "${blkHit.block.title}" (${blkHit.win.start_time}–${blkHit.win.end_time}).` });
        if (bkHit) return sendJson(res, 409, { error: "BOOKING_CONFLICT", message: `Cannot extend: overlaps booking for ${bkHit.employee_name} at ${bkHit.start_time}.` });
        bk.end_time = minToTime(newEnd);
        pushEvent(state, "EXTEND", bk.status, "web", `Extended booking to ${bk.end_time}`, bk.booking_id);
      } else if (evType === "MEETING_ACK") {
        const mtg = state.meetings.find((m) => m.meeting_id === body.meeting_id);
        if (!mtg) return sendJson(res, 404, { error: "MEETING_NOT_FOUND" });
        mtg.reminder_fired = true;
        mtg.reminder_acked = true;
        mtg.reminder_acked_at = local.isoLocal;
        pushEvent(state, "MEETING_ACK", computed.desk_state, "web", `Acknowledged reminder "${mtg.title}" (attendance unchanged)`, mtg.booking_id);
      } else if (evType === "TEST_BUZZER") {
        const sess = await requireAdmin();
        if (!sess) return;
        state.pending_command = { type: "TEST_BUZZER", ts: Date.now() };
        pushEvent(state, "BUZZER_TEST", computed.desk_state, sess.username, "Queued hardware buzzer & flash test");
      } else {
        return sendJson(res, 400, { error: "UNKNOWN_ACTION" });
      }

      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true });
    }

    // -------- BOOKINGS CRUD --------
    if (action === "bookings" && req.method === "GET") {
      return sendJson(res, 200, { bookings: state.bookings });
    }

    if (action === "bookings" && req.method === "POST") {
      const sess = await getAdminSession(req);
      if (state.settings.require_admin_for_bookings && !sess) {
        return sendJson(res, 401, { error: "ADMIN_REQUIRED", message: "Admin has restricted booking creation to administrators." });
      }

      const date = sanitize(body.date || "", 10);
      const endDate = isValidDate(body.end_date) ? body.end_date : date;
      const startTime = sanitize(body.start_time || "", 5);
      const endTime = sanitize(body.end_time || "", 5);
      const employeeName = sanitize(body.employee_name || "", 60);
      const employeeId = sanitize(body.employee_id || "custom", 40);
      const notes = sanitize(body.notes || "", 180);

      if (!isValidDate(date) || !isValidDate(endDate) || endDate < date) {
        return sendJson(res, 400, { error: "INVALID_DATE", message: "Select a valid start date (and end date >= start date)." });
      }
      if (!isValidTime(startTime) || !isValidTime(endTime) || toMin(startTime) >= toMin(endTime)) {
        return sendJson(res, 400, { error: "INVALID_TIME", message: "End time must be after start time." });
      }
      if (!employeeName) {
        return sendJson(res, 400, { error: "MISSING_EMPLOYEE", message: "Select or enter an employee name." });
      }

      // Build list of dates (supports multi-day range up to 14 days!)
      const dates = [];
      let cursor = new Date(date + "T12:00:00Z");
      const last = new Date(endDate + "T12:00:00Z");
      while (cursor <= last && dates.length < 14) {
        dates.push(cursor.toISOString().slice(0, 10));
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }

      const sMin = toMin(startTime);
      const eMin = toMin(endTime);
      for (const d of dates) {
        const blkHit = findOverlappingBlock(state, d, sMin, eMin);
        if (blkHit) {
          return sendJson(res, 409, {
            error: "BLOCKED_BY_ADMIN",
            message: `Date/time blocked on ${d} (${blkHit.win.start_time}–${blkHit.win.end_time}): ${blkHit.block.title} [${blkHit.block.category}].`,
          });
        }
        const bkHit = findOverlappingBooking(state, d, sMin, eMin);
        if (bkHit) {
          return sendJson(res, 409, {
            error: "OVERLAPPING_BOOKING",
            message: `Conflict on ${d}: overlaps ${bkHit.employee_name} (${bkHit.start_time}–${bkHit.end_time}).`,
          });
        }
      }

      const created = [];
      const local = computed.local;
      for (const d of dates) {
        const bk = {
          booking_id: uid("bk"),
          employee_id: employeeId,
          employee_name: employeeName,
          desk_id: state.settings.desk_id,
          date: d,
          start_time: startTime,
          end_time: endTime,
          status: "BOOKED",
          source: sess ? "admin" : "web",
          notes,
          created_at: local.isoLocal,
          arrival_time: null,
          temp_out_time: null,
          temp_out_since_ms: null,
          return_time: null,
          checkout_time: null,
          released_early: false,
        };
        state.bookings.push(bk);
        created.push(bk);
        pushEvent(state, "BOOKING_CREATED", "BOOKED", sess ? sess.username : "web", `Booked ${employeeName} on ${d} (${startTime}–${endTime})`, bk.booking_id);
      }

      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 201, { ok: true, bookings: created, booking: created[0] });
    }

    if (action === "booking" && (req.method === "PUT" || req.method === "PATCH")) {
      const targetId = idParam || sanitize(body.booking_id || "", 64);
      const bk = state.bookings.find((b) => b.booking_id === targetId);
      if (!bk) return sendJson(res, 404, { error: "BOOKING_NOT_FOUND" });

      const sess = await getAdminSession(req);
      if (state.settings.require_admin_for_bookings && !sess) {
        return sendJson(res, 401, { error: "ADMIN_REQUIRED" });
      }

      const date = isValidDate(body.date) ? body.date : bk.date;
      const startTime = isValidTime(body.start_time) ? body.start_time : bk.start_time;
      const endTime = isValidTime(body.end_time) ? body.end_time : bk.end_time;
      if (toMin(startTime) >= toMin(endTime)) {
        return sendJson(res, 400, { error: "INVALID_TIME", message: "End time must be after start time." });
      }

      const blkHit = findOverlappingBlock(state, date, toMin(startTime), toMin(endTime));
      if (blkHit) {
        return sendJson(res, 409, { error: "BLOCKED_BY_ADMIN", message: `Blocked: ${blkHit.block.title} (${blkHit.win.start_time}–${blkHit.win.end_time}).` });
      }
      const bkHit = findOverlappingBooking(state, date, toMin(startTime), toMin(endTime), bk.booking_id);
      if (bkHit) {
        return sendJson(res, 409, { error: "OVERLAPPING_BOOKING", message: `Overlaps ${bkHit.employee_name} (${bkHit.start_time}–${bkHit.end_time}).` });
      }

      bk.date = date;
      bk.start_time = startTime;
      bk.end_time = endTime;
      if (body.employee_name) bk.employee_name = sanitize(body.employee_name, 60);
      if (body.employee_id) bk.employee_id = sanitize(body.employee_id, 40);
      if (typeof body.notes === "string") bk.notes = sanitize(body.notes, 180);

      pushEvent(state, "BOOKING_EDITED", bk.status, sess ? sess.username : "web", `Updated ${bk.employee_name}: ${date} ${startTime}–${endTime}`, bk.booking_id);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true, booking: bk });
    }

    if (action === "booking" && req.method === "DELETE") {
      const targetId = idParam || sanitize(body.booking_id || "", 64);
      const bk = state.bookings.find((b) => b.booking_id === targetId);
      if (!bk) return sendJson(res, 404, { error: "BOOKING_NOT_FOUND" });
      const sess = await getAdminSession(req);
      if (state.settings.require_admin_for_bookings && !sess) {
        return sendJson(res, 401, { error: "ADMIN_REQUIRED" });
      }
      bk.status = "CANCELLED";
      bk.released_early = true;
      pushEvent(state, "BOOKING_CANCELLED", "CANCELLED", sess ? sess.username : "web", `Cancelled booking for ${bk.employee_name} (${bk.date} ${bk.start_time}–${bk.end_time})`, bk.booking_id);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true });
    }

    // -------- MEETINGS CRUD --------
    if (action === "meetings" && req.method === "GET") {
      const sorted = [...state.meetings].sort((a, b) => compareDateTime(a.date, a.start_time, b.date, b.start_time));
      return sendJson(res, 200, { meetings: sorted });
    }

    if (action === "meetings" && req.method === "POST") {
      const title = sanitize(body.title || "", 60);
      const date = sanitize(body.date || "", 10);
      const startTime = sanitize(body.start_time || "", 5);
      const endTime = isValidTime(body.end_time) ? body.end_time : "";
      const remOffset = Math.max(0, Math.min(60, parseInt(body.reminder_offset_minutes ?? state.settings.reminder_default_minutes ?? 5, 10)));

      if (!title || !isValidDate(date) || !isValidTime(startTime)) {
        return sendJson(res, 400, { error: "INVALID_MEETING", message: "Title, valid date, and start time are required." });
      }
      if (endTime && toMin(endTime) <= toMin(startTime)) {
        return sendJson(res, 400, { error: "INVALID_TIME", message: "Meeting end time must be after start time." });
      }

      const mtg = {
        meeting_id: uid("mtg"),
        booking_id: sanitize(body.booking_id || "", 64) || null,
        employee_id: sanitize(body.employee_id || "", 40) || null,
        employee_name: sanitize(body.employee_name || "", 60) || "",
        title,
        date,
        start_time: startTime,
        end_time: endTime,
        reminder_offset_minutes: remOffset,
        reminder_fired: false,
        reminder_fired_at: null,
        reminder_acked: false,
        reminder_acked_at: null,
        notes: sanitize(body.notes || "", 180),
      };
      state.meetings.push(mtg);
      pushEvent(state, "MEETING_CREATED", computed.desk_state, "web", `Scheduled "${title}" on ${date} at ${startTime} (-${remOffset}m alert)`, mtg.booking_id);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 201, { ok: true, meeting: mtg });
    }

    if (action === "meeting" && (req.method === "PUT" || req.method === "PATCH")) {
      const targetId = idParam || sanitize(body.meeting_id || "", 64);
      const mtg = state.meetings.find((m) => m.meeting_id === targetId);
      if (!mtg) return sendJson(res, 404, { error: "MEETING_NOT_FOUND" });
      if (body.title) mtg.title = sanitize(body.title, 60);
      if (isValidDate(body.date)) mtg.date = body.date;
      if (isValidTime(body.start_time)) {
        mtg.start_time = body.start_time;
        // Re-arm reminder when start time changes
        mtg.reminder_fired = false;
        mtg.reminder_acked = false;
      }
      if (typeof body.end_time === "string") mtg.end_time = isValidTime(body.end_time) ? body.end_time : "";
      if (body.reminder_offset_minutes !== undefined) {
        mtg.reminder_offset_minutes = Math.max(0, Math.min(60, parseInt(body.reminder_offset_minutes, 10)));
      }
      if (typeof body.notes === "string") mtg.notes = sanitize(body.notes, 180);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true, meeting: mtg });
    }

    if (action === "meeting" && req.method === "DELETE") {
      const targetId = idParam || sanitize(body.meeting_id || "", 64);
      const before = state.meetings.length;
      state.meetings = state.meetings.filter((m) => m.meeting_id !== targetId);
      if (state.meetings.length === before) return sendJson(res, 404, { error: "MEETING_NOT_FOUND" });
      pushEvent(state, "MEETING_DELETED", computed.desk_state, "web", `Deleted meeting ${targetId}`);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true });
    }

    // -------- ADMIN BLOCKED DATES & TIMES (ADMIN ONLY) --------
    if (action === "blocks" && req.method === "GET") {
      return sendJson(res, 200, { blocks: state.blocks });
    }

    if (action === "blocks" && req.method === "POST") {
      const sess = await requireAdmin();
      if (!sess) return;

      const title = sanitize(body.title || "Blocked", 50);
      const category = sanitize(body.category || "Maintenance", 32);
      const reason = sanitize(body.reason || "", 180);
      const startDate = sanitize(body.start_date || "", 10);
      const endDate = isValidDate(body.end_date) ? body.end_date : startDate;
      const allDay = Boolean(body.all_day);
      const startTime = allDay ? "00:00" : sanitize(body.start_time || "", 5);
      const endTime = allDay ? "23:59" : sanitize(body.end_time || "", 5);
      const recurrence = ["none", "daily", "weekdays", "weekly"].includes(body.recurrence) ? body.recurrence : "none";

      if (!isValidDate(startDate) || !isValidDate(endDate) || endDate < startDate) {
        return sendJson(res, 400, { error: "INVALID_DATE", message: "Valid start and end dates required." });
      }
      if (!allDay && (!isValidTime(startTime) || !isValidTime(endTime) || toMin(startTime) >= toMin(endTime))) {
        return sendJson(res, 400, { error: "INVALID_TIME", message: "Block end time must be after start time." });
      }

      const candidate = {
        block_id: uid("blk"),
        title,
        category,
        reason,
        start_date: startDate,
        end_date: endDate,
        all_day: allDay,
        start_time: startTime,
        end_time: endTime,
        recurrence,
        active: true,
        created_by: sess.username,
        created_at: computed.local.isoLocal,
      };

      const conflicts = findBookingConflictsForBlock(state, candidate);
      if (conflicts.length > 0 && !body.cancel_conflicts && !body.force_keep) {
        return sendJson(res, 409, {
          error: "BLOCK_HAS_BOOKING_CONFLICTS",
          message: `${conflicts.length} existing booking(s) overlap this block window.`,
          conflicts: conflicts.map((c) => ({
            booking_id: c.booking_id,
            employee_name: c.employee_name,
            date: c.date,
            start_time: c.start_time,
            end_time: c.end_time,
            status: c.status,
          })),
        });
      }

      if (conflicts.length > 0 && body.cancel_conflicts) {
        for (const c of conflicts) {
          c.status = "CANCELLED";
          c.released_early = true;
          pushEvent(state, "ADMIN_BLOCK_CANCELLED", "CANCELLED", sess.username, `Cancelled ${c.employee_name} due to block "${title}"`, c.booking_id);
        }
      }

      state.blocks.push(candidate);
      pushEvent(state, "ADMIN_BLOCK", "BLOCKED", sess.username, `Blocked ${startDate}${endDate !== startDate ? "→" + endDate : ""} ${allDay ? "All Day" : startTime + "–" + endTime} (${title})`);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 201, { ok: true, block: candidate, cancelled_count: body.cancel_conflicts ? conflicts.length : 0 });
    }

    if (action === "block" && (req.method === "PUT" || req.method === "PATCH")) {
      const sess = await requireAdmin();
      if (!sess) return;
      const targetId = idParam || sanitize(body.block_id || "", 64);
      const blk = state.blocks.find((x) => x.block_id === targetId);
      if (!blk) return sendJson(res, 404, { error: "BLOCK_NOT_FOUND" });
      if (body.title) blk.title = sanitize(body.title, 50);
      if (body.category) blk.category = sanitize(body.category, 32);
      if (typeof body.reason === "string") blk.reason = sanitize(body.reason, 180);
      if (typeof body.active === "boolean") blk.active = body.active;
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true, block: blk });
    }

    if (action === "block" && req.method === "DELETE") {
      const sess = await requireAdmin();
      if (!sess) return;
      const targetId = idParam || sanitize(body.block_id || "", 64);
      const target = state.blocks.find((x) => x.block_id === targetId);
      if (!target) return sendJson(res, 404, { error: "BLOCK_NOT_FOUND" });
      state.blocks = state.blocks.filter((x) => x.block_id !== targetId);
      pushEvent(state, "ADMIN_UNBLOCK", "FREE", sess.username, `Removed block "${target.title}" (${target.start_date})`);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true });
    }

    // -------- EMPLOYEES DIRECTORY --------
    if (action === "employees" && req.method === "GET") {
      return sendJson(res, 200, { employees: state.employees });
    }

    if (action === "employees" && req.method === "POST") {
      const sess = await requireAdmin();
      if (!sess) return;
      const name = sanitize(body.display_name || "", 60);
      const dept = sanitize(body.department || "", 40);
      if (!name) return sendJson(res, 400, { error: "MISSING_NAME" });
      const emp = { employee_id: uid("emp"), display_name: name, department: dept, active: true };
      state.employees.push(emp);
      pushEvent(state, "EMPLOYEE_ADDED", computed.desk_state, sess.username, `Added employee "${name}" (${dept || "General"})`);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 201, { ok: true, employee: emp });
    }

    if (action === "employee" && req.method === "DELETE") {
      const sess = await requireAdmin();
      if (!sess) return;
      const targetId = idParam || sanitize(body.employee_id || "", 64);
      state.employees = state.employees.filter((e) => e.employee_id !== targetId);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true });
    }

    // -------- ATTENDANCE EVENTS LOG --------
    if (action === "attendance" && req.method === "GET") {
      return sendJson(res, 200, { events: state.events });
    }

    // -------- SETTINGS (READ PUBLIC SAFE / WRITE ADMIN ONLY) --------
    if (action === "settings" && req.method === "GET") {
      return sendJson(res, 200, { settings: state.settings });
    }

    if (action === "settings" && (req.method === "PUT" || req.method === "POST")) {
      const sess = await requireAdmin();
      if (!sess) return;
      const s = state.settings;
      if (typeof body.desk_id === "string" && body.desk_id.trim()) s.desk_id = sanitize(body.desk_id, 20);
      if (typeof body.desk_label === "string" && body.desk_label.trim()) s.desk_label = sanitize(body.desk_label, 60);
      if (typeof body.timezone === "string" && body.timezone.trim()) s.timezone = sanitize(body.timezone, 40);
      if (body.tz_offset_minutes !== undefined) s.tz_offset_minutes = Math.max(-720, Math.min(840, parseInt(body.tz_offset_minutes, 10)));
      if (body.reminder_default_minutes !== undefined) s.reminder_default_minutes = Math.max(0, Math.min(60, parseInt(body.reminder_default_minutes, 10)));
      if (["immediate", "skip"].includes(body.late_meeting_policy)) s.late_meeting_policy = body.late_meeting_policy;
      if (body.missed_checkin_minutes !== undefined) s.missed_checkin_minutes = Math.max(0, Math.min(180, parseInt(body.missed_checkin_minutes, 10)));
      if (typeof body.allow_walkup_booking === "boolean") s.allow_walkup_booking = body.allow_walkup_booking;
      if (typeof body.require_admin_for_bookings === "boolean") s.require_admin_for_bookings = body.require_admin_for_bookings;
      if (typeof body.allow_meetings_outside_booking === "boolean") s.allow_meetings_outside_booking = body.allow_meetings_outside_booking;
      if (typeof body.buzzer_enabled === "boolean") s.buzzer_enabled = body.buzzer_enabled;
      if (["active", "passive"].includes(body.buzzer_mode)) s.buzzer_mode = body.buzzer_mode;
      if (body.oled_brightness !== undefined) s.oled_brightness = Math.max(20, Math.min(255, parseInt(body.oled_brightness, 10)));
      if (typeof body.oled_burnin_shift === "boolean") s.oled_burnin_shift = body.oled_burnin_shift;
      pushEvent(state, "SETTINGS_UPDATED", computed.desk_state, sess.username, "Updated system settings & policies");
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true, settings: s });
    }

    // -------- APPLY USE-CASE SCENARIO PRESET (ADMIN ONLY) --------
    if (action === "apply_scenario" && req.method === "POST") {
      const sess = await requireAdmin();
      if (!sess) return;
      const msg = applyScenarioPreset(state, sanitize(body.preset_id || "", 40), sess.username);
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true, message: msg });
    }

    // -------- EXPORT / BACKUP (JSON or CSV) --------
    if (action === "export" && req.method === "GET") {
      const sess = await requireAdmin();
      if (!sess) return;
      const fmt = String(req.query?.format || "json").toLowerCase();
      if (fmt === "csv") {
        const rows = [["event_time", "event_type", "resulting_status", "actor", "booking_id", "note"]];
        for (const ev of state.events || []) {
          rows.push([
            ev.event_time,
            ev.event_type,
            ev.resulting_status,
            ev.actor,
            ev.booking_id || "",
            String(ev.note || "").replace(/"/g, '""'),
          ]);
        }
        const csv = rows.map((r) => r.map((v) => `"${v}"`).join(",")).join("\n");
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="deskmate-attendance-${computed.local.dateStr}.csv"`);
        return res.status(200).send(csv);
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="deskmate-backup-${computed.local.dateStr}.json"`);
      return res.status(200).send(JSON.stringify({ exported_at: new Date().toISOString(), state }, null, 2));
    }

    // -------- IMPORT / RESTORE BACKUP (ADMIN ONLY) --------
    if (action === "import" && req.method === "POST") {
      const sess = await requireAdmin();
      if (!sess) return;
      const incoming = body.state || body;
      if (!incoming || !Array.isArray(incoming.bookings) || !Array.isArray(incoming.meetings)) {
        return sendJson(res, 400, { error: "INVALID_BACKUP", message: "Backup JSON must contain bookings and meetings arrays." });
      }
      state = {
        ...createInitialState(),
        ...incoming,
        schema_version: 2,
        blocks: Array.isArray(incoming.blocks) ? incoming.blocks : [],
        employees: Array.isArray(incoming.employees) ? incoming.employees : [],
        events: Array.isArray(incoming.events) ? incoming.events.slice(0, MAX_EVENTS) : [],
      };
      pushEvent(state, "BACKUP_RESTORED", "FREE", sess.username, "Restored DeskMate state from JSON backup");
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true, message: "Backup restored successfully." });
    }

    // -------- CLEAR LOGS (ADMIN ONLY) --------
    if (action === "clear_logs" && req.method === "POST") {
      const sess = await requireAdmin();
      if (!sess) return;
      state.events = [];
      pushEvent(state, "LOGS_CLEARED", computed.desk_state, sess.username, "Audit log cleared by admin");
      await redisSetJson(STATE_KEY, state);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: "UNKNOWN_ROUTE", message: `Unsupported action "${action}" for ${req.method}.` });
  } catch (err) {
    console.error("DeskMate API Error:", err);
    return sendJson(res, 500, { error: "INTERNAL_ERROR", message: err.message || "Unexpected server error" });
  }
};
