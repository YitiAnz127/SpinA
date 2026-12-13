export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function glyph(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '/icons.svg#' + name);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

export function action(text, listener, className = 'sv-button') {
  const control = el('button', className, text);
  control.type = 'button';
  control.addEventListener('click', listener);
  return control;
}

export function title(text) {
  const node = el('h1', 'sv-title', text);
  node.tabIndex = -1;
  return node;
}

export function field(label, name, options = {}) {
  const wrapper = el('label', 'sv-field', label);
  const input = el('input');
  Object.assign(input, { name, required: true, ...options });
  wrapper.append(input);
  return wrapper;
}

// Reports and model replies are untrusted text. Build the supported Markdown
// elements as DOM nodes, including quotations, without parsing embedded HTML.
export function markdown(value) {
  const root = el('div', 'research-prose');
  const lines = String(value ?? '').split(/\r?\n/);
  const plain = text => text.replace(/\\([\\|\x60*_!#[\]~])/g, '$1')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  function inline(parent, line) {
    const format = /\*\*([^*]+?)\*\*|\[([^\]\n]+)\]\(<?(https:\/\/[^<>\s)]+)>?\)|\x60([^\x60]+)\x60/g;
    let end = 0;
    for (const m of line.matchAll(format)) {
      parent.append(plain(line.slice(end, m.index)));
      if (m[1]) parent.append(el('strong', '', plain(m[1])));
      else if (m[4]) parent.append(el('code', '', m[4]));
      else {
        const link = el('a', '', plain(m[2]));
        link.href = m[3];
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        parent.append(link);
      }
      end = m.index + m[0].length;
    }
    parent.append(plain(line.slice(end)));
  }
  const tableLine = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(s => s.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/^\x60{3}/.test(line)) {
      const code = [];
      while (i+1 < lines.length && !/^\s*\x60{3}/.test(lines[i+1])) code.push(lines[++i]);
      i++;
      root.append(el('pre', '', code.join('\n')));
      continue;
    }
    if (line.startsWith('|') && /^\s*\|[\s|:-]+\|\s*$/.test(lines[i+1] ?? '')) {
      const wrap = el('div', 'research-table');
      const table = el('table');
      function addRow(cells, type) {
        const row = table.insertRow();
        for (const c of cells) {
          const cell = el(type);
          if (type === 'th') cell.scope = 'col';
          inline(cell, c);
          row.append(cell);
        }
      }
      addRow(tableLine(line), 'th');
      i++;
      while (lines[i+1]?.trimStart().startsWith('|')) addRow(tableLine(lines[++i]), 'td');
      wrap.append(table);
      root.append(wrap);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)/);
    const bullet = line.match(/^[-*]\s+(.+)/);
    let node;
    if (bullet) {
      const list = root.lastElementChild?.tagName === 'UL' ? root.lastElementChild : el('ul');
      if (!list.parentElement) root.append(list);
      node = el('li');
      list.append(node);
    } else {
      node = el(heading ? 'h' + Math.min(heading[1].length + 2, 6) : line.startsWith('> ') ? 'blockquote' : 'p');
      root.append(node);
    }
    inline(node, heading?.[2] ?? bullet?.[1] ?? line.replace(/^>\s/, ''));
  }
  return root;
}
