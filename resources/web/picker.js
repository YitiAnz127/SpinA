import { action, el, glyph } from './view-kit.js';

// Keep the original form value, validation and change handlers. The list lives
// outside scroll containers so the window edge, not the settings row, bounds it.
const popup = document.getElementById('picker-popover');
const list = document.getElementById('picker-options');
let current = null;
let nextId = 0;

function close() {
  if (!current) return;
  const { trigger } = current;
  current.options = [];
  current = null;
  popup.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
  trigger.removeAttribute('aria-activedescendant');
  trigger.removeAttribute('aria-controls');
  list.replaceChildren();
}

function mark(index, scroll = true) {
  const { trigger, options } = current;
  const item = options[index];
  if (!item) return;
  options[current.active]?.removeAttribute('data-active');
  current.active = index;
  item.setAttribute('data-active', '');
  trigger.setAttribute('aria-activedescendant', item.id);
  if (scroll) item.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function choose(index) {
  const { select, options, trigger } = current;
  const next = Number(options[index].dataset.index);
  const changed = next !== select.selectedIndex;
  select.selectedIndex = next;
  close();
  trigger.focus({ preventScroll: true });
  if (changed) {
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

function position() {
  const box = current.trigger.getBoundingClientRect();
  const margin = 10, gap = 7;
  const below = innerHeight - box.bottom - margin - gap;
  const above = box.top - margin - gap;
  popup.style.width = Math.min(innerWidth - margin * 2, Math.max(box.width, current.icon ? 186 : 210)) + 'px';
  const up = below < Math.min(366, list.scrollHeight + 14) && above > below;
  list.style.maxHeight = Math.max(40, Math.min(352, (up ? above : below) - 14)) + 'px';
  const left = Math.min(innerWidth - margin - popup.offsetWidth, Math.max(margin, box.right - popup.offsetWidth));
  const top = up ? box.top - gap - popup.offsetHeight : box.bottom + gap;
  popup.style.left = left + 'px';
  popup.style.top = Math.max(margin, Math.min(top, innerHeight - margin - popup.offsetHeight)) + 'px';
  popup.style.transformOrigin = (box.left + box.width / 2 - left) + 'px ' + (up ? 'bottom' : 'top');
}

function open(picker) {
  close();
  current = picker;
  const { trigger, select, label, icon } = picker;
  trigger.setAttribute('aria-expanded', 'true');
  trigger.setAttribute('aria-controls', list.id);
  list.setAttribute('aria-label', label);
  const options = [];
  let initial = 0;
  for (const option of select.options) {
    if (option.disabled || option.hidden) continue;
    const index = options.length;
    const row = el('div', 'picker-option');
    row.id = trigger.id + '-option-' + index;
    row.dataset.index = option.index;
    row.dataset.value = option.value;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(option.selected));
    if (option.selected) initial = index;
    if (icon) row.append(icon(option.value));
    row.append(el('span', '', option.text), glyph('check'));
    row.onpointermove = e => {
      if (e.pointerType === 'mouse' && picker.active !== index) mark(index, false);
    };
    row.onclick = () => choose(index);
    options.push(row);
  }
  if (!options.length) return close();
  picker.options = options;
  list.replaceChildren(...options);
  popup.hidden = false;
  position();
  mark(initial);
}

export function bindPicker(select, label, { icon } = {}) {
  const value = el('span', 'picker-value');
  const trigger = action('', () => current === picker ? close() : open(picker), 'picker-trigger glass');
  const picker = { trigger, select, label, icon };
  trigger.id = 'picker-' + ++nextId;
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-label', label);
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.append(value, glyph('chevrons'));
  const owner = select.closest('label');
  if (owner) owner.htmlFor = trigger.id;
  select.hidden = true;
  select.after(trigger);
  function update() {
    const option = select.selectedOptions[0];
    value.replaceChildren();
    if (option && icon) value.append(icon(option.value));
    value.append(el('span', '', option?.text ?? '请选择'));
    trigger.title = option?.text || label;
    trigger.disabled = select.disabled || !select.options.length;
  }
  update();
  select.addEventListener('change', update);
  let prefix = '', lastTyped = 0;
  trigger.onkeydown = e => {
    if (e.isComposing || e.ctrlKey || e.metaKey) return;
    const key = e.key;
    if (key === 'Tab' || key === 'Escape' || (e.altKey && key === 'ArrowUp')) {
      if (current !== picker) return;
      if (key !== 'Tab') e.preventDefault();
      close();
      return;
    }
    if (e.altKey && key === 'ArrowDown') {
      e.preventDefault();
      if (current !== picker) open(picker);
      return;
    }
    if (key === 'Enter' || key === ' ') {
      e.preventDefault();
      if (e.repeat) return;
      if (current === picker) choose(picker.active);
      else open(picker);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key) && key.length !== 1) return;
    e.preventDefault();
    if (current !== picker) open(picker);
    if (current !== picker) return;
    const { active, options } = picker;
    const last = options.length - 1;
    if (key === 'Home') mark(0);
    else if (key === 'End') mark(last);
    else if (key === 'ArrowUp') mark(Math.max(0, active - 1));
    else if (key === 'ArrowDown') mark(Math.min(last, active + 1));
    else {
      prefix = (e.timeStamp - lastTyped < 630 ? prefix : '') + key.toLowerCase();
      lastTyped = e.timeStamp;
      mark(options.findIndex(o => o.textContent.toLowerCase().startsWith(prefix)));
    }
  };
}

popup.addEventListener('mousedown', e => e.preventDefault());
function dismissOutside(e) {
  if (current && !popup.contains(e.target) && !current.trigger.contains(e.target)) close();
}
document.addEventListener('pointerdown', dismissOutside, true);
document.addEventListener('focusin', dismissOutside);
document.addEventListener('scroll', e => {
  if (current && !popup.contains(e.target)) close();
}, { capture: true, passive: true });
window.addEventListener('resize', close);
window.addEventListener('blur', close);
new MutationObserver(() => {
  if (current && !current.trigger.isConnected) close();
}).observe(document.getElementById('secondary'), { childList: true, subtree: true });
