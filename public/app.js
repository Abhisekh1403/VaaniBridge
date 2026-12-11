import { Room, RoomEvent, Track, DisconnectReason } from "/vendor/livekit-client-2.26.3.esm.js";

const $ = (id) => document.getElementById(id);
const TOPIC = "vb";
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const fmtSec = (ms) => (ms == null || !Number.isFinite(ms) ? "—" : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`);
const DIR_LABEL = { "hi>en": "Hindi → English", "en>hi": "English → Hindi" };

const els = {
  pill: $("conn-pill"),
  pillText: $("conn-text"),
  alerts: $("alerts"),
  voice: $("voice-sel"),
  speak: $("speak-chk"),
  servicesSum: $("services-sum"),
  servicesList: $("services-list"),
  convo: $("convo"),
  empty: $("empty-state"),
  rows: $("rows"),
  liveRow: $("live-row"),
  liveText: $("live-text"),
  vad: $("vad-state"),
  timer: $("rec-timer"),
  mic: $("rec-btn"),
  typeForm: $("type-form"),
  typeInput: $("type-input"),
};

const prefs = Object.assign({ speak: true, voice: null }, JSON.parse(localStorage.getItem("vb-prefs") || "{}"));
const savePrefs = () => localStorage.setItem("vb-prefs", JSON.stringify(prefs));

function setPill(state, text) {
  els.pill.dataset.state = state;
  els.pillText.textContent = text;
}
function setVad(state, text) {
  els.vad.dataset.state = state;
  els.vad.textContent = text;
}

// ---------------------------------------------------------------- views
const views = [
  ["nav-live", "view-live"],
  ["nav-guide", "view-guide"],
];
for (const [btnId, viewId] of views) {
  $(btnId).addEventListener("click", () => {
    for (const [b, v] of views) {
      $(b).classList.toggle("active", b === btnId);
      $(b).toggleAttribute("aria-current", b === btnId);
      $(v).classList.toggle("hidden", v !== viewId);
    }
  });
}

// ---------------------------------------------------------------- alerts (credit, quota, keys)
const shownAlerts = new Map();

function alertKey(a) {
  return `${a.service}|${a.code}|${a.message}`;
}

function showAlert(a) {
  if (!a || a.level === "ok") return;
  const key = alertKey(a);
  shownAlerts.get(key)?.remove();
  const card = document.createElement("div");
  card.className = "alert";
  card.dataset.level = a.level;
  card.setAttribute("role", a.level === "error" ? "alert" : "status");
  const svc = document.createElement("strong");
  svc.className = "alert-svc";
  svc.textContent = a.service;
  const msg = document.createElement("span");
  msg.className = "alert-msg";
  msg.textContent = a.message;
  card.append(svc, msg);
  if (a.hint) {
    const hint = document.createElement("span");
    hint.className = "alert-hint";
    hint.textContent = a.hint;
    card.append(hint);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "alert-close";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.addEventListener("click", () => {
    card.remove();
    shownAlerts.delete(key);
  });
  card.append(close);
  els.alerts.prepend(card);
  shownAlerts.set(key, card);
  if (a.level === "warning") {
    setTimeout(() => {
      if (shownAlerts.get(key) === card) {
        card.remove();
        shownAlerts.delete(key);
      }
    }, 30000);
  }
}

function clearAlerts(service) {
  for (const [key, card] of shownAlerts) {
    if (!service || key.startsWith(`${service}|`)) {
      card.remove();
      shownAlerts.delete(key);
    }
  }
}

function renderServices(alerts) {
  els.servicesList.replaceChildren(
    ...alerts.map((a) => {
      const li = document.createElement("li");
      li.dataset.level = a.level;
      const svc = document.createElement("strong");
      svc.textContent = a.service;
      const msg = document.createElement("span");
      msg.textContent = a.message + (a.hint && a.level !== "ok" ? ` ${a.hint}` : "");
      li.append(svc, msg);
      return li;
    })
  );
  const errors = alerts.filter((a) => a.level === "error").length;
  const warnings = alerts.filter((a) => a.level === "warning").length;
  els.servicesSum.textContent = errors
    ? `Services: ${errors} problem${errors > 1 ? "s" : ""}`
    : warnings
      ? `Services: ${warnings} warning${warnings > 1 ? "s" : ""}`
      : "Services: all good";
  $("services").dataset.level = errors ? "error" : warnings ? "warning" : "ok";
}

async function checkServices(force = false) {
  if (!room) setPill("busy", "Checking services…");
  try {
    const res = await fetch(`/api/status${force ? "?force=true" : ""}`);
    const data = await res.json();
    renderServices(data.alerts);
    for (const service of new Set(data.alerts.map((a) => a.service))) clearAlerts(service);
    data.alerts.forEach(showAlert);
    if (!room) setPill(data.ok ? "idle" : "error", data.ok ? "Ready" : "Needs setup");
    return data.ok;
  } catch {
    if (!room) setPill("error", "Server unreachable");
    return false;
  }
}

$("recheck-btn").addEventListener("click", () => checkServices(true));

// ---------------------------------------------------------------- settings
const cfg = await (await fetch("/api/config")).json();
for (const v of cfg.voices) {
  const opt = document.createElement("option");
  opt.value = v.id;
  opt.textContent = `${v.gender === "male" ? "Male" : "Female"}: ${v.hindi_label} for Hindi, ${v.label} for English`;
  els.voice.append(opt);
}
els.voice.value = cfg.voices.some((v) => v.id === prefs.voice) ? prefs.voice : cfg.defaultVoice;
els.speak.checked = prefs.speak;

function sendPrefs() {
  prefs.voice = els.voice.value;
  prefs.speak = els.speak.checked;
  savePrefs();
  send({ t: "prefs", voice: prefs.voice, speak: prefs.speak });
}
els.voice.addEventListener("change", sendPrefs);
els.speak.addEventListener("change", sendPrefs);

// ---------------------------------------------------------------- conversation rows
const rows = new Map();
const e2eHistory = [];

function scrollToBottom() {
  requestAnimationFrame(() => {
    els.convo.scrollTop = els.convo.scrollHeight;
  });
}

function createRow(id, text, dir, typed) {
  els.empty.classList.add("hidden");
  const li = document.createElement("li");
  li.className = "row";
  li.dataset.stage = "translating";
  li.dataset.dir = dir;

  const src = document.createElement("div");
  src.className = "cell src";
  const srcP = document.createElement("p");
  srcP.className = "utt-text";
  srcP.lang = dir === "hi>en" ? "hi" : "en";
  srcP.textContent = text;
  const meta = document.createElement("div");
  meta.className = "utt-meta";
  meta.textContent = (DIR_LABEL[dir] || "") + (typed ? " · typed" : "");
  src.append(srcP, meta);

  const knotCol = document.createElement("div");
  knotCol.className = "knot-col";
  const knot = document.createElement("span");
  knot.className = "knot";
  const knotTime = document.createElement("span");
  knotTime.className = "knot-time";
  knotCol.append(knot, knotTime);

  const tgt = document.createElement("div");
  tgt.className = "cell tgt";
  const tgtP = document.createElement("p");
  tgtP.className = "utt-text";
  tgtP.lang = dir === "hi>en" ? "en" : "hi-Latn";
  tgt.append(tgtP);

  li.append(src, knotCol, tgt);
  els.rows.append(li);
  const row = { id, li, tgtP, knotTime, meta, metaBase: meta.textContent, text: "" };
  rows.set(id, row);
  scrollToBottom();
  return row;
}

// Append streamed translation tokens; each new word fades in.
function appendTranslation(row, delta) {
  row.text += delta;
  const words = row.text.trimStart().split(/\s+/).filter(Boolean);
  const shown = row.shown || 0; // words already on screen keep their spans (no re-animation)
  const spans = row.tgtP.querySelectorAll(".w");
  // the last word may have grown ("pahun" + "ch"): update it in place
  if (spans.length && words[spans.length - 1] !== undefined) spans[spans.length - 1].textContent = words[spans.length - 1];
  for (let i = shown; i < words.length; i++) {
    if (i < spans.length) continue;
    if (i > 0) row.tgtP.append(" ");
    const span = document.createElement("span");
    span.className = reducedMotion ? "w" : "w fresh";
    span.textContent = words[i];
    row.tgtP.append(span);
  }
  row.shown = words.length;
  scrollToBottom();
}

function setStage(row, stage) {
  if (row) row.li.dataset.stage = stage;
}

function recordE2e(row, ms) {
  if (ms == null || ms <= 0) return;
  row.knotTime.textContent = fmtSec(ms);
  $("m-e2e").textContent = fmtSec(ms);
  e2eHistory.push(ms);
  const sorted = [...e2eHistory].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  $("m-e2e-sub").textContent = `median ${fmtSec(median)} over ${sorted.length} phrase${sorted.length === 1 ? "" : "s"}`;
}

let lastLiveWords = [];
function renderLive(text) {
  const has = Boolean(text);
  els.liveRow.classList.toggle("hidden", !room || (!has && els.vad.dataset.state !== "speech"));
  if (has) els.empty.classList.add("hidden");
  const words = (text || "").split(/\s+/).filter(Boolean);
  const frag = document.createDocumentFragment();
  words.forEach((w, i) => {
    const s = document.createElement("span");
    s.textContent = w + (i < words.length - 1 ? " " : "");
    if (lastLiveWords[i] !== w && !reducedMotion) s.className = "fresh";
    frag.append(s);
  });
  lastLiveWords = words;
  els.liveText.replaceChildren(frag);
  if (has) scrollToBottom();
}

$("clear-btn").addEventListener("click", () => {
  rows.clear();
  els.rows.replaceChildren();
  e2eHistory.length = 0;
  for (const id of ["m-first", "m-tr", "m-model", "m-e2e"]) $(id).textContent = "—";
  $("m-e2e-sub").textContent = "median —";
  els.empty.classList.toggle("hidden", Boolean(room));
});

// ---------------------------------------------------------------- the room
let room = null;
let joinTimer = null;
let clock = null;
const levels = { mic: 0, out: 0 };
const meters = { ctx: null, mic: null, out: null };

function send(msg) {
  if (!room || room.state !== "connected") return;
  const data = new TextEncoder().encode(JSON.stringify(msg));
  room.localParticipant.publishData(data, { reliable: true, topic: TOPIC }).catch(() => {});
}

function meter(track) {
  meters.ctx ??= new AudioContext();
  meters.ctx.resume();
  const src = meters.ctx.createMediaStreamSource(new MediaStream([track]));
  const analyser = meters.ctx.createAnalyser();
  analyser.fftSize = 1024;
  src.connect(analyser);
  return { analyser, buf: new Float32Array(analyser.fftSize), src };
}

function readLevel(m) {
  if (!m) return 0;
  m.analyser.getFloatTimeDomainData(m.buf);
  let sum = 0;
  for (let i = 0; i < m.buf.length; i += 2) sum += m.buf[i] * m.buf[i];
  return Math.min(1, Math.sqrt(sum / (m.buf.length / 2)) * 5);
}

function onPacket(msg) {
  switch (msg.t) {
    case "ready":
      clearTimeout(joinTimer);
      setPill("live", "Interpreting");
      setVad("listening", "Listening");
      els.typeInput.disabled = false;
      els.typeForm.querySelector("button").disabled = false;
      els.mic.dataset.busy = "false";
      if (msg.voice && els.voice.value !== msg.voice) els.voice.value = msg.voice;
      break;
    case "live":
      renderLive(msg.text);
      break;
    case "vad":
      if (msg.state === "speaking") setVad("speech", "Hearing you");
      else setVad("listening", "Listening");
      renderLive(els.liveText.textContent);
      break;
    case "turn":
      lastLiveWords = [];
      els.liveText.replaceChildren();
      els.liveRow.classList.add("hidden");
      createRow(msg.id, msg.text, msg.dir, msg.typed);
      break;
    case "tr": {
      const row = rows.get(msg.id);
      if (row) appendTranslation(row, msg.delta);
      break;
    }
    case "tr_done": {
      const row = rows.get(msg.id);
      if (row) {
        row.tgtP.title = msg.text;
        if (row.li.dataset.stage === "translating") setStage(row, prefs.speak ? "queued" : "text-only");
      }
      $("m-first").textContent = fmtSec(msg.sinceSpeechEndMs);
      $("m-tr").textContent = fmtSec(msg.totalMs);
      $("m-model").textContent = msg.model || "—";
      break;
    }
    case "tr_fail": {
      const row = rows.get(msg.id);
      if (row) {
        row.li.classList.add("row-error");
        row.tgtP.textContent = msg.message || "Translation failed.";
        setStage(row, "done");
      }
      break;
    }
    case "say": {
      const row = rows.get(msg.id);
      if (msg.state === "start") {
        setStage(row, "speaking");
        if (row) recordE2e(row, msg.mouthToEarMs);
        setVad("voice", "Interpreter speaking");
      } else {
        setStage(row, "done");
        if (els.vad.dataset.state === "voice") setVad("listening", "Listening");
      }
      break;
    }
    case "voice": {
      const row = rows.get(msg.id);
      if (row) {
        row.meta.textContent = `${row.metaBase} · voice: ${msg.voice} (${msg.engine}${msg.fallback ? ", fallback" : ""})`;
        row.li.classList.toggle("voice-fallback", Boolean(msg.fallback));
      }
      break;
    }
    case "alert":
      showAlert(msg);
      break;
    case "closed":
      if (room) showAlert({ service: "Interpreter", level: "warning", code: "closed", message: "The interpreter ended the session.", hint: "Press the mic to start a new one." });
      break;
  }
}

async function start() {
  els.mic.dataset.busy = "true";
  setPill("busy", "Connecting…");
  let session;
  try {
    const res = await fetch("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: els.voice.value, speak: els.speak.checked }),
    });
    session = await res.json();
    if (!res.ok) {
      (session.alerts || []).forEach(showAlert);
      throw new Error("session");
    }
  } catch {
    els.mic.dataset.busy = "false";
    setPill("error", "Can't start");
    return;
  }

  room = new Room({
    adaptiveStream: false,
    dynacast: false,
    audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });

  room
    .on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
      if (topic !== TOPIC) return;
      try {
        onPacket(JSON.parse(new TextDecoder().decode(payload)));
      } catch {}
    })
    .on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind !== Track.Kind.Audio) return;
      const el = track.attach();
      el.dataset.vb = "voice";
      document.body.append(el);
      meters.out = meter(track.mediaStreamTrack);
    })
    .on(RoomEvent.TrackUnsubscribed, (track) => {
      track.detach().forEach((el) => el.remove());
    })
    .on(RoomEvent.AudioPlaybackStatusChanged, () => {
      if (!room.canPlaybackAudio) {
        showAlert({ service: "Browser", level: "warning", code: "autoplay", message: "Your browser blocked the interpreter's voice.", hint: "Click anywhere on the page to allow sound." });
        document.addEventListener("click", () => room?.startAudio(), { once: true });
      }
    })
    .on(RoomEvent.ParticipantDisconnected, (p) => {
      if (p.isAgent && room) {
        showAlert({ service: "Interpreter", level: "error", code: "left", message: "The interpreter left the room.", hint: "Check the worker's terminal for the reason, then press the mic again." });
        setPill("error", "Interpreter left");
      }
    })
    .on(RoomEvent.MediaDevicesError, (err) => {
      showAlert({ service: "Microphone", level: "error", code: err.name, message: `The microphone couldn't start: ${err.message}`, hint: "Allow microphone access for this site and check no other app is using it." });
    })
    .on(RoomEvent.Disconnected, (reason) => {
      if (reason !== DisconnectReason.CLIENT_INITIATED && room) {
        showAlert({ service: "LiveKit Cloud", level: "error", code: reason, message: `The connection closed (${DisconnectReason[reason] ?? reason}).`, hint: "If this repeats, check your LiveKit Cloud usage and quota." });
      }
      teardown(reason === DisconnectReason.CLIENT_INITIATED ? "Ready" : "Disconnected");
    });

  try {
    await room.connect(session.url, session.token);
  } catch (err) {
    const text = String(err?.message || err);
    const quota = /quota|limit|429|exceeded/i.test(text);
    const auth = /401|403|unauthori|invalid/i.test(text);
    showAlert({
      service: "LiveKit Cloud",
      level: "error",
      code: quota ? 429 : auth ? 401 : "connect",
      message: quota ? "LiveKit Cloud refused the connection: the project's quota is used up." : auth ? "LiveKit Cloud rejected the access token." : `Couldn't connect to LiveKit Cloud: ${text}`,
      hint: quota ? "Check usage at cloud.livekit.io or wait for the monthly reset." : auth ? "Check LIVEKIT_API_KEY and LIVEKIT_API_SECRET in .env." : "Check LIVEKIT_URL in .env and your internet connection.",
    });
    teardown("Can't connect", "error");
    return;
  }

  try {
    await room.localParticipant.setMicrophoneEnabled(true);
    const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    if (pub?.track) meters.mic = meter(pub.track.mediaStreamTrack);
  } catch (err) {
    showAlert({ service: "Microphone", level: "error", code: err?.name, message: `The microphone couldn't start: ${err?.message || err}`, hint: "Allow microphone access for this site. You can still type below." });
  }

  els.mic.setAttribute("aria-pressed", "true");
  els.mic.setAttribute("aria-label", "Stop interpreting");
  els.empty.classList.add("hidden");
  setPill("busy", "Waiting for the interpreter…");
  setVad("idle", "Interpreter joining…");
  const startedAt = Date.now();
  clock = setInterval(() => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    els.timer.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }, 500);
  joinTimer = setTimeout(() => {
    showAlert({
      service: "Interpreter",
      level: "error",
      code: "no-agent",
      message: "The interpreter didn't join within 20 seconds.",
      hint: "Make sure the worker is running (python app.py shows 'registered worker'), and that your LiveKit Cloud project still has agent minutes.",
    });
    setPill("error", "No interpreter");
    els.mic.dataset.busy = "false";
  }, 20000);
}

