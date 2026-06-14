/* Luciérnagas · Karaoke PWA
   - Reproduce un MP3 y cambia el TONO sin cambiar la velocidad (Tone.GrainPlayer)
   - Graba la voz junto con la música (MediaRecorder)
   - Guarda canción, letra y grabaciones en este dispositivo (IndexedDB + localStorage)
*/

/* ---------- helpers ---------- */
const $ = (id) => document.getElementById(id);
const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return m + ":" + String(sec).padStart(2, "0");
};
let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

/* ---------- IndexedDB (canción + grabaciones) ---------- */
const DB_NAME = "luciernagas-db", STORE = "kv", REC = "recordings";
let dbp;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE);
      if (!d.objectStoreNames.contains(REC)) d.createObjectStore(REC, { keyPath: "id" });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function kvSet(k, v) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(v, k);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
async function kvGet(k) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(STORE, "readonly");
    const rq = tx.objectStore(STORE).get(k);
    rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
  });
}
async function recPut(item) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(REC, "readwrite");
    tx.objectStore(REC).put(item);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
async function recAll() {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(REC, "readonly");
    const rq = tx.objectStore(REC).getAll();
    rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error);
  });
}
async function recDel(id) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(REC, "readwrite");
    tx.objectStore(REC).delete(id);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}

/* ---------- estado de audio ---------- */
let player = null;        // Tone.GrainPlayer
let masterGain = null;    // Tone.Gain
let mediaDest = null;     // native MediaStreamDestination (para grabar la mezcla)
let musicDelay = null;    // compensa la latencia del autotune en la grabación
let micStream = null, micSource = null;
let tuneNode = null;      // AudioWorkletNode del autotune
let voiceGain = null;     // ganancia de la voz (ya corregida)
let tuneReady = false;
let tuneEnabled = false, tuneStrength = 0.85, monitorOn = false;
const TUNE_LAT = 0.055;   // latencia aprox del autotune (s)
let duration = 0;
let isPlaying = false;
let offset = 0;           // segundos donde arrancó la reproducción actual
let startCtxTime = 0;     // Tone.now() al arrancar
let semitones = 0;
let rafId = null;

const NOTE_ES = ["Do","Do♯","Re","Mi♭","Mi","Fa","Fa♯","Sol","Sol♯","La","Si♭","Si"];
const MAJOR = [0,2,4,5,7,9,11];

function rawCtx() { return Tone.getContext().rawContext; }

function buildGraph() {
  if (player) return;
  player = new Tone.GrainPlayer();
  player.grainSize = 0.18;
  player.overlap = 0.1;
  player.loop = false;
  masterGain = new Tone.Gain(1);
  player.connect(masterGain);
  masterGain.toDestination();                 // la música suena por los altavoces (en vivo)
  mediaDest = rawCtx().createMediaStreamDestination();
  musicDelay = rawCtx().createDelay(1.0);
  musicDelay.delayTime.value = 0;
  masterGain.connect(musicDelay);             // música → (retardo) → mezcla a grabar
  musicDelay.connect(mediaDest);
}

async function ensureAutotune() {
  if (tuneReady) return true;
  try {
    await rawCtx().audioWorklet.addModule("./autotune-processor.js");
    tuneNode = new AudioWorkletNode(rawCtx(), "autotune", {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1]
    });
    voiceGain = rawCtx().createGain();
    tuneNode.connect(voiceGain);
    voiceGain.connect(mediaDest);             // la voz corregida entra en la grabación
    tuneReady = true;
    sendTune();
    return true;
  } catch (e) {
    return false; // si el worklet falla, seguimos sin autotune
  }
}

function sendTune() {
  const root = (((3 + semitones) % 12) + 12) % 12;  // Mi♭ (3) + desplazamiento del tono
  const lbl = document.getElementById("tuneKey");
  if (lbl) lbl.textContent = "Tonalidad: " + NOTE_ES[root] + " mayor";
  if (musicDelay) musicDelay.delayTime.value = tuneEnabled ? TUNE_LAT : 0;
  if (!tuneNode) return;
  tuneNode.port.postMessage({
    enabled: tuneEnabled, strength: tuneStrength, rootPc: root, scale: MAJOR, retune: 0.25
  });
}

function currentPos() {
  if (!isPlaying) return Math.min(offset, duration);
  const t = offset + (Tone.now() - startCtxTime);
  return Math.min(t, duration);
}

