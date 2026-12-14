// Vercel Serverless API + Upstash Redis REST storage
const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const API_SECRET = process.env.API_SECRET || "";

const STATE_KEY = "deskmate:state:v2";
const GRACE_SEC = 15 * 60; // 15-minute no-show auto-release

let memStore = null;

async function redisCmd(args) {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  const res = await fetch(REDIS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(args)
  });
  const data = await res.json();
  return data.result;
}

async function loadState() {
  let raw = await redisCmd(["GET", STATE_KEY]);
  let st = raw ? JSON.parse(raw) : memStore;
  if (!st || !Array.isArray(st.bookings)) {
    st = { bookings: [], logs: [], buzMode: 0, testSeq: 0, lastEspSeen: 0 };
  }
  return st;
}

async function saveState(st) {
  st.bookings = st.bookings.slice(-40);
  st.logs = st.logs.slice(0, 30);
  memStore = st;
  await redisCmd(["SET", STATE_KEY, JSON.stringify(st)]);
}

function addLog(st, name, eventText, now) {
  st.logs.unshift({ t: now, name, event: eventText });
}

// States: 0=WAITING, 1=PRESENT, 2=TEMP_OUT, 3=ENDED, 4=NO_SHOW
function evaluateState(st, now) {
  let changed = false;
  for (const b of st.bookings) {
    if (b.state > 2) continue;

    if (now >= b.e) {
      if (b.state === 0) {
        b.state = 4;
        addLog(st, b.name, "Missed check-in", now);
      } else {
        b.state = 3;
        addLog(st, b.name, "Booking ended", now);
      }
      b.outSince = 0;
      changed = true;
      continue;
    }

    // Auto-release advance bookings >= 20 min if not checked in within 15 min
    if (b.state === 0 && (b.e - b.s) >= 1200 && now >= b.s + GRACE_SEC) {
      b.state = 4;
      addLog(st, b.name, "No-show (auto-released)", now);
      changed = true;
      continue;
    }

    // Exact-time meeting alert (never triggers 5 min or 10 min early)
    if (b.m && !b.fm && now >= b.m && now < b.m + 60) {
      b.fm = 1;
      addLog(st, b.name, "Meeting started", now);
      changed = true;
    }
  }
  return changed;
}

function getActive(st, now) {
  return st.bookings.find(b => b.state <= 2 && now >= b.s && now < b.e) || null;
}

function getNext(st, now) {
  const upcoming = st.bookings
    .filter(b => b.state === 0 && b.s > now)
    .sort((a, b) => a.s - b.s);
  return upcoming[0] || null;
}