function teardown(pillText = "Ready", pillState = "idle") {
  clearTimeout(joinTimer);
  clearInterval(clock);
  const r = room;
  room = null;
  if (r) r.disconnect().catch(() => {});
  document.querySelectorAll("[data-vb=voice]").forEach((el) => el.remove());
  meters.mic?.src.disconnect();
  meters.out?.src.disconnect();
  meters.mic = meters.out = null;
  els.mic.setAttribute("aria-pressed", "false");
  els.mic.setAttribute("aria-label", "Start interpreting");
  els.mic.dataset.busy = "false";
  els.typeInput.disabled = true;
  els.typeForm.querySelector("button").disabled = true;
  els.liveRow.classList.add("hidden");
  setVad("idle", "Mic off");
  setPill(pillState, pillText);
  if (!rows.size) els.empty.classList.remove("hidden");
}

els.mic.addEventListener("click", () => {
  if (els.mic.dataset.busy === "true" && !room) return;
  if (room) teardown();
  else start();
});

els.typeForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = els.typeInput.value.trim();
  if (!text || !room) return;
  send({ t: "text", text });
  els.typeInput.value = "";
});

document.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat) return;
  const tag = document.activeElement?.tagName;
  if (["INPUT", "SELECT", "TEXTAREA", "BUTTON", "SUMMARY"].includes(tag)) return;
  if ($("view-live").classList.contains("hidden")) return;
  e.preventDefault();
  els.mic.click();
});

