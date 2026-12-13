import { action, el, glyph } from './view-kit.js';

export function splitHistory(topics, query = '') {
  const term = query.normalize('NFKC').trim().toLowerCase();
  const pinned = [], recent = [], archived = [];
  for (const item of topics) {
    if (!item.title.normalize('NFKC').toLowerCase().includes(term)) continue;
    if (item.archivedAt) archived.push(item);
    else if (item.pinnedAt) pinned.push(item);
    else recent.push(item);
  }
  pinned.sort((a, b) => b.pinnedAt - a.pinnedAt);
  archived.sort((a, b) => b.archivedAt - a.archivedAt);
  return { pinned, recent, archived };
}

// The array order remains last-used order. Restore also brings back the previous pin.
export function updateTopic(item, op, value = Date.now()) {
  if (op === 'rename') {
    const title = String(value).trim();
    if (!title || title.length > 100) return false;
    item.title = title;
  } else if (op === 'pin') {
    if (item.pinnedAt) delete item.pinnedAt;
    else item.pinnedAt = value;
  } else if (op === 'archive') item.archivedAt = value;
  else if (op === 'restore') delete item.archivedAt;
  else return false;
  return true;
}

// Match the exact objects confirmed by the user, even for legacy records with
// missing IDs or duplicate titles. Never broaden a stale selection.
export function removeConversations(topics, scope, selection) {
  const chosen = new Set(selection);
  if (!chosen.size || chosen.size !== selection.length) return null;
  if (scope === 'one') {
    if (selection.length !== 1 || !selection[0].archivedAt || !topics.includes(selection[0])) return null;
  } else if (scope === 'archive' || scope === 'all') {
    const eligible = scope === 'archive' ? topics.filter(item => item.archivedAt) : topics;
    if (chosen.size !== eligible.length || eligible.some(item => !chosen.has(item))) return null;
  } else return null;
  return topics.filter(item => !chosen.has(item));
}