let rawCenter = null, rawSide = null, srGlobal = 44100, lenGlobal = 0, isStereoSong = false;
let vocalLevel = 1; // 1 = voz original al 100%

function setPlayerBuffer(v) {
  if (!rawCenter) return;
  const ctx = rawCtx();
  const out = ctx.createBuffer(2, lenGlobal, srGlobal);
  const oL = out.getChannelData(0), oR = out.getChannelData(1);
  for (let i = 0; i < lenGlobal; i++) {
    const c = rawCenter[i] * v;
    const s = rawSide[i];
    oL[i] = s + c;
    oR[i] = -s + c;
  }
  player.buffer = new Tone.ToneAudioBuffer(out);
}

async function loadAudioFromBlob(blob, name) {
  await Tone.start();           // desbloquea el audio (gesto del usuario)
  buildGraph();
  const arr = await blob.arrayBuffer();
  const audioBuf = await rawCtx().decodeAudioData(arr.slice(0));
  srGlobal = audioBuf.sampleRate;
  lenGlobal = audioBuf.length;
  if (audioBuf.numberOfChannels >= 2) {
    const L = audioBuf.getChannelData(0), R = audioBuf.getChannelData(1);
    rawCenter = new Float32Array(lenGlobal);
    rawSide = new Float32Array(lenGlobal);
    for (let i = 0; i < lenGlobal; i++) {
      rawCenter[i] = (L[i] + R[i]) / 2;  // voz/centro
      rawSide[i] = (L[i] - R[i]) / 2;    // instrumentos a los lados
    }
    isStereoSong = true;
  } else {
    rawCenter = audioBuf.getChannelData(0).slice();
    rawSide = new Float32Array(lenGlobal);
    isStereoSong = false;
  }
  setPlayerBuffer(vocalLevel);
  duration = audioBuf.duration;
  offset = 0; isPlaying = false;
  applyPitch(semitones);
  $("dur").textContent = fmt(duration);
  $("cur").textContent = "0:00";
  $("seek").value = 0; $("seek").disabled = false;
  $("playBtn").disabled = false;
  $("recBtn").disabled = false;
  $("songName").textContent = name || "Canción cargada";
  $("songHint").textContent = isStereoSong ? "Lista. Puedes ajustar la voz original." : "Lista para practicar y grabar";
  $("loadCard").classList.add("loaded");
  updateUI();
}

function setVocalLevel(v) {
  vocalLevel = Math.max(0, Math.min(1.2, v));
  localStorage.setItem("vocalLevel", String(vocalLevel));
  $("voiceVal").textContent = Math.round(vocalLevel * 100) + "%";
  $("voiceLevel").value = Math.round(vocalLevel * 100);
  if (!rawCenter) return;
  const pos = currentPos(), was = isPlaying;
  if (was) { try { player.stop(); } catch (e) {} isPlaying = false; }
  setPlayerBuffer(vocalLevel);
  applyPitch(semitones);
  offset = pos;
  if (was) startPlayback(false);
  updatePlayIcon();
}

function applyPitch(st) {
  semitones = Math.max(-6, Math.min(6, st));
  if (player) player.detune = semitones * 100; // cents, sin tocar la velocidad
  $("pitchValue").textContent = (semitones > 0 ? "+" : "") + semitones;
  $("pitchSlider").value = semitones;
  $("pitchNote").textContent =
    semitones === 0 ? "Tono original" :
    (semitones < 0 ? "Más grave (más fácil para voces masculinas)" : "Más agudo");
  sendTune(); // la tonalidad del autotune sigue al control de tono
}

/* ---------- transporte ---------- */
function startPlayback(fromZero = false) {
  if (!player || !player.buffer || !player.buffer.loaded) return;
  if (fromZero) offset = 0;
  if (offset >= duration - 0.05) offset = 0;
  player.start(Tone.now() + 0.03, offset);
  startCtxTime = Tone.now() + 0.03;
  isPlaying = true;
  updatePlayIcon();
  loop();
}
function pausePlayback() {
  if (!isPlaying) return;
  offset = currentPos();
  try { player.stop(); } catch (e) {}
  isPlaying = false;
  updatePlayIcon();
}
function togglePlay() {
  if (isPlaying) pausePlayback(); else startPlayback(false);
}
function seekTo(t) {
  const was = isPlaying;
  if (was) { try { player.stop(); } catch (e) {} }
  offset = Math.max(0, Math.min(t, duration));
  if (was) { player.start(Tone.now() + 0.03, offset); startCtxTime = Tone.now() + 0.03; }
  updateUI();
}
function updatePlayIcon() {
  $("playBtn").querySelector(".ico-play").hidden = isPlaying;
  $("playBtn").querySelector(".ico-pause").hidden = !isPlaying;
  $("playBtn").setAttribute("aria-label", isPlaying ? "Pausar" : "Reproducir");
}
function updateUI() {
  const pos = currentPos();
  $("cur").textContent = fmt(pos);
  if (duration > 0) $("seek").value = Math.round((pos / duration) * 1000);
  followLyrics(pos);
}
function loop() {
  cancelAnimationFrame(rafId);
  const step = () => {
    updateUI();
    if (currentPos() >= duration - 0.03) {
      pausePlayback(); offset = 0; updateUI();
      if (recorder && recorder.state === "recording") stopRecording();
      return;
    }
    rafId = requestAnimationFrame(step);
  };
  rafId = requestAnimationFrame(step);
}