window.addEventListener("beforeunload", () => room?.disconnect());

// ---------------------------------------------------------------- the loom (visualizer)
// Your voice is woven in from the left toward the mic; the interpreter's voice leaves to the right.
const canvas = $("loom-canvas");
const g = canvas.getContext("2d");
const HISTORY = 160;
const micHist = new Float32Array(HISTORY);
const outHist = new Float32Array(HISTORY);
let phase = 0;

function resizeCanvas() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(canvas.clientWidth * dpr);
  canvas.height = Math.round(canvas.clientHeight * dpr);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
}
new ResizeObserver(resizeCanvas).observe(canvas);

function strand(x0, x1, hist, color, newestAtStart, h, offset, alpha) {
  const mid = h / 2;
  const span = x1 - x0;
  g.beginPath();
  for (let px = 0; px <= span; px += 3) {
    const f = px / span;
    const idx = Math.min(HISTORY - 1, Math.floor((newestAtStart ? f : 1 - f) * (HISTORY - 1)));
    const env = 0.04 + hist[HISTORY - 1 - idx] * 0.9;
    const taper = Math.sin(Math.PI * Math.min(1, f * 1.15)) ** 0.6;
    const y = mid + Math.sin(px * 0.045 + phase + offset) * env * mid * 0.85 * taper;
    px === 0 ? g.moveTo(x0 + px, y) : g.lineTo(x0 + px, y);
  }
  g.strokeStyle = color;
  g.globalAlpha = alpha;
  g.lineWidth = 1.6;
  g.stroke();
  g.globalAlpha = 1;
}

