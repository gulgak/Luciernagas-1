/* Autotune AudioWorklet
   - Detecta el tono de la voz (YIN)
   - Lo corrige hacia la nota más cercana de la tonalidad elegida
   - Desplaza el tono con un pitch-shifter granular (2 granos solapados)
   Parámetros vía port:
     enabled (bool), strength (0..1), rootPc (0..11), scale ([pitch classes 0..11]),
     retune (0..1 velocidad de corrección), maxShift (semitonos máx de corrección)
*/
class AutotuneProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.fs = sampleRate;
    // análisis
    this.A = 1024;                 // tamaño de ventana de análisis
    this.HOP = 384;               // cada cuántas muestras re-detectar
    this.inBuf = new Float32Array(this.A);
    this.inFill = 0;
    this.hopCount = 0;
    this.tauMin = Math.max(2, Math.floor(this.fs / 1000));   // ~1000 Hz
    this.tauMax = Math.min(Math.floor(this.A / 2), Math.floor(this.fs / 80)); // ~80 Hz
    // pitch shifter
    this.W = Math.round(0.045 * this.fs);  // ventana del grano
    this.N = 1 << Math.ceil(Math.log2(this.W * 4));
    this.ring = new Float32Array(this.N);
    this.wp = 0;
    this.phase = 0;
    this.ratio = 1;        // actual (suavizado)
    this.ratioTarget = 1;
    // params
    this.enabled = false;
    this.strength = 0.85;
    this.rootPc = 3;       // Mi bemol
    this.scale = [0, 2, 4, 5, 7, 9, 11]; // mayor
    this.retune = 0.25;
    this.maxShift = 2.5;
    this.conf = 0;

    this.port.onmessage = (e) => {
      const d = e.data || {};
      if ("enabled" in d) this.enabled = !!d.enabled;
      if ("strength" in d) this.strength = Math.max(0, Math.min(1, d.strength));
      if ("rootPc" in d) this.rootPc = ((d.rootPc % 12) + 12) % 12;
      if ("scale" in d && Array.isArray(d.scale)) this.scale = d.scale;
      if ("retune" in d) this.retune = Math.max(0.02, Math.min(1, d.retune));
      if ("maxShift" in d) this.maxShift = d.maxShift;
    };
  }

  yin(buf) {
    const A = this.A, tauMax = this.tauMax, tauMin = this.tauMin;
    const diff = new Float32Array(tauMax + 1);
    for (let tau = tauMin; tau <= tauMax; tau++) {
      let s = 0;
      const lim = A - tau;
      for (let j = 0; j < lim; j++) { const dd = buf[j] - buf[j + tau]; s += dd * dd; }
      diff[tau] = s;
    }
    // CMND
    const cmnd = new Float32Array(tauMax + 1);
    cmnd[tauMin] = 1;
    let run = 0;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      run += diff[tau];
      cmnd[tau] = run > 0 ? diff[tau] * (tau - tauMin + 1) / run : 1;
    }
    const TH = 0.15;
    let tau = -1;
    for (let t = tauMin + 1; tau < 0 && t < tauMax; t++) {
      if (cmnd[t] < TH) {
        while (t + 1 <= tauMax && cmnd[t + 1] < cmnd[t]) t++;
        tau = t; break;
      }
    }
    if (tau < 0) { // sin umbral: mínimo global
      let mn = Infinity, mi = -1;
      for (let t = tauMin + 1; t < tauMax; t++) if (cmnd[t] < mn) { mn = cmnd[t]; mi = t; }
      tau = mi; if (tau < 0) return { f0: 0, conf: 0 };
    }
    // interpolación parabólica
    let better = tau;
    if (tau > tauMin && tau < tauMax) {
      const a = cmnd[tau - 1], b = cmnd[tau], c = cmnd[tau + 1];
      const denom = (a + c - 2 * b);
      if (denom !== 0) better = tau + (a - c) / (2 * denom);
    }
    const conf = 1 - Math.min(1, cmnd[tau]);
    return { f0: this.fs / better, conf };
  }

  computeTargetRatio() {
    const buf = this.inBuf;
    const { f0, conf } = this.yin(buf);
    this.conf = conf;
    if (!this.enabled || f0 <= 0 || conf < 0.55) { this.ratioTarget = 1; return; }
    const midi = 69 + 12 * Math.log2(f0 / 440);
    // nota objetivo dentro de la escala
    let best = null, bestDist = Infinity;
    for (let oct = -1; oct <= 1; oct++) {
      for (const pc of this.scale) {
        const noteRel = pc; // pitch class relativo a la raíz
        // construir un midi candidato cuyo pitch-class sea (root+pc)
        const targetPc = (this.rootPc + noteRel) % 12;
        // midi candidato más cercano con ese pitch class
        const base = Math.round(midi);
        for (let k = -2; k <= 2; k++) {
          const cand = base + k;
          if (((cand % 12) + 12) % 12 === targetPc) {
            const dist = Math.abs(cand - midi);
            if (dist < bestDist) { bestDist = dist; best = cand; }
          }
        }
      }
    }
    if (best == null) { this.ratioTarget = 1; return; }
    let shift = (best - midi) * this.strength;
    if (shift > this.maxShift) shift = this.maxShift;
    if (shift < -this.maxShift) shift = -this.maxShift;
    this.ratioTarget = Math.pow(2, shift / 12);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) return true;
    const inCh = input[0];
    const out = output[0];
    const n = out.length;

    if (!inCh) { out.fill(0); return true; }

    // passthrough si está desactivado (sin latencia)
    if (!this.enabled) {
      out.set(inCh);
      // mantener el buffer de análisis al día por si se reactiva
      for (let i = 0; i < n; i++) {
        this.inBuf.copyWithin(0, 1); this.inBuf[this.A - 1] = inCh[i];
      }
      return true;
    }

    const W = this.W, N = this.N, ring = this.ring;
    for (let i = 0; i < n; i++) {
      const x = inCh[i];
      // alimentar análisis
      this.inBuf.copyWithin(0, 1); this.inBuf[this.A - 1] = x;
      if (++this.hopCount >= this.HOP) { this.hopCount = 0; this.computeTargetRatio(); }
      // suavizar ratio
      this.ratio += (this.ratioTarget - this.ratio) * this.retune;
      // escribir en ring
      ring[this.wp] = x;
      // dos tomas solapadas
      const p1 = this.phase;
      const p2 = (this.phase + W / 2) % W;
      const r1 = this.readInterp(this.wp - p1);
      const r2 = this.readInterp(this.wp - p2);
      const w1 = 0.5 - 0.5 * Math.cos((2 * Math.PI * p1) / W);
      const w2 = 0.5 - 0.5 * Math.cos((2 * Math.PI * p2) / W);
      out[i] = r1 * w1 + r2 * w2;
      // avanzar fase
      this.phase += (1 - this.ratio);
      while (this.phase >= W) this.phase -= W;
      while (this.phase < 0) this.phase += W;
      this.wp = (this.wp + 1) % N;
    }
    return true;
  }

  readInterp(pos) {
    const N = this.N, ring = this.ring;
    let p = pos;
    while (p < 0) p += N;
    while (p >= N) p -= N;
    const i0 = Math.floor(p);
    const frac = p - i0;
    const i1 = (i0 + 1) % N;
    return ring[i0] * (1 - frac) + ring[i1] * frac;
  }
}
registerProcessor("autotune", AutotuneProcessor);