/* ---------- grabación ---------- */
let recorder = null, chunks = [], recStart = 0, recTimerId = null, recMime = "";
function pickMime() {
  const opts = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/aac", ""];
  for (const o of opts) {
    if (o === "" || (window.MediaRecorder && MediaRecorder.isTypeSupported(o))) return o;
  }
  return "";
}
async function ensureMic() {
  if (micSource) return true;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    });
    micSource = rawCtx().createMediaStreamSource(micStream);
    const haveTune = await ensureAutotune();
    if (haveTune && tuneNode) {
      micSource.connect(tuneNode);            // voz → autotune → voiceGain → mezcla
    } else {
      voiceGain = voiceGain || rawCtx().createGain();
      voiceGain.connect(mediaDest);
      micSource.connect(voiceGain);           // sin autotune: voz directa
    }
    applyMonitor();
    return true;
  } catch (e) {
    toast("No se pudo acceder al micrófono. Revisa los permisos.");
    return false;
  }
}

function applyMonitor() {
  if (!voiceGain) return;
  try { voiceGain.disconnect(rawCtx().destination); } catch (e) {}
  if (monitorOn) { try { voiceGain.connect(rawCtx().destination); } catch (e) {} }
}
async function startRecording() {
  if (!player || !player.buffer) { toast("Primero carga una canción."); return; }
  await Tone.start();
  if (!(await ensureMic())) return;
  chunks = [];
  recMime = pickMime();
  try {
    recorder = recMime ? new MediaRecorder(mediaDest.stream, { mimeType: recMime })
                       : new MediaRecorder(mediaDest.stream);
  } catch (e) { toast("Este navegador no permite grabar aquí."); return; }
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = saveRecording;
  recorder.start();
  recStart = Date.now();
  $("recBtn").classList.add("recording");
  $("recLabel").textContent = "Parar y guardar";
  $("recTimer").hidden = false;
  recTimerId = setInterval(() => {
    $("recTime").textContent = fmt((Date.now() - recStart) / 1000);
  }, 250);
  startPlayback(true); // la canción suena desde el principio mientras grabas
}
function stopRecording() {
  if (recorder && recorder.state === "recording") recorder.stop();
  clearInterval(recTimerId);
  $("recBtn").classList.remove("recording");
  $("recLabel").textContent = "Grabar";
  $("recTimer").hidden = true;
  if (isPlaying) pausePlayback();
}
async function saveRecording() {
  if (!chunks.length) return;
  const type = recMime || "audio/webm";
  const blob = new Blob(chunks, { type });
  const id = "rec_" + Date.now();
  const ext = type.includes("mp4") || type.includes("aac") ? "m4a" : "webm";
  const item = { id, blob, type, ext, date: new Date().toISOString(), dur: (Date.now() - recStart) / 1000 };
  try { await recPut(item); } catch (e) { toast("No se pudo guardar la grabación."); }
  await renderRecordings();
  toast("Grabación guardada ✓");
}
function recName(item) {
  const d = new Date(item.date);
  return "Toma " + d.toLocaleDateString("es-ES", { day: "2-digit", month: "short" }) +
         " " + d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
}
async function renderRecordings() {
  const wrap = $("recordings");
  const list = (await recAll()).sort((a, b) => b.id.localeCompare(a.id));
  wrap.innerHTML = "";
  for (const item of list) {
    const url = URL.createObjectURL(item.blob);
    const row = document.createElement("div");
    row.className = "rec-item";
    row.innerHTML =
      '<div class="rec-name"><strong>' + recName(item) + "</strong>" +
      "<small>" + fmt(item.dur || 0) + "</small></div>";
    const audio = document.createElement("audio");
    audio.controls = true; audio.src = url; audio.preload = "metadata";
    row.appendChild(audio);
    const dl = document.createElement("a");
    dl.className = "iconbtn"; dl.href = url; dl.download = "Luciernagas_" + item.id + "." + item.ext;
    dl.title = "Descargar"; dl.textContent = "⬇";
    row.appendChild(dl);
    const del = document.createElement("button");
    del.className = "iconbtn del"; del.title = "Borrar"; del.textContent = "🗑";
    del.onclick = async () => { await recDel(item.id); await renderRecordings(); };
    row.appendChild(del);
    wrap.appendChild(row);
  }
}