export function conversationList({ getTopics, current, activate, examples, change }) {
  const list = document.getElementById('history-list');
  const filter = document.getElementById('history-filter');
  const menu = document.getElementById('topic-menu');
  const dialog = document.getElementById('rename-dialog');
  const name = dialog.querySelector('input');
  let opener, editing;
  const rows = new Map();

  function close(focus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    menu.removeAttribute('aria-label');
    opener.setAttribute('aria-expanded', 'false');
    if (focus) opener.focus({ preventScroll: true });
    opener = null;
    menu.onkeydown = null;
    menu.querySelector('.menu-items').replaceChildren();
  }

  function rename(item) {
    editing = item;
    name.value = item.title;
    name.setCustomValidity('');
    dialog.showModal();
    name.select();
  }
  name.oninput = () => name.setCustomValidity('');
  dialog.querySelector('form').onsubmit = event => {
    event.preventDefault();
    if (!name.value.trim()) {
      name.setCustomValidity('请输入对话名称');
      name.reportValidity();
      return;
    }
    dialog.close();
    change(editing, 'rename', name.value);
    (rows.get(editing) ?? filter).focus();
  };
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.onclose = () => { editing = null; name.value = ''; };

  function open(item, trigger, point) {
    close();
    opener = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    const rect = trigger.getBoundingClientRect();
    const controls = [
      [item.pinnedAt ? '取消置顶' : '置顶', item.pinnedAt ? 'unpin' : 'pin', 'pin'],
      ['重命名', 'edit-3', 'rename'],
      ['归档', 'archive', 'archive'],
    ].map(([label, icon, op]) => {
      const control = action(label, () => {
        close(true);
        if (op === 'rename') return rename(item);
        const i = [...rows.keys()].indexOf(item);
        change(item, op);
        const left = [...rows.values()];
        (rows.get(item) ?? left[i] ?? left.at(-1) ?? filter).focus();
      }, 'menu-item');
      control.setAttribute('role', 'menuitem');
      control.tabIndex = -1;
      control.prepend(glyph(icon));
      return control;
    });
    menu.querySelector('.menu-items').replaceChildren(...controls);
    menu.setAttribute('aria-label', item.title);
    menu.hidden = false;
    const x = point?.clientX ?? rect.left, y = point?.clientY ?? rect.bottom;
    const left = Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8));
    const top = Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    menu.style.transformOrigin = (x - left) + 'px ' + (y - top) + 'px';
    controls[0].focus({ preventScroll: true });
    menu.onkeydown = event => {
      const index = controls.indexOf(document.activeElement);
      const target = { ArrowDown: (index + 1) % controls.length,
        ArrowUp: (index + controls.length - 1) % controls.length, Home: 0, End: controls.length - 1 }[event.key];
      if (target != null) {
        event.preventDefault();
        controls[target].focus();
      } else if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    };
  }

  function row(item, example) {
    const wrap = el('div', 'history-row');
    const main = action('', example || (() => activate(item)), 'history-open');
    main.title = item.title;
    main.append(glyph(item.pinnedAt ? 'pin' : 'bubble'), el('span', '', item.title));
    if (item === current()) main.setAttribute('aria-current', 'true');
    wrap.append(main);
    if (!example) {
      rows.set(item, main);
      const more = action('', () => {
        if (opener === more) close(true);
        else open(item, more);
      }, 'history-more');
      more.setAttribute('aria-label', item.title + ' 的更多操作');
      more.setAttribute('aria-haspopup', 'menu');
      more.setAttribute('aria-controls', menu.id);
      more.setAttribute('aria-expanded', 'false');
      more.append(glyph('more'));
      wrap.append(more);
      wrap.oncontextmenu = event => {
        event.preventDefault();
        open(item, more, event.clientX || event.clientY ? event : null);
      };
      wrap.onkeydown = event => {
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
          event.preventDefault();
          open(item, more);
        }
      };
    }
    list.append(wrap);
  }

  function render() {
    close();
    rows.clear();
    list.replaceChildren();
    const topics = getTopics(), query = filter.value;
    const { recent, pinned, archived } = splitHistory(topics, query);
    if (pinned.length) {
      list.append(el('h2', '', '已置顶'));
      for (const item of pinned) row(item);
    }
    const demo = !topics.length && examples.length;
    if (recent.length || !pinned.length) list.append(el('h2', '', demo ? '示例课题' : '最近对话'));
    for (const item of recent) row(item);
    if (demo) {
      for (const [title, fn] of examples) if (title.toLowerCase().includes(query.trim().toLowerCase())) row({ title }, fn);
    }
    if (!list.querySelector('button')) list.append(el('p', 'history-empty', query.trim() ? '没有匹配的对话'
      : archived.length ? '对话已归档，可在设置中恢复' : '新对话会显示在这里'));
  }

  filter.oninput = render;
  document.addEventListener('pointerdown', e => {
    if (!menu.hidden && !menu.contains(e.target) && !opener.contains(e.target)) close();
  }, true);
  document.addEventListener('focusin', e => {
    if (!menu.hidden && !menu.contains(e.target) && !opener.contains(e.target)) close();
  });
  window.addEventListener('blur', () => close());
  window.addEventListener('resize', () => close());
  list.addEventListener('scroll', () => close(), { passive: true });
  return render;
}

