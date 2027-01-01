// Runs in every frame; frames pass messages to each other, so cross-origin embeds work too.
//   pause   = stop the page's own players
//   servers = list the page's server / source choices (buttons on screen, or the menu behind a "Servers" button)
//   click   = press one of the choices that were listed
//   episode = press an episode (and its season) in the page's own episode list
//   play    = start the page's player
// Autoplay off: a muted or looping video that starts by itself (a hero trailer, a card preview, a background clip) is stopped
// before it plays, so the page keeps its Play button and the TV does not spend its decoder on video nobody watches.
// It plays when the user just pressed OK or clicked, when the app starts the page's player (__apAllowPlay), and always on a
// watch / play page. Only the page itself and trailer hosts' frames: embedded players are left alone.
(() => {
  if (window.__apAuto) return;
  window.__apAuto = 1;
  if (window !== top && !/(^|\.)(youtube(-nocookie)?\.com|vimeo\.com|imdb\.com|dailymotion\.com)$/i.test(location.hostname)) return;
  let okAt = 0;
  const stopped = new Set();   // in a frame: videos held back before the page said whether the user's press made this frame
  const ok = () => { okAt = Date.now(); };
  window.__apAllowPlay = ok;
  // A frame made by a press on the page (its Trailer button) starts with no press of its own: it asks the page how long ago one was
  addEventListener('message', e => {
    const d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.fp === 'askedq' && e.source) e.source.postMessage({ fp: 'asked', age: Date.now() - okAt }, '*');
    else if (d.fp === 'asked' && e.source === parent && d.age < 5000) {   // this frame is what the press asked for: start what was held
      ok();
      for (const v of stopped) if (v.isConnected) v.play().catch(() => { });
      stopped.clear();
    }
  });
  if (window !== top) parent.postMessage({ fp: 'askedq' }, '*');
  addEventListener('keydown', e => { if (e.isTrusted && /^(Enter| |MediaPlayPause|MediaPlay)$/.test(e.key)) ok(); }, true);
  for (const t of ['pointerdown', 'click', 'touchstart']) addEventListener(t, e => { if (e.isTrusted) ok(); }, true);
  const watching = () => /\/(watch|play|player|embed|stream)\b|[?&](play|autoplay)=(1|true)\b/i.test(location.pathname + location.search) && window === top;
  const trailerHostEl = v => Boolean(v && v.closest && v.closest('[class*="trailer" i],[id*="trailer" i]'));
  const isBlockedClip = v => {
    const d = Number(v.duration || 0);
    if (Number.isFinite(d) && d > 0 && d < 300) return true;
    if ((v.muted || v.defaultMuted) && v.loop) return true;
    if (trailerHostEl(v)) return true;
    return false;
  };
  const unasked = v => (isBlockedClip(v) || ((v.muted || v.defaultMuted || v.loop) && !watching())) && Date.now() - okAt > 2000;
  const stop = v => { v.autoplay = false; v.removeAttribute('autoplay'); v.pause(); if (window !== top) stopped.add(v); };
  document.addEventListener('play', e => { if (e.target instanceof HTMLMediaElement && unasked(e.target)) stop(e.target); }, true);
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (!unasked(this)) return play.apply(this, arguments);
    stop(this);
    return Promise.reject(new DOMException('Autoplay is off', 'NotAllowedError'));   // what a browser says when it blocks autoplay: sites show their Play button
  };
})();