function cleanName(raw) {
  return String(raw || "")
    .replace(/["\\<>|&\r\n]/g, "")
    .trim()
    .slice(0, 23);
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,X-Api-Key");
  if (req.method === "OPTIONS") return res.status(200).end();

  if (API_SECRET) {
    const key = req.headers["x-api-key"] || req.query.key || "";
    if (key !== API_SECRET) return res.status(401).json({ error: "Unauthorized" });
  }

  const now = Math.floor(Date.now() / 1000);
  const st = await loadState();
  let dirty = evaluateState(st, now);

  if (req.query.esp === "1") {
    st.lastEspSeen = now;
    dirty = true;
  }

  if (req.method === "GET") {
    if (dirty) await saveState(st);
    const cur = getActive(st, now);
    const nxt = getNext(st, now);

    // 12-field pipe-delimited string for ESP32-C3 OLED & LEDs
    if (req.query.esp === "1") {
      const line = [
        "OK",
        now,
        st.buzMode ? 1 : 0,
        st.testSeq || 0,
        cur ? cur.state : -1,
        cur ? cur.name : "-",
        cur ? cur.s : 0,
        cur ? cur.e : 0,
        cur ? (cur.m || 0) : 0,
        cur ? (cur.outSince || 0) : 0,
        nxt ? nxt.s : 0,
        nxt ? nxt.name : "-"
      ].join("|");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      return res.status(200).send(line);
    }

    return res.status(200).json({
      now,
      curId: cur ? cur.id : null,
      buzMode: st.buzMode || 0,
      espOnline: (now - (st.lastEspSeen || 0)) < 25,
      redisConnected: Boolean(REDIS_URL && REDIS_TOKEN),
      bookings: st.bookings.sort((a, b) => a.s - b.s),
      logs: st.logs
    });
  }

  if (req.method === "POST") {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const action = body.action;
    const cur = getActive(st, now);

    if (action === "book") {
      const name = cleanName(body.name);
      const s = Number(body.s);
      const dur = Number(body.dur);
      const m = body.m ? Number(body.m) : 0;

      if (!name) return res.status(400).json({ error: "Enter a name (up to 23 characters)." });
      if (!s || dur < 15 || dur > 1440) return res.status(400).json({ error: "Invalid start time or duration." });

      const e = s + dur * 60;
      if (e <= now) return res.status(400).json({ error: "That time is already in the past." });
      if (m && (m < s || m >= e)) return res.status(400).json({ error: "Meeting alert must be inside the booked time." });

      const clash = st.bookings.find(b => b.state <= 2 && s < b.e && b.s < e);
      if (clash) {
        return res.status(409).json({ error: `Desk is already booked by ${clash.name}.` });
      }

      const id = `${now}_${Math.random().toString(36).slice(2, 6)}`;
      const immediate = s <= now;
      st.bookings.push({
        id,
        name,
        s,
        e,
        m,
        state: immediate ? 1 : 0,
        outSince: 0,
        fm: 0,
        source: "online"
      });
      addLog(st, name, immediate ? "Booked & checked in" : "Booked online", now);
      await saveState(st);
      return res.status(200).json({ ok: true, id });
    }

    if (action === "walkup") {
      if (cur) return res.status(409).json({ error: `Desk is currently occupied by ${cur.name}.` });
      const mins = Math.max(15, Math.min(480, Number(body.mins) || 60));
      const name = cleanName(body.name) || "Walk-Up (Desk)";
      let e = now + mins * 60;

      const nxt = getNext(st, now);
      if (nxt && nxt.s < e) {
        if (nxt.s - now < 600) {
          return res.status(409).json({ error: `Next booking (${nxt.name}) starts in less than 10 min.` });
        }
        e = nxt.s; // Auto-cap walk-up before next scheduled booking
      }

      const id = `${now}_${Math.random().toString(36).slice(2, 6)}`;
      st.bookings.push({
        id,
        name,
        s: now,
        e,
        m: 0,
        state: 1,
        outSince: 0,
        fm: 0,
        source: "device"
      });
      addLog(st, name, `Booked at desk (${Math.round((e - now) / 60)}m)`, now);
      await saveState(st);
      return res.status(200).json({ ok: true, id, e });
    }

    if (action === "checkin") {
      if (!cur || cur.state !== 0) return res.status(409).json({ error: "No waiting booking to check into." });
      cur.state = 1;
      cur.outSince = 0;
      addLog(st, cur.name, "Arrived (checked in)", now);
      await saveState(st);
      return res.status(200).json({ ok: true });
    }

    if (action === "hold") {
      if (!cur || cur.state !== 1) return res.status(409).json({ error: "Must be present to step out." });
      cur.state = 2;
      cur.outSince = now;
      addLog(st, cur.name, "Temp out (stepped away)", now);
      await saveState(st);
      return res.status(200).json({ ok: true });
    }

    if (action === "back") {
      if (!cur || cur.state !== 2) return res.status(409).json({ error: "Desk is not in Temp Out." });
      const awayMins = cur.outSince ? Math.max(1, Math.round((now - cur.outSince) / 60)) : 0;
      cur.state = 1;
      cur.outSince = 0;
      addLog(st, cur.name, awayMins ? `Back in (away ${awayMins}m)` : "Back in", now);
      await saveState(st);
      return res.status(200).json({ ok: true });
    }

    if (action === "extend") {
      if (!cur || (cur.state !== 1 && cur.state !== 2)) {
        return res.status(409).json({ error: "No active session to extend." });
      }
      const newEnd = cur.e + 30 * 60;
      const clash = st.bookings.find(b => b.id !== cur.id && b.state <= 2 && cur.s < b.e && b.s < newEnd);
      if (clash) {
        return res.status(409).json({ error: `Cannot extend: ${clash.name} has the next slot.` });
      }
      cur.e = newEnd;
      addLog(st, cur.name, "Extended +30m", now);
      await saveState(st);
      return res.status(200).json({ ok: true, e: newEnd });
    }

    if (action === "checkout") {
      if (!cur) return res.status(409).json({ error: "No active session to end." });
      cur.state = 3;
      cur.e = now;
      cur.outSince = 0;
      addLog(st, cur.name, "Checked out", now);
      await saveState(st);
      return res.status(200).json({ ok: true });
    }

    if (action === "delete") {
      const idx = st.bookings.findIndex(b => b.id === body.id);
      if (idx < 0) return res.status(404).json({ error: "Booking not found." });
      const [removed] = st.bookings.splice(idx, 1);
      addLog(st, removed.name, "Removed booking", now);
      await saveState(st);
      return res.status(200).json({ ok: true });
    }

    if (action === "buzzer") {
      if (body.mode !== undefined) {
        st.buzMode = Number(body.mode) ? 1 : 0;
        st.testSeq = (st.testSeq || 0) + 1;
      }
      if (body.test) {
        st.testSeq = (st.testSeq || 0) + 1;
      }
      await saveState(st);
      return res.status(200).json({ ok: true, buzMode: st.buzMode });
    }

    return res.status(400).json({ error: "Unknown action." });
  }

  return res.status(405).json({ error: "Method not allowed" });
}
