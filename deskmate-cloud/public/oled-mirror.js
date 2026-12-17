(function () {
  let muted = false;
  let audioCtx = null;
  let lastState = {
    effectiveStatus: 'FREE',
    oledLine1: 'DESK FREE',
    oledLine2: 'Connecting...',
    oledLine3: 'WAITING FOR CLOUD',
    leds: { green: true, red: false },
    clock: { time: '--:--', date: '' },
    suggestedBuzzer: 'none'
  };
  let frame = 0;

  function ensureAudio() {
    if (!audioCtx && (window.AudioContext || window.webkitAudioContext)) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
  }

  function beep(freq, startOffsetSec, durationSec) {
    if (muted) return;
    ensureAudio();
    if (!audioCtx) return;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    gain.gain.value = 0.04;
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    const t0 = audioCtx.currentTime + startOffsetSec;
    osc.start(t0);
    osc.stop(t0 + durationSec);
  }

  function playBuzzer(pattern) {
    const dot = document.getElementById('buzzerRing');
    const lbl = document.getElementById('buzzerLabel');
    if (pattern === 'none' || !pattern) {
      if (dot) dot.classList.remove('active');
      if (lbl) lbl.textContent = 'Buzzer: idle';
      return;
    }
    if (dot) dot.classList.add('active');
    if (lbl) lbl.textContent = `Buzzer: ${pattern}`;
    if (pattern === 'short') {
      beep(2200, 0, 0.12);
    } else if (pattern === 'double') {
      beep(2200, 0, 0.09);
      beep(2200, 0.16, 0.09);
    } else if (pattern === 'meeting') {
      beep(1900, 0, 0.1);
      beep(2300, 0.14, 0.1);
      beep(2600, 0.28, 0.18);
    }
    setTimeout(() => {
      if (dot) dot.classList.remove('active');
      if (lbl) lbl.textContent = 'Buzzer: idle';
    }, 1400);
  }

  function draw() {
    const canvas = document.getElementById('oledCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;

    // Clear black OLED screen
    ctx.fillStyle = '#020408';
    ctx.fillRect(0, 0, 128, 64);

    // Subtle yellow/cyan zone separation line (classic 0.96" dual-color SSD1306)
    ctx.fillStyle = '#2d3748';
    ctx.fillRect(0, 15, 128, 1);

    // Top yellow band (y: 0..14)
    ctx.fillStyle = '#ffd84d';
    ctx.font = 'bold 9px monospace';
    ctx.textBaseline = 'top';
    const timeStr = (lastState.clock && lastState.clock.time) || '--:--';
    ctx.fillText('DESKMATE PRO', 3, 3);
    ctx.fillText(timeStr, 93, 3);

    // Wi-Fi / cloud heartbeat dot
    const pulseOn = Math.floor(frame / 10) % 2 === 0;
    ctx.fillRect(84, 5, 4, 4);
    if (!pulseOn) {
      ctx.fillStyle = '#020408';
      ctx.fillRect(85, 6, 2, 2);
    }

    // Cyan body (y: 16..63)
    ctx.fillStyle = '#3de8ff';
    ctx.font = 'bold 11px monospace';
    ctx.fillText(String(lastState.oledLine1 || 'DESK FREE').slice(0, 18), 4, 20);

    ctx.font = '8px monospace';
    ctx.fillText(String(lastState.oledLine2 || '').slice(0, 22), 4, 36);

    // Bottom ticker / status line
    const line3 = String(lastState.oledLine3 || '').slice(0, 23);
    ctx.fillStyle = '#18b8d6';
    ctx.fillText(line3, 4, 50);

    // Corner animation pixel bar showing live loop
    const barW = (frame % 32) * 4;
    ctx.fillStyle = '#3de8ff';
    ctx.fillRect(0, 62, barW, 2);

    // Update hardware LEDs
    const ledG = document.getElementById('ledGreen');
    const ledR = document.getElementById('ledRed');
    if (ledG) ledG.classList.toggle('on', Boolean(lastState.leds && lastState.leds.green));
    if (ledR) ledR.classList.toggle('on', Boolean(lastState.leds && lastState.leds.red));

    frame += 1;
  }

  function update(next) {
    if (!next) return;
    lastState = { ...lastState, ...next };
    draw();
  }

  function startLoop() {
    draw();
    setInterval(draw, 120);
  }

  function toggleMute() {
    muted = !muted;
    return muted;
  }

  window.DeskMateOLED = { update, startLoop, playBuzzer, toggleMute, isMuted: () => muted };
})();
