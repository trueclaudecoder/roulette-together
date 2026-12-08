// Вместе в рулетке — окно расширения.
'use strict';

const SITE = /^https:\/\/([a-z0-9-]+\.)*chatruletka\.com\//i;
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const $ = (id) => document.getElementById(id);
let tab = null;

function newRoom() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join('');
}

init();

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const onSite = !!(tab && tab.url && SITE.test(tab.url));
  $('off-site').hidden = onSite;
  $('main').hidden = !onSite;
  if (!onSite) {
    $('open-site').onclick = () => {
      chrome.tabs.update(tab.id, { url: 'https://chatruletka.com/' });
      window.close();
    };
    return;
  }

  const cfg = await chrome.storage.local.get({ enabled: false, room: '', overlay: true });
  if (!cfg.room) {
    cfg.room = newRoom();
    await chrome.storage.local.set({ room: cfg.room });
  }
  $('enabled').checked = cfg.enabled;
  $('overlay').checked = cfg.overlay;
  $('overlay').disabled = !cfg.enabled;
  $('room').textContent = cfg.room;

  $('enabled').onchange = async (e) => {
    await chrome.storage.local.set({ enabled: e.target.checked });
    chrome.tabs.reload(tab.id);
  };
  $('overlay').onchange = async (e) => {
    const on = e.target.checked;
    await chrome.storage.local.set({ overlay: on });
    try { await chrome.tabs.sendMessage(tab.id, { type: 'overlay', on }); } catch (err) { /* page gone */ }
  };
  $('copy').onclick = async () => {
    await navigator.clipboard.writeText($('room').textContent);
    $('copy').textContent = 'Скопировано';
    setTimeout(() => { $('copy').textContent = 'Скопировать'; }, 1500);
  };
  $('new-room').onclick = async () => {
    const room = newRoom();
    await chrome.storage.local.set({ room });
    $('room').textContent = room;
    if ($('enabled').checked) chrome.tabs.reload(tab.id);
  };

  for (const action of ['skip', 'stop']) {
    $('vote-' + action).onclick = async (e) => {
      const on = !e.currentTarget.classList.contains('on');
      try { await chrome.tabs.sendMessage(tab.id, { type: 'vote', action, on }); } catch (err) { /* page gone */ }
      refresh();
    };
  }

  refresh();
  setInterval(refresh, 1000);
}

async function refresh() {
  let st;
  try {
    st = await chrome.tabs.sendMessage(tab.id, { type: 'getState' });
  } catch (err) {
    st = { error: 'no-page' };
  }
  render(st || { error: 'no-page' });
}

function item(kind, text) {
  const li = document.createElement('li');
  li.className = kind;
  li.textContent = text;
  return li;
}

const SIGNAL_TEXT = {
  online: ['ok', 'Комната открыта, друзья могут входить'],
  connecting: ['wait', 'Подключаемся к серверу соединений…'],
  reconnecting: ['warn', 'Связь с сервером пропала, переподключаемся…'],
  'id-taken': ['bad', 'Этот код уже открыт в другой вкладке — закройте её или возьмите новый код'],
  error: ['bad', 'Сервер соединений отказал — обновите страницу'],
};

const FRIEND_STATUS = {
  new: 'подключается',
  connecting: 'подключается',
  connected: 'в комнате',
  disconnected: 'связь прервалась…',
};

const SITE_TEXT = {
  talking: 'Идёт разговор. Скип — следующий собеседник, Стоп — закончить.',
  searching: 'Сайт ищет собеседника. Стоп — прекратить поиск.',
  stopped: 'Поиск остановлен. Новый поиск начинаете вы: кнопкой «Старт» в интерфейсе комнаты или на сайте.',
  unknown: 'Не нашли кнопки сайта «Старт» и «Стоп» на этой странице.',
};

function renderVotes(st) {
  $('voting').hidden = !st.votes;
  if (!st.votes) return;
  $('need').textContent = `· нужно ${st.need}`;
  for (const action of ['skip', 'stop']) {
    const v = st.votes[action];
    const b = $('vote-' + action);
    b.disabled = !v.open;
    b.classList.toggle('on', v.me);
    b.querySelector('b').textContent = `${v.count}/${st.need}`;
    b.title = v.me ? 'Снять свой голос' : 'Проголосовать';
  }
  $('site-state').textContent = SITE_TEXT[st.site] || '';
}

function render(st) {
  const status = $('status');
  const friends = $('friends');
  status.replaceChildren();
  friends.replaceChildren();
  $('count').textContent = '';
  renderVotes(st.enabled && !st.error ? st : {});

  if (st.error) {
    status.append(item('warn', 'Страница ещё не готова. Если вы только что установили расширение — обновите вкладку.'));
    return;
  }
  if (!st.enabled) {
    status.append(item('wait', 'Режим выключен: сайт получает вашу обычную камеру.'));
    return;
  }

  const [kind, text] = SIGNAL_TEXT[st.signal] || ['wait', 'Подключаемся…'];
  status.append(item(kind, text));
  status.append(st.hostCam
    ? item('ok', 'Ваша камера в сетке')
    : item('wait', 'Камера включится, когда нажмёте «Старт» на сайте'));
  if (st.audio !== 'running') status.append(item('warn', 'Кликните по странице сайта, чтобы включился звук'));
  status.append(st.partner
    ? item('ok', 'Собеседник найден — друзья его видят и слышат')
    : item('wait', 'Собеседника пока нет'));

  $('count').textContent = `${st.friends.length}/${st.max}`;
  if (!st.friends.length) {
    friends.append(item('empty', 'Пока никого. Отправьте друзьям код.'));
    return;
  }
  for (const f of st.friends) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = f.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    const parts = [FRIEND_STATUS[f.status] || f.status];
    if (f.status === 'connected') {
      if (!f.video) parts.push('нет видео');
      if (!f.audio) parts.push('нет звука');
    }
    meta.textContent = parts.join(', ');
    const kick = document.createElement('button');
    kick.className = 'small';
    kick.textContent = 'Убрать';
    kick.onclick = () => chrome.tabs.sendMessage(tab.id, { type: 'kick', friendId: f.id });
    li.append(name, meta, kick);
    friends.append(li);
  }
}