(() => {
  if (window.__fpf) return;
  window.__fpf = 1;
  const fid = Math.random().toString(36).slice(2, 7);
  let items = [];                                     // {label, on, el | opener}
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const label = e => (e.innerText || '').trim().replace(/\s+/g, ' ');
  const junk = /reorder|drag|close|cancel|dismiss|^back\b|search all|again|favou?rite|change (server|source)|^up to \d|^[x×✕]$/i;
  const onTok = /^(is[-_])?(active|selected|current|checked|playing|sel)$|[-_](active|selected|current)$/i;
  const optSel = 'button,[role=option],[role=menuitem],[role=radio],li,a';
  // an entry has no entries inside it, and is never the app's own native-player button (#fp-native only)
  const leaf = e => !e.querySelector(optSel) && !e.closest('#fp-native');

  const isOn = e => {
    if ([...e.querySelectorAll('*')].some(c => !c.children.length && /^(playing|now playing|current|active|selected)$/i.test((c.textContent || '').trim()))) return true;
    for (let n = e, i = 0; n && i < 4; n = n.parentElement, i++) {
      if (i > 0 && n.querySelectorAll(optSel).length > 1) break;
      if ([...n.classList].some(t => onTok.test(t))) return true;
      const cur = n.getAttribute('aria-current');
      if (n.getAttribute('aria-selected') === 'true' || n.getAttribute('aria-checked') === 'true' || n.getAttribute('aria-pressed') === 'true' || (cur && cur !== 'false')) return true;
    }
    return false;
  };
  const click = e => {
    if (window.__apAllowPlay) window.__apAllowPlay();   // the app pressing an episode, a server or Play: what starts next was asked for
    if (e.matches && e.matches('a[href]')) { e.click(); return; }   // a link: its own click only (a page cancelled the synthetic mouseup, and the link went nowhere)
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup'])
      e.dispatchEvent(new (t[0] === 'p' ? PointerEvent : MouseEvent)(t, { bubbles: true, cancelable: true, view: window }));
    e.click();
  };
  // Players hide their controls (and the Servers button with them) after a few seconds without a pointer
  const wake = async () => {
    const v = [...document.querySelectorAll('video')].sort((a, b) => b.clientWidth - a.clientWidth)[0];
    for (const t of [document, document.body, v, v && v.parentElement])
      if (t) for (const n of ['pointermove', 'mousemove']) t.dispatchEvent(new MouseEvent(n, { bubbles: true, clientX: 200, clientY: 200 }));
    await wait(150);
  };

  // a player's settings rows (Quality Auto, Playback speed Normal, Subtitles Off...): never a server or a language
  const settingRow = /^(quality|audio|subtitles?|subtitles\/cc|captions?|cc|speed|playback( speed| settings)?|ambient( mode)?|more|settings|aspect ratio|loop|autoplay|sleep timer|subtitle settings|download|watch party|connection|source connection)\b/i;
  // 1) choices already on screen: a group of 2+ siblings that say server / source / mirror
  const named = /\b(servers?|sources?|mirrors?|providers?)\b/i;
  const meta = e => String(e.className && e.className.baseVal === undefined ? e.className : '') + ' ' + e.id + ' ' + [...e.attributes].filter(a => /^data-/.test(a.name)).map(a => a.name + a.value).join(' ');
  const onScreen = () => {
    const all = [...document.querySelectorAll('button,a,li,span,div,[role=tab],[role=button],[role=option]')].filter(e => {
      const t = label(e);
      // not a menu's own row that only says what it opens (a player's "Server" and "Provider" rows)
      if (t.length < 2 || t.length > 28 || /^(servers?|sources?|mirrors?|providers?|episodes?|seasons?)$/i.test(t) || settingRow.test(t)) return false;
      const r = e.getBoundingClientRect();
      if (r.width < 10 || r.height < 10 || r.width > 420 || !leaf(e)) return false;
      return /^(server|source|mirror|provider|player|embed)\b/i.test(t) || /\bserver$|^backup\b/i.test(t) || named.test(meta(e));
    });
    const g = new Map();
    for (const e of all) { const p = e.parentElement; if (!g.has(p)) g.set(p, []); g.get(p).push(e); }
    let out = [];
    for (const v of g.values()) if (v.length >= 2) out = out.concat(v);
    return out.slice(0, 12).map(e => ({ label: label(e), on: isOn(e), el: e, ...(has4kBadge(e) ? { has4k: true } : {}) }));
  };

  // The current entry often just has a different class from the rest (Tailwind sites): mark the odd one out
  const markOdd = list => {
    const cls = list.map(x => String(x.el.className)), n = new Map();
    cls.forEach(c => n.set(c, (n.get(c) || 0) + 1));
    const odd = list.filter((x, i) => n.get(cls[i]) === 1);
    if (list.length >= 3 && odd.length === 1 && !list.some(x => x.on)) odd[0].on = true;
    return list;
  };

  // 1b) a "Server(s)" or "Quality" heading with entries under it, even inside a popup that is hidden right now
  //     (hidden entries can still be pressed from script)
  const headRe = /^(servers?|sources?|mirrors?|providers?)(\s*[·:(-]?\s*\d+\)?)?$/i, qualRe = /^(quality|qualities|resolution)$/i;
  // AUDIO (a language list: English, Hindi...) is its own group; SUBTITLES only marks where the audio list ends
  // (not a plain "Language" heading: that is often the site's own language switcher, whose links leave the page)
  const audioHeadRe = /^(audio|audio languages?|audio tracks?|dubs?)$/i, subsHeadRe = /^(subtitles?|captions?|cc|languages?)$/i;
  // Text of an entry from its leaf pieces, so "1080p" + "Full HD" reads "1080p Full HD" (works while hidden)
  const textOf = e => [...e.querySelectorAll('*')].filter(c => !c.children.length).map(c => (c.textContent || '').trim()).filter(Boolean).join(' ') || (e.textContent || '').trim();
  // Just the name of an entry ("Lavender" of "Lavender No stream found")
  const firstText = e => [...e.querySelectorAll('*')].filter(c => !c.children.length).map(c => (c.textContent || '').trim()).find(Boolean) || (e.textContent || '').trim();
  // A server's or language's name: its first piece that is not a badge, a number or a ping ("Theia" of "4K Theia", "Spectrum" of
  // "01 Spectrum", "Eren" of "Eren Main 4K 404 ms")
  const badge = /^(4k|uhd|fhd|hd|sd|hq|cam|new|hot|beta|main|backup|stable|multilang|multi-?(lang|audio)|available|unavailable|connecting…?|not checked|up to 4k|didn't play|no details|no data|measuring speed|\d+(\.\d+)?\s*mbps|waiting|found|ready|switch|playing|\d{1,3}|\d+\s*ms|\d{3,4}p|…|\.\.\.)$/i;
  const has4kBadge = e => /\b(?:4k|uhd|2160p?)\b/i.test(textOf(e) + ' ' + ((e.getAttribute && (e.getAttribute('aria-label') || e.getAttribute('title'))) || ''));
  const nameOf = e => {
    const p = [...e.querySelectorAll('*')].filter(c => !c.children.length && !c.closest('[aria-hidden=true]')).map(c => (c.textContent || '').trim()).filter(t => t && /[\p{L}\p{N}]/u.test(t));
    // without a flag or an icon in front ("🇺🇸Miami")
    return (p.find(t => !badge.test(t)) || p[0] || (e.textContent || '').trim()).replace(/^[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200d\s]+|[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200d\s]+$/gu, '');
  };
  // Elements that are on screen now: a menu that only becomes visible (already in the page) shows up as "new" against this
  const shownSet = () => new Set([...document.getElementsByTagName('*')].filter(e => e.getClientRects().length));
  const fresh = before => [...document.getElementsByTagName('*')].filter(e => !before.has(e) && e.getClientRects().length);
  // A player's own button, not the site's: not in its navigation or a link, and in a box that holds a video about its size
  // (a site's sidebar "Settings" opened the site's settings page and left the player)
  const playerish = b => {
    if (b.closest('nav,aside,header,footer,[role=navigation],a[href]')) return false;
    const v = [...document.querySelectorAll('video')].sort((a, c) => c.clientWidth - a.clientWidth)[0];
    if (!v) return false;
    const q = v.getBoundingClientRect();
    for (let n = b.parentElement; n && n !== document.body && n !== document.documentElement; n = n.parentElement)
      if (n.contains(v)) { const r = n.getBoundingClientRect(); return r.width * r.height <= Math.max(q.width * q.height * 3, 1); }
    return false;
  };
  // Quality / server exclusion so a 1080p/720p selector or mirror list never pretends to be audio languages.
  const audioWords = /^(sub(bed|s)?|dub(bed|s)?|raw|soft-?sub|hard-?sub|multi(-audio)?|original)$/i;
  const qualityName = /^(\d{3,4}[pi](\d{2})?|4k|8k|2k|uhd|fhd|hd|sd|auto|auto\s*\(.*\)|original|full\s*hd|high|medium|low|best|worst)$/i;
  const serverName = /\.(com|net|org|io|tv|me|to|cc|xyz|vip|top|site|club|live|pro|info|co)$|^server\s*\d|^srv\s*\d|^vids?stream|^filemoon|^streamtape|^mp4upload|^dood/i;
  const notAudio = names => names.length > 0 && (names.every(n => qualityName.test(n.trim())) || (names.some(n => serverName.test(n.trim())) && !names.some(n => audioWords.test(n.trim()))));

  const headed = () => {
    const out = { s: [], q: [], a: [] };
    const heads = [...document.querySelectorAll('*')].filter(h => {
      if (h.children.length > 1 || h.closest(optSel)) return false;
      const t = (h.textContent || '').trim();
      return headRe.test(t) || qualRe.test(t) || audioHeadRe.test(t) || subsHeadRe.test(t);
    });
    for (const h of heads) {
      const t = (h.textContent || '').trim();
      const kind = headRe.test(t) ? 's' : qualRe.test(t) ? 'q' : audioHeadRe.test(t) ? 'a' : '';
      if (!kind || out[kind].length) continue;
      // the other lists' headings (not this heading's own wrapper or inner element, which match the same word)
      const others = heads.filter(o => o !== h && !o.contains(h) && !h.contains(o));
      const after = (a, b) => !!(a.compareDocumentPosition(b) & 4);   // b comes after a
      for (let c = h.parentElement, i = 0; c && i < 3; c = c.parentElement, i++) {
        // A box that also holds another list's heading (Quality and Server side by side, or one under the other): only what
        // sits between this heading and the next one. With just "Auto" under Quality (an adaptive stream) the whole box used
        // to be read, Auto plus every server, as qualities
        const shared = others.filter(o => c.contains(o)), next = shared.find(o => after(h, o));
        const mine = e => !shared.length || (after(h, e) && (!next || after(e, next)));
        // an audio box can hold its subtitle buttons too ("External subtitles", "Upload", "Subtitle style"): languages only, no links
        // (not the icon buttons beside each entry: a Favorite star, a pin)
        const opts = [...c.querySelectorAll(optSel)].filter(e => leaf(e) && !e.contains(h) && mine(e) && !(kind === 'a' && (e.matches('a[href]') || /subtitle|caption|upload|style|sync|appearance|customi[sz]e|search|^off$|^none$/i.test(textOf(e))))
          && nameOf(e) && !junk.test(e.getAttribute('aria-label') || ''));
        // a quality reads whole ("1080p Full HD"); a server or language by its name only ("Vexon" of "Vexon Ready", "Hindi" of "Hindi BigBang")
        const names = opts.map(kind === 'q' ? textOf : nameOf);
        if (opts.length >= 2 && names.every(n => n.length >= 1 && n.length <= 30 && !junk.test(n)) && new Set(names).size > 1 && !(kind === 'a' && notAudio(names))) {
          const seen = {};
          out[kind] = markOdd(opts.slice(0, 24).map((e, j) => { const c = seen[names[j]] = (seen[names[j]] || 0) + 1; return { label: c > 1 ? names[j] + ' #' + c : names[j], on: isOn(e), el: e, ...(kind !== 'a' && has4kBadge(e) ? { has4k: true } : {}) }; }));
          break;
        }
      }
    }
    return out;
  };

  // 1c) native <select> dropdowns: custom-styled players (anime sites especially) keep their real choices in <select>s behind the pretty ones.
  //     AUDIO / LANGUAGE (sub, dub) is its own group ('a'): the language is picked first, then the server (whose list changes with it)
  const capRe = /^(audio|languages?|lang|servers?|sources?|mirrors?|providers?|quality|qualities|resolution)\b/i;
  const caps = root => [...root.querySelectorAll('*')].filter(e => e.children.length <= 1 && !e.closest('select,option') && (e.textContent || '').trim().length < 24 && capRe.test((e.textContent || '').trim()));
  const kindOf = hint => /audio|lang|dub/i.test(hint) ? 'a' : /server|source|mirror|provider/i.test(hint) ? 's' : /quality|resolution/i.test(hint) ? 'q' : '';
  const selects = () => {
    const out = { s: [], a: [], q: [] };
    const all = [...document.querySelectorAll('select')].filter(x => x.options.length >= 2 && x.options.length <= 40);
    for (const sel of all) {
      const names = [...sel.options].map(o => (o.textContent || '').trim());
      if (names.some(n => !n || n.length > 40)) continue;
      // episode ranges, page numbers, years: not a server or language. (The dash is escaped: ",-–" was a range that matched
      // nearly every letter, so dropdowns like Sub / Dub or Vidstream / Mp4upload were skipped as "numbers")
      if (names.every(n => /^[\d\s.,\-–]+$/.test(n))) continue;
      // nor the seasons ("Season 1" .. "Season 5"), whatever caption sits near it
      if (names.every(n => /^(season|s)\s*\d+/i.test(n)) || /season/i.test(sel.getAttribute('aria-label') || sel.name || '')) continue;
      let kind = kindOf([sel.getAttribute('aria-label'), sel.name, sel.id].join(' '));
      const lab = !kind && sel.id && document.querySelector('label[for="' + CSS.escape(sel.id) + '"]');
      if (lab) kind = kindOf(lab.textContent || '');
      // captions in a row above the dropdowns (AUDIO, SERVER (6)): the n-th caption names the n-th dropdown
      for (let a = sel.parentElement, i = 0; !kind && a && i < 6; a = a.parentElement, i++) {
        const sels = [...a.querySelectorAll('select')].filter(x => x.options.length >= 2), cs = caps(a);
        if (sels.length >= 2 && cs.length === sels.length) kind = kindOf((cs[sels.indexOf(sel)].textContent || '').trim());
        else if (sels.length === 1 && cs.length && i < 3) kind = kindOf((cs.filter(c => c.compareDocumentPosition(sel) & 4).pop() || cs[0]).textContent || '');
      }
      if (!kind && names.every(n => audioWords.test(n))) kind = 'a';
      if (kind === 'a' && notAudio(names)) kind = '';
      if (kind) out[kind] = out[kind].concat(names.map((n, i) => ({ label: n, on: sel.selectedIndex === i, sel, idx: i, ...(kind !== 'a' && /\b(?:4k|uhd|2160p?)\b/i.test(n) ? { has4k: true } : {}) })));
    }
    return out;
  };

  // 1d) ARIA comboboxes (the phone layout of the same players): a button that says what it picks (aria-label "Language", "Server")
  //     and opens a listbox only when pressed: open it, read the options, close it again
  const shown = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const visibleOptions = () => [...document.querySelectorAll('[role=option],[role=menuitem],[role=menuitemradio]')].filter(shown);
  const picked = e => e.getAttribute('aria-selected') === 'true' || e.getAttribute('aria-checked') === 'true' || e.getAttribute('data-state') === 'checked' || e.hasAttribute('data-selected') || /\b(selected|active|current)\b/i.test(String(e.className));
  const comboBtn = kind => [...document.querySelectorAll('[role=combobox],button[aria-haspopup=listbox],button[aria-haspopup=menu],button[aria-haspopup=true]')].find(b => shown(b) && kindOf(b.getAttribute('aria-label') || '') === kind);
  const closeList = async b => {
    for (const t of [document.activeElement, document, document.body]) if (t) t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    await wait(120);
    if (visibleOptions().length) { click(b); await wait(150); }
  };
  const combos = async () => {
    const out = { s: [], a: [], q: [] };
    for (const kind of ['a', 's']) {   // not quality: Easy Player picks it, and opening that menu shows on screen
      let b = comboBtn(kind);
      if (!b && document.querySelector('video')) { await wake(); b = comboBtn(kind); }   // the player's controls hide after a few seconds
      if (!b) continue;
      const before = new Set(visibleOptions());
      click(b);
      await wait(350);
      const opts = visibleOptions().filter(o => !before.has(o));
      const names = opts.map(textOf);
      const now = firstText(b);
      if (opts.length >= 2 && names.every(n => n.length >= 1 && n.length <= 40)) out[kind] = opts.map((o, i) => ({ label: nameOf(o), on: picked(o) || names[i] === now, combo: b, ...(kind !== 'a' && (has4kBadge(o) || /\b(?:4k|uhd|2160p?)\b/i.test(names[i])) ? { has4k: true } : {}) }));
      await closeList(b);
    }
    return out;
  };

  // 1e) Sub / Dub as buttons or tabs side by side (SUB | DUB)
  const audioToggles = () => {
    const all = [...document.querySelectorAll('button,[role=tab],[role=radio],a,li')].filter(e => leaf(e) && shown(e) && audioWords.test(label(e).replace(/\s*\(.*\)$/, '')));
    const g = new Map();
    for (const e of all) { const p = e.parentElement; if (!g.has(p)) g.set(p, []); g.get(p).push(e); }
    for (const v of g.values()) if (v.length >= 2) return v.map(e => ({ label: label(e), on: isOn(e) || e.getAttribute('aria-pressed') === 'true', el: e }));
    return [];
  };

  // 1f) <details> dropdowns: the summary says the current pick, the buttons inside are the choices (7Movies: Direct / Embed, then
  //     BigBang, Vexon...). Pressed from script while closed. A mode list (Direct / Embed) is not a server list
  const detailsList = () => {
    const lists = [];
    for (const d of document.querySelectorAll('details')) {
      const opts = [...d.querySelectorAll(optSel)].filter(e => leaf(e) && !e.closest('summary')), names = opts.map(textOf);
      const now = ((d.querySelector('summary') || {}).textContent || '').trim();
      if (opts.length < 2 || !names.includes(now) || names.some(n => !n || n.length > 30 || junk.test(n)) || names.every(n => /^(direct|embed|iframe|auto)$/i.test(n))) continue;
      lists.push(names.map((n, i) => ({ label: n, on: n === now, el: opts[i], ...(has4kBadge(opts[i]) ? { has4k: true } : {}) })));
    }
    return lists.sort((a, b) => b.length - a.length)[0] || [];
  };

  // A real list names its entries apart: a pair of "10"s (the player's skip buttons, drawn again) is not a server list
  const distinct = l => l.length >= 2 && new Set(l.map(x => x.label)).size === l.length && !l.every(x => /^([+-]\d+|\d+\s*s(ec)?)$/i.test(x.label))
    && !l.some(x => /^(home|movies|tv( shows)?|series|search|skip intro|watch options|log ?in|sign (in|up)|my list|discord|telegram)$/i.test(x.label));

  // 2) a button called Servers / Sources that opens a menu: open it, read the entries, close it again
  const openers = () => [...document.querySelectorAll('button,[role=button],a')].filter(b => {
    const say = [b.getAttribute('aria-label'), b.title, label(b)].map(x => (x || '').trim());
    // "Servers", "Select Direct Server", or a pill that names the current one ("Server: Jett, 1080p. Change server")
    return say.some(t => /^(servers?|sources?|mirrors?|(change|select)( \w+)? (server|source))$/i.test(t)) || /^(server|source):/i.test(say[0])
      || /^(server|source)\b.*\bchange (server|source)$/i.test(say[0]) || /^(server|source) ·/i.test(say[1]);
  });
  const entries = added => added.filter(e => e.matches(optSel) && leaf(e)).filter(e => {
    const t = nameOf(e);
    // not the menu's own header or back row ("Servers", "Audio"), nor a guided tour's buttons
    return t.length >= 1 && t.length <= 30 && !junk.test(t) && !junk.test(e.getAttribute('aria-label') || '') && !/^(servers?|sources?|audio|languages?|episodes?|seasons?|skip tour|next|previous)$/i.test(t) && !/^(more|show|load) (servers?|sources?)\b/i.test(textOf(e)) && !e.matches('[role=tab]') && !settingRow.test(textOf(e)) && !/tour/i.test(String(e.className));
  });
  const closeMenu = (added, op) => {
    const x = added.find(e => /close|dismiss|cancel/i.test(e.getAttribute('aria-label') || e.title || ''));
    click(x || op);
  };
  const viaMenu = async () => {
    let ops = openers();
    if (!ops.length) { await wake(); ops = openers(); }
    for (const op of ops) {
      const before = shownSet();
      click(op);
      // the panel may slide in after the player redraws its own controls: look again a moment later
      let added = [], list = [];
      for (let i = 0; i < 3 && !distinct(list); i++) {
        await wait(i ? 500 : 700);
        added = fresh(before);
        // a first-run guide in place of the menu (Lightflix): skip it, then open the menu again
        const tour = added.find(e => e.matches('button,[role=button]') && /^skip( the)? (tour|guide|tutorial)$/i.test(label(e) || e.textContent.trim()));
        if (tour) { click(tour); await wait(400); click(op); await wait(700); added = fresh(before); }
        list = entries(added).slice(0, 24).map(e => ({ label: nameOf(e), on: isOn(e), menu: true, ...(has4kBadge(e) ? { has4k: true } : {}) }));
        const hs = headed().s;
        if (distinct(hs)) list = hs.map(x => ({ label: x.label, on: x.on, menu: true, ...(x.has4k ? { has4k: true } : {}) }));
        const seen = {};
        list.forEach(x => { const n = seen[x.label] = (seen[x.label] || 0) + 1; if (n > 1) x.label += ' #' + n; });
      }
      closeMenu(added, op);
      if (distinct(list)) return list;
    }
    return [];
  };
  // 2c) languages a player draws only once its "Audio" / "Audio & Subtitles" button is pressed (vidrift): open, read, close with Escape
  //     (the entries stay in the page, so a pick presses them like any other)
  const viaAudio = async () => {
    const op = [...document.querySelectorAll('button,[role=button]')].find(b => ([b.getAttribute('aria-label'), b.title, b.textContent].some(t => /^audio( (&|and) subtitles| languages?| tracks?)?$/i.test((t || '').trim()))
      || /^audio$/i.test(firstText(b))) && playerish(b));
    if (!op) return [];
    const before = shownSet();
    click(op);
    await wait(600);
    let a = headed().a;
    // a settings row ("Audio  English") that swaps the panel to the languages: the entries that came on screen
    if (a.length < 2) { const l = entries(fresh(before)).map(e => ({ label: nameOf(e), on: isOn(e), el: e })); if (distinct(l) && l.length <= 24) a = l; }
    for (const t of [document.activeElement, document, document.body]) if (t) t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    return a;
  };
  // 2b) Servers hide one level deeper: a Settings button opens a menu with a "Source" / "Server" row, which opens the list
  const settingsBtns = () => [...document.querySelectorAll('button,[role=button]')].filter(b => /^(settings?|options?|more options|menu|playback settings|player settings)$/i.test((b.getAttribute('aria-label') || b.title || label(b)).trim()) && playerish(b));
  const ownText = e => { const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT); for (let n; (n = w.nextNode());) { const t = n.textContent.trim(); if (t) return t; } return ''; };
  const sourceRow = added => added.find(e => e.matches(optSel) && (/^(servers?|sources?)$/i.test(firstText(e)) || /^(servers?|sources?)$/i.test(ownText(e)) || /^(servers?|sources?)\b/i.test(textOf(e)) || /^(server|source)\b/i.test(e.getAttribute('aria-label') || '')));
  // The site may already have the Settings menu open (some keep it open after a pick): then use it instead of clicking again
  const openRow = () => [...document.querySelectorAll(optSel)].find(e => /^(servers?|sources?)$/i.test(firstText(e)) && e.closest('[role=dialog],[role=menu]'));
  const sourceList = before => {
    const dlg = [...document.querySelectorAll('[role=dialog],[role=menu],[role=listbox],[role=group],[aria-label]')].reverse().find(d => !d.matches(optSel) && /server|source/i.test(d.getAttribute('aria-label') || '') && d.getClientRects().length);
    // no labelled dialog: what came on screen once the row was pressed (the whole page held Skip Intro, Next and the like)
    return entries(dlg ? [...dlg.querySelectorAll('*')] : before ? fresh(before) : []);
  };
  const viaSettings = async () => {
    let ops = settingsBtns();
    if (!ops.length) { await wake(); ops = settingsBtns(); }
    for (const op of ops) {
      const before = shownSet();
      let row = openRow(), added = [];
      if (!row) {
        click(op);
        await wait(700);
        added = fresh(before);
        row = sourceRow(added);
      }
      let list = [];
      if (row) { const b2 = shownSet(); click(row); await wait(700); list = sourceList(b2); }
      const names = list.map(nameOf), marks = list.map(isOn), flags4k = list.map(has4kBadge);
      closeMenu(added, op);
      if (list.length >= 2) return names.slice(0, 24).map((n, i) => ({ label: n, on: marks[i], settings: true, ...(flags4k[i] ? { has4k: true } : {}) }));
    }
    return [];
  };
  // Press a listed choice (a menu has to be opened again first, then the entry with that label is pressed)
  const choose = (sel, idx) => {
    // the way a user's pick reaches React and friends: set through the native setter, then fire input and change
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    set.call(sel, sel.options[idx].value);
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const press = async it => {
    if (it.combo) {
      const b = document.contains(it.combo) ? it.combo : comboBtn(it.kind);
      if (!b) return;
      click(b);
      await wait(450);
      const t = visibleOptions().find(o => nameOf(o) === it.label || textOf(o) === it.label);
      if (t) click(t); else await closeList(b);
      return;
    }
    if (it.sel) {
      if (!document.contains(it.sel)) { const fresh = selects()[it.kind].find(x => x.label === it.label); if (fresh) choose(fresh.sel, fresh.idx); }
      else choose(it.sel, it.idx);
      return;
    }
    if (it.el && document.contains(it.el)) { click(it.el); return; }
    // The page re-drew its list while it was paused: find the entry again by its name
    if (it.el) {
      const fresh = (it.kind === 'a' ? headed().a.concat(audioToggles()) : headed()[it.kind === 'q' ? 'q' : 's'].concat(it.kind === 's' ? detailsList() : [])).find(x => x.label === it.label);
      if (fresh) { click(fresh.el); return; }
    }
    if (it.settings) {
      let op = settingsBtns()[0];
      if (!op) { await wake(); op = settingsBtns()[0]; }
      if (!op) return;
      const before = new Set(document.getElementsByTagName('*'));
      let row = openRow();
      if (!row) {
        click(op);
        await wait(700);
        row = sourceRow([...document.getElementsByTagName('*')].filter(e => !before.has(e)));
      }
      if (!row) return;
      const b2 = shownSet();
      click(row);
      await wait(700);
      const t = sourceList(b2).find(e => nameOf(e) === it.label);
      if (t) click(t);
      return;
    }
    if (!it.menu) return;
    let op = openers()[0];
    if (!op) { await wake(); op = openers()[0]; }
    if (!op) return;
    click(op);
    await wait(700);
    const m = /^(.*) #(\d+)$/.exec(it.label), base = m ? m[1] : it.label;
    const t = [...document.querySelectorAll(optSel)].filter(e => leaf(e) && nameOf(e) === base)[m ? +m[2] - 1 : 0];
    if (t) click(t);
  };

  // Some sites hide their stream behind URLs with no .m3u8 in them: watch what the page downloads and
  // recognise a playlist by its first bytes, then tell the app
  const MANIFEST_CAP = 262144;
  const isHlsHead = h => /^\s*\uFEFF?#EXTM3U/.test(h);
  const isMpdHead = h => /^\s*\uFEFF?(<\?xml[^>]*>\s*)?<MPD[\s>]/i.test(h);
  const report = (url, dash, manifestText) => {
    try {
      const u = new URL(url, location.href);
      const cross = u.origin !== location.origin ? u.origin : '';
      const text = typeof manifestText === 'string' && manifestText.length > 0 ? manifestText.slice(0, MANIFEST_CAP) : '';
      if (window.EasyPlay) {
        if (text) EasyPlay.stream(u.href, !!dash, location.href, cross, text);
        else EasyPlay.stream(u.href, !!dash, location.href, cross);
      } else if (window !== top) {
        const msg = { fp: 'stream', url: u.href, dash: !!dash, pageUrl: location.href, crossOrigin: cross };
        if (text) msg.manifestText = text;
        parent.postMessage(msg, '*');
      }
    } catch (e) { }
  };
  const sniff = (url, body) => {
    const head = body.slice(0, 128);
    if (isHlsHead(head)) report(url, false, body.slice(0, MANIFEST_CAP));
    else if (isMpdHead(head)) report(url, true, body.slice(0, MANIFEST_CAP));
  };
  // Inspect playing/loaded <video> tags (direct URLs or MSE blobs) across every frame
  const promoVideoRe = /(?:^|[/._-])(promo|promos|preroll|pre-roll|bumper|bumpers|trailer|trailers|teaser|teasers|preview|previews|sample|samples|featurette|clip)(?:[/._-]|$)|(?:googlevideo\.com|youtube\.com\/embed|youtube-nocookie\.com\/embed|youtu\.be|imdb\.com\/video)/i;
  const trailerContainerRe = /trailer|teaser|preview/i;
  const hasTrailerAncestor = el => {
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const id = String(cur.id || '');
      const cls = cur.className && cur.className.baseVal !== undefined ? String(cur.className.baseVal) : String(cur.className || '');
      if (trailerContainerRe.test(id) || trailerContainerRe.test(cls)) return true;
    }
    return false;
  };
  const resMediaRe = /(\.(m3u8|mpd|mp4|mkv|webm|flv)|m3u8|mpd|playlist|master|manifest)/i;
  const resIgnoreRe = /\.(svg|ico|woff2?|ttf|otf|css|js|png|jpe?g|gif|webp|vtt|srt)(\?|$)/i;
  const seenPlaySrc = new Set();
  const qualRank = s => {
    const t = String((s && (s.label || s.html || s.size || s.height || s.quality || s.file || s.url || s.src)) || '');
    if (/\b(?:2160|4k|uhd)\b/i.test(t)) return 2160;
    if (/\b(?:1440|2k)\b/i.test(t)) return 1440;
    if (/\b(?:1080|fhd)\b/i.test(t)) return 1080;
    if (/\b(?:720|hd)\b/i.test(t)) return 720;
    if (/\b480\b/i.test(t)) return 480;
    if (/\b360\b/i.test(t)) return 360;
    const n = Number(s && (s.size || s.height));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const reportSorted = list => {
    list
      .filter(x => x && typeof x.url === 'string' && /^https?:/i.test(x.url) && !promoVideoRe.test(x.url))
      .sort((a, b) => qualRank(b) - qualRank(a))
      .forEach(x => report(x.url, /\.mpd(\?|$)/i.test(x.url)));
  };
  const inspectVideos = () => {
    try {
      if (window.jwplayer) {
        try {
          const jw = window.jwplayer();
          const item = jw && jw.getPlaylistItem && jw.getPlaylistItem();
          const cands = [];
          if (item && Array.isArray(item.sources)) item.sources.forEach(s => { if (s && s.file) cands.push(Object.assign({}, s, { url: s.file })); });
          if (item && item.file) cands.push(Object.assign({}, item, { url: item.file }));
          reportSorted(cands);
        } catch (e) { }
      }
      // Common JS player instances (video.js, Artplayer, DPlayer, Plyr, Clappr) often hold the stream URL before decoding starts.
      try {
        const cands = [];
        if (window.videojs && typeof window.videojs.getAllPlayers === 'function') {
          window.videojs.getAllPlayers().forEach(p => {
            if (p && typeof p.currentSources === 'function') {
              const srcs = p.currentSources();
              if (Array.isArray(srcs)) srcs.forEach(s => { if (s && (s.src || s.file)) cands.push(Object.assign({}, s, { url: s.src || s.file })); });
            }
            const u = p && typeof p.currentSrc === 'function' ? p.currentSrc() : '';
            if (u) cands.push({ url: u });
          });
        }
        for (const inst of [window.player, window.art, window.dp, window.clappr]) {
          if (!inst || typeof inst !== 'object') continue;
          if (inst.option && Array.isArray(inst.option.quality)) {
            inst.option.quality.forEach(q => { if (q && q.url) cands.push(Object.assign({}, q, { url: q.url })); });
          }
          if (inst.options && inst.options.video && Array.isArray(inst.options.video.quality)) {
            inst.options.video.quality.forEach(q => { if (q && q.url) cands.push(Object.assign({}, q, { url: q.url, label: q.name })); });
          }
          if (inst.source && Array.isArray(inst.source.sources)) {
            inst.source.sources.forEach(s => { if (s && (s.src || s.url)) cands.push(Object.assign({}, s, { url: s.src || s.url })); });
          }
          const u =
            (typeof inst.currentSrc === 'function' ? inst.currentSrc() : '') ||
            (typeof inst.url === 'string' ? inst.url : '') ||
            (inst.options && typeof inst.options.url === 'string' ? inst.options.url : '') ||
            (inst.video && typeof inst.video.src === 'string' ? inst.video.src : '');
          if (u) cands.push({ url: u });
        }
        reportSorted(cands);
      } catch (e) { }
      const vids = [...document.querySelectorAll('video')];
      for (const v of vids) {
        if ((v.muted && v.loop) || hasTrailerAncestor(v)) continue;
        const sEl = v.querySelector && v.querySelector('source[src]');
        const src = v.currentSrc || v.src || (sEl ? sEl.src : '') || '';
        if (!src) continue;
        const dur = Number(v.duration || 0);
        if (Number.isFinite(dur) && dur > 0 && dur < 300) continue;
        const w = Number(v.videoWidth || 0);
        const h = Number(v.videoHeight || 0);
        const passThreshold = dur >= 420 || (!Number.isFinite(dur) && w >= 480 && h >= 270);
        if (/^https?:/i.test(src) && !promoVideoRe.test(src) && passThreshold) {
          if (!seenPlaySrc.has(src)) {
            seenPlaySrc.add(src);
            report(src, /\.mpd(\?|$)/i.test(src));
            if (window.EasyPlay && window.EasyPlay.videoPlaying) {
              window.EasyPlay.videoPlaying({ src, blob: false, duration: dur, width: w, height: h, pageUrl: location.href });
            }
          }
        } else if (/^blob:/i.test(src) && passThreshold) {
          let resources = [];
          try {
            resources = performance.getEntriesByType('resource')
              .map(e => String(e.name || ''))
              .filter(u => /^https?:/i.test(u) && resMediaRe.test(u) && !resIgnoreRe.test(u) && !promoVideoRe.test(u))
              .slice(-24);
          } catch (e) { }
          resources.forEach(u => {
            if (/\.m3u8(\?|$)|\/m3u8\b|manifest|master\.m3u8/i.test(u)) report(u, false);
            else if (/\.mpd(\?|$)/i.test(u)) report(u, true);
          });
          const key = src + '|' + resources.length;
          if (!seenPlaySrc.has(key) && window.EasyPlay && window.EasyPlay.videoPlaying) {
            seenPlaySrc.add(key);
            window.EasyPlay.videoPlaying({ src, blob: true, duration: dur, width: w, height: h, pageUrl: location.href, resources });
          }
        }
      }
    } catch (e) { }
  };
  for (const evName of ['loadedmetadata', 'canplay', 'playing']) {
    document.addEventListener(evName, e => {
      if (e.target instanceof HTMLVideoElement) inspectVideos();
    }, true);
  }
  // The watch goes in before the page's scripts run: players often keep their own copy of fetch from the start.
  // A few sites check, as they start, that fetch and friends are the browser's own and refuse to run otherwise
  // (checked from a fresh frame): there it goes in once the start-up scripts have run. Which sites: the title-links source's
  // "@late" list (host names without the ending), which the app puts in window.__apLate before this script.
  const strict = (window.__apLate || []).some(h => (location.hostname.toLowerCase() + '.').includes('.' + h + '.') || location.hostname.toLowerCase().startsWith(h + '.'));
  const hook = () => {
  try {
    const xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function open() {
      this.addEventListener('load', () => {
        try {
          const t = this.responseType;
          if (t === '' || t === 'text') sniff(this.responseURL, String(this.responseText).slice(0, MANIFEST_CAP));
          else if (t === 'arraybuffer' && this.response && this.response.byteLength < 4e6) sniff(this.responseURL, new TextDecoder().decode(new Uint8Array(this.response, 0, Math.min(this.response.byteLength, MANIFEST_CAP))));
        } catch (e) { }
      });
      return xo.apply(this, arguments);
    };
    const fo = window.fetch;
    window.fetch = function fetch() {
      const p = fo.apply(this, arguments);
      p.then(r => {
        const ct = r.headers.get('content-type') || '', len = +(r.headers.get('content-length') || 0);
        if (/font|css|audio|video\/mp2t/i.test(ct) || /\.(svg|ico|woff2?|ttf|otf|css)(\?|$)/i.test(r.url || '') || len > 524288 || !r.body) return;
        const rd = r.clone().body.getReader();
        const dec = new TextDecoder();
        let acc = '';
        const pump = () => rd.read().then(c => {
          if (c.value) acc += dec.decode(c.value, { stream: !c.done });
          const head = acc.slice(0, 128);
          if (!isHlsHead(head) && !isMpdHead(head)) { rd.cancel().catch(() => { }); return; }
          if (c.done || acc.length >= MANIFEST_CAP) {
            rd.cancel().catch(() => { });
            sniff(r.url, acc.slice(0, MANIFEST_CAP));
            return;
          }
          return pump();
        }).catch(() => { });
        pump();
      }).catch(() => { });
      return p;
    };
  } catch (e) { }
  };
  if (strict && document.readyState === 'loading') addEventListener('DOMContentLoaded', hook, { once: true }); else hook();

  // An episode in the page's own list: the season first (a <select>, tab or button that says "Season 2" / "S2"), then the entry
  // that says 3 / "Ep 3" / "Episode 3 - Name" (or carries data-episode / data-number 3) among 3+ such entries under one parent
  const seasonRe = n => new RegExp('^(season|s)\\s*0*' + n + '(?![0-9])', 'i');
  // also "Season 1 · Episode 3" under the episode's name
  const epAny = /^((play|reveal)\s+)?(season\s*\d+\s*[·•|,-]\s*)?(e|ep|eps|episode)?\.?\s*\d{1,4}(?![0-9])/i;
  const epRe = n => new RegExp('^((play|reveal)\\s+)?(season\\s*\\d+\\s*[·•|,-]\\s*)?(e|ep|eps|episode)?\\.?\\s*0*' + n + '(?![0-9])(?!\\s*(min|mins|h|sec|views?|st|nd|rd|th)\\b)', 'i');
  const epNum = e => e.getAttribute('data-episode') || e.getAttribute('data-number') || e.getAttribute('data-ep');
  // A list that sits behind a button (a player's own Episodes menu, P-Stream): press "Episodes", and when the season shown is not
  // the one wanted, press the season's own button too (it opens the list of seasons)
  const shownBtn = re => [...document.querySelectorAll('button,[role=button],a')].find(b => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && re.test((label(b) || b.getAttribute('aria-label') || b.title || '').trim());
  });
  // a "Choose a season" dropdown (its label says the season shown: "Season 2 3 / 9")
  const seasonMenu = () => [...document.querySelectorAll('button[aria-haspopup],[role=combobox],button[aria-label]')].find(b => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && (b.matches('[aria-haspopup],[role=combobox]') ? /season/i.test((b.getAttribute('aria-label') || '') + ' ' + label(b)) : /^(choose|select|change) season$/i.test(b.getAttribute('aria-label')));
  });
  const epSig = () => [...document.querySelectorAll('a,button,li,[role=button],[role=option],[data-episode]')].filter(x => x.getClientRects().length && epAny.test(label(x))).slice(0, 8).map(x => label(x).slice(0, 40)).join('|');
  const settle = async before => {
    let last = before, still = 0;
    for (let i = 0; i < 24; i++) {
      await wait(300);
      const now = epSig();
      if (now !== before && now === last) { if (++still >= 3) return; } else still = 0;
      last = now;
    }
  };
  // a season control says "Season 2" in its own text or in its first piece ("Season 2" + "13" episodes read "Season 213")
  const saysSeason = (x, s) => seasonRe(s).test(label(x)) || seasonRe(s).test(firstText(x));
  const seasonPick = async s => {
    // a visible dropdown first: a hidden one may drive nothing on screen (a site kept an unused copy of its season list)
    const sels = [...document.querySelectorAll('select')].filter(x => [...x.options].some(o => seasonRe(s).test(o.text.trim())));
    const sel = sels.find(x => x.getClientRects().length && !x.closest('[hidden]')) || sels[0];
    // buttons, tabs, and the plain clickable boxes some sites draw (cheap text test first: this looks at every div)
    const pills = [...document.querySelectorAll('button,a,li,[role=tab],[role=option],[role=button],[role=menuitem],div,span')].filter(x => {
      const t = x.textContent || '';
      return t.length < 40 && /\bs(eason)?\s*\d/i.test(t) && x.getClientRects().length && leaf(x) && !x.matches('[aria-haspopup],[role=combobox]')
        && label(x).length < 40 && saysSeason(x, s) && (x.matches('button,a,li,[role]') || (x.childElementCount <= 3 && getComputedStyle(x).cursor === 'pointer'));
    });
    if (sel && (sel.getClientRects().length || !pills.length)) {
      const i = [...sel.options].findIndex(o => seasonRe(s).test(o.text.trim()));
      if (sel.selectedIndex !== i) { const b = epSig(); choose(sel, i); await settle(b); }
      return true;
    }
    const m = seasonMenu();
    if (m && saysSeason(m, s)) return true;   // already showing that season
    const b = pills.sort((x, y) => x.childElementCount - y.childElementCount)[0];
    if (b) { if (!isOn(b)) { const before = epSig(); click(b); await settle(before); } return true; }
    return false;
  };
  const episodeHit = n => {
    // its own text, or a piece of it: "E3 · 53 min" under the episode's name
    const pieces = x => [label(x), x.getAttribute('aria-label') || ''].concat([...x.querySelectorAll('*')].filter(c => !c.children.length).map(c => (c.textContent || '').trim()).filter(t => t && t.length < 40));
    let all = [...document.querySelectorAll('a,button,li,article,[role=button],[role=option],[data-episode],[data-number],[data-ep]')].filter(x => {
      if (x.matches('[data-season]') || x.closest('[aria-label=Seasons i],[aria-label="Choose season" i]') || (/\bseason\b/i.test(label(x)) && !/\bepisode\b|\bep?\s*\d/i.test(label(x)))) return false;
      const t = label(x) || x.getAttribute('aria-label');
      return epNum(x) !== null || (t && t.length < 400 && pieces(x).some(p => epAny.test(p)));
    });
    const seen = all.filter(x => x.getClientRects().length);
    if (seen.length >= 3) all = seen;
    // 3+ entries under one parent; a row that wraps each entry with its own icons (P-Stream) puts them a level or two further apart
    for (let depth = 1; depth <= 6; depth++) {   // the closest grouping wins
      const g = new Map();
      for (const x of all) {
        let p = x;
        for (let i = 0; i < depth && p; i++) p = p.parentElement;
        if (!g.has(p)) g.set(p, []);
        g.get(p).push(x);
      }
      for (const v of g.values()) {
        if (v.length < 3) continue;
        const hit = v.find(x => +epNum(x) === n) || v.find(x => pieces(x).some(p => epRe(n).test(p)));
        if (hit) {
          // a row that only expands its description, or a wrapper: its link (or button) is what goes to the episode
          if (hit.matches('button[aria-expanded][aria-controls]')) { const a = hit.parentElement && hit.parentElement.querySelector('a[href]'); if (a) return a; }
          if (!hit.matches('a,button,[role=button],[role=option]')) return hit.querySelector('a[href]') || hit.querySelector('button,[role=button]') || hit;
          return hit;
        }
      }
    }
    return null;
  };
  const pickEpisode = async (s, n) => {
    let opened = false, seasonDone = s <= 0;   // the season is chosen once; after that only its episodes are waited for
    // a player draws its Episodes button once it has found a source, and its menu a moment after that: keep looking (~15 s)
    for (let misses = 0, tries = 0; misses < 36 && tries < 45; tries++) {
      let seasonOk = seasonDone || await seasonPick(s);
      if (!seasonOk) {
        // the season dropdown: its options may be bare numbers (1, 2, 3) once it is open
        const menu = seasonMenu() || shownBtn(/^season\s*\d+/i) || [...document.querySelectorAll('div,span')].find(x => x.childElementCount <= 3 && (x.textContent || '').length < 24
          && /^season\s*\d+$/i.test((x.textContent || '').trim()) && x.getClientRects().length && getComputedStyle(x).cursor === 'pointer');
        if (menu) {
          const before = epSig();
          click(menu);
          await wait(900);
          const o = visibleOptions().find(x => { const t = textOf(x).trim(); return t === String(s) || seasonRe(s).test(t) || seasonRe(s).test(firstText(x)); });
          if (o) {
            click(o);
            await wait(500);
            const m2 = seasonMenu();
            if (m2 && !saysSeason(m2, s) && visibleOptions().includes(o)) { o.focus(); for (const t of ['keydown', 'keyup']) o.dispatchEvent(new KeyboardEvent(t, { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })); }
            await settle(before);
            const m3 = seasonMenu();
            seasonOk = !m3 || saysSeason(m3, s);
          } else seasonOk = await seasonPick(s);
        }
      }
      if (seasonOk) seasonDone = true;
      const hit = seasonOk ? episodeHit(n) : null;
      if (hit) {
        hit.scrollIntoView({ block: 'center' });
        click(hit);
        if (/^reveal episode/i.test(hit.getAttribute('aria-label') || '')) {
          await wait(500);
          const row = hit.closest('li,article') || hit.parentElement, p = row && [...row.querySelectorAll('button,a')].find(x => /^play episode/i.test(x.getAttribute('aria-label') || ''));
          if (p) click(p);
        }
        return true;
      }
      if (opened) { await wait(700); continue; }
      let menu = shownBtn(/^(episodes?|episode list|all episodes|seasons?)$/i);
      if (menu && menu.matches('a[href]') && new URL(menu.href, location.href).pathname !== location.pathname) menu = null;
      if (!menu) { misses++; await wake(); await wait(250); continue; }   // the player may not have drawn its controls yet, or hid them
      click(menu);
      opened = true;
      await wait(1000);
    }
    return false;
  };

  // Start the page's player, as a tap on its Play would (after an episode or Sub / Dub was opened from the app)
  const playRe = /\b(vjs-big-play-button|jw-icon-display|plyr__control--overlaid|play-?(btn|button)|big-?play)\b/i;
  const enterRe = /^(enter( site)?|enter here|proceed|i am (18|over 18)|i'm (18|over 18)|continue to (site|website)|agree (and|&) enter)$/i;
  const startPlayer = () => {
    try { if (window.jwplayer && jwplayer().getState && jwplayer().getState() !== 'playing') { jwplayer().play(); return true; } } catch (x) { }
    try {
      const apis = [];
      if (window.videojs && typeof window.videojs.getAllPlayers === 'function') apis.push(...window.videojs.getAllPlayers());
      for (const inst of [window.art, window.dp, window.player, window.clappr]) if (inst && typeof inst === 'object') apis.push(inst);
      for (const p of apis) {
        if (!p || typeof p.play !== 'function') continue;
        const paused = typeof p.paused === 'function' ? p.paused() : (p.paused !== false && p.playing !== true);
        if (paused) { const r = p.play(); if (r && typeof r.catch === 'function') r.catch(() => { }); return true; }
      }
    } catch (x) { }
    const area = e => { const r = e.getBoundingClientRect(); return r.width * r.height; };
    const onTop = e => { const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2; if (y < 0 || y > innerHeight) return true; const t = document.elementFromPoint(x, y); return !t || e === t || e.contains(t) || t.contains(e); };
    const gate = [...document.querySelectorAll('button,a,[role=button]')].find(e => {
      const r = e.getBoundingClientRect();
      if (r.width < 32 || r.height < 20 || r.bottom < 0 || r.top > innerHeight || !onTop(e)) return false;
      const t = (e.innerText || e.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
      return enterRe.test(t);
    });
    if (gate) { click(gate); return true; }
    const b = [...document.querySelectorAll('button,[role=button],div,span,a')].filter(e => {
      if (hasTrailerAncestor(e)) return false;
      const r = e.getBoundingClientRect();
      if (r.width < 24 || r.height < 24 || r.bottom < 0 || r.top > innerHeight || !onTop(e)) return false;
      return /^play( video)?$/i.test((e.getAttribute('aria-label') || e.title || '').trim()) || playRe.test(String(e.className && e.className.baseVal === undefined ? e.className : ''));
    }).sort((x, y) => area(y) - area(x))[0];
    if (b) { click(b); return true; }
    // a title's page with its own Play / Watch now button (it leads to the player)
    const onWatch = window === top && /\/(watch|play|player)\b/i.test(location.pathname + location.hash);
    const w = onWatch ? null : [...document.querySelectorAll('button,a,[role=button]')].filter(e => {
      if (hasTrailerAncestor(e)) return false;
      const r = e.getBoundingClientRect();
      return r.width >= 40 && r.height >= 24 && r.bottom > 0 && r.top < innerHeight * 1.5 && !e.matches('[role=tab]') && onTop(e)
        && /^(\u25B6\s*)?(play|play now|watch|watch now|watch movie|start watching|resume|continue( s\d+\s*:?\s*e\d+)?|from start)$/i.test(nameOf(e) || (e.innerText || '').trim());
    }).sort((x, y) => area(y) - area(x))[0];
    if (w) { click(w); return true; }
    const v = [...document.querySelectorAll('video')].find(x => {
      if (!x.paused || !(x.currentSrc || x.src) || area(x) <= 20000) return false;
      if ((x.muted && x.loop) || hasTrailerAncestor(x)) return false;
      const d = Number(x.duration || 0);
      if (Number.isFinite(d) && d > 0 && d < 300) return false;
      return true;
    });
    if (v) { v.play().catch(() => { }); return true; }
    return false;
  };

  // While the stream plays in the app's player the page's own player stays stopped ({fp:'pause', hold}): playing underneath it
  // kept downloading, and back on the page it started again and was handed over again, in a loop. A press on the page (OK, a
  // tap) frees it, and so does the app when it switches a server or episode there (release, play).
  let hold = false;
  document.addEventListener('play', e => { if (hold && e.target instanceof HTMLMediaElement) e.target.pause(); }, true);
  const held = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (!hold) return held.apply(this, arguments);
    this.pause();
    return Promise.reject(new DOMException('Playing in Easy Player', 'NotAllowedError'));
  };
  const free = () => { if (!hold) return; hold = false; if (window === top) down({ fp: 'release' }); };
  addEventListener('keydown', e => { if (e.isTrusted && /^(Enter| |MediaPlayPause|MediaPlay)$/.test(e.key)) free(); }, true);
  for (const t of ['pointerdown', 'touchstart']) addEventListener(t, e => { if (e.isTrusted) free(); }, true);

  let serversScanBusy = false;
  const up = m => window === top ? (window.EasyPlay && EasyPlay.servers(JSON.stringify(m.items), m.gen | 0)) : parent.postMessage(m, '*');
  const down = m => { for (let i = 0; i < frames.length; i++) try { frames[i].postMessage(m, '*'); } catch (x) { } };
  addEventListener('message', async e => {
    const d = e.data;
    if (!d || typeof d !== 'object' || !d.fp) return;
    if (d.fp === 'pause') { if (d.hold) hold = true; document.querySelectorAll('video,audio').forEach(m => m.pause()); down(d); }
    else if (d.fp === 'release') { hold = false; down(d); }
    else if (d.fp === 'servers') {
      if (serversScanBusy && !d.tries) return;
      serversScanBusy = true;
      let retrying = false;
      try {
        // the top frame looks first, then tells its frames whether to open menus (it found no server list itself) or not
        if (window !== top) down(d);
        const deep = window === top || d.deep !== false;
        const h = headed();
        let ns = selects();
        if (ns.a.length < 2 && ns.s.length < 2 && !(h.a.length >= 2 && h.s.length >= 2) && deep) {   // no <select>s: the phone layout's comboboxes
          const c = await combos();
          ns = { s: ns.s.length >= 2 ? ns.s : c.s, a: ns.a.length >= 2 ? ns.a : c.a, q: ns.q.length ? ns.q : c.q };
        }
        // an AUDIO heading's own list (English, Hindi...) beats a guess from a menu that also holds the subtitle languages
        if (h.a.length >= 2) ns.a = h.a;
        else if (ns.a.length < 2) ns.a = audioToggles();
        if (ns.a.length < 2 && !window.__epRacing) ns.a = await viaAudio();
        // a dropdown that is labelled Server / Source is the most reliable list; guessing from the look of buttons comes after it
        let sv = ns.s.length >= 2 ? ns.s : markOdd(onScreen());
        if (!distinct(sv)) sv = h.s;
        if (!distinct(sv)) sv = detailsList();
        if (!distinct(sv) && deep) sv = await viaMenu();
        if (!distinct(sv) && deep) sv = await viaSettings();
        if (!distinct(sv) || (window !== top && d.deep === false)) sv = [];   // the top page already has the server list
        const qs = h.q.length ? h.q : ns.q;
        items = sv.map(x => Object.assign(x, { kind: 's' })).concat(qs.map(x => Object.assign(x, { kind: 'q' })))
          .concat(ns.a.length >= 2 ? ns.a.map(x => Object.assign(x, { kind: 'a' })) : []);
        const tries = d.tries || 0;
        if (window === top && !tries) down({ fp: 'servers', gen: d.gen, deep: sv.length < 2 });   // the frames look once, right away
        // Nothing yet, and the player is in the page itself: one that builds its menus a moment after its stream starts (Bingr) is
        // looked at again, twice, before the app is told the scan is done and hands the stream over (it waits up to 3 s for this).
        // A page whose player is in a frame has nothing to wait for here
        if (window === top && !items.length && tries < 2 && document.querySelector('video')) { retrying = true; await wait(800); serversScanBusy = false; postMessage({ fp: 'servers', gen: d.gen, tries: tries + 1 }, '*'); return; }
        // the page always answers, also with nothing: the lists of an earlier scan must not outlive it (their entries are gone)
        if (items.length || window === top) up({ fp: 'reply', gen: d.gen, items: items.map((it, i) => ({ k: fid + ':' + i, label: it.label, on: it.on, kind: it.kind, ...(it.has4k ? { has4k: true } : {}) })) });
        if (window === top && window.EasyPlay) EasyPlay.scanDone();
      } finally {
        if (!retrying) serversScanBusy = false;
      }
    } else if (d.fp === 'episode') {
      down(d);
      if (await pickEpisode(d.s, d.e) && window.EasyPlay) EasyPlay.episodeFound();
    } else if (d.fp === 'play') {
      hold = false;
      down(d);
      if (window.__apAllowPlay) window.__apAllowPlay();
      startPlayer();
    } else if (d.fp === 'probe') {
      down(d);
      inspectVideos();
    } else if (d.fp === 'stream') {
      if (window === top) {
        if (window.EasyPlay) {
          if (typeof d.manifestText === 'string' && d.manifestText.length > 0) EasyPlay.stream(d.url, d.dash, d.pageUrl, d.crossOrigin, d.manifestText.slice(0, MANIFEST_CAP));
          else EasyPlay.stream(d.url, d.dash, d.pageUrl, d.crossOrigin);
        }
      } else parent.postMessage(d, '*');
    } else if (d.fp === 'reply') up(d);
    else if (d.fp === 'click') {
      let it = items.find((_, j) => fid + ':' + j === d.k);
      // a Sub / Dub kept from an earlier look at this page: the list was read again since, so find it by its name
      if (String(d.k).startsWith(fid + ':') && d.kind === 'a' && (!it || it.label !== d.label)) {
        const b = comboBtn('a');
        it = selects().a.find(x => x.label === d.label) || headed().a.find(x => x.label === d.label) || audioToggles().find(x => x.label === d.label) || (b ? { combo: b, kind: 'a', label: d.label } : null);
      }
      if (it) press(it);
      down(d);
    }
  });
})();

