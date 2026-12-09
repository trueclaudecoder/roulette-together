// Вместе в рулетке — мост между окном расширения (popup) и скриптом страницы (page.js).
// Работает в изолированном мире расширения: хранит настройки и передаёт сообщения.
(() => {
  'use strict';

  const TO_PAGE = 'rtg:to-page';
  const TO_BRIDGE = 'rtg:to-bridge';
  const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  // The page may only save the grid layout: one of these, and the host's own layout of up to 9 tiles,
  // each [col, row, width, height] on a 24×24 grid, at least 3×3. Keep in sync with page.js.
  const LAYOUTS = ['grid', 'focus', 'pip', 'custom'];
  const CELLS = 24;
  const MIN_CELLS = 3;
  const MAX_TILES = 9;

  const validCells = (r) => Array.isArray(r) && r.length === 4 && r.every(Number.isInteger) && r[0] >= 0 && r[1] >= 0
    && r[2] >= MIN_CELLS && r[3] >= MIN_CELLS && r[0] + r[2] <= CELLS && r[1] + r[3] <= CELLS;
  const validCustom = (list) => Array.isArray(list) && list.length <= MAX_TILES && list.every(validCells);

  const post = (m) => window.postMessage({ channel: TO_PAGE, ...m }, location.origin);
  const pending = new Map();

  function newRoom() {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    return Array.from(bytes, (b) => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join('');
  }

  const ready = chrome.storage.local.get({ enabled: false, room: '', overlay: true, layout: 'grid', custom: [] }).then(async (cfg) => {
    if (!cfg.room) {
      cfg.room = newRoom();
      await chrome.storage.local.set({ room: cfg.room });
    }
    post({ type: 'config', config: cfg });
    return cfg;
  });

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.channel !== TO_BRIDGE) return;
    if (e.data.type === 'hello') {
      ready.then((cfg) => post({ type: 'config', config: cfg }));
    } else if (e.data.type === 'save') {
      const patch = {};
      if (LAYOUTS.includes(e.data.layout)) patch.layout = e.data.layout;
      if (validCustom(e.data.custom)) patch.custom = e.data.custom.map((r) => r.slice());
      if (!Object.keys(patch).length) return;
      ready.then((cfg) => Object.assign(cfg, patch));
      chrome.storage.local.set(patch);
    } else if (e.data.type === 'state') {
      const reply = pending.get(e.data.id);
      if (reply) {
        pending.delete(e.data.id);
        reply(e.data.state);
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'getState') {
      const id = Math.random().toString(36).slice(2);
      pending.set(id, sendResponse);
      post({ type: 'getState', id });
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          sendResponse({ error: 'no-page' });
        }
      }, 1000);
      return true;
    }
    if (msg.type === 'kick') {
      post({ type: 'kick', friendId: msg.friendId });
      sendResponse({ ok: true });
    }
    if (msg.type === 'vote') {
      post({ type: 'vote', action: msg.action, on: !!msg.on });
      sendResponse({ ok: true });
    }
    if (msg.type === 'overlay') {
      post({ type: 'overlay', on: !!msg.on });
      sendResponse({ ok: true });
    }
    return false;
  });
})();
