/**
 * DeskMate PRO v2.0 — Pixel-Accurate 128x64 SSD1306 Live OLED Mirror
 * Matches DeskMate_ESP32C3_PRO.ino animations, transitions, LED patterns & buzzer chimes.
 */
(function (global) {
  "use strict";

  const W = 128;
  const H = 64;
  const FG = "#a5f3fc";
  const FG_DIM = "#22d3ee";
  const BG = "#020912";
  const YELLOW = "#67e8f9";

  // Helper easing
  function easeOutCubic(t) {
    return 1 - Math.pow(1 - Math.max(0, Math.min(1, t)), 3);
  }

  class DeskMateOledMirror {
    constructor(canvasId, ledGreenEl, ledRedEl, buzzBadgeEl) {
      this.canvas = document.getElementById(canvasId);
      this.ctx = this.canvas ? this.canvas.getContext("2d") : null;
      this.offPrev = document.createElement("canvas");
      this.offPrev.width = W;
      this.offPrev.height = H;
      this.offCur = document.createElement("canvas");
      this.offCur.width = W;
      this.offCur.height = H;

      this.ledGreenEl = ledGreenEl;
      this.ledRedEl = ledRedEl;
      this.buzzBadgeEl = buzzBadgeEl;

      this.lastScreenKey = "FREE";
      this.transStartMs = 0;
      this.transDurationMs = 260;

      this.overlayText = "";
      this.overlaySub = "";
      this.overlayUntilMs = 0;

      this.holdProgress = 0; // 0..1 when holding B1/B2
      this.holdLabel = "";

      this.audioEnabled = true;
      this.audioCtx = null;

      this.state = {
        screen: "FREE",
        timeStr: "09:42",
        online: false,
        name: "Isuru D.",
        bookStart: "09:00",
        bookEnd: "17:00",
        progress: 0.42,
        nextBooking: "Kasun P. 14:00",
        nextMeeting: "Design Sync 10:00",
        meetingTitle: "Design Sync",
        meetingStart: "10:00",
        meetingInMin: 5,
        awaySec: 135,
        blockTitle: "Maintenance",
        blockEnd: "13:30",
        pickerMinutes: 60,
        pickerMax: 240,
        confirmRemainFrac: 1.0,
        clockValid: true,
      };

      this.rafId = null;
      this.lastDrawMs = 0;
    }

    start() {
      if (!this.ctx || this.rafId) return;
      const tick = (now) => {
        // ~15-20 FPS crisp OLED rhythm matching ESP32-C3 refresh
        if (now - this.lastDrawMs >= 50) {
          this.render(now);
          this.lastDrawMs = now;
        }
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    }

    updateState(partial) {
      const prev = this.lastScreenKey;
      Object.assign(this.state, partial);
      if (this.state.screen !== prev) {
        // Capture previous frame for smooth slide transition
        this.offPrev.getContext("2d").drawImage(this.offCur, 0, 0);
        this.lastScreenKey = this.state.screen;
        this.transStartMs = performance.now();
      }
    }

    flashOverlay(text, sub = "", durationMs = 1500) {
      this.overlayText = text;
      this.overlaySub = sub;
      this.overlayUntilMs = performance.now() + durationMs;
    }

    setHold(progress, label = "") {
      this.holdProgress = Math.max(0, Math.min(1, progress));
      this.holdLabel = label;
    }

    // Web Audio API Buzzer matching ESP32-C3 non-blocking chime patterns
    _ensureAudio() {
      if (!this.audioEnabled) return null;
      if (!this.audioCtx) {
        const AC = global.AudioContext || global.webkitAudioContext;
        if (!AC) return null;
        this.audioCtx = new AC();
      }
      if (this.audioCtx.state === "suspended") this.audioCtx.resume().catch(() => {});
      return this.audioCtx;
    }

    _beep(freq, durMs, delayMs = 0, vol = 0.08) {
      const ac = this._ensureAudio();
      if (!ac) return;
      const t0 = ac.currentTime + delayMs / 1000;
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = "square";
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(vol, t0);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + durMs / 1000);
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(t0);
      osc.stop(t0 + durMs / 1000 + 0.02);
    }

    playReminderChime() {
      // Exact v1.0 spec: 100 ms ON, 150 ms GAP, 100 ms ON
      this._beep(2400, 100, 0, 0.09);
      this._beep(2400, 100, 250, 0.09);
      if (this.buzzBadgeEl) {
        this.buzzBadgeEl.classList.add("ringing");
        setTimeout(() => this.buzzBadgeEl.classList.remove("ringing"), 650);
      }
    }

    playConfirmBeep() {
      this._beep(1800, 75, 0, 0.06);
      this._beep(2450, 90, 90, 0.06);
    }

    playErrorBeep() {
      this._beep(420, 160, 0, 0.08);
      this._beep(320, 180, 190, 0.08);
    }

    playAckTick() {
      this._beep(2100, 45, 0, 0.05);
    }

    // Marquee scroll text matching firmware pause-scroll-pause
    _marqueeText(ctx, text, x, y, maxWidth, nowMs) {
      if (ctx.measureText(text).width <= maxWidth) {
        ctx.fillText(text, x, y);
        return;
      }
      const overflow = Math.ceil(ctx.measureText(text).width - maxWidth) + 8;
      const cycle = 1600 + overflow * 55 + 1000;
      const m = nowMs % cycle;
      let offset = 0;
      if (m > 1200 && m < 1200 + overflow * 55) {
        offset = (m - 1200) / 55;
      } else if (m >= 1200 + overflow * 55) {
        offset = overflow;
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y - 9, maxWidth, 14);
      ctx.clip();
      ctx.fillText(text, Math.round(x - offset), y);
      ctx.restore();
    }

    _drawHeader(ctx, nowMs, overrideTitle = null) {
      const blink = Math.floor(nowMs / 500) % 2 === 0;
      ctx.font = "bold 7px monospace";
      ctx.fillStyle = FG;
      const clock = blink ? this.state.timeStr : this.state.timeStr.replace(":", " ");
      ctx.fillText(overrideTitle || clock, 3, 9);

      // Signal bars + WiFi dot
      const bx = 94;
      const online = this.state.online;
      ctx.fillStyle = online ? YELLOW : "#475569";
      for (let i = 0; i < 4; i++) {
        const bh = 2 + i * 2;
        if (online || i === 0) ctx.fillRect(bx + i * 3, 9 - bh, 2, bh);
      }
      ctx.fillStyle = online ? FG : "#94a3b8";
      ctx.fillText(online ? "ON" : "NO", 109, 9);

      // Divider
      ctx.fillStyle = FG_DIM;
      ctx.fillRect(0, 12, W, 1);
    }

    _drawFooter(ctx, label) {
      ctx.fillStyle = FG;
      ctx.fillRect(0, 54, W, 10);

      // Live hold progress bar animation when holding B1/B2
      if (this.holdProgress > 0.02) {
        ctx.fillStyle = "#020617";
        ctx.fillRect(0, 54, Math.round(W * this.holdProgress), 10);
        ctx.fillStyle = FG;
        ctx.font = "bold 7px monospace";
        ctx.fillText(this.holdLabel || "HOLD...", 4, 62);
        return;
      }

      ctx.fillStyle = BG;
      ctx.font = "bold 7px monospace";
      ctx.fillText(label, 3, 62);
    }

    _drawFrame(ctx, screen, nowMs) {
      ctx.fillStyle = BG;
      ctx.fillRect(0, 0, W, H);
      ctx.imageSmoothingEnabled = false;
      const t = nowMs / 1000;

      // One-shot confirmation / error overlay
      if (nowMs < this.overlayUntilMs) {
        const r = Math.min(26, Math.round(((this.overlayUntilMs - nowMs < 1300) ? 1 : 0.4) * 18 + Math.sin(t * 14) * 2));
        ctx.strokeStyle = FG;
        ctx.lineWidth = 2;
        ctx.strokeRect(4, 4, W - 8, H - 8);
        ctx.beginPath();
        ctx.arc(22, 32, Math.max(8, Math.min(12, r * 0.65)), 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = FG;
        ctx.font = "bold 10px monospace";
        ctx.fillText(this.overlayText.slice(0, 12), 40, 30);
        ctx.font = "7px monospace";
        ctx.fillStyle = FG_DIM;
        ctx.fillText(this.overlaySub.slice(0, 15), 40, 42);
        return;
      }

      if (screen === "REMINDER") {
        // Flashing inverted header ribbon
        const flash = Math.floor(nowMs / 320) % 2 === 0;
        ctx.fillStyle = flash ? FG : BG;
        ctx.fillRect(0, 0, W, 13);
        ctx.fillStyle = flash ? BG : FG;
        ctx.font = "bold 8px monospace";
        ctx.fillText("MEETING REMINDER!", 12, 10);

        // Swinging bell icon + expanding sound waves
        const swing = Math.sin(t * 16) * 2.5;
        const cx = 18 + Math.round(swing);
        ctx.fillStyle = FG;
        ctx.beginPath();
        ctx.arc(cx, 28, 6, Math.PI, 0);
        ctx.lineTo(cx + 8, 37);
        ctx.lineTo(cx - 8, 37);
        ctx.closePath();
        ctx.fill();
        ctx.fillRect(cx - 2, 38, 4, 3);
        // Sound waves
        if (Math.floor(nowMs / 220) % 2 === 0) {
          ctx.strokeStyle = FG;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(cx, 31, 11, -0.7, 0.7);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(cx, 31, 11, Math.PI - 0.7, Math.PI + 0.7);
          ctx.stroke();
        }

        ctx.fillStyle = FG;
        ctx.font = "bold 9px monospace";
        this._marqueeText(ctx, this.state.meetingTitle || "Meeting", 36, 28, 88, nowMs);
        ctx.font = "7px monospace";
        ctx.fillStyle = FG_DIM;
        const inTxt = this.state.meetingInMin <= 0 ? "STARTING NOW!" : `In ${this.state.meetingInMin} Minutes`;
        ctx.fillText(inTxt, 36, 39);
        ctx.fillText(`At ${this.state.meetingStart}`, 36, 49);

        this._drawFooter(ctx, "B1:OK (Ack)  KeepState");
        return;
      }

      if (screen === "BLOCKED") {
        // Animated hazard diagonal bar
        const shift = Math.floor(t * 14) % 8;
        ctx.fillStyle = FG;
        ctx.fillRect(0, 0, W, 12);
        ctx.fillStyle = BG;
        for (let x = -8; x < W + 8; x += 8) {
          ctx.beginPath();
          ctx.moveTo(x + shift, 0);
          ctx.lineTo(x + shift + 4, 0);
          ctx.lineTo(x + shift, 12);
          ctx.lineTo(x + shift - 4, 12);
          ctx.fill();
        }
        ctx.fillStyle = BG;
        ctx.fillRect(32, 1, 64, 10);
        ctx.fillStyle = FG;
        ctx.font = "bold 8px monospace";
        ctx.fillText("BLOCKED", 41, 9);

        // Pulsing Padlock icon
        const lift = Math.round(Math.max(0, Math.sin(t * 4)) * 1.5);
        ctx.strokeStyle = FG;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(19, 27 - lift, 6, Math.PI, 0);
        ctx.stroke();
        ctx.fillStyle = FG;
        ctx.fillRect(11, 28, 16, 14);
        ctx.fillStyle = BG;
        ctx.fillRect(17, 32, 4, 6);

        ctx.fillStyle = FG;
        ctx.font = "bold 9px monospace";
        this._marqueeText(ctx, this.state.blockTitle || "Admin Block", 34, 29, 90, nowMs);
        ctx.font = "7px monospace";
        ctx.fillStyle = FG_DIM;
        ctx.fillText(`Until ${this.state.blockEnd || "24:00"}`, 34, 40);
        ctx.fillText("Walk-up disabled", 34, 49);

        this._drawFooter(ctx, "BLOCKED BY ADMIN");
        return;
      }

      if (screen === "FREE") {
        this._drawHeader(ctx, nowMs);
        // Animated breathing desk lamp + desk silhouette
        const bob = Math.sin(t * 2.5) * 1.2;
        ctx.fillStyle = FG;
        ctx.fillRect(8, 34, 26, 3);
        ctx.fillRect(10, 37, 2, 10);
        ctx.fillRect(30, 37, 2, 10);
        ctx.strokeStyle = FG;
        ctx.lineWidth = 1;
        ctx.strokeRect(14, 22 + bob, 14, 10);
        // Floating sparkle
        const sp = Math.floor(t * 3) % 2;
        ctx.fillRect(sp ? 33 : 6, 19, 2, 2);

        ctx.fillStyle = FG;
        ctx.font = "bold 12px monospace";
        ctx.fillText("FREE", 44, 30);
        ctx.font = "7px monospace";
        ctx.fillStyle = FG_DIM;
        this._marqueeText(ctx, this.state.nextBooking ? `Next: ${this.state.nextBooking}` : "Ready to book!", 44, 41, 81, nowMs);
        ctx.fillText(this.state.nextMeeting ? `Mtg: ${this.state.nextMeeting}` : "No upcoming mtg", 44, 50);

        this._drawFooter(ctx, "B1:Book  +B1:1h  B2:Info");
        return;
      }

      if (screen === "PICKER") {
        this._drawHeader(ctx, nowMs, "WALK-UP");
        ctx.fillStyle = FG;
        ctx.font = "bold 12px monospace";
        const h = Math.floor(this.state.pickerMinutes / 60);
        const m = this.state.pickerMinutes % 60;
        const lbl = h > 0 ? (m ? `${h}h ${m}m` : `${h} HOUR${h > 1 ? "S" : ""}`) : `${m} MIN`;
        ctx.fillText(lbl, 14, 30);

        // Sliding duration fill bar + animated chevrons
        ctx.strokeStyle = FG;
        ctx.lineWidth = 1;
        ctx.strokeRect(10, 36, 108, 10);
        const frac = Math.min(1, this.state.pickerMinutes / Math.max(30, this.state.pickerMax));
        ctx.fillStyle = FG;
        ctx.fillRect(12, 38, Math.round(104 * frac), 6);
        const arrowShift = Math.floor(t * 6) % 3;
        ctx.font = "bold 8px monospace";
        ctx.fillText(">", 118 + (arrowShift > 1 ? 1 : 0), 30);

        this._drawFooter(ctx, "B1:Confirm  B2:NextDur");
        return;
      }

      if (screen === "AWAITING_ARRIVAL") {
        this._drawHeader(ctx, nowMs);
        // Pulsing corner brackets
        const p = Math.floor(t * 4) % 2;
        ctx.strokeStyle = FG;
        ctx.lineWidth = 1;
        ctx.strokeRect(6 - p, 17, 26 + p * 2, 29);

        // Bouncing down arrow icon
        const dy = Math.round(Math.abs(Math.sin(t * 5)) * 4);
        ctx.fillStyle = FG;
        ctx.fillRect(17, 20 + dy, 4, 11);
        ctx.beginPath();
        ctx.moveTo(12, 30 + dy);
        ctx.lineTo(26, 30 + dy);
        ctx.lineTo(19, 39 + dy);
        ctx.closePath();
        ctx.fill();

        ctx.font = "bold 10px monospace";
        this._marqueeText(ctx, this.state.name || "Booked", 38, 28, 86, nowMs);
        ctx.font = "bold 8px monospace";
        ctx.fillStyle = FG_DIM;
        ctx.fillText("ARRIVE?", 38, 39);
        ctx.font = "7px monospace";
        ctx.fillText(`${this.state.bookStart}-${this.state.bookEnd}`, 38, 49);

        this._drawFooter(ctx, "B1:I'm Here!   B2:Info");
        return;
      }

      if (screen === "PRESENT") {
        this._drawHeader(ctx, nowMs);
        // Expanding concentric presence pulse radar
        const rPulse = ((t * 1.4) % 1) * 11;
        ctx.strokeStyle = FG_DIM;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(17, 29, 3 + rPulse, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = FG;
        ctx.beginPath();
        ctx.arc(17, 29, 4, 0, Math.PI * 2);
        ctx.fill();

        ctx.font = "bold 10px monospace";
        this._marqueeText(ctx, this.state.name || "Present", 32, 26, 92, nowMs);

        // Shimmering session progress bar
        ctx.strokeStyle = FG;
        ctx.strokeRect(32, 30, 90, 6);
        const pw = Math.round(86 * Math.max(0.05, Math.min(1, this.state.progress)));
        ctx.fillStyle = FG;
        ctx.fillRect(34, 32, pw, 2);
        const shim = Math.floor(t * 24) % Math.max(1, pw);
        ctx.fillStyle = BG;
        ctx.fillRect(34 + shim, 32, 3, 2);

        ctx.fillStyle = FG_DIM;
        ctx.font = "7px monospace";
        const flip = Math.floor(t / 3) % 2 === 0;
        const sub = flip
          ? (this.state.nextMeeting ? `Mtg: ${this.state.nextMeeting}` : `Ends ${this.state.bookEnd}`)
          : `Slot ${this.state.bookStart}-${this.state.bookEnd}`;
        this._marqueeText(ctx, sub, 32, 46, 92, nowMs);

        this._drawFooter(ctx, "B2:Out +B1:+30m +B2:End");
        return;
      }

      if (screen === "TEMP_OUT") {
        this._drawHeader(ctx, nowMs);
        // Animated coffee mug + sinusoidal rising steam
        ctx.fillStyle = FG;
        ctx.fillRect(9, 28, 17, 16);
        ctx.strokeStyle = FG;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(26, 36, 4, -Math.PI / 2, Math.PI / 2);
        ctx.stroke();

        // Steam curls
        ctx.strokeStyle = FG;
        ctx.lineWidth = 1;
        for (let s = 0; s < 3; s++) {
          ctx.beginPath();
          for (let y = 0; y < 8; y++) {
            const sx = 12 + s * 5 + Math.sin(t * 6 + y * 0.7 + s * 1.4) * 1.6;
            const sy = 26 - y;
            if (y === 0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
          }
          ctx.stroke();
        }

        const mm = String(Math.floor(this.state.awaySec / 60)).padStart(2, "0");
        const ss = String(this.state.awaySec % 60).padStart(2, "0");
        ctx.fillStyle = FG;
        ctx.font = "bold 9px monospace";
        ctx.fillText("TEMP OUT", 36, 26);
        ctx.font = "bold 10px monospace";
        ctx.fillText(`Away ${mm}:${ss}`, 36, 39);
        ctx.font = "7px monospace";
        ctx.fillStyle = FG_DIM;
        ctx.fillText(`Ends ${this.state.bookEnd}`, 36, 49);

        this._drawFooter(ctx, "B1:Back    +B2:End");
        return;
      }

      if (screen === "CHECKOUT_CONFIRM") {
        this._drawHeader(ctx, nowMs, "CONFIRM");
        const blink = Math.floor(nowMs / 350) % 2 === 0;
        ctx.strokeStyle = FG;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(4, 16, W - 8, 34);
        ctx.fillStyle = FG;
        ctx.font = "bold 11px monospace";
        ctx.fillText(blink ? "END NOW?" : "RELEASE?", 24, 30);
        ctx.font = "7px monospace";
        ctx.fillStyle = FG_DIM;
        ctx.fillText("Release desk early?", 22, 40);
        // Auto-cancel countdown bar
        ctx.fillStyle = FG;
        ctx.fillRect(8, 44, Math.round((W - 16) * this.state.confirmRemainFrac), 3);

        this._drawFooter(ctx, "B1:Yes End    B2:Cancel");
        return;
      }

      if (screen === "CHECKED_OUT") {
        this._drawHeader(ctx, nowMs);
        ctx.strokeStyle = FG;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(20, 32, 11, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(14, 32);
        ctx.lineTo(18, 36);
        ctx.lineTo(26, 27);
        ctx.stroke();

        ctx.fillStyle = FG;
        ctx.font = "bold 9px monospace";
        ctx.fillText("DONE TODAY", 38, 29);
        ctx.font = "7px monospace";
        ctx.fillStyle = FG_DIM;
        ctx.fillText("Checked out cleanly", 38, 41);
        this._drawFooter(ctx, "B1:New Book   B2:Info");
        return;
      }

      // OFFLINE / CLOCK_INVALID
      this._drawHeader(ctx, nowMs, "OFFLINE");
      // Animated spinning arc + slashed wifi
      const ang = t * 5;
      ctx.strokeStyle = FG;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(20, 32, 10, ang, ang + Math.PI * 1.35);
      ctx.stroke();
      ctx.fillStyle = FG;
      ctx.font = "bold 9px monospace";
      ctx.fillText(this.state.clockValid ? "NO WI-FI" : "BAD CLOCK", 38, 28);
      ctx.font = "7px monospace";
      ctx.fillStyle = FG_DIM;
      ctx.fillText("Local cache running", 38, 39);
      ctx.fillText("Auto-reconnecting..", 38, 49);
      this._drawFooter(ctx, "QUEUED EVENTS SAVED");
    }

    _updateLeds(screen, nowMs) {
      let g = false, r = false;
      const slow = Math.floor(nowMs / 650) % 2 === 0;
      const fast = Math.floor(nowMs / 200) % 2 === 0;
      const alt = Math.floor(nowMs / 450) % 2 === 0;

      if (screen === "FREE") { g = true; r = false; }
      else if (screen === "PRESENT") { g = true; r = false; }
      else if (screen === "AWAITING_ARRIVAL") { g = slow; r = !slow; }
      else if (screen === "TEMP_OUT") { g = slow; r = false; }
      else if (screen === "BLOCKED") { g = false; r = true; }
      else if (screen === "REMINDER") { g = fast; r = !fast; }
      else if (screen === "CHECKOUT_CONFIRM") { g = false; r = fast; }
      else if (screen === "OFFLINE") { g = false; r = slow; }
      else if (screen === "CHECKED_OUT") { g = alt; r = false; }

      if (this.ledGreenEl) this.ledGreenEl.classList.toggle("on", g);
      if (this.ledRedEl) this.ledRedEl.classList.toggle("on", r);
    }

    render(nowMs) {
      if (!this.ctx) return;
      const curCtx = this.offCur.getContext("2d");
      this._drawFrame(curCtx, this.state.screen, nowMs);

      const elapsed = nowMs - this.transStartMs;
      if (elapsed < this.transDurationMs) {
        const p = easeOutCubic(elapsed / this.transDurationMs);
        const shift = Math.round(W * p);
        this.ctx.drawImage(this.offPrev, -shift, 0);
        this.ctx.drawImage(this.offCur, W - shift, 0);
      } else {
        this.ctx.drawImage(this.offCur, 0, 0);
      }

      this._updateLeds(this.state.screen, nowMs);
    }
  }

  global.DeskMateOledMirror = DeskMateOledMirror;
})(window);