// Taps, like Brave's pop-up and overlay layers (top frame only, so ad frames can't report themselves):
//   - the link that was tapped goes to the app, which then knows a pop-up to anywhere else is an ad, and opens this link instead
//   - an invisible layer stretched over most of the page (a click-jack for pop-unders) is made click-through before the tap lands
(() => {
  if (window !== top || window.__fpTaps) return;
  window.__fpTaps = 1;
  const invisible = el => {
    const s = getComputedStyle(el);
    if (+s.opacity < 0.1 || s.visibility === 'hidden') return true;
    const clear = c => /rgba\(.*,\s*0\)$|transparent/.test(c);
    return clear(s.backgroundColor) && s.backgroundImage === 'none' && !(el.innerText || '').trim() && !el.querySelector('img,svg,picture,canvas,video,iframe');
  };
  const layer = el => {
    for (let n = el, i = 0; n && n !== document.body && i < 4; n = n.parentElement, i++) {
      const s = getComputedStyle(n);
      if (s.position !== 'fixed' && s.position !== 'absolute') continue;
      const r = n.getBoundingClientRect();
      if (r.width * r.height < innerWidth * innerHeight * 0.6 || !invisible(n)) continue;
      // A player's own click-catcher sits next to its video: leave those alone
      if (n.parentElement && n.parentElement.querySelector('video,iframe')) return null;
      return n;
    }
    return null;
  };
  const down = e => {
    const l = e.target instanceof Element && layer(e.target);
    if (!l) return;
    l.style.setProperty('pointer-events', 'none', 'important');
    e.stopImmediatePropagation();
  };
  addEventListener('pointerdown', down, true);
  addEventListener('touchstart', down, true);
  addEventListener('click', e => {
    const a = e.target instanceof Element && e.target.closest('a[href]');
    if (a && window.EasyPlay && /^https?:/.test(a.href)) EasyPlay.clicked(a.href);
  }, true);
})();