/* ---------- letra (con sincronización) ---------- */
// modelo: lines = [{t: number|null, text: string}]
let lines = [];
let synced = false;          // hay tiempos
let activeIdx = -1;

function loadLyrics() {
  const raw = localStorage.getItem("lyricsData");
  if (raw) {
    try { lines = JSON.parse(raw) || []; } catch (e) { lines = []; }
  } else {
    const plain = localStorage.getItem("lyrics") || "";
    lines = plain.trim() ? plain.split("\n").map((t) => ({ t: null, text: t })) : [];
  }
  synced = lines.some((l) => typeof l.t === "number");
  renderLyrics();
}
function saveLyrics() {
  localStorage.setItem("lyricsData", JSON.stringify(lines));
}
function setPlainLyrics(text) {
  lines = text.split("\n").map((t) => ({ t: null, text: t }));
  synced = false; saveLyrics(); renderLyrics();
}
function renderLyrics() {
  const v = $("lyricsView");
  if (!lines.length) {
    v.innerHTML = '<p class="lyrics-empty">Aún no hay letra. Toca <strong>Editar</strong> para pegarla, o sube un archivo <strong>.lrc</strong>.</p>';
    return;
  }
  v.innerHTML = "";
  lines.forEach((l, i) => {
    const d = document.createElement("div");
    d.className = "lyrics-line"; d.dataset.i = i;
    d.textContent = l.text || "\u00A0";
    if (synced && typeof l.t === "number") d.onclick = () => seekTo(l.t);
    v.appendChild(d);
  });
  activeIdx = -1;
}
function followLyrics(pos) {
  if (!synced || !lines.length) return;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (typeof lines[i].t === "number" && lines[i].t <= pos + 0.05) idx = i; else if (typeof lines[i].t === "number") break;
  }
  if (idx === activeIdx) return;
  activeIdx = idx;
  const v = $("lyricsView");
  const els = v.querySelectorAll(".lyrics-line");
  els.forEach((el, i) => {
    el.classList.toggle("active", i === idx);
    el.classList.toggle("done", i < idx);
  });
  if (idx >= 0 && els[idx]) {
    const el = els[idx];
    v.scrollTop = el.offsetTop - v.clientHeight / 2 + el.clientHeight / 2;
  }
}
function parseLRC(text) {
  const out = [];
  const re = /\[(\d+):(\d+)(?:[.:](\d+))?\]/g;
  text.split("\n").forEach((line) => {
    let m, times = [];
    re.lastIndex = 0;
    while ((m = re.exec(line))) {
      const mm = +m[1], ss = +m[2], cs = m[3] ? +("0." + m[3]) : 0;
      times.push(mm * 60 + ss + cs);
    }
    const txt = line.replace(re, "").trim();
    if (times.length) times.forEach((t) => out.push({ t, text: txt }));
    else if (txt) out.push({ t: null, text: txt });
  });
  out.sort((a, b) => (a.t ?? 1e9) - (b.t ?? 1e9));
  return out;
}
function toLRC() {
  return lines.map((l) => {
    if (typeof l.t !== "number") return l.text;
    const m = Math.floor(l.t / 60), s = (l.t % 60).toFixed(2).padStart(5, "0");
    return "[" + String(m).padStart(2, "0") + ":" + s + "]" + l.text;
  }).join("\n");
}

