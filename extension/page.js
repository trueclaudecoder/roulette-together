/*
 * Вместе в рулетке — скрипт страницы (прототип).
 * Запускается в JS-мире самой страницы до её скриптов (document_start).
 *
 * Когда групповой режим включён:
 *  1. Сайт просит камеру и микрофон и получает вместо них сетку «ведущий + друзья» и общий звук.
 *     Раскладку сетки и порядок плиток выбирает ведущий.
 *  2. Друзья подключаются к ведущему по WebRTC; сигнальный сервер — бесплатный облачный PeerJS.
 *  3. Друзьям уходят видео и звук собеседника и уменьшенная копия сетки.
 *  4. «Скип» и «Стоп» решаются голосованием: когда большинство за, скрипт нажимает кнопку сайта.
 *  5. Поверх сайта — тёмный интерфейс комнаты (overlay.js); окна самого сайта он не закрывает.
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
  // Grid layouts the host can pick: equal tiles, one big with a row of small ones, one over the whole frame,
  // and the host's own ('custom'), where tiles snap to a CELLS×CELLS grid and are at least MIN_CELLS cells across.
  const LAYOUTS = ['grid', 'focus', 'pip', 'custom'];
  const CELLS = 24;
  const MIN_CELLS = 3;
  // What the partner sees: bigger than a usual camera so faces stay large in a 3×3 grid.
  const GRID_W = 960;
  const GRID_H = 720;
  // What friends see on the left: the partner.
  const VIEW_W = 640;
  const VIEW_H = 480;
  const FPS = 30;
  // Total upload the host spends on sending the partner to friends, split between them.
  const VIEW_BUDGET_BPS = 2500000;
  const VIEW_MIN_BPS = 250000;
  const VIEW_MAX_BPS = 1000000;
  // Friends also get the grid on the right, at half size and 15 fps, from a smaller budget.
  const GRID_COPY_BUDGET_BPS = 1000000;
  const GRID_COPY_MIN_BPS = 100000;
  const GRID_COPY_MAX_BPS = 400000;
  const HOST_NAME = 'Ведущий';
  const TO_PAGE = 'rtg:to-page';
  const TO_BRIDGE = 'rtg:to-bridge';

  const state = {
    configured: false,
    enabled: false,
    room: '',
    signal: 'off',
    overlay: true,
    layout: 'grid',
    custom: [],  // the host's own layout: one [col, row, width, height] in cells per place, filled in order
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
    state.overlay = cfg.overlay !== false;
    state.layout = LAYOUTS.includes(cfg.layout) ? cfg.layout : 'grid';
    state.custom = Array.isArray(cfg.custom) ? cfg.custom.filter(validCells).slice(0, MAX_FRIENDS + 1) : [];
    if (state.enabled && state.room) {
      initMedia();
      startSignal();
      startOverlay();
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
    else if (m.type === 'vote') castVote('host', m.action, !!m.on);
    else if (m.type === 'overlay') {
      state.overlay = !!m.on;
      if (overlay) overlay.setEnabled(state.overlay);
    }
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
  let view = null;        // what friends see on the left: the partner
  const ownTrackIds = new Set();
  const handedOut = [];   // tracks given to the site
  const host = { videoTrack: null, audioTrack: null, video: null, mic: null, micOn: true };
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
      updateSiteState();
      settleVotes();
      broadcastRoom();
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
      a.enabled = host.micOn;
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

  // Where each tile goes, in grid pixels [x, y, w, h]. In 'focus' and 'pip' the first tile is the big one.
  function layoutCells(kind, n) {
    if (n <= 1) return [[0, 0, GRID_W, GRID_H]];
    if (kind === 'focus') return focusCells(n - 1);
    if (kind === 'pip') return pipCells(n - 1);
    return equalCells(n);
  }

  // 2 → side by side, then rows of ceil(√n) tiles (2×2, 3×2, 3×3); an incomplete last row is centred.
  function equalCells(n) {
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

  // One big on top, the other `small` in a centred row under it (4:3 tiles for up to four).
  function focusCells(small) {
    const stripH = GRID_H / 4;
    const w = GRID_W / Math.max(4, small);
    const left = (GRID_W - small * w) / 2;
    const cells = [[0, 0, GRID_W, GRID_H - stripH]];
    for (let i = 0; i < small; i++) cells.push([left + i * w, GRID_H - stripH, w, stripH]);
    return cells;
  }

  // One over the whole frame, the other `small` in the bottom-right corner, in one or two rows.
  function pipCells(small) {
    const rows = small > 4 ? 2 : 1;
    const w = rows === 2 ? 160 : 192;
    const h = (w * 3) / 4;
    const margin = 16;
    const gap = 8;
    const perRow = Math.ceil(small / rows);
    const cells = [[0, 0, GRID_W, GRID_H]];
    for (let i = 0; i < small; i++) {
      const row = Math.floor(i / perRow);
      const inRow = row === rows - 1 ? small - perRow * (rows - 1) : perRow;
      const col = i % perRow;
      const x = GRID_W - margin - inRow * w - (inRow - 1) * gap + col * (w + gap);
      const y = GRID_H - margin - (rows - row) * h - (rows - row - 1) * gap;
      cells.push([x, y, w, h]);
    }
    return cells;
  }

  // ---------- the host's own layout ----------
  // Place i of the saved layout goes to the i-th person in the grid, so it works with any company.
  // Someone with no place yet gets the biggest free spot; with no saved layout, it starts as equal tiles.

  const CELL_W = GRID_W / CELLS;
  const CELL_H = GRID_H / CELLS;

  function validCells(r) {
    return Array.isArray(r) && r.length === 4 && r.every(Number.isInteger) && r[0] >= 0 && r[1] >= 0
      && r[2] >= MIN_CELLS && r[3] >= MIN_CELLS && r[0] + r[2] <= CELLS && r[1] + r[3] <= CELLS;
  }

  // Grid pixels → cells, by the edges, so tiles that touch keep touching.
  function toCells([x, y, w, h]) {
    const c = Math.round(x / CELL_W);
    const r = Math.round(y / CELL_H);
    const cw = Math.max(MIN_CELLS, Math.round((x + w) / CELL_W) - c);
    const rh = Math.max(MIN_CELLS, Math.round((y + h) / CELL_H) - r);
    return [Math.min(c, CELLS - cw), Math.min(r, CELLS - rh), cw, rh];
  }

  function fromCells([c, r, w, h]) {
    return [c * CELL_W, r * CELL_H, w * CELL_W, h * CELL_H];
  }

  function overlaps(a, b) {
    return a[0] < b[0] + b[2] - 0.5 && b[0] < a[0] + a[2] - 0.5 && a[1] < b[1] + b[3] - 0.5 && b[1] < a[1] + a[3] - 0.5;
  }

  // A spot for a newcomer, looked for from the bottom-right corner: the biggest free 4:3 one; if the frame
  // is full, the biggest window that hides least of the others, lying only over people bigger than itself.
  function freeSpot(taken) {
    const area = (t) => t[2] * t[3];
    const shared = (a, b) =>
      Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]))
      * Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
    const hides = (spot) => {
      let sum = 0;
      for (const t of taken) {
        const s = shared(t, spot);
        if (!s) continue;
        if (area(t) <= area(spot)) return Infinity;
        sum += s / area(t);
      }
      return sum;
    };
    const spots = (size) => {
      const list = [];
      for (let r = CELLS - size; r >= 0; r--) for (let c = CELLS - size; c >= 0; c--) list.push([c, r, size, size]);
      return list;
    };
    const sizes = [6, 5, 4, 3];
    for (const size of sizes) {
      const free = spots(size).find((spot) => hides(spot) === 0);
      if (free) return free;
    }
    for (const size of sizes) {
      let best = null;
      let least = Infinity;
      for (const spot of spots(size)) {
        const h = hides(spot);
        if (h < least) {
          best = spot;
          least = h;
        }
      }
      if (best) return best;
    }
    return [CELLS - 6, CELLS - 6, 6, 6];
  }

  function customCells(n) {
    let changed = false;
    if (!state.custom.length && n) {
      state.custom = layoutCells('grid', n).map(toCells);
      changed = true;
    }
    while (state.custom.length < n) {
      state.custom.push(freeSpot(state.custom));
      changed = true;
    }
    if (changed) saveSoon();
    return state.custom.slice(0, n).map(fromCells);
  }

  function setCustomRect(id, cells) {
    if (state.layout !== 'custom' || !validCells(cells)) return;
    const i = gridPlan().findIndex((p) => p.id === id);
    if (i < 0) return;
    state.custom[i] = cells.slice();
    hostFirst();
    saveSoon();
  }

  // «Сбросить»: equal tiles for whoever is here now.
  function resetCustom() {
    if (state.layout !== 'custom') return;
    state.custom = [];
    gridPlan();
    hostFirst();
    saveSoon();
  }

  // After a reload only the host is the same person, so the saved layout keeps the host's place first;
  // friends fill the other places in the order they join. Nothing moves on screen: the host's place
  // and the host go to the front together.
  function hostFirst() {
    const k = gridPlan().findIndex((p) => p.id === 'host');
    if (k <= 0) return;
    state.custom.unshift(...state.custom.splice(k, 1));
    gridOrder = ['host', ...gridOrder.filter((x) => x !== 'host')];
  }

  // bridge.js remembers the layout for the next visit.
  let saveTimer = 0;
  function save(patch) {
    window.postMessage({ channel: TO_BRIDGE, type: 'save', ...patch }, location.origin);
  }
  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => save({ custom: state.custom }), 500);
  }

  function drawCover(ctx, v, x, y, w, h) {
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const s = Math.max(w / vw, h / vh);
    const sw = w / s;
    const sh = h / s;
    ctx.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, x, y, w, h);
  }

  // The order of tiles is the host's: ids, 'host' for the host. Newcomers go to the end.
  // A friend who leaves keeps the place in case the same connection comes back.
  let gridOrder = ['host'];

  // Who is in the grid now, in the host's order, with their place: [{ id, name, video, rect }].
  function gridPlan() {
    const people = [];
    if (host.video && host.video.videoWidth) people.push({ id: 'host', name: HOST_NAME, video: host.video });
    for (const f of state.friends.values()) {
      if (f.video && f.video.videoWidth) people.push({ id: f.id, name: f.name, video: f.video });
    }
    for (const p of people) if (!gridOrder.includes(p.id)) gridOrder.push(p.id);
    people.sort((a, b) => gridOrder.indexOf(a.id) - gridOrder.indexOf(b.id));
    const list = people.slice(0, MAX_FRIENDS + 1);
    const cells = state.layout === 'custom' ? customCells(list.length) : layoutCells(state.layout, list.length);
    list.forEach((p, i) => { p.rect = cells[i]; });
    return list;
  }

  function swapTiles(a, b) {
    const i = gridOrder.indexOf(a);
    const j = gridOrder.indexOf(b);
    if (i < 0 || j < 0 || i === j) return;
    [gridOrder[i], gridOrder[j]] = [gridOrder[j], gridOrder[i]];
    if (state.layout === 'custom') {
      hostFirst();
      saveSoon();
    }
  }

  function setLayout(kind) {
    if (!LAYOUTS.includes(kind) || kind === state.layout) return;
    // The first time, the host's own layout starts from what the grid looks like now.
    const fresh = kind === 'custom' && !state.custom.length;
    if (fresh) {
      const n = gridPlan().length;
      if (n) state.custom = layoutCells(state.layout, n).map(toCells);
    }
    state.layout = kind;
    // A new layout keeps the picture as it is; a saved one puts the host back in the host's place.
    if (fresh) hostFirst();
    else if (kind === 'custom') gridOrder = ['host', ...gridOrder.filter((x) => x !== 'host')];
    save({ layout: kind, custom: state.custom });
  }

  function drawGrid() {
    const { ctx } = grid;
    const plan = gridPlan();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, GRID_W, GRID_H);
    // Bigger tiles first: a smaller tile lying over a bigger one always stays in sight.
    const order = [...plan].sort((a, b) => b.rect[2] * b.rect[3] - a.rect[2] * a.rect[3]);
    const drawn = [];
    for (const t of order) {
      const [x, y, w, h] = t.rect;
      const onTop = drawn.some((r) => overlaps(r, t.rect));
      if (onTop) {
        // A light frame so a small window stands out on the picture under it.
        ctx.fillStyle = '#ffffffd0';
        ctx.fillRect(x - 2, y - 2, w + 4, h + 4);
      }
      const gap = plan.length > 1 && !onTop ? 1 : 0;
      drawCover(ctx, t.video, x + gap, y + gap, w - 2 * gap, h - 2 * gap);
      drawn.push(t.rect);
    }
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
    }
    // No partner: a black frame. The friend's page says why (searching, stopped…).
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

  // ---------- the site's own buttons ----------
  // «Старт» and «Далее» are one button; «Стоп» is the other. While the site searches, the Start/Next
  // button is disabled; while it is stopped, the Stop button is. A passed vote clicks them like a person would.

  const site = {
    startButton: () => document.querySelector('.buttons__button.start-button'),
    stopButton: () => document.querySelector('.buttons__button.stop-button'),
    state() {
      const start = site.startButton();
      const stop = site.stopButton();
      if (!start || !stop) return 'unknown';
      if (stop.classList.contains('disabled')) return 'stopped';
      if (start.classList.contains('disabled')) return 'searching';
      return 'talking';
    },
  };

  // ---------- votes: skip the partner, stop the chat ----------
  // Everyone in the room votes, the host included; more than half of those present wins.
  // Starting a new search is left to the host: it turns on the host's camera.

  const ACTIONS = ['skip', 'stop'];
  const votes = { skip: new Set(), stop: new Set() };
  const voteScope = { skip: null, stop: null };
  let siteState = 'unknown';
  let talkSession = 0;
  let lastAction = null;

  // A vote only counts for the situation it was cast in: a skip for this partner, a stop until the chat stops.
  function scopeOf(action) {
    if (action === 'skip') return siteState === 'talking' ? 'talk-' + talkSession : null;
    return siteState === 'talking' || siteState === 'searching' ? 'active' : null;
  }

  function updateSiteState() {
    const now = site.state();
    if (now === 'talking' && siteState !== 'talking') talkSession += 1;
    siteState = now;
    for (const a of ACTIONS) {
      const scope = scopeOf(a);
      if (scope !== voteScope[a]) {
        voteScope[a] = scope;
        votes[a].clear();
      }
    }
  }

  function inRoom() {
    return [...state.friends.values()].filter((f) => f.dc && f.dc.readyState === 'open');
  }

  function needed(people) {
    return Math.floor(people / 2) + 1;
  }

  function castVote(who, action, on) {
    if (!state.enabled || !ACTIONS.includes(action)) return;
    updateSiteState();
    if (!voteScope[action]) return;
    if (on) votes[action].add(who);
    else votes[action].delete(who);
    settleVotes();
    broadcastRoom();
  }

  function settleVotes() {
    const present = new Set(['host', ...inRoom().map((f) => f.id)]);
    for (const a of ACTIONS) {
      for (const id of [...votes[a]]) if (!present.has(id)) votes[a].delete(id);
    }
    for (const a of ACTIONS) {
      if (!voteScope[a] || votes[a].size < needed(present.size)) continue;
      votes[a].clear();
      const button = a === 'stop' ? site.stopButton() : site.startButton();
      if (button) button.click();
      lastAction = { action: a, at: Date.now() };
      const msg = JSON.stringify({ t: 'acted', action: a });
      for (const f of inRoom()) f.dc.send(msg);
      return;
    }
  }

  // ---------- what every friend's page shows: who is here, what the site is doing, the votes ----------

  let lastRoom = '';

  function roomState() {
    const people = [{ id: 'host', name: HOST_NAME, host: true }];
    for (const f of inRoom()) people.push({ id: f.id, name: f.name });
    return {
      t: 'room',
      people,
      site: siteState,
      partner: !!partner.video,
      need: needed(people.length),
      votes: { skip: [...votes.skip], stop: [...votes.stop] },
    };
  }

  function broadcastRoom(force) {
    const msg = JSON.stringify(roomState());
    if (!force && msg === lastRoom) return;
    lastRoom = msg;
    for (const f of inRoom()) f.dc.send(msg);
  }

  // ---------- the room interface over the site (overlay.js) ----------

  let overlay = null;
  let gridStream = null;

  function overlayInfo() {
    updateSiteState();
    const room = roomState();
    return {
      room: state.room,
      signal: state.signal,
      audio: ac ? ac.state : 'off',
      hostCam: !!(host.videoTrack && host.videoTrack.readyState === 'live'),
      mic: host.micOn,
      site: siteState,
      partner: room.partner,
      people: room.people,
      joining: [...state.friends.values()].filter((f) => !inRoom().includes(f)).map((f) => f.name),
      need: room.need,
      votes: room.votes,
      lastAction,
      layout: state.layout,
    };
  }

  function startOverlay() {
    if (typeof window.__rtgOverlay !== 'function') return;
    overlay = window.__rtgOverlay({
      info: overlayInfo,
      partnerElement: () => partner.video,
      gridStream: () => gridStream || (gridStream = new MediaStream([grid.track])),
      isShown,
      filterOf: cssFilterChain,
      vote: (action, on) => castVote('host', action, on),
      gridSize: [GRID_W, GRID_H],
      gridPlan: () => gridPlan().map(({ id, name, rect }) => ({ id, name, rect })),
      setLayout,
      swap: swapTiles,
      cells: CELLS,
      minCells: MIN_CELLS,
      setCustomRect,
      resetCustom,
      // Start is the host's own button, like on the site: it turns the host's camera on.
      start() {
        updateSiteState();
        const button = site.startButton();
        if (siteState === 'stopped' && button) button.click();
      },
      setMic(on) {
        host.micOn = !!on;
        if (host.audioTrack) host.audioTrack.enabled = host.micOn;
      },
    });
    overlay.setEnabled(state.overlay);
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
      viewSender: null,
      gridSender: null,
    };
    state.friends.set(id, f);

    pc.onicecandidate = (e) => {
      if (e.candidate) sendCandidate(id, f.connectionId, e.candidate);
    };
    pc.ondatachannel = (e) => {
      f.dc = e.channel;
      f.dc.onopen = () => {
        f.dc.send(JSON.stringify({ t: 'welcome', you: id }));
        broadcastRoom(true);
      };
      f.dc.onclose = () => {
        settleVotes();
        broadcastRoom();
      };
      f.dc.onmessage = (ev) => {
        if (state.friends.get(id) !== f) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch (err) { return; }
        if (!msg) return;
        if (msg.t === 'bye') removeFriend(id);
        else if (msg.t === 'vote') castVote(id, msg.action, !!msg.on);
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
      // The friend offers: its camera (we send the partner back), its mic (we send the mix back),
      // and a receive-only video for the grid.
      let videos = 0;
      for (const t of pc.getTransceivers()) {
        const kind = t.receiver.track && t.receiver.track.kind;
        if (kind === 'audio') {
          await t.sender.replaceTrack(f.mix.stream.getAudioTracks()[0]);
          t.direction = 'sendrecv';
        } else if (kind === 'video' && videos === 0) {
          await t.sender.replaceTrack(view.track);
          t.direction = 'sendrecv';
          f.viewSender = t.sender;
          videos += 1;
        } else if (kind === 'video' && videos === 1) {
          await t.sender.replaceTrack(grid.track);
          t.direction = 'sendonly';
          f.gridSender = t.sender;
          videos += 1;
        }
      }
      await pc.setLocalDescription(await pc.createAnswer());
      sendAnswer(id, f.connectionId, pc.localDescription);
      rewireAudio();
      applyBitrates();
    } catch (err) {
      removeFriend(id);
    }
  }

  // The host uploads the partner and the grid to every friend, so split one upload budget between them.
  function applyBitrates() {
    const n = Math.max(1, state.friends.size);
    const share = (budget, min, max) => Math.round(Math.max(min, Math.min(max, budget / n)));
    const partnerCopy = { maxBitrate: share(VIEW_BUDGET_BPS, VIEW_MIN_BPS, VIEW_MAX_BPS) };
    const gridCopy = {
      maxBitrate: share(GRID_COPY_BUDGET_BPS, GRID_COPY_MIN_BPS, GRID_COPY_MAX_BPS),
      scaleResolutionDownBy: 2,
      maxFramerate: 15,
    };
    for (const f of state.friends.values()) {
      setEncoding(f.viewSender, partnerCopy);
      setEncoding(f.gridSender, gridCopy);
    }
  }

  function setEncoding(sender, wanted) {
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) return;
    const enc = params.encodings[0];
    if (Object.keys(wanted).every((k) => enc[k] === wanted[k])) return;
    Object.assign(enc, wanted);
    sender.setParameters(params).catch(() => {});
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
    if (gridOrder.length > 4 * (MAX_FRIENDS + 1)) {
      gridOrder = gridOrder.filter((x) => x === 'host' || state.friends.has(x));
    }
    rewireAudio();
    applyBitrates();
    settleVotes();
    broadcastRoom();
  }

  function cleanName(n) {
    return String(n || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24) || 'Друг';
  }

  function snapshot() {
    return {
      enabled: state.enabled,
      overlay: state.overlay,
      layout: state.layout,
      room: state.room,
      signal: state.signal,
      audio: ac ? ac.state : 'off',
      hostCam: !!(host.videoTrack && host.videoTrack.readyState === 'live'),
      inUse: handedOut.some((t) => t.readyState === 'live'),
      partner: !!partner.video,
      site: siteState,
      need: needed(1 + inRoom().length),
      votes: Object.fromEntries(ACTIONS.map((a) => [a, {
        count: votes[a].size,
        me: votes[a].has('host'),
        open: !!voteScope[a],
      }])),
      lastAction,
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
