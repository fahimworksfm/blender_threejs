// Sound, all synthesised with Web Audio (no audio files to download): the city's hum,
// rain, jets on approach to LaGuardia, honks, car doors and the buzzing sodium lamp.
// Off by default; the first tap after turning it on unlocks audio on phones.
export class Sound {
  constructor() {
    this.on = localStorage.getItem('spot-sound') === '1';
    this.ctx = null;
  }
  setOn(on) {
    this.on = on;
    localStorage.setItem('spot-sound', on ? '1' : '0');
    if (on) this.start();
    else this.ctx?.suspend();
  }
  /** must run inside a user gesture the first time */
  start() {
    if (!this.on) return;
    if (this.ctx) return this.ctx.resume();
    const ctx = (this.ctx = new (window.AudioContext || window.webkitAudioContext)());
    this.master = ctx.createGain();
    this.master.gain.value = 0.7;
    this.master.connect(ctx.destination);
    // one shared noise buffer
    const len = ctx.sampleRate * 2;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    let b = 0;
    for (let i = 0; i < len; i++) { const w = Math.random() * 2 - 1; b = (b + 0.02 * w) / 1.02; d[i] = b * 3.5; } // brown-ish
    this.white = ctx.createBuffer(1, len, ctx.sampleRate);
    const wd = this.white.getChannelData(0);
    for (let i = 0; i < len; i++) wd[i] = Math.random() * 2 - 1;
    this.city = this.loop(this.noise, 'lowpass', 320, 0.18);
    this.rain = this.loop(this.white, 'highpass', 1200, 0);
    this.jet = this.loop(this.noise, 'lowpass', 900, 0);
    // lamp buzz: 120 Hz with harmonics
    const o = ctx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.value = 120;
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 240;
    this.buzzGain = ctx.createGain();
    this.buzzGain.gain.value = 0;
    o.connect(f).connect(this.buzzGain).connect(this.master);
    o.start();
  }
  loop(buf, type, freq, gain) {
    const ctx = this.ctx;
    const s = ctx.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.value = gain;
    s.connect(f).connect(g).connect(this.master);
    s.start();
    return { g, f };
  }
  /** called every frame-ish with the scene's state */
  ambience({ rain = 0, jet = 0, buzz = 0, night = 0 }) {
    if (!this.ctx || !this.on) return;
    const t = this.ctx.currentTime;
    this.city.g.gain.setTargetAtTime(0.14 + 0.06 * (1 - night), t, 0.5);
    this.rain.g.gain.setTargetAtTime(rain * 0.12, t, 0.5);
    this.jet.g.gain.setTargetAtTime(jet * 0.9, t, 0.3);
    this.jet.f.frequency.setTargetAtTime(300 + jet * 1400, t, 0.3);
    this.buzzGain.gain.setTargetAtTime(buzz * 0.025, t, 0.05);
  }
  honk() {
    if (!this.ctx || !this.on) return;
    const ctx = this.ctx, t = ctx.currentTime;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.18, t + 0.02);
    g.gain.setValueAtTime(0.18, t + 0.16);
    g.gain.linearRampToValueAtTime(0, t + 0.2);
    g.gain.setValueAtTime(0, t + 0.28);
    g.gain.linearRampToValueAtTime(0.18, t + 0.3);
    g.gain.setValueAtTime(0.18, t + 0.62);
    g.gain.linearRampToValueAtTime(0, t + 0.7);
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 2200;
    g.connect(f).connect(this.master);
    for (const hz of [415, 523]) { // a classic two-tone horn
      const o = ctx.createOscillator();
      o.type = 'square';
      o.frequency.value = hz;
      o.connect(g);
      o.start(t);
      o.stop(t + 0.75);
    }
  }
  door() {
    if (!this.ctx || !this.on) return;
    const ctx = this.ctx, t = ctx.currentTime;
    const s = ctx.createBufferSource();
    s.buffer = this.white;
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 380;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.9, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
    s.connect(f).connect(g).connect(this.master);
    s.start(t);
    s.stop(t + 0.25);
  }
}