/* ---- sincronización manual ---- */
let syncMode = false, syncIdx = 0;
function startSync() {
  if (!lines.length) { toast("Primero guarda la letra (botón Editar)."); return; }
  if (!player || !player.buffer) { toast("Carga la canción primero."); return; }
  syncMode = true; syncIdx = 0;
  lines.forEach((l) => (l.t = null)); synced = false;
  renderLyrics();
  $("syncBar").hidden = false;
  $("syncCurrent").textContent = lines[0].text || "—";
  seekTo(0); startPlayback(true);
}
function syncTap() {
  if (!syncMode) return;
  if (syncIdx < lines.length) {
    lines[syncIdx].t = currentPos();
    const v = $("lyricsView");
    const els = v.querySelectorAll(".lyrics-line");
    if (els[syncIdx]) { els[syncIdx].classList.add("done"); v.scrollTop = els[syncIdx].offsetTop - v.clientHeight / 2; }
    syncIdx++;
  }
  $("syncCurrent").textContent = syncIdx < lines.length ? lines[syncIdx].text : "¡Última! Toca Guardar";
  if (syncIdx >= lines.length) { /* listo */ }
}
function endSync(save) {
  syncMode = false; pausePlayback(); offset = 0;
  $("syncBar").hidden = true;
  if (save) {
    synced = lines.some((l) => typeof l.t === "number");
    saveLyrics(); toast("Letra sincronizada ✓");
  } else {
    loadLyrics(); // recarga lo anterior
  }
  renderLyrics(); updateUI();
}

/* ---------- arranque ---------- */
async function init() {
  // restaurar tono guardado
  const savedPitch = Number(localStorage.getItem("pitch") || "0");
  applyPitch(savedPitch);
  // restaurar letra
  loadLyrics();
  // restaurar voz original
  vocalLevel = Number(localStorage.getItem("vocalLevel") || "1");
  $("voiceLevel").value = Math.round(vocalLevel * 100);
  $("voiceVal").textContent = Math.round(vocalLevel * 100) + "%";
  // restaurar canción
  try {
    const saved = await kvGet("song");
    if (saved && saved.blob) {
      $("songName").textContent = saved.name || "Canción guardada";
      $("songHint").textContent = "Toca ▶ para empezar";
      $("loadCard").classList.add("loaded");
      // cargar el buffer requiere un gesto; lo dejamos listo al primer toque de play
      pendingSong = saved;
      $("playBtn").disabled = false;
      $("recBtn").disabled = false;
    }
  } catch (e) {}
  await renderRecordings();

  // eventos
  $("fileInput").addEventListener("change", async (e) => {
    const f = e.target.files[0]; if (!f) return;
    toast("Cargando canción…");
    try {
      await loadAudioFromBlob(f, f.name.replace(/\.[^.]+$/, ""));
      await kvSet("song", { blob: f, name: f.name.replace(/\.[^.]+$/, "") });
      pendingSong = null;
      toast("Canción lista ✓");
    } catch (err) { toast("No se pudo leer ese archivo de audio."); }
  });

  $("playBtn").addEventListener("click", async () => {
    if (pendingSong) { // primera reproducción de una canción guardada
      toast("Preparando…");
      await loadAudioFromBlob(pendingSong.blob, pendingSong.name);
      pendingSong = null;
    }
    togglePlay();
  });

  $("seek").addEventListener("input", (e) => {
    if (!duration) return;
    seekTo((Number(e.target.value) / 1000) * duration);
  });

  $("pitchSlider").addEventListener("input", (e) => setPitch(Number(e.target.value)));
  $("pitchUp").addEventListener("click", () => setPitch(semitones + 1));
  $("pitchDown").addEventListener("click", () => setPitch(semitones - 1));
  $("resetPitch").addEventListener("click", () => setPitch(0));

  $("recBtn").addEventListener("click", async () => {
    if (pendingSong) { await loadAudioFromBlob(pendingSong.blob, pendingSong.name); pendingSong = null; }
    if (recorder && recorder.state === "recording") stopRecording();
    else startRecording();
  });

  // letra
  $("editLyricsBtn").addEventListener("click", () => {
    $("lyricsArea").value = lines.map((l) => l.text).join("\n");
    $("lyricsView").hidden = true; $("lyricsEdit").hidden = false;
  });
  $("cancelLyricsBtn").addEventListener("click", () => {
    $("lyricsEdit").hidden = true; $("lyricsView").hidden = false;
  });
  $("saveLyricsBtn").addEventListener("click", () => {
    setPlainLyrics($("lyricsArea").value);
    $("lyricsEdit").hidden = true; $("lyricsView").hidden = false;
    toast("Letra guardada ✓");
  });
  $("lrcInput").addEventListener("change", async (e) => {
    const f = e.target.files[0]; if (!f) return;
    const txt = await f.text();
    lines = parseLRC(txt);
    synced = lines.some((l) => typeof l.t === "number");
    saveLyrics(); renderLyrics();
    $("lyricsEdit").hidden = true; $("lyricsView").hidden = false;
    toast(synced ? "Letra sincronizada cargada ✓" : "Letra cargada ✓");
  });

  // sincronización manual
  $("syncBtn").addEventListener("click", async () => {
    if (pendingSong) { await loadAudioFromBlob(pendingSong.blob, pendingSong.name); pendingSong = null; }
    startSync();
  });
  $("syncTap").addEventListener("click", syncTap);
  $("syncSave").addEventListener("click", () => endSync(true));
  $("syncCancel").addEventListener("click", () => endSync(false));

  // voz original
  $("voiceLevel").addEventListener("input", (e) => {
    $("voiceVal").textContent = e.target.value + "%";
  });
  $("voiceLevel").addEventListener("change", (e) => {
    if (!rawCenter && !pendingSong) { toast("Carga una canción primero."); return; }
    if (!isStereoSong && rawCenter) toast("Esta canción es mono: no se puede separar la voz.");
    setVocalLevel(Number(e.target.value) / 100);
  });

  // autotune
  tuneStrength = Number(localStorage.getItem("tuneStrength") || "85") / 100;
  $("tuneStrength").value = Math.round(tuneStrength * 100);
  $("tuneStrengthVal").textContent = Math.round(tuneStrength * 100) + "%";
  tuneEnabled = localStorage.getItem("tuneOn") === "1";
  $("tuneSwitch").setAttribute("aria-checked", String(tuneEnabled));

  $("tuneSwitch").addEventListener("click", async () => {
    tuneEnabled = !tuneEnabled;
    $("tuneSwitch").setAttribute("aria-checked", String(tuneEnabled));
    localStorage.setItem("tuneOn", tuneEnabled ? "1" : "0");
    if (tuneEnabled) { await Tone.start(); buildGraph(); await ensureAutotune(); }
    sendTune();
  });
  $("tuneStrength").addEventListener("input", (e) => {
    tuneStrength = Number(e.target.value) / 100;
    $("tuneStrengthVal").textContent = e.target.value + "%";
    localStorage.setItem("tuneStrength", e.target.value);
    sendTune();
  });
  $("monitorChk").addEventListener("change", (e) => {
    monitorOn = e.target.checked;
    applyMonitor();
    if (monitorOn) toast("Mejor con auriculares, o habrá acople.");
  });

  updatePlayIcon();
}
let pendingSong = null;
function setPitch(st) {
  applyPitch(st);
  localStorage.setItem("pitch", String(semitones));
}

