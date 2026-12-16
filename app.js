(() => {
  /* ---------- element lookup: every id becomes E.camelCase ---------- */
  const E = {};
  const camel = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());
  document.querySelectorAll("[id]").forEach((el) => (E[camel(el.id)] = el));
  const presets = [...document.querySelectorAll(".preset")];

  const FADE = 1.5;       // seconds, fade in/out on play/stop
  const MAX_TONE = 0.35;  // keep tones gentle
  const MAX_NOISE = 0.5;

  /* ---------- EEG bands ---------- */
  const BANDS = [
    { name: "Delta", lo: 0.5, hi: 4, state: "Deep, dreamless (N3) sleep",
      eeg: "The slowest, highest-amplitude rhythm. It dominates slow-wave sleep and is generated largely by loops between the thalamus and cortex.",
      research: "Small studies report that delta-range beats may help people fall asleep or feel they slept more deeply. Results are inconsistent, and measured changes in sleep stages are small." },
    { name: "Theta", lo: 4, hi: 8, state: "Drowsiness, meditation, memory encoding",
      eeg: "Frontal-midline theta rises during working-memory load and focused meditation. Theta rhythms in the hippocampus help organise memory formation.",
      research: "One of the most-studied ranges for relaxation and meditation. Some trials find reduced anxiety; EEG studies often find no measurable theta increase." },
    { name: "Alpha", lo: 8, hi: 13, state: "Relaxed, eyes-closed wakefulness",
      eeg: "The first brain rhythm ever recorded (Berger, 1929). Strongest over the back of the head with eyes closed, and suppressed when you open your eyes or concentrate (\"alpha blocking\").",
      research: "Widely used for relaxation. Reported effects on mood are modest and mixed between studies." },
    { name: "Beta", lo: 13, hi: 30, state: "Alert, active concentration",
      eeg: "Faster, lower-amplitude activity over frontal and sensorimotor cortex during engaged thinking and movement control.",
      research: "Some studies report small gains in sustained attention or vigilance with beta beats; others find no effect." },
    { name: "Gamma", lo: 30, hi: Infinity, state: "High-level processing, perceptual binding",
      eeg: "Fast, low-amplitude activity linked to attention and integrating information. Rhythmic sound near 40 Hz evokes the strongest auditory steady-state response (ASSR).",
      research: "40 Hz sensory stimulation is being researched for Alzheimer's disease, mostly in mice and mostly with combined light-and-sound flicker, not binaural beats. Binaural beats above ~30 Hz are hard to perceive; monaural or isochronic beats give a stronger 40 Hz response (Schwarz & Taylor, 2005)." },
  ];
  const bandFor = (hz) => BANDS.find((b) => hz < b.hi);
  const hueFor = (hz) => 260 - Math.min(hz, 50) * 4; // violet (slow) → teal (fast)

  const TYPE_HINT = {
    binaural: "Each ear gets its own pure tone. The beat exists only in your brainstem, so headphones are required.",
    monaural: "Both tones are mixed before they reach you, so the beat is physically in the sound. Works on speakers.",
    isochronic: "A single carrier tone switched on and off at the beat rate. The strongest, most obvious pulse. Works on speakers.",
  };

  /* ---------- state (source of truth) ---------- */
  const S = {
    beat: 10, carrier: 200, vol: 40, nvol: 25, noise: "brown", timer: "30", wave: "sine",
    type: "binaural", balance: 0, rampOn: false, rampTo: 4, rampMin: "15", sci: false, plan: "",
  };
  const KEY = "binaural-settings-v2";
  try { Object.assign(S, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch {} };

  let ctx = null;
  let nodes = null;     // live audio graph
  let playing = false;
  let ramp = null;      // { from, to, t0, dur }
  let timerId = null, endAt = 0;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const fmt = (n, d = 2) => String(+(+n).toFixed(d));

  function currentBeat() {
    if (!ramp || !ctx) return S.beat;
    const p = clamp((ctx.currentTime - ramp.t0) / ramp.dur, 0, 1);
    return ramp.from + (ramp.to - ramp.from) * p;
  }
  const freqsFor = (beat, carrier) => ({ left: carrier - beat / 2, right: carrier + beat / 2 });

  /* ---------- noise ---------- */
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
        } else if (type === "pink") { // Paul Kellet's refined pink filter
          b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
          b2 = 0.969 * b2 + w * 0.153852;    b3 = 0.8665 * b3 + w * 0.3104856;
          b4 = 0.55 * b4 + w * 0.5329522;    b5 = -0.7616 * b5 - w * 0.016898;
          d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
          b6 = w * 0.115926;
        } else { // brown: integrated white noise
          last = (last + 0.02 * w) / 1.02;
          d[i] = last * 3.5;
        }
      }
      const fade = Math.floor(ctx.sampleRate * 0.05); // smooth the loop seam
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

  /* ---------- audio graph ---------- */
  // smoothed on/off gate used for isochronic pulses: maps sin → 0..1 with steep edges
  const GATE_K = 5;
  const gate = (s) => (Math.tanh(GATE_K * s) / Math.tanh(GATE_K) + 1) / 2;
  let gateCurve = null;
  function getGateCurve() {
    if (gateCurve) return gateCurve;
    gateCurve = new Float32Array(1025);
    for (let i = 0; i < gateCurve.length; i++) {
      const x = (i / (gateCurve.length - 1)) * 2 - 1;
      gateCurve[i] = gate(x) - 0.5; // -0.5..0.5, added to a 0.5 base gain
    }
    return gateCurve;
  }

  function build(fadeIn) {
    const t = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0, t);
    master.gain.linearRampToValueAtTime(1, t + fadeIn);
    master.connect(ctx.destination);

    const pan = ctx.createStereoPanner();
    pan.pan.value = S.balance;
    pan.connect(master);

    const toneGain = ctx.createGain();
    toneGain.gain.value = (S.vol / 100) * MAX_TONE;
    toneGain.connect(pan);

    const n = { master, pan, toneGain, type: S.type, sources: [] };
    const beat = currentBeat();
    const { left, right } = freqsFor(beat, S.carrier);
    const osc = (f) => {
      const o = ctx.createOscillator();
      o.type = S.wave; o.frequency.value = f; o.start();
      n.sources.push(o);
      return o;
    };

    if (S.type === "isochronic") {
      n.o = osc(S.carrier);
      const am = ctx.createGain(); am.gain.value = 0.5;
      n.lfo = osc(beat); n.lfo.type = "sine";
      const shaper = ctx.createWaveShaper(); shaper.curve = getGateCurve();
      n.lfo.connect(shaper).connect(am.gain);
      n.o.connect(am).connect(toneGain);
    } else {
      n.oL = osc(left);
      n.oR = osc(right);
      if (S.type === "binaural") {
        const merger = ctx.createChannelMerger(2);
        n.oL.connect(merger, 0, 0);
        n.oR.connect(merger, 0, 1);
        merger.connect(toneGain);
      } else { // monaural: mix both tones, same signal in both ears
        const mix = ctx.createGain(); mix.gain.value = 0.5;
        n.oL.connect(mix); n.oR.connect(mix);
        mix.connect(toneGain);
      }
    }

    n.noiseGain = ctx.createGain();
    n.noiseGain.gain.value = (S.nvol / 100) * MAX_NOISE;
    n.noiseGain.connect(master);
    n.noise = buildNoise(S.noise, n.noiseGain);
    return n;
  }

  function teardown(n, fadeOut) {
    const now = ctx.currentTime;
    n.master.gain.cancelScheduledValues(now);
    n.master.gain.setValueAtTime(n.master.gain.value, now);
    n.master.gain.linearRampToValueAtTime(0, now + fadeOut);
    setTimeout(() => {
      n.sources.forEach((s) => { try { s.stop(); } catch {} });
      if (n.noise) { try { n.noise.src.stop(); n.noise.extra.forEach((x) => x.stop()); } catch {} }
      n.master.disconnect();
    }, fadeOut * 1000 + 100);
  }

  // how: "smooth" (follow quickly), "set" (jump now), "ramp" (linear to value by time `at`)
  function schedule(beat, carrier, how, at) {
    if (!nodes) return;
    const t = ctx.currentTime;
    const { left, right } = freqsFor(beat, carrier);
    const pairs = nodes.lfo
      ? [[nodes.o.frequency, carrier], [nodes.lfo.frequency, beat]]
      : [[nodes.oL.frequency, Math.max(1, left)], [nodes.oR.frequency, right]];
    for (const [p, v] of pairs) {
      if (how === "ramp") {
        p.cancelScheduledValues(t); p.setValueAtTime(p.value, t); p.linearRampToValueAtTime(v, at);
      } else if (how === "set") {
        p.cancelScheduledValues(t); p.setValueAtTime(v, t);
      } else {
        p.setTargetAtTime(v, t, 0.08);
      }
    }
  }

  function startRamp(from, durSec) {
    if (!nodes) return;
    S.beat = from;
    ramp = { from, to: S.rampTo, t0: ctx.currentTime, dur: Math.max(1, durSec) };
    schedule(from, S.carrier, "set");
    schedule(ramp.to, S.carrier, "ramp", ramp.t0 + ramp.dur);
  }

  function cancelRamp(uncheck) {
    if (ramp) {
      S.beat = +currentBeat().toFixed(2);
      ramp = null;
      schedule(S.beat, S.carrier, "set");
    }
    if (uncheck) { S.rampOn = false; E.rampOn.checked = false; }
  }

  function start() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
    nodes = build(FADE);
    playing = true;
    if (S.rampOn) startRamp(S.beat, S.rampMin * 60);
    document.body.classList.add("playing");
    E.iconPlay.toggleAttribute("hidden", true); E.iconPause.toggleAttribute("hidden", false);
    E.play.setAttribute("aria-label", "Pause");
    armTimer();
    render();
  }

  function stop() {
    if (!nodes) return;
    if (ramp) { S.beat = +currentBeat().toFixed(2); ramp = null; }
    teardown(nodes, FADE);
    nodes = null;
    playing = false;
    document.body.classList.remove("playing");
    E.iconPlay.toggleAttribute("hidden", false); E.iconPause.toggleAttribute("hidden", true);
    E.play.setAttribute("aria-label", "Play");
    clearInterval(timerId); timerId = null; endAt = 0;
    E.rTimer.textContent = "";
    syncControls(); render(); save();
  }

  // swap the graph (e.g. beat type or waveform changed) with a quick crossfade
  function rebuild() {
    if (!playing) return;
    let remaining = 0;
    if (ramp) {
      remaining = ramp.t0 + ramp.dur - ctx.currentTime;
      S.beat = currentBeat(); ramp = null;
    }
    teardown(nodes, 0.25);
    nodes = build(0.25);
    if (remaining > 0) startRamp(S.beat, remaining);
  }

  function armTimer() {
    clearInterval(timerId); timerId = null; endAt = 0;
    E.rTimer.textContent = "";
    const mins = parseInt(S.timer, 10);
    if (!playing || !mins) return;
    endAt = Date.now() + mins * 60000;
    const tick = () => {
      const left = Math.max(0, endAt - Date.now());
      const m = Math.floor(left / 60000), sec = Math.floor((left % 60000) / 1000);
      E.rTimer.textContent = `⏱ ${m}:${String(sec).padStart(2, "0")} remaining`;
      if (left <= 0) stop();
    };
    tick();
    timerId = setInterval(tick, 500);
  }

  /* ---------- UI sync ---------- */
  function syncControls() {
    E.beat.value = S.beat;
    E.carrier.value = S.carrier;
    E.vol.value = S.vol;
    E.nvol.value = S.nvol;
    E.noise.value = S.noise;
    E.timer.value = S.timer;
    E.wave.value = S.wave;
    E.type.value = S.type;
    E.balance.value = S.balance;
    E.rampOn.checked = S.rampOn;
    E.rampTo.value = S.rampTo;
    E.rampMin.value = S.rampMin;
    const { left, right } = freqsFor(currentBeat(), S.carrier);
    if (document.activeElement !== E.fLeft) E.fLeft.value = fmt(left, 3);
    if (document.activeElement !== E.fRight) E.fRight.value = fmt(right, 3);
    document.body.classList.toggle("sci", S.sci);
    E.planLine.textContent = S.plan || "";
    E.modeSimple.classList.toggle("active", !S.sci);
    E.modeSci.classList.toggle("active", S.sci);
    E.modeSimple.setAttribute("aria-pressed", !S.sci);
    E.modeSci.setAttribute("aria-pressed", S.sci);
  }

  function render() {
    const beat = currentBeat();
    const c = S.carrier;
    const { left, right } = freqsFor(beat, c);
    const band = bandFor(beat);
    const iso = S.type === "isochronic";

    E.oBeat.textContent = `${fmt(beat, 2)} Hz`;
    E.oCarrier.textContent = `${fmt(c, 2)} Hz`;
    E.oVol.textContent = `${S.vol}%`;
    E.oNvol.textContent = `${S.nvol}%`;
    E.oRampTo.textContent = `${(+S.rampTo).toFixed(1)} Hz`;
    const bal = +S.balance;
    E.oBalance.textContent = Math.abs(bal) < 0.01 ? "Center" : `${Math.round(Math.abs(bal) * 100)}% ${bal < 0 ? "left" : "right"}`;

    E.rBeat.textContent = fmt(beat, ramp ? 2 : 2);
    E.rBand.textContent = band.name;
    if (iso) {
      E.rLLabel.innerHTML = `Tone <b>${fmt(c, 2)}</b> Hz`;
      E.rRLabel.innerHTML = `Pulse <b>${fmt(beat, 2)}</b> Hz`;
    } else {
      E.rLLabel.innerHTML = `L <b>${fmt(left, 2)}</b> Hz`;
      E.rRLabel.innerHTML = `R <b>${fmt(right, 2)}</b> Hz`;
    }
    E.notice.style.display = S.type === "binaural" ? "" : "none";
    document.documentElement.style.setProperty("--hue", hueFor(beat));
    presets.forEach((p) =>
      p.classList.toggle("active", !ramp && +p.dataset.beat === +S.beat && +p.dataset.carrier === +S.carrier));

    // number inputs mirror live values while ramping
    if (ramp) {
      if (document.activeElement !== E.fLeft) E.fLeft.value = fmt(left, 3);
      if (document.activeElement !== E.fRight) E.fRight.value = fmt(right, 3);
      E.beat.value = beat;
    }

    if (!S.sci) return;

    // advanced labels
    E.typeHint.textContent = TYPE_HINT[S.type];
    E.fLeft.disabled = E.fRight.disabled = iso;
    E.fLeftLabel.textContent = iso ? "Left ear (not used in isochronic mode)" : "Left ear frequency (Hz)";
    E.fRightLabel.textContent = iso ? "Right ear (not used in isochronic mode)" : "Right ear frequency (Hz)";

    // ramp status
    if (ramp) {
      const leftS = Math.max(0, ramp.t0 + ramp.dur - ctx.currentTime);
      const m = Math.floor(leftS / 60), s = Math.floor(leftS % 60);
      E.rampStatus.textContent = `Ramping ${fmt(ramp.from, 2)} → ${fmt(ramp.to, 2)} Hz · now ${beat.toFixed(2)} Hz · ${m}:${String(s).padStart(2, "0")} left`;
    } else if (S.rampOn) {
      E.rampStatus.textContent = `Press play to glide from ${fmt(S.beat, 2)} Hz to ${fmt(S.rampTo, 2)} Hz over ${S.rampMin} min. Gradual descents (e.g. alpha → theta → delta) are a common approach for winding down to sleep.`;
    } else {
      E.rampStatus.textContent = "Off. Moving the beat slider or a frequency field also stops a running ramp.";
    }

    // calculated values
    const cents = 1200 * Math.log2(right / Math.max(left, 0.0001));
    const items = iso
      ? [
          ["Carrier tone", `${fmt(c, 2)} Hz`],
          ["Pulse rate", `${fmt(beat, 3)} Hz`],
          ["Pulse period", `${fmt(1000 / beat, 1)} ms`],
          ["Carrier period", `${fmt(1000 / c, 3)} ms`],
          ["Carrier cycles / pulse", fmt(c / beat, 1)],
          ["Duty cycle", "~50%"],
          ["EEG band", band.name],
          ["Headphones", "Optional"],
        ]
      : [
          ["Left ear f<sub>L</sub>", `${fmt(left, 3)} Hz`, "l"],
          ["Right ear f<sub>R</sub>", `${fmt(right, 3)} Hz`, "r"],
          ["Beat |f<sub>R</sub> − f<sub>L</sub>|", `${fmt(beat, 3)} Hz`],
          ["Beat period", `${fmt(1000 / beat, 1)} ms`],
          ["Phase drift", `${fmt(360 * beat, 1)} °/s`],
          ["Carrier (mean)", `${fmt(c, 2)} Hz`],
          ["Interval", `${fmt(cents, 1)} cents`],
          ["Carrier cycles / beat", fmt(c / beat, 1)],
        ];
    E.calc.innerHTML = items
      .map(([k, v, cls]) => `<div class="${cls || ""}"><small>${k}</small><b>${v}</b></div>`)
      .join("");

    // perception notes
    const notes = [];
    if (S.type === "binaural") {
      if (c > 1000) notes.push(["warn", `Carrier ${fmt(c, 0)} Hz is high. Phase locking in the auditory nerve weakens above ~1,000–1,500 Hz, so binaural beats fade or vanish here.`]);
      else if (c >= 300 && c <= 600) notes.push(["good", "Carrier is in the 300–600 Hz range, where binaural beats are typically most distinct."]);
      else if (c < 300) notes.push(["info", "Carrier is below 300 Hz: comfortable to listen to, but the beat is a little less distinct than at 300–600 Hz."]);
      else notes.push(["info", "Carrier is in the 600–1,000 Hz range: the beat is still perceptible but becoming weaker."]);
      if (beat > 30) notes.push(["warn", `At ${fmt(beat, 1)} Hz the binaural beat is mostly heard as roughness rather than a pulse. For gamma-range rates, try Monaural or Isochronic.`]);
      if (beat < 1) notes.push(["info", "Below ~1 Hz, the beat is felt more as a slow movement of the sound inside your head than as a pulse."]);
    } else {
      notes.push(["good", "The beat is physically present in the sound wave, so it works on speakers too."]);
    }
    if (c < 100) notes.push(["info", "Very low carriers are hard for small headphones and phone speakers to reproduce."]);
    if (S.wave === "triangle") notes.push(["info", "The triangle wave adds odd harmonics (3×, 5×, 7×…). In binaural mode, each harmonic beats at 3×, 5×, 7× the beat rate too."]);
    E.notes.innerHTML = notes.map(([k, t]) => `<li class="${k}">${t}</li>`).join("");

    // band card
    const range = band.hi === Infinity ? `${band.lo}+ Hz` : `${band.lo}–${band.hi} Hz`;
    if (E.bandCard.dataset.band !== band.name) {
      E.bandCard.dataset.band = band.name;
      E.bandCard.innerHTML = `
        <h3>${band.name} band <small>${range} · ${band.state}</small></h3>
        <p><b>In EEG:</b> ${band.eeg}</p>
        <p><b>Beat research:</b> ${band.research}</p>`;
    }

    E.sumTitle.textContent = iso
      ? "Sound in each ear: carrier gated on and off"
      : S.type === "monaural"
        ? "Sound in each ear: L + R mixed acoustically"
        : "What the brainstem reconstructs: L + R";
  }

  function changed() { syncControls(); render(); save(); }

  /* ---------- wiring ---------- */
  E.play.addEventListener("click", () => (playing ? stop() : start()));

  E.beat.addEventListener("input", () => {
    cancelRamp(true);
    S.beat = +(+E.beat.value).toFixed(1);
    schedule(S.beat, S.carrier, "smooth");
    changed();
  });
  E.carrier.addEventListener("input", () => {
    if (ramp) { // keep ramping the beat, just move the carrier
      const rem = ramp.t0 + ramp.dur - ctx.currentTime;
      S.carrier = +E.carrier.value;
      startRamp(currentBeat(), rem);
    } else {
      S.carrier = +E.carrier.value;
      schedule(S.beat, S.carrier, "smooth");
    }
    changed();
  });

  function fromEarInputs() {
    const L = parseFloat(E.fLeft.value), R = parseFloat(E.fRight.value);
    if (!(L > 0) || !(R > 0)) { syncControls(); return; }
    cancelRamp(true);
    const lo = clamp(Math.min(L, R), 1, 2000), hi = clamp(Math.max(L, R), 1, 2000);
    S.carrier = +((lo + hi) / 2).toFixed(3);
    S.beat = +clamp(hi - lo, 0.1, 100).toFixed(3);
    schedule(S.beat, S.carrier, "smooth");
    E.fLeft.blur(); E.fRight.blur();
    changed();
  }
  E.fLeft.addEventListener("change", fromEarInputs);
  E.fRight.addEventListener("change", fromEarInputs);

  E.vol.addEventListener("input", () => {
    S.vol = +E.vol.value;
    if (nodes) nodes.toneGain.gain.setTargetAtTime((S.vol / 100) * MAX_TONE, ctx.currentTime, 0.05);
    render(); save();
  });
  E.nvol.addEventListener("input", () => {
    S.nvol = +E.nvol.value;
    if (nodes) nodes.noiseGain.gain.setTargetAtTime((S.nvol / 100) * MAX_NOISE, ctx.currentTime, 0.05);
    render(); save();
  });
  E.balance.addEventListener("input", () => {
    S.balance = +E.balance.value;
    if (nodes) nodes.pan.pan.setTargetAtTime(S.balance, ctx.currentTime, 0.05);
    render(); save();
  });
  E.noise.addEventListener("change", () => {
    S.noise = E.noise.value;
    if (nodes) {
      if (nodes.noise) { try { nodes.noise.src.stop(); nodes.noise.extra.forEach((x) => x.stop()); } catch {} }
      nodes.noise = buildNoise(S.noise, nodes.noiseGain);
    }
    save();
  });
  E.wave.addEventListener("change", () => {
    S.wave = E.wave.value;
    if (nodes) [nodes.oL, nodes.oR, nodes.o].forEach((o) => o && (o.type = S.wave));
    render(); save();
  });
  E.type.addEventListener("change", () => { S.type = E.type.value; rebuild(); changed(); });
  E.timer.addEventListener("change", () => { S.timer = E.timer.value; armTimer(); save(); });

  E.rampOn.addEventListener("change", () => {
    S.rampOn = E.rampOn.checked;
    if (S.rampOn && playing) startRamp(S.beat, S.rampMin * 60);
    else cancelRamp(false);
    changed();
  });
  E.rampTo.addEventListener("input", () => {
    S.rampTo = +E.rampTo.value;
    if (ramp) startRamp(currentBeat(), ramp.t0 + ramp.dur - ctx.currentTime);
    render(); save();
  });
  E.rampMin.addEventListener("change", () => {
    S.rampMin = E.rampMin.value;
    if (ramp) startRamp(currentBeat(), S.rampMin * 60);
    render(); save();
  });

  presets.forEach((p) =>
    p.addEventListener("click", () => {
      cancelRamp(true);
      S.beat = +p.dataset.beat;
      S.carrier = +p.dataset.carrier;
      schedule(S.beat, S.carrier, "smooth");
      changed();
      if (!playing) start();
    }));

  const setMode = (sci) => { S.sci = sci; changed(); };
  E.modeSimple.addEventListener("click", () => setMode(false));
  E.modeSci.addEventListener("click", () => setMode(true));
  E.toSci.addEventListener("click", (e) => { e.preventDefault(); setMode(true); scrollTo({ top: 0, behavior: "smooth" }); });

  document.addEventListener("keydown", (e) => {
    if (e.code === "Space" && !["INPUT", "SELECT", "BUTTON", "TEXTAREA"].includes(document.activeElement.tagName)) {
      e.preventDefault();
      playing ? stop() : start();
    }
  });

  /* ---------- settings guide ---------- */
  const GOALS = {
    sleep: {
      label: "Fall asleep", icon: "🌙", desc: "Wind down and drift off",
      start: 10, end: 2, carrier: 150, calm: true, rampShare: 0.6,
      beatWhy: "Starts in alpha (10 Hz, relaxed wakefulness) and glides down through theta into delta (2 Hz), the dominant rhythm of deep sleep. A gradual descent mirrors how the brain naturally slows as you fall asleep, and it's gentler than starting at delta straight away.",
      carrierWhy: "A low 150 Hz tone is soft and unobtrusive in bed. Here comfort matters more than how sharp the beat sounds.",
      tips: [
        "Start it as part of your normal bedtime routine, lights low.",
        "Sleep headphones or a headband are more comfortable than earbuds if you sleep on your side.",
        "The timer fades the sound out, so it won't play all night.",
      ],
      evidence: ["Limited", "Small studies with mixed results. The steady background noise also helps by masking sudden sounds, and that effect is better established."],
    },
    nap: {
      label: "Power nap", icon: "😴", desc: "Rest without waking up groggy",
      start: 10, end: 5, carrier: 170, calm: true, rampShare: 0.5,
      beatWhy: "Glides from alpha down to theta (5 Hz), the light-sleep range, and deliberately stops before delta. Waking from deep sleep is what causes that groggy feeling (sleep inertia).",
      carrierWhy: "A soft 170 Hz tone that's easy to rest to.",
      tips: [
        "Keep naps to about 20 minutes so you stay out of deep sleep.",
        "Set a real alarm too, because the timer only fades the sound out.",
      ],
      evidence: ["Limited", "Very little direct research on naps. These settings follow known sleep stages rather than beat-specific studies."],
    },
    relax: {
      label: "Relax & unwind", icon: "🌿", desc: "Shake off stress after a long day",
      start: 10, end: null, carrier: 200, calm: true,
      beatWhy: "Alpha (10 Hz) is the brain's dominant rhythm in calm, relaxed wakefulness, so it's the classic setting for unwinding.",
      carrierWhy: "200 Hz is warm and easy to listen to, while still producing a clear beat.",
      tips: [
        "Close your eyes. Alpha is naturally strongest with your eyes closed.",
        "Slow your breathing to around 5–6 breaths per minute to deepen the effect.",
      ],
      evidence: ["Limited", "Mostly self-reported relaxation. Measurable EEG changes are inconsistent between studies."],
    },
    anxiety: {
      label: "Ease anxiety", icon: "🫧", desc: "Calm a racing mind",
      start: 10, end: 6, carrier: 200, calm: true, rampShare: 0.5, rampCap: 15,
      beatWhy: "Begins at calm alpha (10 Hz) and eases into theta (6 Hz). The alpha and theta ranges are the ones most often used in anxiety studies.",
      carrierWhy: "200 Hz is gentle and non-intrusive, and still gives a clear beat.",
      tips: [
        "Sit or lie somewhere comfortable for the full session.",
        "Pair it with slow breathing: in for 4, out for 6.",
        "If anxiety is severe or ongoing, please also talk to a professional. This is a support, not a treatment.",
      ],
      evidence: ["Moderate", "Reducing anxiety is the best-supported use. It shows up in a 2019 meta-analysis and in several clinical trials (for example, before surgery), though the size of the effect varies."],
    },
    meditate: {
      label: "Meditate", icon: "🧘", desc: "Go deeper in meditation",
      start: 10, end: 6, carrier: 180, calm: true, rampShare: 0.4, rampCap: 15,
      beatWhy: "Theta (4–8 Hz) is linked with deep meditation; experienced meditators show more frontal-midline theta. Starting at alpha and gliding down gives you time to settle in first.",
      carrierWhy: "A soft 180 Hz tone fades into the background, so it doesn't pull attention.",
      tips: [
        "Use the beat as a gentle anchor for your attention, much like the breath.",
        "Once the ramp ends, the beat stays at 6 Hz for the rest of the session.",
      ],
      evidence: ["Limited", "Meditators often report a deeper experience, but EEG studies don't reliably show the brain following the beat."],
    },
    focus: {
      label: "Focus & study", icon: "🎯", desc: "Concentrate on work or learning",
      start: 15, end: null, carrier: 400, calm: false,
      beatWhy: "Low beta (around 15 Hz) is associated with alert, engaged concentration, without the tense, wired feeling linked to high beta (20–30 Hz).",
      carrierWhy: "400 Hz is in the 300–600 Hz range where the beat is most distinct. That means it works at a low volume and doesn't compete for your attention.",
      tips: [
        "Start it 5–10 minutes before you begin working.",
        "Keep the volume just above audible. It should fade into the background.",
        "Pink noise underneath helps mask distracting chatter and office noise.",
      ],
      evidence: ["Limited–moderate", "Effects on attention and memory appear in the 2019 meta-analysis, but results vary a lot between studies and people."],
    },
    creative: {
      label: "Creative thinking", icon: "💡", desc: "Brainstorm, write, make things",
      start: 10, end: 7.5, carrier: 220, calm: true, rampShare: 0.3, rampCap: 10,
      beatWhy: "Settles at the alpha–theta border (7.5 Hz), which is associated with relaxed, loosely associative thinking: the daydreaming state where \"shower ideas\" come from.",
      carrierWhy: "A mellow 220 Hz tone that sits quietly behind your thoughts.",
      tips: [
        "Use it for open-ended idea generation, not for detailed editing work (try Focus for that).",
        "Keep a notepad nearby and jot down ideas without judging them.",
      ],
      evidence: ["Limited", "A few small studies report effects on divergent thinking, with mixed results."],
    },
    energy: {
      label: "Energy boost", icon: "⚡", desc: "Wake up and feel alert",
      start: 20, end: null, carrier: 400, calm: false,
      beatWhy: "Mid-beta (20 Hz) is associated with an alert, activated state. It's the fast end of the useful range, without going into tense high beta.",
      carrierWhy: "A bright 400 Hz tone gives the clearest, most noticeable beat.",
      tips: [
        "Best as a short boost of 15–30 minutes, for example during an afternoon slump.",
        "Skip it in the evening if you're sensitive to anything stimulating.",
      ],
      evidence: ["Limited", "Some reports of improved alertness, but not consistently shown."],
    },
  };

  const QUESTIONS = [
    { key: "goal", title: "What do you want help with?", sub: "Pick the closest match. You can always fine-tune afterwards.",
      options: () => Object.entries(GOALS).map(([v, g]) => ({ v, icon: g.icon, label: g.label, desc: g.desc })) },
    { key: "device", title: "What will you listen on?", sub: "This decides which kind of beat will actually work for you.",
      options: () => [
        { v: "headphones", icon: "🎧", label: "Headphones", desc: "Over-ear or on-ear" },
        { v: "earbuds", icon: "🎵", label: "Earbuds", desc: "AirPods or similar" },
        { v: "speakers", icon: "🔊", label: "Speakers", desc: "Laptop, phone or room speaker" },
      ] },
    { key: "duration", title: "How long do you want to listen?", sub: "The beat glides and the sound fades out to fit this.",
      options: (a) => [
        ...(a.goal === "nap" ? [{ v: "20", icon: "⏱", label: "20 minutes", desc: "Ideal nap length" }] : []),
        { v: "15", icon: "⏱", label: "15 minutes", desc: "A quick session" },
        ...(a.goal !== "nap" ? [{ v: "30", icon: "⏱", label: "30 minutes", desc: "A solid session" }] : []),
        ...(a.goal !== "nap" ? [{ v: "60", icon: "⏱", label: "1 hour", desc: a.goal === "sleep" ? "Most people fall asleep well within this" : "A long work block" }] : []),
        { v: "90", icon: "⏱", label: "90 minutes", desc: "About one full sleep cycle" },
        { v: "0", icon: "∞", label: "No limit", desc: "Play until I stop it" },
      ] },
    { key: "background", title: "What should it sound like?", sub: "A background sound makes the tone much more pleasant to listen to for a long time.",
      options: (a) => [
        { v: "auto", icon: "✨", label: "You choose", desc: `Best fit for ${GOALS[a.goal].label.toLowerCase()}` },
        { v: "rain", icon: "🌧", label: "Rain", desc: "Natural and soothing" },
        { v: "noise", icon: "〰️", label: "Soft noise", desc: "Smooth, steady static" },
        { v: "none", icon: "◯", label: "Just the tone", desc: "Pure beat, nothing else" },
      ] },
    { key: "intensity", title: "How noticeable should the beat be?", sub: "Lower is usually better: it doesn't need to be loud to work.",
      options: () => [
        { v: "subtle", icon: "🌫", label: "Barely there", desc: "Quiet, under the background sound" },
        { v: "balanced", icon: "⚖️", label: "Balanced", desc: "Clear but comfortable" },
        { v: "clear", icon: "🔔", label: "Clearly noticeable", desc: "Tone stands out on top" },
      ] },
  ];

  const nearest = (list, x) => list.reduce((b, v) => (Math.abs(v - x) < Math.abs(b - x) ? v : b));

  function recommend(a) {
    const g = GOALS[a.goal];
    const phones = a.device !== "speakers";
    const type = phones ? "binaural" : g.calm ? "monaural" : "isochronic";
    const dur = +a.duration;

    let rampOn = g.end != null, rampMin = 15;
    if (rampOn) {
      const total = dur || 60;
      rampMin = nearest([1, 5, 10, 15, 20, 30, 45], Math.min(total * g.rampShare, g.rampCap || 45));
    }

    let noise = a.background;
    if (noise === "auto") noise = a.goal === "sleep" || a.goal === "relax" ? "rain" : g.calm ? "brown" : "pink";
    else if (noise === "noise") noise = g.calm ? "brown" : "pink";

    const LEVELS = { subtle: [25, 40], balanced: [38, 28], clear: [52, 18] };
    let [vol, nvol] = LEVELS[a.intensity];
    if (a.goal === "sleep" || a.goal === "nap") vol -= 6;
    if (noise === "none") nvol = 0;

    const settings = {
      type, beat: g.start, carrier: g.carrier, vol, nvol, noise, timer: String(dur), wave: "sine", balance: 0,
      rampOn, rampTo: g.end ?? 4, rampMin: String(rampMin),
    };

    const typeName = { binaural: "Binaural", monaural: "Monaural", isochronic: "Isochronic" }[type];
    const noiseName = { none: "No background", pink: "Pink noise", brown: "Brown noise", rain: "Rain" }[noise];
    const beatText = rampOn ? `${g.start} → ${g.end} Hz over ${rampMin} min` : `${g.start} Hz steady`;
    const chips = [
      typeName + " beat", beatText, `${g.carrier} Hz tone`,
      noise === "none" ? noiseName : `${noiseName} ${nvol}%`, `Volume ${vol}%`,
      dur ? `Fades out after ${dur} min` : "No timer",
    ];

    const why = [];
    why.push(["Beat: " + beatText, g.beatWhy + (rampOn ? ` It glides over ${rampMin} minutes and then holds at ${g.end} Hz.` : "")]);
    if (type === "binaural") {
      why.push(["Binaural beat", `You're using ${a.device}, so each ear can get its own tone. That's what a true binaural beat needs, and it's the most studied kind.`]);
    } else {
      why.push([typeName + " beat", "Binaural beats only work when each ear hears its own tone, and speakers can't do that. " +
        (type === "isochronic"
          ? "Isochronic beats put a crisp on-off pulse into the sound itself, which suits an active goal and works through speakers."
          : "Monaural beats put a smooth swell into the sound itself, which is gentler for winding down and works through speakers.")]);
    }
    why.push([`${g.carrier} Hz tone`, g.carrierWhy]);
    if (noise !== "none") {
      const nWhy = {
        rain: "Rain is natural and soothing, and it hides the tone's steadiness so it doesn't feel artificial.",
        brown: "Brown noise is deep and rumbly, like a distant waterfall. It's the most relaxing of the noise colours.",
        pink: "Pink noise is balanced across the range you hear, so it's good at masking speech and other distractions without sounding harsh.",
      }[noise];
      why.push([noiseName, nWhy]);
    }
    why.push([`Volume ${vol}%`, "The beat doesn't need to be loud to be perceived, and a lower volume is safer for your hearing and less fatiguing. Turn it down further if it's ever uncomfortable."]);

    const tips = [...g.tips];
    if (a.device === "earbuds") tips.push("Make sure both earbuds are in. The beat only exists when both ears are listening.");
    if (type !== "binaural") tips.push("Headphones open up true binaural beats if you'd like to compare.");

    return { goal: a.goal, settings, chips, why, tips, evidence: g.evidence, title: g.label, icon: g.icon };
  }

  // quiz state
  let answers = {}, step = 0, lastRec = null;

  function renderStep() {
    E.wizBack.hidden = step === 0;
    E.wizBar.style.width = `${(step / QUESTIONS.length) * 100}%`;
    if (step >= QUESTIONS.length) return renderResult();
    const q = QUESTIONS[step];
    const opts = q.options(answers);
    E.wizBody.innerHTML = `
      <div class="wiz-q">
        <h2 id="wiz-title">${q.title}</h2>
        <p class="sub">${q.sub}</p>
        <div class="wiz-opts">
          ${opts.map((o) => `<button type="button" class="wiz-opt${answers[q.key] === o.v ? " sel" : ""}" data-v="${o.v}">
              <span class="ic">${o.icon}</span><span><b>${o.label}</b><small>${o.desc}</small></span>
            </button>`).join("")}
        </div>
      </div>`;
    E.wizBody.querySelectorAll(".wiz-opt").forEach((b) =>
      b.addEventListener("click", () => {
        answers[q.key] = b.dataset.v;
        step++;
        renderStep();
      }));
    E.wizBody.querySelector(".wiz-opt")?.focus();
  }

  function renderResult() {
    E.wizBar.style.width = "100%";
    // a nap-only/other-only duration may no longer be offered after changing the goal
    const durOpts = QUESTIONS[2].options(answers).map((o) => o.v);
    if (!durOpts.includes(answers.duration)) answers.duration = durOpts[0];
    const r = (lastRec = recommend(answers));
    E.wizBody.innerHTML = `
      <div class="wiz-result">
        <h2 id="wiz-title">${r.icon} Your best settings: ${r.title}</h2>
        <p class="sub">Based on your answers and what's known about brainwaves and beat perception.</p>
        <div class="chips">${r.chips.map((c) => `<span>${c}</span>`).join("")}</div>
        <h3>Why these settings</h3>
        <ul class="why">${r.why.map(([k, t]) => `<li><b>${k}</b>${t}</li>`).join("")}</ul>
        <h3>Tips for best results</h3>
        <ul class="tips">${r.tips.map((t) => `<li>${t}</li>`).join("")}</ul>
        <p class="evidence"><b>How strong is the evidence? ${r.evidence[0]}.</b> ${r.evidence[1]} Everyone responds differently, so treat these as a well-reasoned starting point and adjust to what feels good.</p>
        <div class="wiz-actions">
          <button type="button" class="primary" id="wiz-apply-play">▶ Apply &amp; play</button>
          <button type="button" id="wiz-apply">Apply only</button>
          <button type="button" id="wiz-restart">Start over</button>
        </div>
      </div>`;
    E.wizBody.querySelector("#wiz-apply-play").addEventListener("click", () => applyRec(r, true));
    E.wizBody.querySelector("#wiz-apply").addEventListener("click", () => applyRec(r, false));
    E.wizBody.querySelector("#wiz-restart").addEventListener("click", () => { answers = {}; step = 0; renderStep(); });
    E.wizBody.querySelector("#wiz-apply-play").focus();
  }

  function applyRec(r, play) {
    const was = playing;
    if (was) {
      ramp = null;
      teardown(nodes, 0.3);
      nodes = null; playing = false;
      clearInterval(timerId); timerId = null;
    }
    Object.assign(S, r.settings);
    S.plan = `${r.icon} Using your plan: ${r.title} · ${r.chips[1]}`;
    E.wiz.close();
    changed();
    if (play || was) start();
  }

  E.wizOpen.addEventListener("click", () => {
    step = 0;
    renderStep();
    E.wiz.showModal();
  });
  E.wizBack.addEventListener("click", () => { if (step > 0) { step--; renderStep(); } });
  E.wizClose.addEventListener("click", () => E.wiz.close());
  E.wiz.addEventListener("click", (e) => { if (e.target === E.wiz) E.wiz.close(); });

  // manual tweaks mean the plan no longer exactly applies
  const clearPlan = () => { if (S.plan) { S.plan = ""; E.planLine.textContent = ""; save(); } };
  [E.beat, E.carrier, E.fLeft, E.fRight].forEach((el) => el.addEventListener("change", clearPlan));
  presets.forEach((p) => p.addEventListener("click", clearPlan));
  E.type.addEventListener("change", clearPlan);

  changed();

  /* ---------- visuals ---------- */
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const bg = E.bg, g = bg.getContext("2d");
  let W, H, dpr;
  function resize() {
    dpr = Math.min(devicePixelRatio || 1, 2);
    W = bg.width = innerWidth * dpr;
    H = bg.height = innerHeight * dpr;
  }
  addEventListener("resize", resize); resize();

  function fitCanvas(cv) {
    const w = Math.round(cv.clientWidth * dpr), h = Math.round(cv.clientHeight * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    return [w, h];
  }

  const css = getComputedStyle(document.documentElement);
  const COL = { l: css.getPropertyValue("--l").trim(), r: css.getPropertyValue("--r").trim(), a: css.getPropertyValue("--a").trim(), b: css.getPropertyValue("--b").trim() };

  // phase accumulators
  let visPhase = reduce ? Math.PI / 2 : 0; // slowed interaural phase drift (frozen at 90° for reduced motion)
  let beatPhase = 0;  // true-rate beat phase for the playhead
  let pulsePhase = 0; // orb pulse
  let energy = 0, last = performance.now(), lastRender = 0;

  function lane(g2, w, y0, amp, color, fn, label, ghost) {
    g2.strokeStyle = "rgba(255,255,255,.08)"; g2.lineWidth = dpr;
    g2.beginPath(); g2.moveTo(0, y0); g2.lineTo(w, y0); g2.stroke();
    if (ghost) {
      g2.setLineDash([4 * dpr, 4 * dpr]);
      g2.strokeStyle = "rgba(255,255,255,.25)"; g2.lineWidth = 1.2 * dpr;
      g2.beginPath();
      for (let x = 0; x <= w; x += 2) { const y = y0 - ghost(x / w) * amp; x ? g2.lineTo(x, y) : g2.moveTo(x, y); }
      g2.stroke(); g2.setLineDash([]);
    }
    g2.strokeStyle = color; g2.lineWidth = 2 * dpr;
    g2.beginPath();
    for (let x = 0; x <= w; x += 2) { const y = y0 - fn(x / w) * amp; x ? g2.lineTo(x, y) : g2.moveTo(x, y); }
    g2.stroke();
    g2.fillStyle = color; g2.font = `${11 * dpr}px ui-sans-serif, system-ui`;
    g2.fillText(label, 8 * dpr, y0 - amp - 7 * dpr);
  }

  function drawEars(beat) {
    const cv = E.scopeEars, g2 = cv.getContext("2d");
    const [w, h] = fitCanvas(cv);
    g2.clearRect(0, 0, w, h);
    const cycles = 4, TAU = Math.PI * 2;
    const amp = h * 0.15;
    const ipd = ((visPhase % TAU) + TAU) % TAU;
    const base = (u) => Math.sin(TAU * cycles * u);
    let fL, fR, labelL = "Left ear", labelR = "Right ear", ghost = null;

    if (S.type === "binaural") {
      fL = base;
      fR = (u) => Math.sin(TAU * cycles * u + ipd);
      ghost = base;
      labelR = `Right ear  ·  phase difference ${Math.round((ipd * 180) / Math.PI)}°`;
    } else if (S.type === "monaural") {
      const env = Math.cos(ipd / 2);
      fL = fR = (u) => env * Math.sin(TAU * cycles * u + ipd / 2);
      labelL = `Left ear  ·  loudness ${Math.round(Math.abs(env) * 100)}%`;
      labelR = "Right ear (identical)";
    } else {
      const gv = gate(Math.sin(ipd));
      fL = fR = (u) => gv * base(u);
      labelL = `Left ear  ·  gate ${Math.round(gv * 100)}% open`;
      labelR = "Right ear (identical)";
    }
    lane(g2, w, h * 0.31, amp, COL.l, fL, labelL);
    lane(g2, w, h * 0.79, amp, COL.r, fR, labelR, ghost);

    const slow = reduce ? "paused (reduced motion)" : beat > 1 ? `slowed to 1 Hz (real: ${fmt(beat, 2)} Hz)` : "real speed";
    E.earsNote.textContent = `${cycles} carrier cycles (${fmt((cycles * 1000) / S.carrier, 2)} ms) · drift ${slow}`;
  }

  function drawSum(beat) {
    const cv = E.scopeSum, g2 = cv.getContext("2d");
    const [w, h] = fitCanvas(cv);
    g2.clearRect(0, 0, w, h);
    const TAU = Math.PI * 2, c = S.carrier;
    const T = 2 / beat;                      // show two beat periods
    const { left: fL, right: fR } = freqsFor(beat, c);
    const iso = S.type === "isochronic";
    const env = iso ? (t) => gate(Math.sin(TAU * beat * t)) : (t) => Math.abs(Math.cos(Math.PI * beat * t));
    const sig = iso
      ? (t) => env(t) * Math.sin(TAU * c * t)
      : (t) => (Math.sin(TAU * fL * t) + Math.sin(TAU * fR * t)) / 2;
    const y0 = h / 2, amp = h * 0.4;

    // envelope band
    g2.fillStyle = "rgba(124,140,255,.14)";
    g2.beginPath();
    for (let x = 0; x <= w; x += 2) g2[x ? "lineTo" : "moveTo"](x, y0 - env((x / w) * T) * amp);
    for (let x = w; x >= 0; x -= 2) g2.lineTo(x, y0 + env((x / w) * T) * amp);
    g2.closePath(); g2.fill();

    const drawable = c * T <= w / (3 * dpr);
    if (drawable) {
      g2.strokeStyle = "rgba(232,233,243,.75)"; g2.lineWidth = 1.2 * dpr;
      g2.beginPath();
      for (let x = 0; x <= w; x += 1) { const y = y0 - sig((x / w) * T) * amp; x ? g2.lineTo(x, y) : g2.moveTo(x, y); }
      g2.stroke();
    }
    // envelope outline
    g2.strokeStyle = COL.b; g2.lineWidth = 2 * dpr;
    for (const s of [-1, 1]) {
      g2.beginPath();
      for (let x = 0; x <= w; x += 2) { const y = y0 - s * env((x / w) * T) * amp; x ? g2.lineTo(x, y) : g2.moveTo(x, y); }
      g2.stroke();
    }
    // playhead at true beat rate
    if (playing) {
      const x = (((beatPhase / TAU) % 2) / 2) * w;
      g2.strokeStyle = "rgba(255,255,255,.5)"; g2.lineWidth = 1.5 * dpr;
      g2.beginPath(); g2.moveTo(x, 4 * dpr); g2.lineTo(x, h - 4 * dpr); g2.stroke();
    }
    E.sumNote.textContent = `2 beat periods (${fmt(T * 1000, 0)} ms)` +
      (drawable ? "" : " · carrier too dense to draw, envelope shown");
  }

  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    const beat = currentBeat();

    if (ramp && ctx.currentTime >= ramp.t0 + ramp.dur) {
      S.beat = ramp.to; ramp = null; S.rampOn = false;
      changed();
    }
    if (ramp && now - lastRender > 250) { lastRender = now; render(); }

    energy += ((playing ? 1 : 0.15) - energy) * Math.min(1, dt * 1.5);
    pulsePhase += dt * Math.min(beat, 4) * Math.PI * 2;  // capped so fast beats stay easy on the eyes
    beatPhase += dt * beat * Math.PI * 2;
    if (!reduce) visPhase += dt * Math.min(beat, 1) * Math.PI * 2;
    const pulse = (Math.sin(pulsePhase) + 1) / 2;

    if (!reduce) E.orb.style.transform = `scale(${0.82 + pulse * 0.16 * energy})`;

    g.clearRect(0, 0, W, H);
    const hue = hueFor(beat);
    for (let i = 0; i < 5; i++) {
      g.beginPath();
      const amp = (18 + i * 10) * dpr * (0.3 + energy * 0.7);
      const yBase = H * (0.25 + i * 0.13);
      const k = ((2 + i * 0.4) * Math.PI) / W;
      const off = reduce ? i : (now / 1000) * (0.25 + i * 0.07) + i;
      for (let x = 0; x <= W; x += 6 * dpr) {
        const y = yBase + Math.sin(x * k + off) * amp * (0.6 + pulse * 0.4) + Math.sin(x * k * 0.5 - off * 1.3) * amp * 0.5;
        x === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      }
      g.strokeStyle = `hsla(${hue + i * 12}, 80%, 65%, ${0.05 + energy * 0.06})`;
      g.lineWidth = 2 * dpr;
      g.stroke();
    }

    if (S.sci) { drawEars(beat); drawSum(beat); }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
