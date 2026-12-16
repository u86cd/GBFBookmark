// ==UserScript==
// @name         GBFBookmark
// @namespace    GBFBookmark
// @version      1.0.0
// @description  A customizable bookmark panel for Granblue Fantasy.
// @author       u86cd
// @homepageURL  https://github.com/u86cd/GBFBookmark
// @supportURL   https://github.com/u86cd/GBFBookmark/issues
// @updateURL    https://raw.githubusercontent.com/u86cd/GBFBookmark/main/GBFBookmark.user.js
// @downloadURL  https://raw.githubusercontent.com/u86cd/GBFBookmark/main/GBFBookmark.user.js
// @match        *://steam.granbluefantasy.com/*
// @match        *://gbf.game.mbga.jp/*
// @match        *://game.granbluefantasy.jp/*
// @run-at       document-end
// ==/UserScript==

(function () {
  'use strict';

  if (document.getElementById('gbf-panel')) return;

  const DATA_KEY = 'gbf-bookmark-data';
  const STATE_KEY = 'gbf-bookmark-state';
  const SCHEMA_VERSION = 1;
  const MIN_PANEL_WIDTH = 120, MAX_PANEL_WIDTH = 300;
  const IDLE_THIN = 13;
  const DOCK_SNAP = 6;
  const EDGES = ['left', 'right', 'top', 'bottom'];
  const DEFAULT_PANEL_TITLE = 'Bookmark';
  const INTERFACE_OPTIONS = { hideLeftToolbar: '隱藏左工具欄', hideRightToolbar: '隱藏右工具欄' };
  const DIALOG_CONTROLS = 'input:not([disabled]),button:not([disabled]),[tabindex="0"]';
  const sharedDefaults = { panelWidth: 150, opacity: 100, idleSec: 5, idleMode: false, keymapEnabled: false, pinned: false,
    hideLeftToolbar: false, hideRightToolbar: false };
  const state = { schemaVersion: SCHEMA_VERSION, x: 50, y: 120, dockEdge: null, collapsed: false, ...sharedDefaults };
  let data;
  let panel, settingsOpen = false, idleActive = false, hovering = false, drag = null;
  let idleTimer = null, idleDeadline = null, idleGeneration = 0, layoutFrame = 0, suppressClickUntil = 0;
  let windowFocused = document.hasFocus();
  // Only a fully readable, persisted snapshot can authorize a bookmark write.
  let dataSnapshot = null;
  let mouseConflicts = [];
  let dialogReturnFocus = null;
  let toolbarObserver = null;

  function clearNotice(scope) {
    const notice = document.getElementById('gbf-notice');
    if (notice?.dataset.scope === scope) notice.remove();
  }

  function notify(message, scope = 'system') {
    let notice = document.getElementById('gbf-notice');
    if (!notice) {
      notice = document.createElement('div');
      notice.id = 'gbf-notice';
      notice.setAttribute('role', 'alert');
      document.documentElement.appendChild(notice);
    }
    notice.dataset.scope = scope;
    const text = document.createElement('span'); text.textContent = message;
    const close = document.createElement('button');
    close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', '關閉提示');
    close.onclick = () => {
      const focused = document.activeElement === close;
      notice.remove();
      if (focused) (document.getElementById('gbf-dialog-overlay')?.querySelector(DIALOG_CONTROLS) || panel?.querySelector('.title'))?.focus();
    };
    close.onkeydown = event => {
      const overlay = document.getElementById('gbf-dialog-overlay');
      if (overlay && event.key === 'Tab') {
        event.preventDefault();
        const items = overlay.querySelectorAll(DIALOG_CONTROLS);
        (event.shiftKey ? items[items.length - 1] : items[0])?.focus();
      }
      if (overlay && event.key === 'Escape') { event.preventDefault(); removeDialog(); }
    };
    notice.replaceChildren(text, close);
    return false;
  }

  function findTab(id) { return data.tabs.find(tab => tab.id === id); }

  function newTab(name, items = []) {
    const random = new Uint32Array(1);
    do { crypto.getRandomValues(random); } while (!random[0] || (data && findTab(random[0])));
    return { id: random[0], name, items };
  }

  function initialData() {
    const home = { type: 'bookmark', name: '首頁', url: '#mypage', keymap: '' };
    return { schemaVersion: SCHEMA_VERSION, panelTitle: DEFAULT_PANEL_TITLE, tabs: [newTab('主', [home])] };
  }

  function withTab(id, changes, source = data) {
    return { ...source, tabs: source.tabs.map(tab => tab.id === id ? { ...tab, ...changes } : tab) };
  }

  function parseRecord(raw) {
    const value = JSON.parse(raw);
    if (value?.schemaVersion !== SCHEMA_VERSION) {
      throw new Error(value?.schemaVersion > SCHEMA_VERSION ? '資料版本較新，請更新 GBFBookmark。' : '資料版本不相容。');
    }
    return value;
  }

  function validItem(item) {
    if (typeof item?.name !== 'string') return false;
    if (item.type === 'separator') return !('url' in item || 'keymap' in item);
    return item.type === 'bookmark' && item.name.trim() && typeof item.url === 'string' &&
      item.url.trim() && typeof item.keymap === 'string';
  }

  function loadData(raw) {
    const value = parseRecord(raw);
    if (!Array.isArray(value.tabs) || !value.tabs.length) throw new Error('標籤清單格式錯誤');
    const ids = new Set(), tabs = [];
    let incomplete = typeof value.panelTitle !== 'string' || !value.panelTitle.trim();
    for (const tab of value.tabs) {
      if (!Number.isInteger(tab?.id) || tab.id <= 0 || tab.id > 0xffffffff || ids.has(tab.id) ||
          typeof tab.name !== 'string' || !tab.name.trim() || !Array.isArray(tab.items)) {
        incomplete = true;
        continue;
      }
      ids.add(tab.id);
      const items = [];
      for (const item of tab.items) {
        if (!validItem(item)) { incomplete = true; continue; }
        if (item.type === 'separator') items.push({ type: 'separator', name: item.name });
        else items.push({ type: 'bookmark', name: item.name, url: item.url, keymap: item.keymap,
          ...bookmarkColor(item.backgroundColor) });
      }
      tabs.push({ id: tab.id, name: tab.name, items });
    }
    if (!tabs.length) throw new Error('無法讀取有效標籤');
    data = { schemaVersion: SCHEMA_VERSION, panelTitle: typeof value.panelTitle === 'string' && value.panelTitle.trim() || DEFAULT_PANEL_TITLE, tabs };
    updateMouseConflicts(checkMouseBindings(data));
    if (incomplete) throw new Error('部分書籤、分割線或標籤清單無法完整讀取');
    dataSnapshot = raw;
    clearNotice('data-read');
  }

  function clampValue(value, min, max) { return Math.min(Math.max(value, min), max); }
  function sanitizeState(value) {
    for (const key of ['x', 'y']) if (Number.isFinite(value[key])) state[key] = value[key];
    if (findTab(value.activeTabId)) state.activeTabId = value.activeTabId;
    state.dockEdge = EDGES.includes(value.dockEdge) ? value.dockEdge : null;
    Object.assign(state, sharedValues(value));
    state.collapsed = value.collapsed === true && state.idleMode && !!state.dockEdge;
  }

  function checkMouseBindings(source) {
    const seen = new Set(), duplicates = [];
    for (const { items } of source.tabs) {
      for (const { keymap } of items) {
        if (!MOUSE_ID.test(keymap)) continue;
        if (seen.has(keymap)) duplicates.push(keymap);
        seen.add(keymap);
      }
    }
    return duplicates;
  }

  function warnMouseConflict() {
    return notify('「' + bindingLabel(mouseConflicts[0]) + '」綁定了多個書籤，已暫停該按鍵。請更換或清空重複映射。', 'mouse-conflict');
  }

  function updateMouseConflicts(conflicts) {
    mouseConflicts = conflicts;
    if (conflicts.length) warnMouseConflict();
    else clearNotice('mouse-conflict');
  }

  function blockData(error) {
    dataSnapshot = null;
    notify('書籤暫停保存，原始資料已保留：' + error.message, 'data-read');
  }

  function initializeRecord(key, createValue) {
    const saved = localStorage.getItem(key);
    if (saved !== null) return saved;
    const raw = JSON.stringify(createValue());
    // Another page may have initialized the record while we prepared the defaults.
    if (localStorage.getItem(key) === null) localStorage.setItem(key, raw);
    return localStorage.getItem(key);
  }

  function load() {
    try { loadData(initializeRecord(DATA_KEY, initialData)); }
    catch (error) {
      if (!data) data = { schemaVersion: SCHEMA_VERSION, panelTitle: DEFAULT_PANEL_TITLE, tabs: [newTab('主')] };
      blockData(error);
    }
    state.activeTabId = data.tabs[0].id;
    try {
      sanitizeState(parseRecord(initializeRecord(STATE_KEY, () => state)));
    } catch (error) {
      notify('面板設定暫停保存：' + error.message, 'state-read');
    }
  }

  function readStoredState() {
    const raw = localStorage.getItem(STATE_KEY);
    if (raw === null) throw new Error('設定資料不存在，請重新載入');
    return parseRecord(raw);
  }

  function sharedValues(value) {
    const options = { ...sharedDefaults };
    for (const key of ['idleMode', 'keymapEnabled', 'pinned', ...Object.keys(INTERFACE_OPTIONS)]) options[key] = value[key] === true;
    if (Number.isFinite(value.opacity)) options.opacity = clampValue(value.opacity, 10, 100);
    if (Number.isFinite(value.panelWidth)) options.panelWidth = clampValue(Math.round(value.panelWidth), MIN_PANEL_WIDTH, MAX_PANEL_WIDTH);
    if (Number.isFinite(value.idleSec)) options.idleSec = clampValue(value.idleSec, 1, 15);
    return options;
  }

  function keymapStatus() {
    return state.keymapEnabled ? '按鍵映射（已啟用）' : '按鍵映射（未啟用）';
  }

  function syncSettings(value) {
    const options = sharedValues(value);
    if (Object.keys(options).every(key => state[key] === options[key])) return;
    const toolbarChanged = Object.keys(INTERFACE_OPTIONS).some(key => state[key] !== options[key]);
    const modeChanged = state.idleMode !== options.idleMode;
    const restartIdle = modeChanged || state.idleSec !== options.idleSec;
    const refresh = state.pinned !== options.pinned || state.opacity !== options.opacity || state.panelWidth !== options.panelWidth;
    Object.assign(state, options);
    panel.toggleAttribute('data-keymap-disabled', !state.keymapEnabled);
    for (const key of Object.keys(INTERFACE_OPTIONS)) {
      const input = document.getElementById('gbf-' + key);
      if (input) input.checked = state[key];
    }
    if (toolbarChanged) applyToolbarVisibility();
    if (settingsOpen) {
      panel.querySelector('#gbf-width').value = panel.querySelector('#gbf-width-value').textContent = state.panelWidth;
      panel.querySelector('#op').value = panel.querySelector('#opv').textContent = state.opacity;
      panel.querySelector('#idle').value = panel.querySelector('#iv').textContent = state.idleSec;
      panel.querySelector('#keymap-enabled').checked = state.keymapEnabled;
    }
    const status = document.getElementById('gbf-keymap-status');
    if (status) status.textContent = keymapStatus();
    if (modeChanged) {
      state.collapsed = false;
      wake();
    } else if (refresh) layout();
    if (restartIdle) startIdleTimer(true);
  }

  function saveState(change, scope = 'state') {
    let next;
    try {
      next = readStoredState();
      // After deletion, preserve another page's last selection if it still exists.
      if (!change && findTab(next.activeTabId)) return true;
      Object.assign(next, change ?? { activeTabId: data.tabs[0].id });
    } catch (error) { return notify('面板設定暫停保存：' + error.message, 'state-read'); }
    clearNotice('state-read');
    try { localStorage.setItem(STATE_KEY, JSON.stringify(next)); }
    catch (error) { return notify('設定保存失敗：' + error.message, scope); }
    clearNotice(scope);
    syncSettings(next);
    return true;
  }

  const SORT_CONFLICT = '其他分頁已修改書籤，已取消排序。請重新拖曳。';
  const TAB_CONFLICT = '其他分頁已修改標籤或書籤，請取消後重新選擇。';
  let refreshTabManager = null;
  function saveData(next, expected, action = 'edit') {
    if (dataSnapshot === null) return notify('書籤資料無法完整讀取，暫停保存。原始資料未被覆蓋。', 'data-read');
    try {
      if (expected !== dataSnapshot || localStorage.getItem(DATA_KEY) !== expected) {
        if (action === 'tabs') return notify(TAB_CONFLICT, 'data');
        if (action === 'sort') return notify(SORT_CONFLICT, 'data');
        if (action === 'deleteSeparator') return notify('其他分頁已修改清單，未執行刪除。請重新選擇分割線。', 'data');
        return notify(action === 'delete' ? '其他分頁已修改書籤，未執行刪除。請關閉後重新選擇書籤。' :
          '其他分頁已修改書籤。輸入已保留，請關閉後重新開啟編輯。', 'data');
      }
      // Allow one conflicting bookmark to be repaired at a time.
      const remaining = mouseConflicts.length ? checkMouseBindings(next) : [];
      if (mouseConflicts.length && remaining.length >= mouseConflicts.length) return warnMouseConflict();
      const raw = JSON.stringify(next);
      // The snapshot check and localStorage write are not atomic across tabs.
      localStorage.setItem(DATA_KEY, raw);
      const previousList = findTab(state.activeTabId).items;
      data = next;
      dataSnapshot = raw;
      if (mouseConflicts.length) updateMouseConflicts(remaining);
      clearNotice('data');
      render(panel, previousList);
      return true;
    } catch (error) {
      const message = { tabs: '標籤保存失敗：', sort: '書籤排序保存失敗：', delete: '刪除書籤失敗：', edit: '書籤保存失敗，輸入已保留：',
        separator: '分割線保存失敗，輸入已保留：', deleteSeparator: '刪除分割線失敗：' };
      return notify(message[action] + error.message, 'data');
    }
  }

  function bindStorage() {
    window.addEventListener('storage', event => {
      if (event.storageArea !== localStorage || ![DATA_KEY, STATE_KEY, null].includes(event.key)) return;
      if (event.key === STATE_KEY || event.key === null) {
        try {
          syncSettings(readStoredState());
          clearNotice('state-read');
        } catch (error) {
          notify('面板設定暫停保存：' + error.message, 'state-read');
        }
        if (event.key === STATE_KEY) return;
      }
      const previousList = findTab(state.activeTabId).items;
      try {
        const raw = localStorage.getItem(DATA_KEY);
        if (sorting && raw !== sorting.expected) {
          cancelSort();
          notify(SORT_CONFLICT, 'data');
        }
        if (raw === dataSnapshot && raw !== null) return;
        if (raw === null) throw new Error('書籤資料已被移除，請重新載入');
        loadData(raw);
      } catch (error) { blockData(error); }
      removeCtxMenu();
      render(panel, previousList);
      refreshTabManager?.();
      if (dataSnapshot !== null && !refreshTabManager && document.querySelector('#gbf-dialog-overlay #gbf-d-name')) {
        notify('其他分頁已修改書籤。目前輸入已保留，請關閉後重新開啟編輯。', 'data');
      }
    });
  }

  function safeURL(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const url = new URL(value.trim(), location.href);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
    } catch { return null; }
  }

  function navigate(item) {
    const url = safeURL(item.url);
    if (!url) return notify('此書籤不是有效的 HTTP(S) 或遊戲路徑，請編輯網址。');
    location.href = url;
    return true;
  }

  // Keep the requested position in state. Temporary size changes only affect display.
  function fitPosition(x, y, maxX, maxY, edge) {
    return {
      x: edge === 'left' ? 0 : edge === 'right' ? maxX : clampValue(x, 0, maxX),
      y: edge === 'top' ? 0 : edge === 'bottom' ? maxY : clampValue(y, 0, maxY)
    };
  }

  function measureLayout() {
    const shell = panel.querySelector('.panel-shell');
    const rect = shell.getBoundingClientRect();
    const scale = rect.width / shell.offsetWidth || 1;
    const cw = document.documentElement.clientWidth, ch = document.documentElement.clientHeight;
    const panelWidth = Math.min(state.panelWidth, Math.max(1, Math.floor(cw / scale)));
    shell.style.width = panelWidth + 'px';
    shell.style.maxHeight = Math.max(1, ch / scale) + 'px';
    const height = shell.getBoundingClientRect().height;
    const width = panelWidth * scale;
    panel.style.transform = 'none';
    panel.style.left = '0px'; panel.style.top = '0px';
    const origin = panel.getBoundingClientRect();
    return { shell, scale, cw, ch, width, height, origin };
  }

  function updatePosition({ x, y }, { scale, origin }) {
    panel.style.left = (x - origin.left) / scale + 'px';
    panel.style.top = (y - origin.top) / scale + 'px';
  }

  function updateAppearance(shell, collapsed) {
    panel.style.opacity = state.opacity / 100;
    panel.style.visibility = 'visible';
    panel.className = collapsed && state.dockEdge ? 'idle-' + state.dockEdge : '';
    const title = panel.querySelector('.title');
    title.classList.toggle('idle-mode-on', state.idleMode);
    title.setAttribute('aria-pressed', String(state.idleMode));
    panel.dataset.pinned = String(state.pinned);
    const pin = panel.querySelector('.pin');
    pin.setAttribute('aria-pressed', String(state.pinned));
    pin.title = state.pinned ? '解除固定' : '固定位置';
    pin.setAttribute('aria-label', pin.title);
    shell.inert = collapsed;
    shell.setAttribute('aria-hidden', String(collapsed));
    // Persist what is visible, including temporary hover/focus expansion.
    if (state.collapsed !== collapsed) { state.collapsed = collapsed; saveState({ collapsed }); }
  }

  function layout() {
    if (!panel) return;
    const metrics = measureLayout();
    const { shell, scale, cw, ch, width, height } = metrics;
    if (drag) {
      cancelAnimationFrame(drag.frame);
      drag.frame = 0;
      drag.metrics = metrics;
    }
    const position = drag?.moved ? drag :
      fitPosition(state.x, state.y, Math.max(0, cw - width), Math.max(0, ch - height), state.dockEdge);
    const collapsed = idleActive && !panelEngaged() && !interactionOpen();
    const vertical = state.dockEdge === 'left' || state.dockEdge === 'right';
    if (collapsed && state.dockEdge === 'right') position.x = Math.max(0, cw - IDLE_THIN * scale);
    if (collapsed && state.dockEdge === 'bottom') position.y = Math.max(0, ch - IDLE_THIN * scale);
    panel.style.width = (collapsed && vertical ? IDLE_THIN : width / scale) + 'px';
    panel.style.height = (collapsed && !vertical ? IDLE_THIN : height / scale) + 'px';
    updatePosition(position, metrics);
    updateAppearance(shell, collapsed);
    return metrics;
  }

  function scheduleLayout() {
    if (layoutFrame) return;
    layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; layout(); });
  }

  function dockAfterDrag({ x, y }) {
    const { width, height } = panel.getBoundingClientRect();
    const maxX = Math.max(0, document.documentElement.clientWidth - width);
    const maxY = Math.max(0, document.documentElement.clientHeight - height);
    state.dockEdge = x <= DOCK_SNAP ? 'left' : x >= maxX - DOCK_SNAP ? 'right' :
      y <= DOCK_SNAP ? 'top' : y >= maxY - DOCK_SNAP ? 'bottom' : null;
    Object.assign(state, fitPosition(x, y, maxX, maxY, state.dockEdge));
  }

  function interactionOpen() {
    return !!(drag || settingsOpen || document.getElementById('gbf-dialog-overlay') || document.getElementById('gbf-ctx'));
  }
  function pageActive() { return windowFocused && !document.hidden; }
  function panelEngaged() { return !document.hidden && (hovering || (windowFocused && panel?.contains(document.activeElement))); }
  function clearIdleTimer() {
    clearTimeout(idleTimer); idleTimer = null; idleDeadline = null; idleGeneration++;
  }
  function startIdleTimer(restart = false) {
    if (restart) clearIdleTimer();
    if (!state.idleMode || !state.dockEdge || idleActive || panelEngaged() || interactionOpen()) {
      clearIdleTimer(); return;
    }
    // Keep the same deadline across window focus and visibility changes.
    if (idleDeadline === null) idleDeadline = Date.now() + state.idleSec * 1000;
    const remaining = idleDeadline - Date.now();
    if (remaining <= 0) {
      clearIdleTimer(); idleActive = true; layout(); return;
    }
    if (idleTimer !== null) return;
    const generation = idleGeneration;
    idleTimer = setTimeout(() => {
      if (generation !== idleGeneration) return;
      idleTimer = null; startIdleTimer();
    }, remaining);
  }
  function wake() { clearIdleTimer(); idleActive = false; return layout(); }
  function toggleIdleMode() {
    saveState({ idleMode: !state.idleMode, collapsed: false });
  }

  /* ─── sorting ───────────────────────────────────── */
  const SORT_HANDLE = '<span class="sort-handle" title="拖曳排序" aria-hidden="true"></span>';
  let sorting = null;

  function startSort(event, content, kind) {
    event.preventDefault();
    content.setPointerCapture(event.pointerId);
    sorting = { id: event.pointerId, x: event.clientX, y: event.clientY, row: event.target.closest('[data-i]'),
      content, kind, tabId: state.activeTabId, expected: dataSnapshot };
  }

  function cancelSort() {
    if (!sorting) return;
    const { id, row, preview, marker, frame, content } = sorting;
    sorting = null;
    cancelAnimationFrame(frame);
    marker?.removeAttribute('data-insert');
    row.classList.remove('sorting');
    preview?.remove();
    content.removeAttribute('data-sorting');
    if (content.hasPointerCapture(id)) content.releasePointerCapture(id);
  }

  function sortTarget(x, y) {
    const row = document.elementFromPoint(x, y)?.closest('[data-i]');
    if (!row || row.parentElement !== sorting.row.parentElement) return null;
    const rect = row.getBoundingClientRect();
    return { row, after: y >= rect.top + rect.height / 2 };
  }

  function updateSort() {
    const s = sorting;
    const { x, y, content, preview } = s;
    const view = content.getBoundingClientRect();
    const scale = view.width / content.offsetWidth || 1;
    preview.style.transform = `translate(${x / scale + 10}px,${y / scale + 8}px)`;
    const target = sortTarget(x, y);
    s.marker?.removeAttribute('data-insert');
    s.marker = target?.row;
    if (!target) return;
    target.row.dataset.insert = target.after ? 'after' : 'before';

    const menu = s.row.parentElement;
    const first = menu.firstElementChild.getBoundingClientRect();
    const last = (s.kind === 'tabs' ? menu.lastElementChild : menu.lastElementChild.previousElementSibling).getBoundingClientRect();
    let step = 0;
    if (y < view.top + 28 && first.top < view.top) step = Math.max(-8, (first.top - view.top) / scale);
    if (y > view.bottom - 28 && last.bottom > view.bottom) step = Math.min(8, (last.bottom - view.bottom) / scale);
    if (Math.abs(step) >= 0.5) {
      s.frame = requestAnimationFrame(() => { content.scrollTop += step; updateSort(); });
    }
  }

  function moveSort(event) {
    const s = sorting;
    if (!(event.buttons & 1)) return cancelSort();
    if (!s.preview) {
      if (Math.hypot(event.clientX - s.x, event.clientY - s.y) <= 6) return;
      s.preview = document.createElement('div');
      s.preview.id = 'gbf-sort-preview';
      s.preview.setAttribute('aria-hidden', 'true');
      const index = Number(s.row.dataset.i);
      s.preview.textContent = s.kind === 'tabs' ? data.tabs[index].name : s.row.textContent || '分割線';
      if (s.kind === 'items') applyBookmarkColor(s.preview, findTab(s.tabId).items[index].backgroundColor);
      s.preview.style.width = s.row.offsetWidth + 'px';
      document.documentElement.appendChild(s.preview);
      s.row.classList.add('sorting');
      s.content.dataset.sorting = '';
    }
    s.x = event.clientX; s.y = event.clientY;
    cancelAnimationFrame(s.frame);
    updateSort();
  }

  function finishSort(event) {
    const { row, preview, kind, tabId, expected } = sorting;
    const target = preview && sortTarget(event.clientX, event.clientY);
    cancelSort();
    if (!target) return;
    const from = Number(row.dataset.i);
    let to = Number(target.row.dataset.i) + Number(target.after);
    if (to > from) to--;
    if (from === to) return;
    const rows = (kind === 'tabs' ? data.tabs : findTab(tabId).items).slice();
    const [item] = rows.splice(from, 1);
    rows.splice(to, 0, item);
    const next = kind === 'tabs' ? { ...data, tabs: rows } : withTab(tabId, { items: rows });
    if (saveData(next, expected, 'sort') && kind === 'tabs') refreshTabManager?.();
  }

  /* ─── render ────────────────────────────────────── */
  function bookmarkColor(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? { backgroundColor: value.toLowerCase() } : {};
  }

  function applyBookmarkColor(el, color) {
    if (!color) return;
    const [r, g, b] = color.slice(1).match(/../g).map(hex => {
      const c = parseInt(hex, 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    // Choose whichever of black and white has the higher contrast ratio.
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    el.style.backgroundColor = color;
    el.style.color = (luminance + 0.05) ** 2 > 0.0525 ? '#000' : '#fff';
    el.dataset.colored = '';
  }

  function makeAction(el) {
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.addEventListener('keydown', event => {
      if (event.target === el && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault(); event.stopPropagation(); el.click();
      }
    });
  }

  function renderMenu(el, list) {
    const box = el.querySelector('.menu');
    box.replaceChildren();
    list.forEach((item, i) => {
      const dom = document.createElement('div');
      dom.className = 'item'; dom.dataset.i = i;
      dom.innerHTML = SORT_HANDLE;
      dom.addEventListener('contextmenu', showCtxMenu);
      box.appendChild(dom);
      if (item.type === 'separator') {
        dom.classList.add('separator');
        dom.setAttribute('role', 'separator');
        dom.setAttribute('aria-label', item.name || '分割線');
        dom.tabIndex = 0;
        const label = document.createElement('span');
        label.className = 'separator-label';
        label.textContent = item.name;
        dom.appendChild(label);
        return;
      }
      applyBookmarkColor(dom, item.backgroundColor);
      dom.appendChild(document.createTextNode(item.name));
      if (item.keymap) {
        const tag = document.createElement('span'); tag.className = 'km-tag'; tag.textContent = bindingLabel(item.keymap);
        dom.dataset.shortcut = tag.textContent;
        dom.append(' ', tag);
      }
      makeAction(dom);
      // After Escape the browser can send the handle's click to its parent row.
      let handlePress = false;
      dom.addEventListener('pointerdown', event => { handlePress = !!event.target.closest('.sort-handle'); });
      dom.addEventListener('click', event => {
        if (sorting || (event.detail && handlePress) || event.target.closest('.sort-handle')) return;
        if (Date.now() >= suppressClickUntil) navigate(item);
      });
    });
    const add = document.createElement('div');
    add.className = 'item add-btn add-action'; add.textContent = '＋ 新增書籤'; makeAction(add);
    add.onclick = () => { if (Date.now() >= suppressClickUntil) showBookmarkDialog(); };
    box.appendChild(add);
  }

  // Local renames reuse the array. Storage events supply freshly parsed rows.
  function sameList(previous, list) {
    return previous === list || (previous?.length === list.length && list.every((item, i) => {
      const old = previous[i];
      return old.type === item.type && old.name === item.name && old.url === item.url &&
        old.keymap === item.keymap && old.backgroundColor === item.backgroundColor;
    }));
  }

  function render(el, previousList) {
    cancelSort();
    const selected = findTab(state.activeTabId) || data.tabs[0];
    state.activeTabId = selected.id;
    const title = el.querySelector('.title');
    if (title.title !== data.panelTitle) title.title = title.textContent = data.panelTitle;
    const tabs = el.querySelector('.tabs');
    const tabsChanged = tabs.children.length !== data.tabs.length ||
      data.tabs.some(({ id }, i) => Number(tabs.children[i].dataset.tab) !== id);
    if (tabsChanged) {
      tabs.replaceChildren(...data.tabs.map(({ id }) => {
        const tab = document.createElement('span');
        tab.dataset.tab = id;
        makeAction(tab);
        tab.oncontextmenu = showCtxMenu;
        tab.onclick = () => {
          if (id === state.activeTabId || Date.now() < suppressClickUntil) return;
          state.activeTabId = id;
          saveState({ activeTabId: id });
          render(el);
        };
        return tab;
      }));
    }
    for (const [i, tab] of Array.from(tabs.children).entries()) {
      const { id, name } = data.tabs[i], active = id === state.activeTabId;
      if (tab.title !== name) tab.title = tab.textContent = name;
      if (tab.getAttribute('aria-pressed') !== String(active)) {
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-pressed', String(active));
      }
    }
    const list = selected.items;
    if (tabsChanged || !sameList(previousList, list)) renderMenu(el, list);
    layout();
  }

  /* ─── context menu ──────────────────────────────── */
  function showCtxMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    removeCtxMenu();
    wake();
    const target = e.currentTarget;
    const tabId = Number(target.dataset.tab);
    const selectedId = state.activeTabId, expected = dataSnapshot;
    const menu = document.createElement('div');
    menu.id = 'gbf-ctx';
    menu.innerHTML = tabId ? '<div class="ctx-item" id="ctx-rename">自定義標籤名</div>' : `<div class="ctx-item" id="ctx-edit">編輯</div>
                      <div class="ctx-item ctx-del" id="ctx-del">刪除</div>`;
    document.documentElement.appendChild(menu);
    let mx = e.clientX, my = e.clientY;
    const mr = menu.getBoundingClientRect();
    if (mx + mr.width  > innerWidth)  mx = innerWidth  - mr.width  - 4;
    if (my + mr.height > innerHeight) my = innerHeight - mr.height - 4;
    const scale = mr.width / menu.offsetWidth || 1;
    menu.style.left = (Math.max(0, mx) - mr.left) / scale + 'px';
    menu.style.top = (Math.max(0, my) - mr.top) / scale + 'px';
    const returnTarget = tabId ? target : panel.querySelector('.title');
    if (tabId) menu.querySelector('#ctx-rename').onclick = () => { removeCtxMenu(); showRenameDialog(tabId, returnTarget); };
    else {
      const idx = Number(target.dataset.i);
      menu.querySelector('#ctx-edit').onclick = () => { removeCtxMenu(); showBookmarkDialog(idx); };
      menu.querySelector('#ctx-del').onclick = () => { removeCtxMenu(); showDeleteDialog(selectedId, idx, expected, target); };
    }
    menu.querySelectorAll('.ctx-item').forEach(makeAction);
    menu.querySelector('.ctx-item').focus();
    menu.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); removeCtxMenu(); returnTarget.focus(); } });
    document.addEventListener('click', removeCtxMenu);
  }
  function removeCtxMenu() {
    const menu = document.getElementById('gbf-ctx');
    if (!menu) return;
    document.removeEventListener('click', removeCtxMenu);
    menu.remove();
    startIdleTimer();
  }

  /* ─── dialogs ───────────────────────────────────── */
  function showDeleteDialog(tabId, idx, expected, returnFocus) {
    const original = data, items = findTab(tabId).items;
    const item = items[idx];
    const separator = item.type === 'separator';
    const label = separator && !item.name ? '這條分割線' : '「' + item.name + '」';
    const overlay = createDialog(separator ? '刪除分割線' : '刪除書籤', returnFocus);
    overlay.setAttribute('aria-describedby', 'gbf-delete-message');
    overlay.firstElementChild.insertAdjacentHTML('beforeend', `
      <div id="gbf-delete-message">確定要刪除${esc(label)}嗎？<br>此操作無法復原。</div>
      <div class="gbf-delete-actions">
        <button type="button" id="gbf-d-cancel" data-dialog-close class="gbf-dialog-close">取消</button>
        <button type="button" id="gbf-d-delete" class="gbf-dialog-close">刪除</button>
      </div>`);
    const cancel = overlay.querySelector('#gbf-d-cancel');
    overlay.querySelector('#gbf-d-delete').onclick = () => {
      const rows = items.slice();
      rows.splice(idx, 1);
      if (saveData(withTab(tabId, { items: rows }, original), expected, separator ? 'deleteSeparator' : 'delete')) removeDialog();
    };
    cancel.focus();
  }

  function validateKeymap(keymap, tabId, index) {
    for (const { id, name, items } of data.tabs) {
      const conflict = items.find((item, i) => !(id === tabId && i === index) && item.keymap === keymap);
      if (conflict) return notify('此按鍵已用於「' + name + '／' + conflict.name + '」，請更換或清空映射。', 'input');
    }
    return true;
  }

  function showRenameDialog(tabId, returnFocus) {
    const expected = dataSnapshot;
    showDialog({ title: '自定義標籤名', name: findTab(tabId).name, nameLabel: '標籤名', returnFocus,
      emptyHint: '請輸入標籤名',
      onConfirm(name) {
        if (!name) return notify('請輸入標籤名。', 'input');
        return saveData(withTab(tabId, { name }), expected);
      } });
  }

  function showTitleDialog(returnFocus) {
    const expected = dataSnapshot;
    showDialog({ title: '自定義標題', name: data.panelTitle, nameLabel: '標題',
      emptyHint: '留空恢復預設標題 ' + DEFAULT_PANEL_TITLE, returnFocus,
      onConfirm(name) {
        return saveData({ ...data, panelTitle: name || DEFAULT_PANEL_TITLE }, expected);
      } });
  }

  function saveItem(tabId, idx, item, expected, action) {
    const tab = findTab(tabId);
    if (!tab) return notify(TAB_CONFLICT, 'data');
    if (item.keymap && !validateKeymap(item.keymap, tabId, idx)) return false;
    const items = tab.items.slice();
    items[idx < 0 ? items.length : idx] = item;
    return saveData(withTab(tabId, { items }), expected, action);
  }

  function showSeparatorDialog(idx = -1) {
    const tabId = state.activeTabId, expected = dataSnapshot;
    showDialog({ title: idx < 0 ? '新增分割線' : '編輯分割線', name: findTab(tabId).items[idx]?.name ?? '',
      emptyHint: '留空只顯示一條細線',
      onConfirm(name) {
        return saveItem(tabId, idx, { type: 'separator', name }, expected, 'separator');
      } });
  }

  function showBookmarkDialog(idx = -1) {
    const tabId = state.activeTabId, expected = dataSnapshot;
    const item = idx < 0 ? { name: document.title, url: location.hash || location.href } : findTab(tabId).items[idx];
    if (!item) return;
    if (item.type === 'separator') return showSeparatorDialog(idx);
    showDialog({ title: idx < 0 ? '新增書籤' : '編輯書籤', name: item.name, bookmark: item,
      onConfirm(name, url, keymap, backgroundColor) {
        return saveItem(tabId, idx, { type: 'bookmark', name, url, keymap, ...bookmarkColor(backgroundColor) }, expected);
      } });
  }

  function createDialog(title, returnFocus, canClose = () => true) {
    removeDialog();
    dialogReturnFocus = returnFocus || document.activeElement;
    clearNotice('input');
    wake();
    const overlay = document.createElement('div');
    overlay.id = 'gbf-dialog-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', title);
    overlay.innerHTML = `<div><div class="gbf-dialog-title">${esc(title)}</div></div>`;
    document.documentElement.appendChild(overlay);
    overlay.addEventListener('click', event => {
      if (event.target === overlay || event.target.closest('[data-dialog-close]')) removeDialog();
    });
    overlay.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (canClose()) removeDialog(); }
      if (event.key !== 'Tab') return;
      const items = overlay.querySelectorAll(DIALOG_CONTROLS);
      const first = items[0], last = items[items.length - 1];
      const noticeClose = document.querySelector('#gbf-notice button');
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); (noticeClose || last).focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); (noticeClose || first).focus(); }
    });
    return overlay;
  }

  function showDialog({ title, name, nameLabel = '名稱', emptyHint, bookmark, onConfirm, returnFocus }) {
    const overlay = createDialog(title, returnFocus);
    const box = overlay.firstElementChild;
    box.insertAdjacentHTML('beforeend', `
        <div class="gbf-name-field">
          <div class="gbf-label">${esc(nameLabel)}</div>
          <input id="gbf-d-name" type="text" aria-label="${esc(nameLabel)}" value="${esc(name)}" class="gbf-input">
        </div>`);
    const nameInput = box.querySelector('#gbf-d-name');
    if (emptyHint) {
      const hint = document.createElement('div');
      hint.textContent = emptyHint;
      hint.className = 'gbf-hint';
      nameInput.after(hint);
    }
    const submit = bookmark ? addBookmarkFields(overlay, nameInput, bookmark, onConfirm) : onConfirm;
    box.insertAdjacentHTML('beforeend', `
        <div class="gbf-actions">
          <button id="gbf-d-cancel" data-dialog-close>取消</button>
          <button id="gbf-d-ok">確定</button>
        </div>`);
    box.querySelector('#gbf-d-ok').onclick = () => {
      if (submit(nameInput.value.trim())) removeDialog();
    };
    overlay.addEventListener('contextmenu', event => event.preventDefault());
    nameInput.focus(); nameInput.select();
  }

  function addBookmarkFields(overlay, nameInput, { url, keymap = '', backgroundColor = '' }, onConfirm) {
    overlay.firstElementChild.insertAdjacentHTML('beforeend', `
        <div class="gbf-field">
          <div class="gbf-label">網址</div>
          <input id="gbf-d-url" aria-label="網址" type="text" value="${esc(url)}" class="gbf-input">
          <div id="gbf-d-fill" class="gbf-field-action">
            讀取目前頁面
          </div>
        </div>
        <div class="gbf-field">
          <div id="gbf-keymap-status" class="gbf-label">${keymapStatus()}</div>
          <input id="gbf-d-key" aria-label="按鍵映射" type="text" value="${esc(bindingLabel(keymap))}" readonly
            placeholder="點擊後按鍵" class="gbf-input">
          <div id="gbf-d-key-clear" class="gbf-field-action">
            清空映射
          </div>
        </div>`);
    const urlInput = overlay.querySelector('#gbf-d-url');
    const fill = overlay.querySelector('#gbf-d-fill');
    const keyInput = overlay.querySelector('#gbf-d-key');
    const clearKey = overlay.querySelector('#gbf-d-key-clear');
    const selectedColor = addColorPicker(urlInput.parentElement, backgroundColor);
    fill.onclick = () => {
      nameInput.value = document.title || '';
      urlInput.value = location.hash || location.href;
    };
    makeAction(fill);
    makeAction(clearKey);
    let awaitingKey = false, capturedMouse = false;
    keyInput.onclick = () => {
      awaitingKey = true;
      keyInput.value = '等待輸入...';
      keyInput.toggleAttribute('data-recording', true);
      keyInput.focus();
    };
    clearKey.onclick = () => {
      keymap = '';
      keyInput.value = '';
      keyInput.toggleAttribute('data-recording', false);
      awaitingKey = false;
    };
    const capture = e => {
      if (!awaitingKey) return;
      e.preventDefault();
      e.stopPropagation();
      const text = describeBinding(e);
      if (!text) { keyInput.value = '請按單鍵'; return; }
      capturedMouse = e.type === 'mousedown' && e.button === 0;
      keymap = text;
      keyInput.value = bindingLabel(text);
      keyInput.toggleAttribute('data-recording', false);
      awaitingKey = false;
    };
    overlay.addEventListener('keydown', capture, true);
    overlay.addEventListener('mousedown', capture, true);
    overlay.addEventListener('click', event => {
      if (capturedMouse) { capturedMouse = false; event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
    return name => {
      const address = urlInput.value.trim();
      if (!name || !address) return notify('請填寫名稱和網址。', 'input');
      if (!safeURL(address)) return notify('僅支援 HTTP(S)、相對網址或 # 遊戲路徑。', 'input');
      return onConfirm(name, address, keymap, selectedColor());
    };
  }

  function addColorPicker(urlField, backgroundColor) {
    const colors = { 紅色: '#a83c49', 橙色: '#ea9042', 黃色: '#edce52', 綠色: '#287953', 藍色: '#3064ac', 紫色: '#8054a8' };
    const group = document.createElement('div');
    group.className = 'gbf-colors';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', '書籤背景色');
    group.innerHTML = `<div>書籤背景色</div>
      <label><input type="color" id="gbf-d-color" aria-label="自訂背景色">自訂</label>
      <button type="button" id="gbf-d-reset-color">恢復預設</button>`;
    const picker = group.querySelector('input');
    const reset = group.querySelector('button');
    for (const [label, value] of Object.entries(colors)) {
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.title = label;
      swatch.setAttribute('aria-label', label);
      swatch.value = value;
      applyBookmarkColor(swatch, value);
      swatch.onclick = () => selectColor(value);
      group.insertBefore(swatch, picker.parentElement);
    }
    function selectColor(value) {
      backgroundColor = value;
      picker.value = value || '#555555';
      for (const button of group.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.value === value));
    }
    picker.oninput = () => selectColor(picker.value);
    reset.onclick = () => selectColor('');
    selectColor(backgroundColor);
    urlField.after(group);
    return () => backgroundColor;
  }
  function removeDialog() {
    const overlay = document.getElementById('gbf-dialog-overlay');
    if (!overlay) return;
    if (refreshTabManager) { cancelSort(); refreshTabManager = null; }
    overlay.remove(); clearNotice('input');
    const target = dialogReturnFocus?.isConnected ? dialogReturnFocus : panel.querySelector('.title');
    target.focus({ preventScroll: true });
    dialogReturnFocus = null; startIdleTimer();
  }
  function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;'); }

  const MOUSE_ID = /^Mouse(0|[1-9]\d*)$/;
  const MOUSE_LABELS = ['滑鼠左鍵', '滑鼠中鍵', '滑鼠右鍵'];
  const KEY_LABELS = {
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc', ' ': 'Space'
  };
  const NUMPAD_LABELS = {
    NumpadAdd: 'Num+', NumpadSubtract: 'Num-', NumpadMultiply: 'Num*',
    NumpadDivide: 'Num/', NumpadDecimal: 'Num.', NumpadEnter: 'NumEnter'
  };

  function bindingLabel(value) {
    const match = MOUSE_ID.exec(value);
    if (!match) return value;
    const button = Number(match[1]);
    return MOUSE_LABELS[button] ?? (button <= 9 ? '滑鼠側鍵' + (button - 2) : '滑鼠鍵' + match[1]);
  }

  function describeBinding(e) {
    if (e.altKey || e.ctrlKey || e.metaKey ||
        ['Control', 'Alt', 'Meta', 'Shift', 'AltGraph'].includes(e.key)) return '';
    if (e.type === 'mousedown') return describeMouseButton(e.button);
    const key = e.key;
    const code = e.code || '';
    const composing = e.isComposing || e.keyCode === 229;
    if (!composing && Object.hasOwn(KEY_LABELS, key)) return KEY_LABELS[key];
    if (Object.hasOwn(NUMPAD_LABELS, code)) return NUMPAD_LABELS[code];
    if (/^Numpad\d$/.test(code)) return 'Num' + code.slice(6);
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
    if (Object.hasOwn(KEY_LABELS, code)) return KEY_LABELS[code];
    if (['Space', 'Enter', 'Tab', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown'].includes(code)) return code;
    if (composing || key === 'Dead' || key === 'Process') return '';
    if (key && key.length === 1) return key.toUpperCase();
    return key || code || '';
  }

  function describeMouseButton(button) {
    return button >= 0 ? 'Mouse' + button : '';
  }

  function bindingTargetBlocked(target) {
    return !!(document.getElementById('gbf-dialog-overlay') || document.getElementById('gbf-ctx') ||
      target?.isContentEditable || target?.closest?.('input,select,textarea,#gbf-panel,#gbf-dialog-overlay,#gbf-ctx,#gbf-notice'));
  }

  function findBinding(text) {
    if (!text || mouseConflicts.includes(text)) return null;
    for (const { items } of data.tabs) {
      for (const item of items) {
        if (item && item.keymap === text && item.url) return item;
      }
    }
    return null;
  }

  function bindShortcuts() {
    const keys = new Map(), buttons = new Map();
    let snapshot = dataSnapshot, enabled = state.keymapEnabled;
    function reset() { keys.clear(); buttons.clear(); }
    function mapped(event, text) {
      if (!state.keymapEnabled || event.ctrlKey || event.altKey || event.metaKey || drag || sorting || Date.now() < suppressClickUntil || bindingTargetBlocked(event.target)) return null;
      const item = findBinding(text);
      return item && safeURL(item.url) ? item : null;
    }
    function intercept(event) {
      if (snapshot !== dataSnapshot || enabled !== state.keymapEnabled) {
        reset(); snapshot = dataSnapshot; enabled = state.keymapEnabled;
      }
      const type = event.type, pointer = type.startsWith('pointer');
      if ((pointer && event.pointerType !== 'mouse') || event.sourceCapabilities?.firesTouchEvents) return;
      if (type === 'pointercancel') { buttons.clear(); return; }
      const keyboard = type === 'keydown' || type === 'keyup';
      const text = keyboard ? describeBinding(event) : describeMouseButton(event.button);
      const held = type === 'keyup' ? keys.get(event.code || text) : null;
      const item = mapped(event, held?.keymap ?? text);
      let trigger = false;
      if (keyboard) {
        const id = event.code || text;
        if (type === 'keydown' && !event.repeat) { keys.set(id, item); trigger = !!item; }
        const pressed = keys.get(id);
        if (type === 'keyup') keys.delete(id);
        if (!item || pressed !== item) return;
      } else {
        if (type === 'pointerdown' || type === 'mousedown') buttons.set(event.button, { item, released: false });
        const pressed = buttons.get(event.button);
        if (!item || pressed?.item !== item) {
          if (type === 'mouseup') buttons.delete(event.button);
          return;
        }
        if (type === 'mouseup' && !pressed.released) { pressed.released = true; trigger = true; }
      }
      // Cancel compatibility mouse defaults on mousedown; cancelling pointerdown would suppress mouseup.
      if (!pointer && event.cancelable) event.preventDefault();
      event.stopImmediatePropagation();
      if (trigger) navigate(item);
    }
    for (const type of ['keydown', 'keyup', 'pointerdown', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu']) {
      window.addEventListener(type, intercept, true);
    }
    window.addEventListener('blur', reset);
    document.addEventListener('visibilitychange', () => { if (document.hidden) reset(); });
  }

  /* ─── settings ──────────────────────────────────── */
  function applyToolbarVisibility() {
    const game = document.getElementById('mobage-game-container');
    const content = game?.parentElement;
    const left = document.querySelector('._2BWqQOPyLjOBWS8uhzI9ht');
    const right = game?.querySelector('#submenu');
    // These relationships were verified on GBF's Mobage layout; leave unfamiliar layouts untouched.
    const targets = {
      hideLeftToolbar: left && content?.classList.contains('SdEyhW_kE0xoDznTZ5Wr-') &&
        left.nextElementSibling === content && getComputedStyle(content.parentElement).display === 'flex' ? left : null,
      hideRightToolbar: right?.parentElement === game && right?.querySelector(':scope > #cnt-submenu-navi-vertical') ? right : null
    };
    const hidden = Object.keys(targets).filter(key => state[key] && targets[key]).map(key => targets[key]);
    for (const element of document.querySelectorAll('[data-gbf-toolbar-hidden]')) {
      if (!hidden.includes(element)) element.removeAttribute('data-gbf-toolbar-hidden');
    }
    hidden.forEach(element => element.setAttribute('data-gbf-toolbar-hidden', ''));
    const missing = Object.keys(targets).filter(key => state[key] && !targets[key]);
    const notice = document.getElementById('gbf-notice');
    if (!missing.length) clearNotice('toolbar');
    else if (!notice || notice.dataset.scope === 'toolbar') {
      const message = '尚未支援目前的' + missing.map(key => INTERFACE_OPTIONS[key].replace('隱藏', '')).join('、') + '結構，未識別的工具欄已保留顯示。';
      if (notice?.querySelector('span')?.textContent !== message) notify(message, 'toolbar');
    }
    toolbarObserver?.disconnect();
    if (state.hideLeftToolbar || state.hideRightToolbar) {
      toolbarObserver ??= new MutationObserver(applyToolbarVisibility);
      // Watch container replacements, not the game's frequently changing content subtree.
      for (const element of new Set([document.body, game, content, content?.parentElement, left, right])) {
        if (element) toolbarObserver.observe(element, { childList: true, attributes: true, attributeFilter: ['id', 'class', 'style'] });
      }
    }
  }

  function showInterfaceSettings(returnFocus) {
    const overlay = createDialog('界面設置', returnFocus);
    const box = overlay.firstElementChild;
    for (const [key, label] of Object.entries(INTERFACE_OPTIONS)) {
      const row = document.createElement('label');
      row.className = 'gbf-switch-row';
      row.innerHTML = `<span>${label}</span><span class="gbf-switch"><input type="checkbox" role="switch" id="gbf-${key}"><span class="gbf-switch-track" aria-hidden="true"></span></span>`;
      const input = row.querySelector('input');
      input.checked = state[key];
        input.onchange = () => { if (!saveState({ [key]: input.checked }, 'interface')) input.checked = state[key]; };
      box.appendChild(row);
    }
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'gbf-dialog-close'; close.textContent = '關閉'; close.toggleAttribute('data-dialog-close', true);
    box.appendChild(close);
    applyToolbarVisibility();
    box.querySelector('input').focus();
  }

  function showTabManager(returnFocus) {
    let editing = false, scroll = 0;
    const overlay = createDialog('管理標籤', returnFocus, () => {
      if (!editing) return true;
      showList();
      return false;
    });
    const box = overlay.firstElementChild;
    box.className = 'gbf-tab-manager';
    function showList() {
      editing = false;
      clearNotice('input');
      box.innerHTML = `<strong>管理標籤</strong><div class="tab-list"></div>
        <div class="tab-actions"><button id="gbf-tab-add">＋ 新增標籤</button><button id="gbf-tab-close" data-dialog-close>關閉</button></div>`;
      const list = box.querySelector('.tab-list');
      data.tabs.forEach(({ id, name }, i) => {
        const row = document.createElement('div');
        row.dataset.i = i;
        row.innerHTML = SORT_HANDLE + '<span class="tab-name"></span><button class="rename">改名</button><button class="delete">刪除</button>';
        const label = row.querySelector('.tab-name');
        label.title = label.textContent = name;
        row.querySelector('.rename').onclick = () => edit(id);
        const del = row.querySelector('.delete');
        del.disabled = data.tabs.length === 1;
        del.onclick = () => edit(id, true);
        list.appendChild(row);
      });
      list.scrollTop = scroll ?? list.scrollHeight;
      list.onpointerdown = event => {
        if (event.button === 0 && event.isPrimary && !sorting && event.target.closest('.sort-handle')) {
          startSort(event, list, 'tabs');
        }
      };
      const add = box.querySelector('#gbf-tab-add');
      add.onclick = () => edit();
      add.focus({ preventScroll: true });
    }
    function edit(id, deleting = false) {
      if (sorting) return;
      const expected = dataSnapshot;
      const title = deleting ? '刪除標籤' : id ? '重新命名標籤' : '新增標籤';
      editing = true;
      scroll = box.querySelector('.tab-list').scrollTop;
      box.innerHTML = `<strong>${title}</strong>
        ${deleting ? '<div class="tab-warning"></div>' : '<input type="text" id="gbf-d-name" aria-label="標籤名" placeholder="請輸入標籤名">'}
        <div class="tab-actions"><button id="gbf-d-cancel">取消</button>
          <button id="gbf-d-ok" class="${deleting ? 'danger' : 'confirm'}">${deleting ? '刪除' : '確定'}</button></div>`;
      const cancel = box.querySelector('#gbf-d-cancel');
      cancel.onclick = showList;
      const input = box.querySelector('input');
      const tab = findTab(id);
      if (deleting) {
        const separators = tab.items.filter(item => item.type === 'separator').length;
        const count = `${tab.items.length - separators} 個書籤` + (separators ? `和 ${separators} 條分割線` : '');
        box.querySelector('.tab-warning').textContent = `確定要刪除「${tab.name}」及其中的 ${count}嗎？此操作無法復原。`;
        cancel.focus();
      } else {
        input.value = tab?.name ?? '';
        input.focus(); input.select();
      }
      box.querySelector('#gbf-d-ok').onclick = () => {
        if (dataSnapshot !== expected) return notify(TAB_CONFLICT, 'data');
        let next;
        if (deleting) {
          if (data.tabs.length === 1) return;
          next = { ...data, tabs: data.tabs.filter(t => t.id !== id) };
        } else {
          const name = input.value.trim();
          if (!name) return notify('請輸入標籤名。', 'input');
          next = id ? withTab(id, { name }) : { ...data, tabs: [...data.tabs, newTab(name)] };
        }
        if (!saveData(next, expected, 'tabs')) return;
        if (deleting) saveState();
        if (!id) scroll = null;
        showList();
      };
    }
    refreshTabManager = () => {
      if (editing) return notify(TAB_CONFLICT, 'data');
      scroll = box.querySelector('.tab-list').scrollTop;
      showList();
    };
    showList();
  }

  let scrollBeforeSettings = 0;
  function toggleSettings(el) {
    wake();
    const content = el.querySelector('.panel-content');
    const box = el.querySelector('.settings');
    settingsOpen = !settingsOpen;
    el.toggleAttribute('data-settings-open', settingsOpen);
    if (!settingsOpen) {
      cancelSort();
      box.replaceChildren();
      layout();
      content.scrollTop = scrollBeforeSettings;
      startIdleTimer();
      return;
    }
    scrollBeforeSettings = content.scrollTop;
    box.innerHTML = `
      <div class="item add-action" id="gbf-add-separator">＋ 新增分割線</div>
      <div class="settings-controls">
      <div class="row">面板寬度 <span id="gbf-width-value">${state.panelWidth}</span>px
        <input id="gbf-width" aria-label="面板寬度" type="range" min="${MIN_PANEL_WIDTH}" max="${MAX_PANEL_WIDTH}" value="${state.panelWidth}"></div>
      <div class="row">透明度 <span id="opv">${state.opacity}</span>
        <input id="op" aria-label="透明度" type="range" min="10" max="100" value="${state.opacity}"></div>
      <div class="row">待機 <span id="iv">${state.idleSec}</span>s
        <input id="idle" aria-label="待機秒數" type="range" min="1" max="15" value="${state.idleSec}"></div>
      <label class="row keymap-toggle">
        <input id="keymap-enabled" type="checkbox" ${state.keymapEnabled ? 'checked' : ''}>
        <span>啟用按鍵映射</span>
      </label>
      <button type="button" class="settings-button" id="gbf-interface-settings">界面設置</button>
      <button type="button" class="settings-button" id="gbf-manage-tabs">管理標籤</button>
      <button type="button" class="settings-button" id="gbf-custom-title">自定義標題</button>
      </div>`;
    const addSeparator = box.querySelector('#gbf-add-separator');
    makeAction(addSeparator);
    addSeparator.onclick = () => showSeparatorDialog();
    const widthSlider = box.querySelector('#gbf-width');
    for (const [input, key] of [[widthSlider, 'panelWidth'], [box.querySelector('#op'), 'opacity'], [box.querySelector('#idle'), 'idleSec']]) {
      input.oninput = () => { if (!saveState({ [key]: +input.value })) input.value = state[key]; };
    }
    // Keep the original track while resizing, especially when the panel grows to the left.
    widthSlider.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      widthSlider.focus({ preventScroll: true });
      widthSlider.setPointerCapture(event.pointerId);
      const rect = widthSlider.getBoundingClientRect();
      const radius = Math.min(rect.height / 2, rect.width / 4);
      const update = e => {
        if (e.pointerId !== event.pointerId || !(e.buttons & 1)) return;
        const fraction = clampValue((e.clientX - rect.left - radius) / (rect.width - 2 * radius), 0, 1);
        const panelWidth = Math.round(MIN_PANEL_WIDTH + fraction * (MAX_PANEL_WIDTH - MIN_PANEL_WIDTH));
        if (panelWidth !== state.panelWidth) saveState({ panelWidth });
      };
      widthSlider.onpointermove = update;
      widthSlider.onlostpointercapture = () => { widthSlider.onpointermove = null; };
      update(event);
    };
    layout();
    if (content.scrollHeight > content.clientHeight) {
      // Start at the first control when the settings alone exceed the viewport.
      content.scrollTop = content.scrollHeight - Math.max(content.clientHeight, box.offsetHeight);
    }
    box.querySelector('#keymap-enabled').onchange = ({ target }) => { if (!saveState({ keymapEnabled: target.checked })) target.checked = state.keymapEnabled; };
    const interfaceButton = box.querySelector('#gbf-interface-settings');
    interfaceButton.onclick = () => showInterfaceSettings(interfaceButton);
    const manageButton = box.querySelector('#gbf-manage-tabs');
    manageButton.onclick = () => showTabManager(manageButton);
    const titleButton = box.querySelector('#gbf-custom-title');
    titleButton.onclick = () => showTitleDialog(titleButton);
  }

  /* ─── create ────────────────────────────────────── */
  function create() {
    // Restore only the intent; layout measures content before the first visible frame.
    idleActive = state.collapsed;
    panel = document.createElement('div'); panel.id = 'gbf-panel';
    panel.toggleAttribute('data-keymap-disabled', !state.keymapEnabled);
    panel.innerHTML = '<div class="panel-shell"><div class="panel-header"><div class="title"></div>' +
      '<button type="button" class="pin"><svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6l-1 7 4 4v2H6v-2l4-4-1-7zM12 16v5"/></svg></button></div>' +
      '<div class="panel-content"><div class="tabs"></div><div class="menu"></div><div class="settings"></div></div></div>';
    // Outside the game body: body transforms/zoom must not become the fixed containing block.
    document.documentElement.appendChild(panel);
    makeAction(panel.querySelector('.title'));
    bind(panel); render(panel);
    let observer;
    try {
      observer = new ResizeObserver(scheduleLayout);
      observer.observe(panel.querySelector('.panel-shell'));
      observer.observe(document.documentElement);
    } catch (error) {
      observer?.disconnect();
      notify('面板尺寸監聽不可用，視窗縮放及收納功能仍可使用：' + error.message);
    }
    startIdleTimer();
  }

  function bind(el) {
    const title = el.querySelector('.title');
    const pin = el.querySelector('.pin');
    pin.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary) return;
      if (el.contains(document.activeElement)) document.activeElement.blur();
      event.preventDefault();
    });
    pin.addEventListener('click', () => {
      if (Date.now() < suppressClickUntil) return;
      endDrag();
      saveState({ pinned: !state.pinned }); startIdleTimer();
    });
    function endDrag(event) {
      if (!drag) return;
      const completed = drag; drag = null;
      if (completed.moved) {
        cancelAnimationFrame(completed.frame);
        if (event) {
          completed.x = completed.startX + event.clientX - completed.px;
          completed.y = completed.startY + event.clientY - completed.py;
        }
        updatePosition(completed, completed.metrics);
        suppressClickUntil = Date.now() + 250;
        dockAfterDrag(completed);
      }
      if (el.hasPointerCapture(completed.id)) el.releasePointerCapture(completed.id);
      document.body.style.userSelect = completed.userSelect;
      hovering = pageActive() && el.matches(':hover');
      layout();
      if (completed.moved) saveState({ x: state.x, y: state.y, dockEdge: state.dockEdge });
      startIdleTimer();
    }
    el.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary || event.target.closest('input,button,select,textarea,.settings')) return;
      if (sorting || drag) return;
      const metrics = wake();
      // Focus remains available for keyboard users; mouse clicks must not pin the panel open.
      if (el.contains(document.activeElement)) document.activeElement.blur();
      event.preventDefault();
      if (settingsOpen && event.target.closest('.sort-handle')) {
        startSort(event, el.querySelector('.panel-content'), 'items');
        return;
      }
      if (state.pinned) return;
      const { x, y } = el.getBoundingClientRect();
      drag = { id: event.pointerId, px: event.clientX, py: event.clientY, startX: x, startY: y,
        moved: false, metrics, frame: 0, userSelect: document.body.style.userSelect };
    });
    window.addEventListener('pointermove', event => {
      if (event.pointerId === sorting?.id) return moveSort(event);
      if (!drag || event.pointerId !== drag.id) return;
      if (state.pinned || !(event.buttons & 1)) { endDrag(); return; }
      const dx = event.clientX - drag.px, dy = event.clientY - drag.py;
      if (!drag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      if (!drag.moved) { drag.moved = true; el.setPointerCapture(event.pointerId); document.body.style.userSelect = 'none'; }
      drag.x = drag.startX + dx; drag.y = drag.startY + dy;
      if (drag.frame || layoutFrame) return;
      drag.frame = requestAnimationFrame(() => {
        drag.frame = 0;
        if (!layoutFrame) updatePosition(drag, drag.metrics);
      });
    });
    window.addEventListener('pointerup', event => {
      if (event.pointerId === sorting?.id) finishSort(event);
      if (event.pointerId === drag?.id) endDrag(event);
    });
    function cancelPointer(event) {
      if (event.pointerId === sorting?.id) cancelSort();
      if (event.pointerId === drag?.id) endDrag();
    }
    window.addEventListener('pointercancel', cancelPointer);
    window.addEventListener('lostpointercapture', cancelPointer);
    window.addEventListener('keydown', event => {
      if (sorting && event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); cancelSort();
      }
    }, true);
    function updateActivity() {
      if (!pageActive()) {
        hovering = false;
        if (!state.collapsed) idleActive = false;
        cancelSort();
        endDrag();
      } else hovering = el.matches(':hover');
      startIdleTimer(); layout();
    }
    window.addEventListener('blur', () => { windowFocused = false; updateActivity(); });
    window.addEventListener('focus', () => { windowFocused = true; updateActivity(); });
    document.addEventListener('visibilitychange', () => { windowFocused = document.hasFocus(); updateActivity(); });
    el.addEventListener('mouseenter', () => { hovering = true; if (!document.hidden) clearIdleTimer(); layout(); });
    el.addEventListener('mouseleave', () => { hovering = false; layout(); startIdleTimer(); });
    el.addEventListener('focusin', () => { if (pageActive()) clearIdleTimer(); layout(); });
    el.addEventListener('focusout', () => { requestAnimationFrame(() => { layout(); startIdleTimer(); }); });
    title.addEventListener('click', () => { if (Date.now() >= suppressClickUntil) toggleIdleMode(); });
    title.addEventListener('contextmenu', event => { event.preventDefault(); toggleSettings(el); });
    window.addEventListener('resize', scheduleLayout);
  }

  /* ─── style ─────────────────────────────────────── */
  function style() {
    const s = document.createElement('style');
    s.textContent = `
#gbf-panel{position:fixed;left:0;top:0;width:${state.panelWidth}px;visibility:hidden;background:#1e1e1e;color:#fff;font:12px Arial,sans-serif;z-index:999999;border-radius:6px;box-shadow:0 6px 18px #0005;overflow:hidden;touch-action:none;box-sizing:border-box;}
#gbf-panel .panel-shell{width:${state.panelWidth}px;display:flex;flex-direction:column;box-sizing:border-box;}
#gbf-panel .panel-header{display:flex;flex:none;background:#333;border-radius:0 0 4px 4px;overflow:hidden;}
#gbf-panel .title{flex:1;min-width:0;line-height:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:#333;padding:6px;text-align:center;cursor:grab;border-radius:0 0 4px 4px;font-weight:bold;user-select:none;}
#gbf-panel .title.idle-mode-on{color:#00bfff;background:linear-gradient(135deg,#333,#004466);}
#gbf-panel .pin{display:flex;align-items:center;justify-content:center;flex:none;width:26px;margin:0;padding:0;border:0;background:transparent;color:#aaa;cursor:pointer;}
#gbf-panel .pin[aria-pressed=true]{color:#00bfff;}
#gbf-panel[data-pinned=true] .title{cursor:pointer;}
#gbf-panel .pin:focus-visible{outline:2px solid #00bfff;outline-offset:-2px;}
#gbf-panel .panel-content{min-height:0;overflow:auto;padding-top:3px;}
#gbf-panel [role=button]:focus-visible{outline:2px solid #00bfff;outline-offset:-2px;}
#gbf-panel .tabs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px;background:#1e1e1e;padding:0 3px 3px;}
#gbf-panel .tabs span{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:center;padding:5px;background:#444;cursor:pointer;border-radius:4px;}
#gbf-panel .tabs span:last-child:nth-child(odd){grid-column:1/-1;}
#gbf-panel .tabs span.active{background:#fff;color:#000;}
#gbf-panel .menu{padding:0;container-type:inline-size;}
#gbf-panel .item{display:block;width:100%;box-sizing:border-box;background:#555;margin:0;padding:6px;text-align:center;overflow-wrap:anywhere;cursor:pointer;border-radius:0;border-bottom:2px solid #1e1e1e;transition:background .2s;}
#gbf-panel .item:hover{background:#666;}
#gbf-panel .item[data-colored]:hover{box-shadow:inset 0 0 0 1px currentColor;}
#gbf-panel .item[data-colored] .km-tag,#gbf-panel .item[data-colored] .sort-handle{color:inherit;opacity:1;}
#gbf-panel .item[data-colored] .sort-handle:hover{background:#0002;box-shadow:inset 0 0 0 1px currentColor;}
#gbf-panel .add-action{background:#2a4a2a;color:#8f8;border-bottom:none;}
#gbf-panel .add-action:hover{background:#3a5a3a;}
#gbf-panel .item.separator{background:transparent;cursor:default;padding:2px 12px;border:0;color:#ccc;font-size:11px;}
#gbf-panel .separator:focus-visible{outline:2px solid #00bfff;outline-offset:-2px;}
#gbf-panel .separator-label{display:flex;align-items:center;min-height:10px;min-width:0;}
#gbf-panel .separator-label:not(:empty){gap:5px;}
#gbf-panel .separator-label::before,#gbf-panel .separator-label::after{content:"";flex:1 0 8px;height:1px;background:#555;}
#gbf-panel .separator:has(.separator-label:empty){padding-top:0;}
#gbf-panel .separator-label:empty{min-height:8px;}
#gbf-panel .settings-controls{background:#222;padding:6px;}
#gbf-panel .settings:empty{display:none;}
#gbf-panel .row{margin:6px 0;font-size:11px;}
#gbf-panel .row input[type=range]{width:100%;margin-top:3px;}
#gbf-panel #gbf-width{touch-action:none;}
#gbf-panel .keymap-toggle{display:flex;align-items:center;gap:6px;}
#gbf-panel .keymap-toggle input{margin:0;}
#gbf-panel .settings-button{width:100%;margin-top:4px;padding:5px;border:1px solid #555;border-radius:4px;background:#333;color:#fff;cursor:pointer;font:inherit;}
#gbf-panel .settings-button:focus-visible{outline:2px solid #00bfff;outline-offset:2px;}
#gbf-panel .km-tag{font-size:10px;color:#b8d2ef;text-align:right;}
#gbf-panel[data-keymap-disabled] .item .km-tag{color:color-mix(in srgb,currentColor 45%,#888);text-decoration:line-through;}
#gbf-panel .sort-handle{display:none;}
#gbf-panel[data-settings-open] .item[data-i]{display:grid;grid-template-columns:24px 1fr 24px;align-items:center;padding:0 4px;min-height:30px;position:relative;}
/* Mirror the shortcut's intrinsic width to center the name independently of the key. */
#gbf-panel .menu .item[data-shortcut]{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;column-gap:3px;padding-inline:4px;}
#gbf-panel .item[data-shortcut]::before{content:attr(data-shortcut);visibility:hidden;font-size:10px;grid-area:1/1;}
#gbf-panel .item[data-shortcut] .sort-handle{grid-area:1/1;width:24px;justify-self:start;}
#gbf-panel .item[data-shortcut] .km-tag{grid-area:1/3;}
#gbf-panel .item[data-shortcut]::before,#gbf-panel .km-tag{white-space:nowrap;}
#gbf-panel[data-settings-open] .item[data-shortcut]::before,#gbf-panel[data-settings-open] .km-tag{min-width:24px;}
@container (width < 140px){
  #gbf-panel .menu .item[data-shortcut]{column-gap:2px;padding-inline:3px;}
  #gbf-panel .item[data-shortcut]::before,#gbf-panel .km-tag{font-size:9px;}
}
:is(#gbf-panel[data-settings-open],#gbf-dialog-overlay) .sort-handle{display:grid;place-items:center;align-self:stretch;cursor:grab;color:#bbb;touch-action:none;}
:is(#gbf-panel,#gbf-dialog-overlay) .sort-handle::before{
  content:"";width:12px;height:16px;
  background:radial-gradient(circle at 3px 3px,currentColor 1px,transparent 2px) 0 0/6px 5px;
}
:is(#gbf-panel,#gbf-dialog-overlay) .sort-handle:hover{color:#00bfff;}
:is(#gbf-panel,#gbf-dialog-overlay) [data-sorting] *{cursor:grabbing!important;user-select:none;}
:is(#gbf-panel,#gbf-dialog-overlay) .sorting{opacity:.45;}
:is(#gbf-panel,#gbf-dialog-overlay) [data-insert]::after{content:"";position:absolute;left:0;right:0;height:3px;background:#00bfff;pointer-events:none;}
:is(#gbf-panel,#gbf-dialog-overlay) [data-insert=before]::after{top:0;}
:is(#gbf-panel,#gbf-dialog-overlay) [data-insert=after]::after{bottom:0;}
#gbf-sort-preview{position:fixed;left:0;top:0;z-index:10000001;pointer-events:none;box-sizing:border-box;padding:6px;background:#374956;color:white;border:1px solid #00bfff;border-radius:4px;font:12px Arial,sans-serif;text-align:center;overflow-wrap:anywhere;}
#gbf-notice{position:fixed;top:8px;left:8px;max-width:420px;padding:10px;background:#522;color:white;z-index:10000001;font:13px sans-serif;}
#gbf-notice button{margin-left:8px;cursor:pointer;}
#gbf-ctx{position:fixed;left:0;top:0;z-index:9999999;background:#2a2a2a;border:1px solid #555;border-radius:5px;padding:3px 0;min-width:100px;font-size:12px;color:#fff;box-shadow:0 4px 12px rgba(0,0,0,.4);}
#gbf-ctx .ctx-item{padding:6px 14px;cursor:pointer;}
#gbf-ctx .ctx-item:hover{background:#444;}
#gbf-ctx .ctx-del{color:#f88;}


#gbf-panel[class^=idle-] .panel-shell{visibility:hidden;pointer-events:none;}
#gbf-panel[class^=idle-]{animation:gbf-idle-pulse 2s ease-in-out infinite;}
@keyframes gbf-idle-pulse{0%,100%{filter:brightness(1)}50%{filter:brightness(1.3)}}
@media (prefers-reduced-motion:reduce){#gbf-panel[class^=idle-]{animation:none;}}
#gbf-panel.idle-left{border-radius:0 5px 5px 0;background:linear-gradient(90deg,#00bfffe6,#00bfff80);box-shadow:3px 0 10px #00bfff66;}
#gbf-panel.idle-right{border-radius:5px 0 0 5px;background:linear-gradient(270deg,#00bfffe6,#00bfff80);box-shadow:-3px 0 10px #00bfff66;}
#gbf-panel.idle-top{border-radius:0 0 5px 5px;background:linear-gradient(180deg,#00bfffe6,#00bfff80);box-shadow:0 3px 10px #00bfff66;}
#gbf-panel.idle-bottom{border-radius:5px 5px 0 0;background:linear-gradient(0deg,#00bfffe6,#00bfff80);box-shadow:0 -3px 10px #00bfff66;}
#gbf-dialog-overlay{position:fixed;inset:0;z-index:10000000;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;}
#gbf-dialog-overlay .gbf-dialog-title{font-weight:bold;margin-bottom:12px;font-size:14px;}
#gbf-dialog-overlay .gbf-field{margin-bottom:12px;}
#gbf-dialog-overlay .gbf-name-field{margin-bottom:8px;}
#gbf-dialog-overlay .gbf-label{margin-bottom:4px;color:#aaa;font-size:11px;}
#gbf-dialog-overlay .gbf-hint{margin-top:6px;color:#aaa;font-size:11px;}
#gbf-dialog-overlay .gbf-input{width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #555;border-radius:4px;background:#1a1a1a;color:#fff;font-size:12px;}
#gbf-dialog-overlay #gbf-d-key{width:74px;height:30px;cursor:pointer;text-align:center;}
#gbf-dialog-overlay .gbf-field-action{margin-top:4px;font-size:11px;cursor:pointer;}
#gbf-dialog-overlay #gbf-d-fill,#gbf-dialog-overlay #gbf-d-key[data-recording]{color:#00bfff;}
#gbf-dialog-overlay #gbf-d-key-clear{color:#ff6b6b;}
#gbf-dialog-overlay #gbf-delete-message{max-width:320px;overflow-wrap:anywhere;}
#gbf-dialog-overlay .gbf-delete-actions{margin-top:14px;}
#gbf-dialog-overlay .gbf-actions button{padding:5px 12px;border:1px solid #555;border-radius:4px;background:#333;color:#fff;cursor:pointer;font-size:12px;}
#gbf-dialog-overlay .gbf-actions #gbf-d-ok{border:none;background:#00bfff;color:#000;font-weight:bold;}
#gbf-dialog-overlay .gbf-delete-actions .gbf-dialog-close{margin:0;}
#gbf-dialog-overlay #gbf-d-delete{background:#b32626;border-color:#b32626;}
#gbf-dialog-overlay>div{background:#2a2a2a;border:1px solid #555;border-radius:8px;padding:16px;min-width:min(260px,95vw);color:#fff;font:13px Arial,sans-serif;box-shadow:0 8px 24px #0008;max-height:90vh;overflow:auto;box-sizing:border-box;max-width:95vw;}
#gbf-dialog-overlay .gbf-switch-row{display:flex;align-items:center;justify-content:space-between;gap:24px;min-height:36px;cursor:pointer;}
#gbf-dialog-overlay .gbf-switch{position:relative;display:inline-block;flex:none;width:38px;height:22px;}
#gbf-dialog-overlay .gbf-switch input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer;}
#gbf-dialog-overlay .gbf-switch-track{position:absolute;inset:0;pointer-events:none;border-radius:11px;background:#666;}
#gbf-dialog-overlay .gbf-switch-track::before{content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;}
#gbf-dialog-overlay .gbf-switch input:checked+.gbf-switch-track{background:#00a8df;}
#gbf-dialog-overlay .gbf-switch input:checked+.gbf-switch-track::before{transform:translateX(16px);}
#gbf-dialog-overlay .gbf-switch input:focus-visible+.gbf-switch-track{outline:2px solid #00bfff;outline-offset:3px;}
#gbf-dialog-overlay .gbf-dialog-close{display:block;margin:14px 0 0 auto;padding:5px 12px;border:1px solid #555;border-radius:4px;background:#333;color:#fff;cursor:pointer;font:inherit;}
#gbf-dialog-overlay .gbf-dialog-close:focus-visible{outline:2px solid #00bfff;outline-offset:2px;}
#gbf-dialog-overlay .gbf-colors{display:flex;gap:6px;flex-wrap:wrap;align-items:center;max-width:300px;margin-bottom:12px;font-size:11px;color:#aaa;}
#gbf-dialog-overlay .gbf-colors>div{width:100%;}
#gbf-dialog-overlay .gbf-colors :is(button,input){width:22px;height:22px;border:1px solid #ffffff50;border-radius:4px;box-sizing:border-box;padding:0;cursor:pointer;}
#gbf-dialog-overlay .gbf-colors [data-colored][aria-pressed=true]::after{content:'✓';font-weight:bold;}
#gbf-dialog-overlay .gbf-colors label{display:flex;align-items:center;gap:4px;cursor:pointer;color:#eee;}
#gbf-dialog-overlay #gbf-d-reset-color{width:auto;padding:0 6px;background:#333;color:#eee;font:inherit;}
#gbf-dialog-overlay #gbf-d-reset-color[aria-pressed=true]{border-color:#00bfff;color:#00bfff;}
#gbf-dialog-overlay .gbf-colors :is(button,input):focus-visible{outline:2px solid #00bfff;outline-offset:2px;}
#gbf-dialog-overlay .gbf-tab-manager{width:350px;display:grid;grid-template-columns:minmax(0,1fr);gap:12px;}
#gbf-dialog-overlay .tab-list{overflow:auto;max-height:55vh;}
#gbf-dialog-overlay .tab-list>div{display:grid;grid-template-columns:24px 1fr auto auto;gap:6px;align-items:center;position:relative;padding:6px 4px;background:#393939;border-bottom:2px solid #2a2a2a;}
#gbf-dialog-overlay .tab-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
#gbf-dialog-overlay .tab-warning{overflow-wrap:anywhere;line-height:1.6;}
#gbf-dialog-overlay :is(.tab-actions,.gbf-actions,.gbf-delete-actions){display:flex;justify-content:flex-end;gap:8px;}
#gbf-dialog-overlay #gbf-tab-add{margin-right:auto;color:#8f8;}
#gbf-dialog-overlay .gbf-tab-manager :is(button,input){font:inherit;color:white;padding:5px 9px;border:1px solid #555;border-radius:4px;background:#333;}
#gbf-dialog-overlay .gbf-tab-manager input{background:#1a1a1a;min-width:0;}
#gbf-dialog-overlay .gbf-tab-manager button{cursor:pointer;}
#gbf-dialog-overlay .gbf-tab-manager button:disabled{opacity:.4;cursor:default;}
#gbf-dialog-overlay .gbf-tab-manager .delete{color:#f88;}
#gbf-dialog-overlay .gbf-tab-manager .danger{background:#b32626;}
#gbf-dialog-overlay .gbf-tab-manager .confirm{background:#00bfff;color:#000;}
[data-gbf-toolbar-hidden]{display:none!important;}
`;
    document.head.appendChild(s);
  }

  function init() { load(); bindShortcuts(); style(); applyToolbarVisibility(); create(); bindStorage(); }
  init();
})();
