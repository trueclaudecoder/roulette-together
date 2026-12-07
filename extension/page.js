/*
 * Вместе в рулетке — скрипт страницы (прототип).
 * Запускается в JS-мире самой страницы до её скриптов (document_start).
 *
 * Когда групповой режим включён:
 *  1. Сайт просит камеру и микрофон и получает вместо них сетку «ведущий + друзья» и общий звук.
 *  2. Друзья подключаются к ведущему по WebRTC; сигнальный сервер — бесплатный облачный PeerJS.
 *  3. Видео и звук собеседника пересылаются друзьям, в углу — мини-окно «что видит собеседник».
 * Когда режим выключен, скрипт возвращает браузеру обычную камеру и больше ничего не делает.
 */
(() => {
  'use strict';

  const md = navigator.mediaDevices;
  if (!md || typeof md.getUserMedia !== 'function') return;
  const realGetUserMedia = md.getUserMedia.bind(md);
  const ownBefore = Object.getOwnPropertyDescriptor(md, 'getUserMedia');

  // Keep these in sync with friend.html.
  const SIGNAL_URL = 'wss://0.peerjs.com:443/peerjs';
  const SIGNAL_KEY = 'peerjs';
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    {
      urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'],
      username: 'peerjs',
      credential: 'peerjsp',
    },
  ];

  const MAX_FRIENDS = 8;  // 9 people in the grid, 3×3
  // What the partner sees: bigger than a usual camera so faces stay large in a 3×3 grid.
  const GRID_W = 960;
  const GRID_H = 720;
  // What friends see: the partner plus a small copy of the grid.
  const VIEW_W = 640;
  const VIEW_H = 480;
  const FPS = 30;
  // Total upload the host spends on sending the partner to friends, split between them.
  const VIEW_BUDGET_BPS = 2500000;
  const VIEW_MIN_BPS = 250000;
  const VIEW_MAX_BPS = 1000000;
  const TO_PAGE = 'rtg:to-page';
  const TO_BRIDGE = 'rtg:to-bridge';

  const state = {
    configured: false,
    enabled: false,
    room: '',
    signal: 'off',
    friends: new Map(),
  };

  // ---------- settings from the extension (bridge.js) ----------

  let resolveConfig;
  const configReady = new Promise((resolve) => { resolveConfig = resolve; });
  const waitConfig = () =>
    Promise.race([configReady, new Promise((resolve) => setTimeout(() => resolve(null), 3000))]);

  function applyConfig(cfg) {
    if (state.configured || !cfg) return;
    state.configured = true;
    state.enabled = !!cfg.enabled;
    state.room = String(cfg.room || '');
    if (state.enabled && state.room) {
      initMedia();
      startSignal();
    } else {
      state.enabled = false;
      // Group mode is off: put back exactly what was there before us.
      if (ownBefore) Object.defineProperty(md, 'getUserMedia', ownBefore);
      else delete md.getUserMedia;
    }
    resolveConfig(cfg);
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.channel !== TO_PAGE) return;
    const m = e.data;
    if (m.type === 'config') applyConfig(m.config);
    else if (m.type === 'getState') {
      window.postMessage({ channel: TO_BRIDGE, type: 'state', id: m.id, state: snapshot() }, location.origin);
    } else if (m.type === 'kick') removeFriend(m.friendId, 'kicked');
  });
  window.postMessage({ channel: TO_BRIDGE, type: 'hello' }, location.origin);

  // ---------- camera/mic the site receives ----------

  md.getUserMedia = async function getUserMedia(constraints) {
    const cfg = await waitConfig();
    const wantsMedia = !!constraints && typeof constraints === 'object' && !!(constraints.video || constraints.audio);
    if (!cfg || !state.enabled || !ac || !wantsMedia) return realGetUserMedia(constraints);

    // Open the host's real devices with exactly what the site asked for (its chosen camera/mic).
    const real = await realGetUserMedia(constraints);
    useHostStream(real);

    const out = new MediaStream();
    if (constraints.video) out.addTrack(handOut(grid.track.clone()));
    if (constraints.audio) out.addTrack(handOut(toPartner.stream.getAudioTracks()[0].clone()));
    return out;
  };

  // ---------- media engine ----------

  let ac = null;          // AudioContext
  let toPartner = null;   // what the partner hears: host mic + friends
  let grid = null;        // what the partner sees: grid of host + friends
  let view = null;        // what friends see: the partner + a small copy of the grid
  const ownTrackIds = new Set();
  const handedOut = [];   // tracks given to the site
  const host = { videoTrack: null, audioTrack: null, video: null, mic: null };
  const partner = { video: null, audioKey: '', src: null };

  function makeCanvasTrack(w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    const track = canvas.captureStream(FPS).getVideoTracks()[0];
    ownTrackIds.add(track.id);
    return { canvas, ctx, track };
  }

  function initMedia() {
    ac = new AudioContext();
    toPartner = ac.createMediaStreamDestination();
    // Browsers start audio only after a click on the page.
    const resume = () => { if (ac.state !== 'running') ac.resume().catch(() => {}); };
    for (const type of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(type, resume, true);

    grid = makeCanvasTrack(GRID_W, GRID_H);
    view = makeCanvasTrack(VIEW_W, VIEW_H);
    startTicker(() => {
      drawGrid();
      drawView();
    });
    setInterval(() => {
      scanPartner();
      releaseUnusedDevices();
    }, 500);
  }

  function startTicker(fn) {
    // Timers in a worker keep full speed when the tab is in the background.
    try {
      const src = `setInterval(() => postMessage(0), ${Math.round(1000 / FPS)});`;
      const worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      worker.onmessage = fn;
      return;
    } catch (err) {
      // Workers blocked: fall back to a normal timer.
    }
    setInterval(fn, 1000 / FPS);
  }

  function playHidden(stream) {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.srcObject = stream;
    v.play().catch(() => {});
    return v;
  }

  function handOut(track) {
    ownTrackIds.add(track.id);
    handedOut.push(track);
    return track;
  }

  function useHostStream(real) {
    const v = real.getVideoTracks()[0];
    const a = real.getAudioTracks()[0];
    if (v) {
      if (host.videoTrack && host.videoTrack !== v) host.videoTrack.stop();
      if (host.video) host.video.srcObject = null;
      host.videoTrack = v;
      host.video = playHidden(new MediaStream([v]));
    }
    if (a) {
      if (host.audioTrack && host.audioTrack !== a) host.audioTrack.stop();
      if (host.mic) disconnect(host.mic);
      host.audioTrack = a;
      host.mic = ac.createMediaStreamSource(new MediaStream([a]));
      rewireAudio();
    }
  }

  // When the site stops every track it got from us, turn the real camera/mic off too.
  function releaseUnusedDevices() {
    for (let i = handedOut.length - 1; i >= 0; i--) {
      if (handedOut[i].readyState === 'ended') handedOut.splice(i, 1);
    }
    const inUse = (kind) => handedOut.some((t) => t.kind === kind);
    if (host.videoTrack && !inUse('video')) {
      host.videoTrack.stop();
      host.videoTrack = null;
      if (host.video) host.video.srcObject = null;
      host.video = null;
    }
    if (host.audioTrack && !inUse('audio')) {
      host.audioTrack.stop();
      host.audioTrack = null;
      if (host.mic) disconnect(host.mic);
      host.mic = null;
      rewireAudio();
    }
  }

  // ---------- drawing ----------

  // 1 → full frame, 2 → side by side, then rows of ceil(√n) tiles (2×2, 3×2, 3×3);
  // an incomplete last row is centred.
  function layout(n) {
    if (n <= 1) return [[0, 0, GRID_W, GRID_H]];
    if (n === 2) return [[0, 0, GRID_W / 2, GRID_H], [GRID_W / 2, 0, GRID_W / 2, GRID_H]];
    const cols = Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    const w = GRID_W / cols;
    const h = GRID_H / rows;
    const cells = [];
    for (let i = 0; i < n; i++) {
      const row = Math.floor(i / cols);
      const inRow = row === rows - 1 ? n - cols * (rows - 1) : cols;
      const offset = ((cols - inRow) * w) / 2;
      cells.push([offset + (i % cols) * w, row * h, w, h]);
    }
    return cells;
  }

  function drawCover(ctx, v, x, y, w, h) {
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const s = Math.max(w / vw, h / vh);
    const sw = w / s;
    const sh = h / s;
    ctx.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, x, y, w, h);
  }

  function tiles() {
    const list = [];
    if (host.video && host.video.videoWidth) list.push(host.video);
    for (const f of state.friends.values()) {
      if (f.video && f.video.videoWidth) list.push(f.video);
    }
    return list.slice(0, MAX_FRIENDS + 1);
  }

  function drawGrid() {
    const { ctx } = grid;
    const vids = tiles();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, GRID_W, GRID_H);
    const cells = layout(vids.length);
    const gap = vids.length > 1 ? 1 : 0;
    vids.forEach((v, i) => {
      const [x, y, w, h] = cells[i];
      drawCover(ctx, v, x + gap, y + gap, w - 2 * gap, h - 2 * gap);
    });
  }

  function drawView() {
    if (!state.friends.size) return;
    const { ctx } = view;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, VIEW_W, VIEW_H);
    const el = partner.video;
    if (el && el.videoWidth && isShown(el)) {
      // Friends get the partner exactly as blurred as the site shows it to the host.
      ctx.filter = cssFilterChain(el);
      const s = Math.min(VIEW_W / el.videoWidth, VIEW_H / el.videoHeight);
      const w = el.videoWidth * s;
      const h = el.videoHeight * s;
      ctx.drawImage(el, (VIEW_W - w) / 2, (VIEW_H - h) / 2, w, h);
      ctx.filter = 'none';
    } else {
      ctx.fillStyle = '#9a9a9a';
      ctx.font = '24px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Ждём собеседника…', VIEW_W / 2, VIEW_H / 2);
    }
    const iw = 192;
    const ih = 144;
    const ix = VIEW_W - iw - 12;
    const iy = VIEW_H - ih - 12;
    ctx.fillStyle = '#fff';
    ctx.fillRect(ix - 2, iy - 2, iw + 4, ih + 4);
    ctx.drawImage(grid.canvas, ix, iy, iw, ih);
  }

  function isShown(el) {
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({
        opacityProperty: true, visibilityProperty: true, checkOpacity: true, checkVisibilityCSS: true,
      });
    }
    return el.getClientRects().length > 0;
  }

  function cssFilterChain(el) {
    const parts = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const f = getComputedStyle(n).filter;
      if (f && f !== 'none') parts.push(f);
    }
    return parts.length ? parts.join(' ') : 'none';
  }

  // ---------- the partner (whoever the site connected us to) ----------

  function isOwn(stream) {
    return stream.getTracks().some(
      (t) => ownTrackIds.has(t.id) || (t.kind === 'video' && t.label === grid.track.label),
    );
  }

  function scanPartner() {
    let best = null;
    let bestArea = 0;
    const audible = [];
    const muted = [];
    for (const el of document.querySelectorAll('video, audio')) {
      const s = el.srcObject;
      if (!(s instanceof MediaStream) || isOwn(s)) continue;
      const bucket = el.muted || el.volume === 0 ? muted : audible;
      for (const t of s.getAudioTracks()) {
        if (t.readyState === 'live' && !bucket.includes(t)) bucket.push(t);
      }
      if (el.tagName === 'VIDEO' && s.getVideoTracks().some((t) => t.readyState === 'live')) {
        const r = el.getBoundingClientRect();
        const area = Math.max(1, r.width * r.height);
        if (area > bestArea) {
          bestArea = area;
          best = el;
        }
      }
    }
    partner.video = best;

    const audio = audible.length ? audible : muted;
    const key = audio.map((t) => t.id).sort().join(',');
    if (key !== partner.audioKey) {
      partner.audioKey = key;
      if (partner.src) disconnect(partner.src);
      partner.src = audio.length ? ac.createMediaStreamSource(new MediaStream(audio)) : null;
      rewireAudio();
    }
  }

  // ---------- who hears whom ----------
  // Partner hears: host + all friends.  Each friend hears: partner + host + the other friends.
  // Host hears: friends (the partner is played by the site itself).

  function disconnect(node) {
    try { node.disconnect(); } catch (err) { /* already disconnected */ }
  }

  function rewireAudio() {
    if (!ac) return;
    const friends = [...state.friends.values()];
    for (const s of [host.mic, partner.src, ...friends.map((f) => f.src)]) if (s) disconnect(s);

    if (host.mic) {
      host.mic.connect(toPartner);
      for (const f of friends) host.mic.connect(f.mix);
    }
    if (partner.src) {
      for (const f of friends) partner.src.connect(f.mix);
    }
    for (const f of friends) {
      if (!f.src) continue;
      f.src.connect(toPartner);
      f.src.connect(ac.destination);
      for (const o of friends) if (o !== f) f.src.connect(o.mix);
    }
  }

  // ---------- friends ----------
  // The PeerJS cloud server only relays OFFER / ANSWER / CANDIDATE in the PeerJS client's own shape,
  // so control messages (room full, kicked, bye) travel over a WebRTC data channel the friend opens.

  let signal = null;
  const rejecting = new Map(); // friends turned away because the room is full

  function startSignal() {
    state.signal = 'connecting';
    signal = connectSignal('rtg-host-' + state.room, {
      status: (s) => { state.signal = s; },
      message: onSignal,
    });
    window.addEventListener('pagehide', () => {
      for (const f of state.friends.values()) sendControl(f.dc, 'bye');
      signal.close();
    });
  }

  function sendControl(dc, t) {
    if (dc && dc.readyState === 'open') dc.send(JSON.stringify({ t }));
  }

  function sendAnswer(id, connectionId, answer) {
    signal.send('ANSWER', id, { sdp: { type: 'answer', sdp: answer.sdp }, type: 'media', connectionId });
  }

  function sendCandidate(id, connectionId, candidate) {
    signal.send('CANDIDATE', id, { candidate: candidate.toJSON(), type: 'media', connectionId });
  }

  function onSignal(m) {
    const p = m.payload || {};
    if (m.type === 'OFFER') {
      const ok = p.metadata && p.metadata.rtg === 1 && p.sdp && typeof p.sdp.sdp === 'string' && p.connectionId;
      if (ok) acceptFriend(m.src, p);
      return;
    }
    if (m.type === 'CANDIDATE' && p.candidate) {
      const r = rejecting.get(p.connectionId);
      if (r) { r.addIceCandidate(p.candidate).catch(() => {}); return; }
    }
    const f = state.friends.get(m.src);
    if (!f) return;
    if (m.type === 'CANDIDATE' && p.candidate && p.connectionId === f.connectionId) {
      if (f.pc.remoteDescription) f.pc.addIceCandidate(p.candidate).catch(() => {});
      else f.queue.push(p.candidate);
    } else if (m.type === 'LEAVE' || m.type === 'EXPIRE') {
      // Sent by the server itself when the friend's connection is gone.
      removeFriend(m.src);
    }
  }

  // Answer, tell the friend over the data channel that the room is full, hang up.
  async function rejectFull(id, p) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    rejecting.set(p.connectionId, pc);
    const done = () => { rejecting.delete(p.connectionId); try { pc.close(); } catch (err) { /* closed */ } };
    pc.onicecandidate = (e) => { if (e.candidate) sendCandidate(id, p.connectionId, e.candidate); };
    pc.ondatachannel = (e) => {
      e.channel.onopen = () => {
        sendControl(e.channel, 'full');
        setTimeout(done, 1000);
      };
    };
    setTimeout(done, 20000);
    try {
      await pc.setRemoteDescription(p.sdp);
      await pc.setLocalDescription(await pc.createAnswer());
      sendAnswer(id, p.connectionId, pc.localDescription);
    } catch (err) {
      done();
    }
  }

  async function acceptFriend(id, p) {
    if (state.friends.has(id)) removeFriend(id);
    if (state.friends.size >= MAX_FRIENDS) {
      rejectFull(id, p);
      return;
    }
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const f = {
      id,
      connectionId: p.connectionId,
      name: cleanName(p.metadata.name),
      pc,
      dc: null,
      video: null,
      audioEl: null,
      src: null,
      mix: ac.createMediaStreamDestination(),
      queue: [],
      status: 'connecting',
    };
    state.friends.set(id, f);

    pc.onicecandidate = (e) => {
      if (e.candidate) sendCandidate(id, f.connectionId, e.candidate);
    };
    pc.ondatachannel = (e) => {
      f.dc = e.channel;
      f.dc.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (err) { return; }
        if (msg && msg.t === 'bye' && state.friends.get(id) === f) removeFriend(id);
      };
    };
    pc.ontrack = (e) => {
      const s = new MediaStream([e.track]);
      if (e.track.kind === 'video') {
        f.video = playHidden(s);
      } else {
        // Chrome feeds remote WebRTC audio into Web Audio only while a media element also plays it.
        f.audioEl = new Audio();
        f.audioEl.muted = true;
        f.audioEl.srcObject = s;
        f.audioEl.play().catch(() => {});
        f.src = ac.createMediaStreamSource(s);
        rewireAudio();
      }
    };
    pc.onconnectionstatechange = () => {
      if (state.friends.get(id) !== f) return;
      const st = pc.connectionState;
      f.status = st;
      if (st === 'failed' || st === 'closed') removeFriend(id);
      else if (st === 'disconnected') {
        setTimeout(() => { if (pc.connectionState === 'disconnected') removeFriend(id); }, 8000);
      }
    };

    try {
      await pc.setRemoteDescription(p.sdp);
      for (const c of f.queue.splice(0)) pc.addIceCandidate(c).catch(() => {});
      for (const t of pc.getTransceivers()) {
        if (!t.receiver.track) continue;
        const isVideo = t.receiver.track.kind === 'video';
        await t.sender.replaceTrack(isVideo ? view.track : f.mix.stream.getAudioTracks()[0]);
        t.direction = 'sendrecv';
      }
      await pc.setLocalDescription(await pc.createAnswer());
      sendAnswer(id, f.connectionId, pc.localDescription);
      rewireAudio();
      applyViewBitrates();
    } catch (err) {
      removeFriend(id);
    }
  }

  // The host uploads the partner view to every friend, so split one upload budget between them.
  function applyViewBitrates() {
    const n = Math.max(1, state.friends.size);
    const maxBitrate = Math.round(Math.max(VIEW_MIN_BPS, Math.min(VIEW_MAX_BPS, VIEW_BUDGET_BPS / n)));
    for (const f of state.friends.values()) {
      const sender = f.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
      if (!sender) continue;
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) continue;
      if (params.encodings[0].maxBitrate === maxBitrate) continue;
      params.encodings[0].maxBitrate = maxBitrate;
      sender.setParameters(params).catch(() => {});
    }
  }

  // reason 'kicked' is told to the friend so it stops reconnecting.
  function removeFriend(id, reason) {
    const f = state.friends.get(id);
    if (!f) return;
    state.friends.delete(id);
    if (reason) sendControl(f.dc, reason);
    // Give the data channel a moment to deliver the message before hanging up.
    setTimeout(() => { try { f.pc.close(); } catch (err) { /* already closed */ } }, reason ? 300 : 0);
    if (f.src) disconnect(f.src);
    if (f.video) f.video.srcObject = null;
    if (f.audioEl) f.audioEl.srcObject = null;
    rewireAudio();
    applyViewBitrates();
  }

  function cleanName(n) {
    return String(n || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24) || 'Друг';
  }

  function snapshot() {
    return {
      enabled: state.enabled,
      room: state.room,
      signal: state.signal,
      audio: ac ? ac.state : 'off',
      hostCam: !!(host.videoTrack && host.videoTrack.readyState === 'live'),
      inUse: handedOut.some((t) => t.readyState === 'live'),
      partner: !!partner.video,
      max: MAX_FRIENDS,
      friends: [...state.friends.values()].map((f) => ({
        id: f.id,
        name: f.name,
        status: f.status,
        video: !!(f.video && f.video.videoWidth),
        audio: !!f.src,
      })),
    };
  }

  // ---------- signaling over the free PeerJS cloud server (keep in sync with friend.html) ----------

  function connectSignal(id, handlers) {
    const token = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    let ws = null;
    let heartbeat = 0;
    let closed = false;
    let attempt = 0;
    const raw = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
    const open = () => {
      ws = new WebSocket(`${SIGNAL_URL}?key=${SIGNAL_KEY}&id=${encodeURIComponent(id)}&token=${token}&version=1.5.4`);
      ws.onopen = () => {
        attempt = 0;
        heartbeat = setInterval(() => raw({ type: 'HEARTBEAT' }), 5000);
      };
      ws.onmessage = (e) => {
        let m;
        try { m = JSON.parse(e.data); } catch (err) { return; }
        if (m.type === 'OPEN') handlers.status('online');
        else if (m.type === 'ID-TAKEN') { closed = true; handlers.status('id-taken'); }
        else if (m.type === 'ERROR') { closed = true; handlers.status('error'); }
        else if (m.type !== 'HEARTBEAT') handlers.message(m);
      };
      ws.onclose = () => {
        clearInterval(heartbeat);
        if (closed) return;
        handlers.status('reconnecting');
        setTimeout(open, Math.min(10000, 1000 * 2 ** attempt++));
      };
    };
    open();
    return {
      send: (type, dst, payload) => raw({ type, dst, payload }),
      close: () => {
        closed = true;
        clearInterval(heartbeat);
        if (ws) ws.close();
      },
    };
  }
})();