// Nag pop-ups (top frame): "Join our Discord", "What's new in v1.5", donate, "disable your ad blocker", new domain notices.
// A dialog that says one of those is closed with its own Close / Got it / Later button, or taken away when it has none.
// Only for the first half minute of a page: a dialog the user opens later is theirs.
(() => {
  if (window !== top || window.__fpNag) return;
  window.__fpNag = 1;
  const nag = /discord|telegram|reddit|join (us|our)|what'?s new|good news|issues (are|have been) (fixed|resolved)|is back\b|changelog|release notes|announcement|new update|v\d+\.\d+|donat|support us|patreon|ko-?fi|ad ?block|new domain|bookmark|official (site|domain)|mirror/i;
  const closeWord = /^(got it!?|ok(ay)?|close|dismiss|(maybe )?later|no,? thanks|not now|skip|continue( to site)?|i understand|understood|x|×|✕|✖)$/i;
  const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05; };
  const dialogs = () => [...document.querySelectorAll('[role=dialog],[role=alertdialog],[aria-modal=true],dialog[open],[class*=modal i],[class*=popup i],[class*=dialog i],[class*=announce i],[class*=changelog i]')].filter(d => {
    // never the page itself: <body class="modal-open"> (Bootstrap, while any pop-up is open) matched "modal", and with no
    // Close button to press the whole page was taken away
    if (d === document.body || d === document.documentElement || d.querySelectorAll('*').length > 400) return false;
    if (!visible(d) || d.closest('video') || d.querySelector('video,iframe')) return false;
    const r = d.getBoundingClientRect();
    return r.width * r.height > innerWidth * innerHeight * 0.12 && nag.test((d.innerText || '').slice(0, 2000));
  });
  const sweep = () => {
    // a first-visit picker that only wants a confirmation (a language choice): "Continue to <site>"
    const go = [...document.querySelectorAll('button')].find(b => /^continue to \S+$/i.test((b.innerText || '').trim()) && visible(b));
    if (go) go.click();
    for (const d of dialogs()) {
      const b = [...d.querySelectorAll('button,[role=button],a')].find(x => closeWord.test(((x.innerText || '').trim() || x.getAttribute('aria-label') || x.title || '').trim()) && !/discord|telegram|reddit/i.test(x.href || ''));
      if (b) { b.click(); continue; }
      const box = d.closest('[role=dialog],[aria-modal=true],dialog') || d;
      // nothing to press: hide it, with the dimmed layer behind it, and let the page scroll again (hidden, not removed: a React page
      // whose node was taken from under it threw its whole tree away and went blank)
      const back = box.parentElement && getComputedStyle(box.parentElement).position === 'fixed' ? box.parentElement : box;
      back.style.setProperty('display', 'none', 'important');
      for (const el of [document.documentElement, document.body]) if (el && getComputedStyle(el).overflow === 'hidden') el.style.setProperty('overflow', 'auto', 'important');
    }
  };
  try { sweep(); } catch (e) { }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { try { sweep(); } catch (e) { } }, { once: true });
  let n = 0;
  const t = setInterval(() => { try { sweep(); } catch (e) { } if (++n > 30) clearInterval(t); }, 1000);
  // Subtitles a page's player has but has not downloaded (most load a file only once captions are turned on in them): its <track>
  // elements and the .vtt / .srt addresses in its settings, with their labels, go to the app so its own player offers them (issue #37)
  const subsSeen = new Set();
  const harvest = () => {
    if (window.__epRacing || !window.EasyPlay || !EasyPlay.subtitle) return;
    const add = (u, label) => {
      try { u = new URL(u.replace(/\\\//g, '/'), location.href).href; } catch (e) { return; }
      // seek-bar pictures and chapter lists are .vtt files too: never subtitles
      if (!/^https?:/.test(u) || /thumb|sprite|preview|storyboard|chapter|tiles?\b/i.test(u.split('?')[0]) || subsSeen.has(u) || subsSeen.size >= 12) return;
      subsSeen.add(u);
      EasyPlay.subtitle(u, (label || '').trim(), location.href);
    };
    document.querySelectorAll('track[src]').forEach(t => { if (!t.kind || /subtitles|captions/i.test(t.kind)) add(t.getAttribute('src'), t.label || t.srclang); });
    const html = document.documentElement ? document.documentElement.innerHTML : '';
    if (!/\.(vtt|srt|ass|ssa)\b/i.test(html)) return;
    // a player's track list: {"file": ".../en.vtt", "label": "English"} (either order, JSON slashes escaped or not)
    for (const m of html.matchAll(/\{[^{}]{0,400}?\.(?:vtt|srt|ass|ssa)\b[^{}]{0,400}?\}/gi)) {
      if (/["']?kind["']?\s*:\s*["'](thumbnails|chapters|metadata|descriptions)["']/i.test(m[0])) continue;
      const u = m[0].match(/["']?(?:file|src|url|path)["']?\s*:\s*["']([^"']+?\.(?:vtt|srt|ass|ssa)(?:\?[^"']*)?)["']/i);
      const l = m[0].match(/["']?(?:label|lang|language|srclang|name)["']?\s*:\s*["']([^"']{1,40})["']/i);
      if (u) add(u[1], l && l[1]);
    }
    for (const m of html.matchAll(/https?:(?:\\?\/){2}[^"'\s<>()]+?\.(?:vtt|srt|ass|ssa)(?:\?[^"'\s<>()]*)?(?=["'\s<>()])/gi)) add(m[0], '');
  };
  let h = 0;
  const ht = setInterval(() => { try { harvest(); } catch (e) { } if (++h > 20) clearInterval(ht); }, 1500);
  document.addEventListener('play', () => { try { harvest(); } catch (e) { } }, true);
  document.addEventListener('DOMContentLoaded', () => { try { harvest(); } catch (e) { } });   // before the stream is handed over (0.7 s after it shows)
})();

// Overlay ads (top frame): an ad script puts its picture in a frame, inside a box fixed over everything at the highest
// z-index there is, added straight to <body> or <html>: fake dialogs ("install this browser to unlock", "I'm not a robot"),
// in-page "notifications". Their hosts change every few days, so no blocklist has them: the box gives them away.
// It is hidden and its frames emptied (their scripts stop) as soon as it shows up, and again whenever the script brings it
// back. Only a box whose frames the script wrote itself (srcdoc, or no address): a consent dialog sits the same way, but
// its frame loads from its provider, and hiding it would leave the page locked behind it. A site's own dialog is part of
// its page and carries no frame, a player is never fixed on top of everything, and the app's own button (#fp-native) is
// left alone.
(() => {
  if (window !== top || window.__fpAds) return;
  window.__fpAds = 1;
  const frames = el => [...el.querySelectorAll('iframe'), ...(el.shadowRoot ? el.shadowRoot.querySelectorAll('iframe') : [])];
  const written = f => f.hasAttribute('srcdoc') || !/^https?:/i.test(f.getAttribute('src') || '');
  const isAd = el => {
    if (!(el instanceof HTMLElement) || el.id.startsWith('fp-')) return false;
    const s = getComputedStyle(el);
    if (s.position !== 'fixed' || !(+s.zIndex >= 2147483000) || s.display === 'none') return false;
    const fs = frames(el);
    return fs.length > 0 && fs.every(written) && !el.querySelector('video');
  };
  const look = el => {
    try {
      if (!isAd(el)) return;
      el.style.setProperty('display', 'none', 'important');
      for (const f of frames(el)) { f.removeAttribute('srcdoc'); f.src = 'about:blank'; }
    } catch (e) { }
  };
  // every 2 s for a box restyled after it was added
  setInterval(() => { for (const p of [document.documentElement, document.body]) if (p) for (const el of p.children) look(el); }, 2000);
  // and at once when added (its style may be set a moment later: look again then). This runs before the page has an
  // <html>, so the document is watched for it, and <html> for <body>, as each one comes.
  const watch = () => { for (const p of [document, document.documentElement, document.body]) if (p) added.observe(p, { childList: true }); };
  const added = new MutationObserver(ms => {
    for (const m of ms) for (const n of m.addedNodes) {
      if (n === document.documentElement || n === document.body) { watch(); continue; }
      look(n);
      setTimeout(() => look(n), 250);
    }
  });
  watch();
})();


/* ---- X/Twitter short-video viewer remote controls ---- */
window.__fpOwnUI = /(^|\.)(x|twitter)\.com$/.test(location.hostname);

// X reels. X's own full-screen video viewer (.../status/<id>/mediaviewer) shows the videos, so they look and play as on X, but
// what comes next is ImmersiveMedia's list: the related-videos query of X's Android app (26 a page), not the web viewer's own
// thinner feed. Down (a swipe up, the wheel) opens the next post of that list in X's viewer, Up the one before; the next page
// is asked for when the list runs low. On X's wide (TV) layout a press on a post's video opens the viewer; the phone layout
// opens it itself. spatnav.js and the app hand the remote's keys to it there.
// ponytail: query id and flags as of 2026-12-14 (github.com/fa0311/TwitterInternalAPIDocument tracks them): a push here when X rotates them
(() => {
  if (!window.__fpOwnUI || window !== top || window.__fpXReels) return;
  window.__fpXReels = 1;
  try { if (window.EasyPlay && EasyPlay.ownPlayer) EasyPlay.ownPlayer(); } catch (e) { }   // EasyPlay: manual handoff on X
  const IM = 'https://x.com/i/api/graphql/kBIKnPM1tdmDOzkWklvT-g/ImmersiveMedia';
  const FEATURES = {"rweb_video_screen_enabled":false,"rweb_cashtags_enabled":true,"profile_label_improvements_pcf_label_in_post_enabled":true,"responsive_web_profile_redirect_enabled":true,"rweb_tipjar_consumption_enabled":false,"verified_phone_label_enabled":false,"creator_subscriptions_tweet_preview_api_enabled":true,"responsive_web_graphql_timeline_navigation_enabled":true,"premium_content_api_read_enabled":false,"communities_web_enable_tweet_community_results_fetch":true,"c9s_tweet_anatomy_moderator_badge_enabled":true,"responsive_web_grok_analyze_button_fetch_trends_enabled":false,"responsive_web_grok_analyze_post_followups_enabled":true,"rweb_cashtags_composer_attachment_enabled":true,"responsive_web_jetfuel_frame":true,"rweb_sports_post_context_enabled":true,"x_elections_post_context_enabled":true,"responsive_web_grok_share_attachment_enabled":true,"responsive_web_grok_annotations_enabled":true,"articles_preview_enabled":true,"responsive_web_edit_tweet_api_enabled":true,"rweb_conversational_replies_downvote_enabled":false,"graphql_is_translatable_rweb_tweet_is_translatable_enabled":true,"view_counts_everywhere_api_enabled":true,"longform_notetweets_consumption_enabled":true,"responsive_web_twitter_article_tweet_consumption_enabled":true,"content_disclosure_indicator_enabled":true,"content_disclosure_ai_generated_indicator_enabled":true,"responsive_web_grok_show_grok_translated_post":true,"responsive_web_grok_analysis_button_from_backend":true,"post_ctas_fetch_enabled":true,"freedom_of_speech_not_reach_fetch_enabled":true,"standardized_nudges_misinfo":true,"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled":true,"longform_notetweets_rich_text_read_enabled":true,"longform_notetweets_inline_media_enabled":false,"responsive_web_nested_quote_preview_enabled":true,"responsive_web_grok_image_annotation_enabled":true,"responsive_web_grok_imagine_annotation_enabled":true,"responsive_web_grok_community_note_auto_translation_is_enabled":true,"responsive_web_enhance_cards_enabled":false};
  const BEARER = 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
  const VIEWER = /^\/(\w+)\/status\/(\d+)\/(mediaviewer|video\/\d+)/;
  const at = () => { const m = VIEWER.exec(location.pathname); return m && { user: m[1], id: m[2] }; };
  let s = null;   // { list: [{ id, user }], i, cursor, loading, done }

  // every post with a video in an ImmersiveMedia answer, in its order, and the cursor of the next page
  const posts = j => {
    const out = [], seen = new Set();
    let cursor = null;
    (function walk(n) {
      if (!n || typeof n !== 'object') return;
      if (n.cursorType === 'Bottom') cursor = n.value;
      const media = n.legacy && n.legacy.extended_entities && n.legacy.extended_entities.media;
      if (n.rest_id && media && media.some(m => m.video_info) && !seen.has(n.rest_id)) {
        const u = n.core && n.core.user_results && n.core.user_results.result;
        const user = u && ((u.core && u.core.screen_name) || (u.legacy && u.legacy.screen_name));
        if (user) { seen.add(n.rest_id); out.push({ id: n.rest_id, user }); }
      }
      for (const k in n) walk(n[k]);
    })(j);
    return { out, cursor };
  };

  const load = async () => {
    const t = s;
    if (!t || t.loading || t.done) return;
    t.loading = true;
    try {
      const seed = t.list[0];
      const v = { includePromotedContent: false, pinned_tweet_id: seed.id, page_name: seed.user };
      if (t.cursor) v.cursor = t.cursor;
      const r = await fetch(IM + '?variables=' + encodeURIComponent(JSON.stringify(v)) + '&features=' + encodeURIComponent(JSON.stringify(FEATURES)), {
        credentials: 'include',
        headers: { authorization: BEARER, 'x-csrf-token': (document.cookie.match(/ct0=([^;]+)/) || [])[1] || '',
          'x-twitter-auth-type': 'OAuth2Session', 'x-twitter-active-user': 'yes', 'x-twitter-client-language': 'en' },
      });
      const { out, cursor } = posts(await r.json());
      const have = new Set(t.list.map(p => p.id));
      const fresh = out.filter(p => !have.has(p.id));
      t.list.push(...fresh);
      t.cursor = cursor;
      if (!fresh.length || !cursor) t.done = true;
    } catch (e) { t.done = true; }
    t.loading = false;
  };

  const show = p => {
    s.expect = p.id;
    history.pushState({}, '', '/' + p.user + '/status/' + p.id + '/mediaviewer');   // X's router follows it, no page load
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  };
  const step = async d => {
    if (!s) return;
    if (d > 0 && s.i + 1 >= s.list.length) await load();
    const k = s.i + d;
    if (k < 0 || k >= s.list.length) return;
    s.i = k;
    show(s.list[k]);
    if (s.list.length - k < 6) load();
  };

  // X's compact layout (phones, TVs: under 1024 px) gives the video what is left above its controls, so the picture ends ~90 px
  // short of the bottom. As in X's app, the video fills the screen and the controls lie over its foot, with the author and
  // caption raised above them
  const fill = document.createElement('style');
  fill.textContent = `@media (max-width: 1023px) {
    .ap-xviewer [class*="grid-rows-[minmax(0,1fr)_auto]"] { grid-template-rows: minmax(0, 1fr) !important; }
    .ap-xviewer [class*="grid-rows-[minmax(0,1fr)_auto]"] > * { grid-area: 1 / 1 !important; }
    .ap-xviewer [class*="grid-rows-[minmax(0,1fr)_auto]"] > :nth-child(2) { align-self: end; z-index: 2; background: linear-gradient(transparent, rgba(0, 0, 0, .55)); }
    .ap-xviewer [class*="grid-rows-[minmax(0,1fr)_auto]"] > :first-child > [class*="bottom-0"] { bottom: var(--immersive-compact-controls-height, 0px) !important; }
  }`;
  (document.head || document.documentElement).append(fill);

  // A new list for each video the viewer is opened on; X moving on by itself (its own feed) is put back on ours
  let last = '';
  setInterval(() => {
    document.documentElement.classList.toggle('ap-xviewer', !!at());
    const p = at(), key = p ? p.id : '';
    if (key === last) return;
    const was = last;
    last = key;
    if (!p) { s = null; return; }
    if (s && p.id === s.expect) return;
    if (s && was && s.list.some(x => x.id === was)) { step(1); return; }   // X's own next: ours instead
    s = { list: [p], i: 0, cursor: null, expect: p.id };
    load();
  }, 300);

  // the viewer's keys and gestures: ours for next and previous, X's for the rest (seek, play/pause)
  addEventListener('keydown', e => {
    if (!at() || !s || e.altKey || e.ctrlKey || e.metaKey) return;
    const d = e.key === 'ArrowDown' || e.key === 'j' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!d) return;
    e.preventDefault(); e.stopImmediatePropagation();
    step(d);
  }, true);
  let wheelAt = 0;
  addEventListener('wheel', e => {
    if (!at() || !s || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (Date.now() - wheelAt < 600 || Math.abs(e.deltaY) < 20) return;
    wheelAt = Date.now();
    step(e.deltaY > 0 ? 1 : -1);
  }, { capture: true, passive: false });
  let y0 = null, x0 = 0;
  addEventListener('touchstart', e => { y0 = at() && s && e.touches.length === 1 ? e.touches[0].clientY : null; x0 = e.touches[0] ? e.touches[0].clientX : 0; }, { capture: true, passive: true });
  addEventListener('touchmove', e => {
    if (y0 === null) return;
    const dy = e.touches[0].clientY - y0, dx = e.touches[0].clientX - x0;
    if (Math.abs(dy) > Math.abs(dx)) { e.preventDefault(); e.stopImmediatePropagation(); }   // X's own swipe would go to its feed
  }, { capture: true, passive: false });
  addEventListener('touchend', e => {
    if (y0 === null) return;
    const dy = e.changedTouches[0].clientY - y0, dx = e.changedTouches[0].clientX - x0;
    y0 = null;
    if (Math.abs(dy) > 60 && Math.abs(dy) > Math.abs(dx)) step(dy < 0 ? 1 : -1);
  }, { capture: true, passive: true });

  // X's wide layout plays a post's video in place: a press on it opens the viewer instead
  addEventListener('click', e => {
    if (innerWidth < 700 || at()) return;
    const t = e.target instanceof Element ? e.target : null, post = t && t.closest('article');
    if (!post) return;
    // the media box: the nearest box around the press that holds the post's video, and not much bigger than the video
    let box = t;
    while (box && box !== post && box.tagName !== 'VIDEO' && !box.querySelector('video')) box = box.parentElement;
    const v = box && box !== post && (box.tagName === 'VIDEO' ? box : box.querySelector('video'));
    if (!v) return;
    const vr = v.getBoundingClientRect(), br = box.getBoundingClientRect();
    if (br.width * br.height > vr.width * vr.height * 1.5) return;
    const link = [...post.querySelectorAll('a[href*="/status/"]')].find(a => /^\/\w+\/status\/\d+$/.test(a.pathname));
    if (!link) return;
    e.preventDefault(); e.stopImmediatePropagation();
    history.pushState({}, '', link.pathname + '/mediaviewer');
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }, true);
})();
