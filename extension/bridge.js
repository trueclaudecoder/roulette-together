// Вместе в рулетке — мост между окном расширения (popup) и скриптом страницы (page.js).
// Работает в изолированном мире расширения: хранит настройки и передаёт сообщения.
(() => {
  'use strict';

  const TO_PAGE = 'rtg:to-page';
  const TO_BRIDGE = 'rtg:to-bridge';
  const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  // The page may only save the grid layout, and only one of these. Keep in sync with page.js.
  const LAYOUTS = ['grid', 'focus', 'pip'];

  const post = (m) => window.postMessage({ channel: TO_PAGE, ...m }, location.origin);
  const pending = new Map();

  function newRoom() {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    return Array.from(bytes, (b) => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join('');
  }

  const ready = chrome.storage.local.get({ enabled: false, room: '', overlay: true, layout: 'grid' }).then(async (cfg) => {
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
    } else if (e.data.type === 'save' && LAYOUTS.includes(e.data.layout)) {
      const layout = e.data.layout;
      ready.then((cfg) => { cfg.layout = layout; });
      chrome.storage.local.set({ layout });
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