export function renderArchive(root, context, signal) {
  const head = el('div', 'archive-heading');
  const heading = el('h2', '', '已归档的对话');
  const count = el('span', 'archive-count');
  heading.append(count);
  const clear = action('清空归档', () => confirmRemoval('archive'), 'archive-clear');
  clear.prepend(glyph('trash'));
  head.append(heading, clear);
  const filter = el('label', 'archive-filter');
  const search = el('input', 'archive-search');
  search.type = 'search';
  search.placeholder = '搜索已归档的对话';
  search.setAttribute('aria-label', search.placeholder);
  filter.append(glyph('search'), search);
  const list = el('ul', 'sv-list archive-list');
  const allRow = el('div', 'history-clear-row');
  const summary = el('div', 'sv-file-text');
  const total = el('span', 'sv-meta');
  summary.append(el('strong', '', '全部对话'), total);
  const clearAll = action('清除全部对话', () => confirmRemoval('all'), 'history-clear');
  allRow.append(summary, clearAll);

  const dialog = el('dialog', 'removal-dialog');
  dialog.setAttribute('aria-labelledby', 'removal-title');
  dialog.setAttribute('aria-describedby', 'removal-description');
  root.append(head, filter, list, allRow, dialog);

  function focusRow(index = 0) {
    const buttons = list.querySelectorAll('.archive-restore');
    (buttons[index] ?? buttons[buttons.length - 1] ?? (filter.hidden ? heading : search)).focus({ preventScroll: true });
  }

  function confirmRemoval(scope, item, index) {
    if (dialog.open) return;
    const topics = context.topics();
    const archive = topics.filter(t => t.archivedAt);
    const selected = scope === 'one' ? [item] : [...(scope === 'all' ? topics : archive)];
    if (!selected.length) return;
    const qty = selected.length;
    const busy = selected.filter(context.isRunning).length;
    const subject = scope === 'one' ? '彻底删除这条对话' : scope === 'archive' ? '清空全部归档' : '清除全部对话';
    const title = el('h2', '', subject + '？');
    title.id = 'removal-title';
    const description = el('div', 'removal-description');
    description.id = 'removal-description';
    const text = scope === 'one'
      ? '将永久删除「' + item.title + '」及其中的 ' + item.turns.length + ' 次提问。'
      : scope === 'archive'
        ? '将永久删除全部 ' + qty + ' 条已归档的对话' + (search.value.trim() ? '，包括搜索结果以外的归档' : '') + '。未归档的对话会保留。'
        : '将永久删除本机全部 ' + qty + ' 条对话，包含 ' + (qty - archive.length) + ' 条未归档对话和 ' + archive.length + ' 条归档对话。';
    description.append(el('p', '', text));
    if (busy) description.append(el('p', '', '同时会停止其中 ' + busy + ' 条正在生成的回答。'));
    description.append(el('p', '', '删除后无法恢复。文献库、PDF 附件和研究任务会保留。'));
    const error = el('p', 'removal-error');
    error.setAttribute('role', 'alert');
    const actions = el('div', 'removal-actions');
    const cancel = action('取消', () => dialog.close(), 'removal-cancel');
    cancel.autofocus = true;
    const confirm = action(scope === 'one' ? '彻底删除' : scope === 'archive' ? '清空 ' + qty + ' 条归档' : '清除全部 ' + qty + ' 条对话', () => {
      const message = context.eraseHistory(scope, selected);
      if (message) { error.textContent = message; return; }
      dialog.close();
      focusRow(index);
    }, 'removal-confirm');
    actions.append(cancel, confirm);
    const icon = el('div', 'removal-icon');
    icon.append(glyph('trash'));
    dialog.replaceChildren(icon, title, description, error, actions);
    dialog.showModal();
  }
  dialog.onclose = () => { if (!dialog.open) dialog.replaceChildren(); };
  signal.addEventListener('abort', () => dialog.close(), { once: true });

  function render() {
    const topics = context.topics();
    const all = topics.filter(item => item.archivedAt);
    if (!all.length) search.value = '';
    const { archived } = splitHistory(all, search.value);
    count.textContent = all.length;
    filter.hidden = clear.hidden = !all.length;
    allRow.hidden = !topics.length;
    total.textContent = '本机共 ' + topics.length + ' 条对话，含 ' + all.length + ' 条归档';
    list.replaceChildren();
    for (const [index, item] of archived.entries()) {
      const row = el('li', 'sv-file');
      const info = el('div', 'sv-file-text');
      const date = new Date(item.archivedAt).toLocaleDateString('zh-CN');
      info.append(el('strong', '', item.title), el('span', 'sv-meta',
        date + ' 归档 · ' + item.turns.length + ' 次提问' + (item.pinnedAt ? ' · 原置顶' : '')));
      const restore = action('恢复', () => {
        context.restore(item);
        focusRow(index);
      }, 'archive-restore');
      restore.prepend(glyph('restore'));
      restore.setAttribute('aria-label', '恢复对话 ' + item.title);
      const remove = action('彻底删除', () => confirmRemoval('one', item, index), 'archive-delete');
      remove.prepend(glyph('trash'));
      remove.setAttribute('aria-label', '彻底删除对话 ' + item.title);
      const controls = el('div', 'archive-actions');
      controls.append(restore, remove);
      row.append(info, controls);
      list.append(row);
    }
    if (!archived.length) list.append(el('li', 'sv-empty-message', all.length ? '没有匹配的对话' : '暂无已归档的对话'));
  }
  heading.tabIndex = -1;
  search.oninput = render;
  context.historyEvents.addEventListener('change', render, { signal });
  render();
}