function drawLoom() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  levels.mic = Math.max(readLevel(meters.mic), levels.mic * 0.88);
  levels.out = Math.max(readLevel(meters.out), levels.out * 0.88);
  micHist.copyWithin(0, 1);
  micHist[HISTORY - 1] = levels.mic;
  outHist.copyWithin(0, 1);
  outHist[HISTORY - 1] = levels.out;
  if (!reducedMotion) phase += 0.06 + levels.mic * 0.08 + levels.out * 0.08;

  document.documentElement.style.setProperty("--speak-level", levels.mic.toFixed(3));
  document.documentElement.style.setProperty("--voice-level", levels.out.toFixed(3));

  g.clearRect(0, 0, w, h);
  const gap = 62;
  const cx = w / 2;
  for (let k = 0; k < 3; k++) {
    strand(0, cx - gap, micHist, "#F5B841", true, h, k * 2.1, 0.75 - k * 0.2);
    strand(cx + gap, w, outHist, "#5FE0C8", false, h, k * 2.1 + 1, 0.75 - k * 0.2);
  }
  requestAnimationFrame(drawLoom);
}
requestAnimationFrame(drawLoom);

// Handy in DevTools: vaanibridge.onPacket({t: "alert", ...}) replays what the agent would send.
window.vaanibridge = { onPacket, showAlert };

checkServices();
