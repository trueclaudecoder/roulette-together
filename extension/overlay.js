/*
 * Вместе в рулетке — интерфейс комнаты поверх сайта для ведущего (прототип).
 * Тот же тёмный экран, что у друзей: слева собеседник, справа общая сетка, внизу «Старт», «Скип», «Стоп».
 * Работает в JS-мире страницы; данные и действия ему даёт page.js.
 *
 * Окна сайта важнее: пока сайт показывает своё окно (бан, предупреждение, вход, ошибку, сообщение
 * о камере), интерфейс комнаты убирается целиком и возвращается, когда окно закрыто.
 * Элементы сайта интерфейс не трогает: он лежит сверху отдельным слоем.
 */
(() => {
  'use strict';

  const ACTED_TEXT = {
    skip: 'Большинство за скип — ищем следующего собеседника',
    stop: 'Большинство за стоп — разговор закончен',
  };

  const SIGNAL_TEXT = {
    online: ['ok', 'Комната открыта, друзья могут входить'],
    connecting: ['', 'Подключаемся к серверу соединений…'],
    reconnecting: ['bad', 'Связь с сервером соединений пропала, переподключаемся…'],
    'id-taken': ['bad', 'Этот код уже открыт в другой вкладке — закройте её или возьмите новый код'],
    error: ['bad', 'Сервер соединений отказал — обновите страницу'],
  };

  const CSS = `
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .room, .tab {
      color-scheme: dark;
      --bg: #0e1014; --panel: #171a21; --raised: #20242d; --line: #2a2f3a;
      --text: #e8eaf0; --muted: #9aa1ae; --accent: #4f8cff; --red: #e5484d; --green: #2f9e5f;
      --ok: #4cd38a; --warn: #f5c451; --bad: #ff6b6b;
      font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
      color: var(--text);
    }
    button { cursor: pointer; border: 0; border-radius: 10px; padding: 10px 14px; font: inherit; background: var(--accent); color: #fff; }
    button:disabled { opacity: 0.4; cursor: default; }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

    .room { position: fixed; inset: 0; display: flex; flex-direction: column; background: var(--bg); overscroll-behavior: contain; }
    .stage { position: relative; flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 10px; padding: 10px; }
    .panel { position: relative; min-height: 0; background: #000; border: 1px solid var(--line); border-radius: 14px; overflow: hidden; }
    .panel video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000; }
    .tag { position: absolute; z-index: 2; left: 12px; top: 12px; padding: 4px 10px; border-radius: 999px; background: #000000a0; color: #fff; font-size: 13px; pointer-events: none; }
    .note { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 28px; text-align: center; color: var(--muted); background: #0b0d11; }
    .note p { margin: 0; max-width: 360px; font-size: 16px; }
    .caption { position: absolute; z-index: 2; left: 50%; bottom: 14px; transform: translateX(-50%); max-width: calc(100% - 28px); padding: 6px 12px; border-radius: 10px; background: #000000b0; color: #fff; font-size: 13px; text-align: center; pointer-events: none; }
    .spinner { width: 38px; height: 38px; border-radius: 50%; border: 3px solid #ffffff1f; border-top-color: var(--accent); animation: spin 0.9s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .toast { position: absolute; top: 22px; left: 50%; transform: translateX(-50%); z-index: 5; max-width: min(560px, calc(100% - 40px)); padding: 9px 16px; border-radius: 10px; background: #1f2a44; border: 1px solid #34548f; color: #fff; box-shadow: 0 6px 24px #0008; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    .bar { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 16px; padding: 12px 18px 16px; background: var(--panel); border-top: 1px solid var(--line); }
    .left { justify-self: start; min-width: 0; }
    .code-row { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
    .code-row .label { color: var(--muted); font-size: 13px; }
    #code { font-size: 18px; letter-spacing: 0.16em; font-variant-numeric: tabular-nums; }
    .link { background: none; padding: 0; color: var(--accent); font-size: 13px; }
    #status { color: var(--muted); font-size: 13px; }
    #status.ok { color: var(--ok); }
    #status.warn { color: var(--warn); }
    #status.bad { color: var(--bad); }
    .people { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .person { padding: 3px 10px; border-radius: 999px; background: var(--raised); font-size: 12px; max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .person.me { box-shadow: inset 0 0 0 1px var(--accent); }
    .person.joining { color: var(--muted); font-style: italic; }

    .center { display: flex; flex-direction: column; align-items: center; gap: 6px; }
    .votes { display: flex; gap: 10px; }
    .vote { min-width: 160px; display: flex; justify-content: space-between; align-items: center; gap: 18px; padding: 14px 22px; border-radius: 12px; font-size: 17px; font-weight: 700; }
    .vote .count { font-variant-numeric: tabular-nums; font-weight: 600; opacity: 0.85; }
    .vote.start { justify-content: center; background: var(--green); color: #fff; }
    .vote.skip { background: #1d2c4a; color: #cfe0ff; box-shadow: inset 0 0 0 1px #34548f; }
    .vote.skip.on { background: var(--accent); color: #fff; box-shadow: none; }
    .vote.stop { background: #3a1d22; color: #ffc9c9; box-shadow: inset 0 0 0 1px #7a3540; }
    .vote.stop.on { background: var(--red); color: #fff; box-shadow: none; }
    #vote-info { min-height: 1.4em; color: var(--muted); font-size: 13px; text-align: center; }

    .right { justify-self: end; display: flex; align-items: center; gap: 8px; }
    .icon { width: 44px; height: 44px; padding: 0; display: grid; place-items: center; border-radius: 50%; background: var(--raised); color: var(--text); }
    .icon svg { width: 22px; height: 22px; }
    .icon .slash { display: none; }
    .icon.off { background: #3a2026; color: #ffb3b3; }
    .icon.off .slash { display: inline; }
    .ghost { position: relative; background: var(--raised); color: var(--text); }
    .badge { position: absolute; top: -6px; right: -6px; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 10px; background: var(--red); color: #fff; font-size: 12px; line-height: 20px; text-align: center; }

    .tab { position: fixed; right: 0; top: 50%; transform: translateY(-50%); display: flex; align-items: center; gap: 6px; padding: 9px 12px 9px 14px; border-radius: 12px 0 0 12px; background: #171a21f0; border: 1px solid #2a2f3a; border-right: 0; color: var(--text); font-size: 13px; box-shadow: 0 4px 18px #0006; }
    .tab:hover { background: #20242d; }
    .tab.alert { border-color: #7a6a35; color: #ffe7a8; cursor: default; }

    @media (max-width: 820px), (orientation: portrait) {
      .stage { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
      .bar { grid-template-columns: 1fr; justify-items: center; gap: 10px; }
      .left, .right { justify-self: center; text-align: center; }
      .code-row, .people { justify-content: center; }
      .vote { min-width: 120px; }
    }
  `;

  const HTML = `
    <div class="room" id="room" hidden>
      <div class="stage">
        <div class="panel">
          <video id="partner" autoplay playsinline muted></video>
          <div class="tag">Собеседник</div>
          <div class="note" id="partner-note" hidden>
            <div class="spinner" id="spinner"></div>
            <p id="partner-text"></p>
          </div>
        </div>
        <div class="panel">
          <video id="grid" autoplay playsinline muted></video>
          <div class="tag">Вы — так вас видит собеседник</div>
          <div class="caption" id="us-caption" hidden></div>
        </div>
        <div class="toast" id="toast" role="status" hidden></div>
      </div>
      <div class="bar">
        <div class="left">
          <div class="code-row">
            <span class="label">Код для друзей</span>
            <b id="code"></b>
            <button class="link" id="copy">Скопировать</button>
          </div>
          <div id="status"></div>
          <div class="people" id="people"></div>
        </div>
        <div class="center">
          <div class="votes">
            <button class="vote start" id="start" hidden>Старт</button>
            <button class="vote skip" id="vote-skip"><span>Скип</span><span class="count"></span></button>
            <button class="vote stop" id="vote-stop"><span>Стоп</span><span class="count"></span></button>
          </div>
          <div id="vote-info"></div>
        </div>
        <div class="right">
          <button class="icon" id="mic" aria-label="Микрофон">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4"/><path class="slash" d="M3 3l18 18"/></svg>
          </button>
          <button class="ghost" id="show-site" title="Убрать интерфейс комнаты: под ним чат сайта, настройки и жалоба">
            Показать сайт<span class="badge" id="unread" hidden></span>
          </button>
        </div>
      </div>
    </div>
    <button class="tab" id="tab" hidden></button>
  `;

  // page.js calls this once group mode is on. api: info(), partnerElement(), gridStream(), isShown(el),
  // filterOf(el), vote(action, on), start(), setMic(on).
  window.__rtgOverlay = function mountOverlay(api) {
    let enabled = true;   // the setting in the extension's popup
    let wanted = true;    // false after «Показать сайт», until the host brings the room back
    let root = null;
    let shownNow = false;
    let lastKey = '';
    let lastFilter = '';
    let lastActionAt = 0;
    let unread = 0;
    let toastTimer = 0;
    let chatEl = null;
    let chatObserver = null;
    const $ = (id) => root.getElementById(id);

    if (document.body) build();
    else document.addEventListener('DOMContentLoaded', build, { once: true });

    return {
      setEnabled(on) {
        enabled = !!on;
        if (root) tick();
      },
    };

    function build() {
      // A zero-size layer at the top of the page: the room and the side tab are fixed inside it.
      const host = document.createElement('rtg-room');
      host.style.cssText =
        'all: initial; display: block; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483000;';
      root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${CSS}</style>${HTML}`;
      document.documentElement.append(host);

      // The page behind must not scroll while the room covers it.
      for (const type of ['wheel', 'touchmove']) {
        $('room').addEventListener(type, (e) => e.preventDefault(), { passive: false });
      }
      $('start').onclick = () => {
        api.start();
        tick();
      };
      for (const action of ['skip', 'stop']) {
        $('vote-' + action).onclick = () => {
          api.vote(action, !api.info().votes[action].includes('host'));
          tick();
        };
      }
      $('mic').onclick = () => {
        api.setMic(!api.info().mic);
        tick();
      };
      $('show-site').onclick = () => {
        wanted = false;
        unread = 0;
        tick();
      };
      $('tab').onclick = () => {
        wanted = true;
        tick();
      };
      $('copy').onclick = async () => {
        try {
          await navigator.clipboard.writeText(api.info().room);
          $('copy').textContent = 'Скопировано';
        } catch (err) {
          $('copy').textContent = 'Не вышло — код слева';
        }
        setTimeout(() => { $('copy').textContent = 'Скопировать'; }, 1500);
      };

      const last = api.info().lastAction;
      lastActionAt = last ? last.at : 0;
      setInterval(tick, 250);
      tick();
    }

    // ---------- when the room steps aside ----------

    function shown(el) {
      if (!el) return false;
      if (typeof el.checkVisibility === 'function') {
        return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      }
      return el.getClientRects().length > 0;
    }

    function big(el) {
      const r = el.getBoundingClientRect();
      return r.width >= 40 && r.height >= 40;
    }

    // Anything the site wants the host to see. chatruletka.com shows every window of its own (ban, «are you
    // there?», connection error, login, report, settings) as a .popup over its #overlay backdrop.
    function siteAttention() {
      const backdrop = document.getElementById('overlay');
      if (backdrop && backdrop.classList.contains('visible') && shown(backdrop)) return 'popup';
      for (const p of document.querySelectorAll('.popup')) if (shown(p)) return 'popup';
      if (shown(document.getElementById('local-video-alert'))) return 'camera';
      // Generic dialogs and captchas, in case the site adds some later.
      for (const d of document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]')) {
        if (shown(d) && big(d)) return 'dialog';
      }
      for (const f of document.querySelectorAll('iframe')) {
        if (/captcha|challenge|turnstile/i.test(f.src || '') && shown(f) && big(f)) return 'captcha';
      }
      return '';
    }

    // ---------- every 250 ms ----------

    function tick() {
      const info = api.info();
      const ready = info.site !== 'unknown';
      const attention = enabled ? siteAttention() : '';
      const show = enabled && wanted && ready && !attention;
      shownNow = show;
      $('room').hidden = !show;

      // The side tab: the way back to the room, or why the room is hidden.
      const tab = $('tab');
      tab.hidden = !enabled || show || (!ready && !attention);
      tab.classList.toggle('alert', !!attention);
      tab.textContent = attention ? 'Комната скрыта, пока открыто окно сайта' : '◂ Вернуть комнату';
      tab.title = attention
        ? 'Сайт показывает своё окно. Когда вы его закроете, интерфейс комнаты вернётся сам.'
        : 'Открыть интерфейс комнаты поверх сайта';

      watchChat();
      const partnerVisible = renderMedia(show);
      if (show) renderRoom(info, partnerVisible);

      const at = info.lastAction ? info.lastAction.at : 0;
      if (at && at !== lastActionAt) {
        lastActionAt = at;
        if (show && ACTED_TEXT[info.lastAction.action]) toast(ACTED_TEXT[info.lastAction.action]);
      }
    }

    function setStream(video, stream) {
      if (video.srcObject === stream) return;
      video.srcObject = stream;
      if (stream) video.play().catch(() => {});
    }

    // The partner exactly as the site shows it (same blur), and the grid the partner sees.
    function renderMedia(show) {
      const el = show ? api.partnerElement() : null;
      const stream = el && el.srcObject instanceof MediaStream ? el.srcObject : null;
      const visible = !!stream && api.isShown(el);
      const video = $('partner');
      setStream(video, stream);
      video.style.visibility = visible ? 'visible' : 'hidden';
      const filter = visible ? api.filterOf(el) : 'none';
      if (filter !== lastFilter) {
        lastFilter = filter;
        video.style.filter = filter;
      }
      setStream($('grid'), show ? api.gridStream() : null);
      return visible;
    }

    // The site's own note on the partner's video, e.g. «the partner has no camera».
    function partnerAlert() {
      const a = document.querySelector('.remote-video__alert');
      return a && shown(a) ? a.textContent.replace(/\s+/g, ' ').trim() : '';
    }

    function canVote(info, action) {
      return action === 'skip' ? info.site === 'talking' : info.site === 'talking' || info.site === 'searching';
    }

    function nameOf(info, id) {
      if (id === 'host') return 'вы';
      const p = info.people.find((x) => x.id === id);
      return p ? p.name : '?';
    }

    function renderRoom(info, partnerVisible) {
      const alert = partnerAlert();
      const key = JSON.stringify([info, partnerVisible, alert, unread]);
      if (key === lastKey) return;
      lastKey = key;

      // Left panel: the partner, or why there is none.
      let text = '';
      let spin = false;
      if (info.site === 'stopped') {
        text = 'Поиск остановлен. Нажмите «Старт», чтобы найти собеседника.';
      } else if (info.site === 'searching') {
        text = 'Ищем собеседника…';
        spin = true;
      } else if (!info.partner) {
        text = 'Соединяемся с собеседником…';
        spin = true;
      } else if (alert) {
        text = alert;
      } else if (!partnerVisible) {
        text = 'Сайт сейчас не показывает видео собеседника.';
      }
      $('partner-note').hidden = !text;
      $('partner-text').textContent = text;
      $('spinner').hidden = !spin;

      $('us-caption').hidden = info.hostCam;
      $('us-caption').textContent = 'Ваша камера включится, когда вы нажмёте «Старт»';

      // Bottom left: the code, the connection, who is here.
      $('code').textContent = info.room;
      let [kind, status] = SIGNAL_TEXT[info.signal] || ['', 'Подключаемся…'];
      if (kind !== 'bad' && info.audio === 'suspended') {
        kind = 'warn';
        status = 'Кликните по экрану, чтобы включился звук друзей';
      }
      $('status').textContent = status;
      $('status').className = kind;
      const people = $('people');
      people.replaceChildren();
      for (const p of info.people) {
        const chip = document.createElement('span');
        chip.className = 'person' + (p.host ? ' me' : '');
        chip.textContent = p.host ? 'Вы (ведущий)' : p.name;
        people.append(chip);
      }
      for (const name of info.joining) {
        const chip = document.createElement('span');
        chip.className = 'person joining';
        chip.textContent = `${name} · подключается`;
        people.append(chip);
      }

      // Bottom centre: Start is the host's own button; Skip and Stop are votes.
      const stopped = info.site === 'stopped';
      $('start').hidden = !stopped;
      $('vote-skip').hidden = stopped;
      for (const action of ['skip', 'stop']) {
        const b = $('vote-' + action);
        const list = info.votes[action];
        const mine = list.includes('host');
        b.disabled = !canVote(info, action);
        b.classList.toggle('on', mine);
        b.querySelector('.count').textContent = `${list.length}/${info.need}`;
        b.title = mine ? 'Снять свой голос' : 'Проголосовать';
      }
      let line;
      if (stopped) line = 'Новый поиск начинаете вы';
      else if (info.votes.skip.length || info.votes.stop.length) {
        const parts = [];
        if (info.votes.skip.length) parts.push('за скип: ' + info.votes.skip.map((id) => nameOf(info, id)).join(', '));
        if (info.votes.stop.length) parts.push('за стоп: ' + info.votes.stop.map((id) => nameOf(info, id)).join(', '));
        line = parts.join(' · ');
      } else if (info.people.length === 1) line = 'Друзей пока нет — решаете вы';
      else line = `Решает большинство: ${info.need} из ${info.people.length}`;
      $('vote-info').textContent = line;

      // Bottom right.
      $('mic').classList.toggle('off', !info.mic);
      $('mic').title = info.mic ? 'Выключить микрофон' : 'Включить микрофон';
      $('mic').setAttribute('aria-pressed', String(info.mic));
      $('unread').hidden = !unread;
      $('unread').textContent = String(unread);
    }

    function toast(text) {
      $('toast').textContent = text;
      $('toast').hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
    }

    // ---------- the site's text chat is under the room: tell the host when someone writes ----------

    function watchChat() {
      const el = document.querySelector('.chat__messages');
      if (el === chatEl) return;
      if (chatObserver) chatObserver.disconnect();
      chatEl = el;
      chatObserver = null;
      if (!el) return;
      chatObserver = new MutationObserver((records) => {
        if (!shownNow) return;
        let added = 0;
        let lastText = '';
        for (const r of records) {
          for (const n of r.addedNodes) {
            const text = n.nodeType === 1 ? n.textContent.replace(/\s+/g, ' ').trim() : '';
            if (!text) continue;
            added += 1;
            lastText = text;
          }
        }
        if (!added) return;
        unread += added;
        toast('Чат сайта: ' + lastText.slice(0, 160));
        tick();
      });
      chatObserver.observe(el, { childList: true });
    }
  };
})();
