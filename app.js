(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    play: $("play"), iconPlay: $("icon-play"), iconPause: $("icon-pause"),
    beat: $("beat"), carrier: $("carrier"), vol: $("vol"),
    noise: $("noise"), nvol: $("nvol"), timer: $("timer"), wave: $("wave"),
    oBeat: $("o-beat"), oCarrier: $("o-carrier"), oVol: $("o-vol"), oNvol: $("o-nvol"),
    rBeat: $("r-beat"), rBand: $("r-band"), rLeft: $("r-left"), rRight: $("r-right"), rTimer: $("r-timer"),
    orb: $("orb"),
  };
  const presets = [...document.querySelectorAll(".preset")];

  let ctx = null;
  let nodes = null;       // live audio graph
  let playing = false;
  let endAt = 0;          // timer end (ms epoch)
  let timerId = null;

  const FADE = 1.5;       // seconds for fade in/out
  const MAX_TONE = 0.35;  // keep tones gentle
  const MAX_NOISE = 0.5;

  const bandFor = (hz) =>
    hz < 4 ? "Delta" : hz < 8 ? "Theta" : hz < 13 ? "Alpha" : hz < 30 ? "Beta" : "Gamma";
  const hueFor = (hz) => 260 - Math.min(hz, 50) * 4; // violet (slow) → teal (fast)

  function state() {
    const beat = parseFloat(els.beat.value);
    const carrier = parseFloat(els.carrier.value);
    return {
      beat, carrier,
      left: carrier - beat / 2,
      right: carrier + beat / 2,
      vol: els.vol.value / 100,
      nvol: els.nvol.value / 100,
      noise: els.noise.value,
      wave: els.wave.value,
    };
  }

  /* ---------- noise buffers ---------- */
  const noiseCache = {};
  function makeNoise(type) {
    if (noiseCache[type]) return noiseCache[type];
    const len = ctx.sampleRate * 4;
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        if (type === "white") {
          d[i] = w * 0.5;
        } else if (type === "pink") {
          b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
          b2 = 0.969 * b2 + w * 0.153852;    b3 = 0.8665 * b3 + w * 0.3104856;
          b4 = 0.55 * b4 + w * 0.5329522;    b5 = -0.7616 * b5 - w * 0.016898;
          d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
          b6 = w * 0.115926;
        } else { // brown + rain base
          last = (last + 0.02 * w) / 1.02;
          d[i] = last * 3.5;
        }
      }
      // crossfade loop seam
      const fade = Math.floor(ctx.sampleRate * 0.05);
      for (let i = 0; i < fade; i++) {
        const t = i / fade;
        d[len - fade + i] = d[len - fade + i] * (1 - t) + d[i] * t;
      }
    }
    return (noiseCache[type] = buf);
  }

  function buildNoise(type, out) {
    if (type === "none") return null;
    const src = ctx.createBufferSource();
    src.buffer = makeNoise(type === "rain" ? "pink" : type);
    src.loop = true;
    let tail = src;
    const extra = [];
    if (type === "rain") {
      // filtered pink noise with slow random amplitude flutter
      const hp = ctx.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 400;
      const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 6000;
      const flutter = ctx.createGain(); flutter.gain.value = 0.8;
      const lfo = ctx.createOscillator(); lfo.frequency.value = 0.13;
      const lfoAmt = ctx.createGain(); lfoAmt.gain.value = 0.2;
      lfo.connect(lfoAmt).connect(flutter.gain); lfo.start();
      src.connect(hp).connect(lp).connect(flutter);
      tail = flutter;
      extra.push(lfo);
    }
    tail.connect(out);
    src.start();
    return { src, extra };
  }

  /* ---------- graph ---------- */
  function start() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
    const s = state();
    const now = ctx.currentTime;

    const master = ctx.createGain();
    master.gain.setValueAtTime(0, now);
    master.gain.linearRampToValueAtTime(1, now + FADE);
    master.connect(ctx.destination);

    const merger = ctx.createChannelMerger(2);
    const toneGain = ctx.createGain();
    toneGain.gain.value = s.vol * MAX_TONE;
    merger.connect(toneGain).connect(master);

    const oscL = ctx.createOscillator();
    const oscR = ctx.createOscillator();
    oscL.type = oscR.type = s.wave;
    oscL.frequency.value = s.left;
    oscR.frequency.value = s.right;
    oscL.connect(merger, 0, 0);
    oscR.connect(merger, 0, 1);
    oscL.start(); oscR.start();

    const noiseGain = ctx.createGain();
    noiseGain.gain.value = s.nvol * MAX_NOISE;
    noiseGain.connect(master);
    const noise = buildNoise(s.noise, noiseGain);

    nodes = { master, toneGain, oscL, oscR, noiseGain, noise };
    playing = true;
    document.body.classList.add("playing");
    els.iconPlay.toggleAttribute("hidden", true); els.iconPause.toggleAttribute("hidden", false);
    els.play.setAttribute("aria-label", "Pause");
    armTimer();
  }

  function stop() {
    if (!nodes) return;
    const n = nodes; nodes = null;
    const now = ctx.currentTime;
    n.master.gain.cancelScheduledValues(now);
    n.master.gain.setValueAtTime(n.master.gain.value, now);
    n.master.gain.linearRampToValueAtTime(0, now + FADE);
    setTimeout(() => {
      try { n.oscL.stop(); n.oscR.stop(); } catch {}
      if (n.noise) { try { n.noise.src.stop(); n.noise.extra.forEach((x) => x.stop()); } catch {} }
      n.master.disconnect();
    }, FADE * 1000 + 100);
    playing = false;
    document.body.classList.remove("playing");
    els.iconPlay.toggleAttribute("hidden", false); els.iconPause.toggleAttribute("hidden", true);
    els.play.setAttribute("aria-label", "Play");
    clearInterval(timerId); timerId = null; endAt = 0;
    els.rTimer.textContent = "";
  }

  function armTimer() {
    clearInterval(timerId); timerId = null; endAt = 0;
    els.rTimer.textContent = "";
    const mins = parseInt(els.timer.value, 10);
    if (!playing || !mins) return;
    endAt = Date.now() + mins * 60000;
    const tick = () => {
      const left = Math.max(0, endAt - Date.now());
      const m = Math.floor(left / 60000), sec = Math.floor((left % 60000) / 1000);
      els.rTimer.textContent = `⏱ ${m}:${String(sec).padStart(2, "0")} remaining`;
      if (left <= 0) stop();
    };
    tick();
    timerId = setInterval(tick, 500);
  }

  /* ---------- live updates ---------- */
  function render() {
    const s = state();
    els.oBeat.textContent = `${s.beat.toFixed(1)} Hz`;
    els.oCarrier.textContent = `${s.carrier} Hz`;
    els.oVol.textContent = `${Math.round(s.vol * 100)}%`;
    els.oNvol.textContent = `${Math.round(s.nvol * 100)}%`;
    els.rBeat.textContent = s.beat % 1 ? s.beat.toFixed(1) : s.beat;
    els.rBand.textContent = bandFor(s.beat);
    els.rLeft.textContent = +s.left.toFixed(2);
    els.rRight.textContent = +s.right.toFixed(2);
    document.documentElement.style.setProperty("--hue", hueFor(s.beat));
    presets.forEach((p) =>
      p.classList.toggle("active", +p.dataset.beat === s.beat && +p.dataset.carrier === s.carrier));

    if (nodes) {
      const t = ctx.currentTime;
      nodes.oscL.frequency.setTargetAtTime(s.left, t, 0.1);
      nodes.oscR.frequency.setTargetAtTime(s.right, t, 0.1);
      nodes.toneGain.gain.setTargetAtTime(s.vol * MAX_TONE, t, 0.05);
      nodes.noiseGain.gain.setTargetAtTime(s.nvol * MAX_NOISE, t, 0.05);
    }
    saveSettings();
  }

  function swapNoise() {
    if (!nodes) return;
    if (nodes.noise) {
      try { nodes.noise.src.stop(); nodes.noise.extra.forEach((x) => x.stop()); } catch {}
    }
    nodes.noise = buildNoise(els.noise.value, nodes.noiseGain);
  }

  function swapWave() {
    if (!nodes) return;
    nodes.oscL.type = nodes.oscR.type = els.wave.value;
  }

  /* ---------- persistence ---------- */
  const KEY = "binaural-settings";
  const saved = ["beat", "carrier", "vol", "noise", "nvol", "timer", "wave"];
  function saveSettings() {
    try {
      localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(saved.map((k) => [k, els[k].value]))));
    } catch {}
  }
  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || "{}");
      saved.forEach((k) => { if (s[k] != null) els[k].value = s[k]; });
    } catch {}
  }

  /* ---------- wiring ---------- */
  els.play.addEventListener("click", () => (playing ? stop() : start()));
  ["beat", "carrier", "vol", "nvol"].forEach((k) => els[k].addEventListener("input", render));
  els.noise.addEventListener("change", () => { swapNoise(); saveSettings(); });
  els.wave.addEventListener("change", () => { swapWave(); saveSettings(); });
  els.timer.addEventListener("change", () => { armTimer(); saveSettings(); });
  presets.forEach((p) =>
    p.addEventListener("click", () => {
      els.beat.value = p.dataset.beat;
      els.carrier.value = p.dataset.carrier;
      render();
      if (!playing) start();
    }));
  document.addEventListener("keydown", (e) => {
    if (e.code === "Space" && !["INPUT", "SELECT", "BUTTON"].includes(document.activeElement.tagName)) {
      e.preventDefault();
      playing ? stop() : start();
    }
  });

  loadSettings();
  render();

  /* ---------- visuals: orb pulse + background waves ---------- */
  const canvas = $("bg");
  const g = canvas.getContext("2d");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let w, h, dpr;
  function resize() {
    dpr = Math.min(devicePixelRatio || 1, 2);
    w = canvas.width = innerWidth * dpr;
    h = canvas.height = innerHeight * dpr;
  }
  addEventListener("resize", resize); resize();

  let phase = 0, last = performance.now(), energy = 0;
  function frame(now) {
    const dt = (now - last) / 1000; last = now;
    const s = state();
    energy += ((playing ? 1 : 0.15) - energy) * Math.min(1, dt * 1.5);
    // visual pulse at the beat rate, capped so fast beats stay comfortable to look at
    const visHz = Math.min(s.beat, 4);
    phase += dt * visHz * Math.PI * 2;
    const pulse = (Math.sin(phase) + 1) / 2;

    if (!reduce) els.orb.style.transform = `scale(${0.82 + pulse * 0.16 * energy})`;

    g.clearRect(0, 0, w, h);
    const hue = hueFor(s.beat);
    const lines = 5;
    for (let i = 0; i < lines; i++) {
      g.beginPath();
      const amp = (18 + i * 10) * dpr * (0.3 + energy * 0.7);
      const yBase = h * (0.25 + i * 0.13);
      const k = (2 + i * 0.4) * Math.PI / w;
      const off = reduce ? i : now / 1000 * (0.25 + i * 0.07) + i;
      for (let x = 0; x <= w; x += 6 * dpr) {
        const y = yBase + Math.sin(x * k + off) * amp * (0.6 + pulse * 0.4)
                        + Math.sin(x * k * 0.5 - off * 1.3) * amp * 0.5;
        x === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      }
      g.strokeStyle = `hsla(${hue + i * 12}, 80%, 65%, ${0.05 + energy * 0.06})`;
      g.lineWidth = 2 * dpr;
      g.stroke();
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