init();

/* ---------- cielo de luciérnagas (fondo) ---------- */
(function sky() {
  const c = $("sky"), x = c.getContext("2d");
  let w, h, dots = [];
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  function resize() {
    w = c.width = innerWidth * devicePixelRatio;
    h = c.height = innerHeight * devicePixelRatio;
    const n = Math.min(40, Math.floor(innerWidth / 14));
    dots = Array.from({ length: n }, () => ({
      x: Math.random() * w, y: Math.random() * h,
      r: (Math.random() * 1.6 + 0.6) * devicePixelRatio,
      a: Math.random(), sp: Math.random() * 0.012 + 0.004,
      vx: (Math.random() - .5) * 0.15 * devicePixelRatio,
      vy: (Math.random() - .5) * 0.15 * devicePixelRatio,
    }));
  }
  function draw() {
    x.clearRect(0, 0, w, h);
    for (const d of dots) {
      d.a += d.sp; const al = (Math.sin(d.a) + 1) / 2;
      d.x += d.vx; d.y += d.vy;
      if (d.x < 0) d.x = w; if (d.x > w) d.x = 0;
      if (d.y < 0) d.y = h; if (d.y > h) d.y = 0;
      const g = x.createRadialGradient(d.x, d.y, 0, d.x, d.y, d.r * 6);
      g.addColorStop(0, "rgba(255,236,170," + (0.85 * al) + ")");
      g.addColorStop(1, "rgba(255,215,106,0)");
      x.fillStyle = g;
      x.beginPath(); x.arc(d.x, d.y, d.r * 6, 0, 7); x.fill();
    }
    if (!reduce) requestAnimationFrame(draw);
  }
  addEventListener("resize", resize); resize();
  if (reduce) { draw(); } else draw();
})();

/* ---------- service worker ---------- */
if ("serviceWorker" in navigator) {
  addEventListener("load", () => navigator.serviceWorker.register("./service-worker.js").catch(() => {}));
}
