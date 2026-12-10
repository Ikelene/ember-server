'use strict';
// Ember UI (PROTOCOL §18.4): what a plugin sends to draw a dynamic channel or a message of its own. It is data, never HTML: a tree of
// { type, ... } nodes from the fixed list below, and every client draws them with its own controls. Everything a plugin sends is
// checked here before it is stored or shown, so clients can trust the shape. A mistake is refused with the path of what is wrong.
const { err } = require('../util');

const VERSION = 1;
const SOURCES = ['roles', 'channels', 'voice_channels', 'members']; // what a select / checkboxes can list by itself (the homeserver fills it)
const UNITS = { minutes: 60, hours: 3600, days: 86400, weeks: 604800 };
const CHART_KINDS = ['bar', 'line', 'area', 'pie'], CHART_FORMATS = ['number', 'percent', 'duration'];
const MAX = { chartLabels: 200, chartSeries: 6, pieLabels: 12, spark: 200, nodes: 300, depth: 8, bytes: 48 * 1024, text: 4000, options: 100, items: 200, messageNodes: 40 };
const TONES = ['neutral', 'accent', 'success', 'warning', 'danger'];
const STYLES = ['primary', 'secondary', 'danger', 'link'];
const GAPS = ['none', 'small', 'medium', 'large'];
// names clients know how to draw (lucide's names). A client that lacks one leaves it out.
const ICONS = new Set([
  'alert-triangle', 'arrow-down', 'arrow-left', 'arrow-right', 'arrow-up', 'award', 'bar-chart', 'bell', 'book-open', 'bookmark', 'bot', 'box', 'bug', 'calendar', 'camera', 'check', 'chevron-right', 'circle', 'clock', 'cloud', 'code',
  'coffee', 'coins', 'copy', 'cpu', 'credit-card', 'crown', 'database', 'disc', 'download', 'external-link', 'eye', 'fast-forward', 'file', 'flag', 'flame', 'folder', 'gamepad-2', 'gift', 'git-branch', 'globe', 'hammer', 'hard-drive',
  'hash', 'headphones', 'heart', 'help-circle', 'home', 'image', 'info', 'key', 'layers', 'lightbulb', 'link', 'list', 'list-music', 'lock', 'log-in', 'log-out', 'mail', 'map', 'map-pin', 'megaphone', 'message-circle', 'mic',
  'mic-off', 'minus', 'monitor', 'moon', 'music', 'network', 'package', 'palette', 'pause', 'pencil', 'phone', 'pickaxe', 'pin', 'play', 'plug', 'plus', 'power', 'puzzle', 'radio', 'refresh-cw', 'repeat', 'rewind', 'rocket', 'save',
  'scroll-text', 'search', 'send', 'server', 'settings', 'shield', 'shopping-cart', 'shuffle', 'skip-back', 'skip-forward', 'skull', 'sparkles', 'square', 'star', 'stop-circle', 'sun', 'sword', 'swords', 'tag', 'terminal',
  'thermometer', 'thumbs-down', 'thumbs-up', 'ticket', 'timer', 'trash-2', 'trophy', 'tv', 'unlink', 'upload', 'user', 'user-plus', 'users', 'video', 'volume-1', 'volume-2', 'volume-x', 'wifi', 'wrench', 'x', 'zap']);
const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/;
const HEX = /^#[0-9a-f]{6}$/i;
const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

const bad = (path, reason) => err('bad_view', 400, { path, message: `${path}: ${reason}` });
const str = (v, n) => String(v).replace(/\r\n?/g, '\n').replace(CTRL, '').slice(0, n);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

// text = a plain string, or styled pieces: [{ text, color?, b?, i?, u?, s?, code?, link? }]. Never markdown: nothing to parse.
function rich(v, path, max = MAX.text) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string' || typeof v === 'number') return str(v, max);
  if (!Array.isArray(v)) throw bad(path, 'must be a string or a list of text pieces');
  const out = [];
  let used = 0;
  for (const [i, s] of v.slice(0, 100).entries()) {
    const seg = isObj(s) ? s : { text: s };
    if (typeof seg.text !== 'string' && typeof seg.text !== 'number') throw bad(`${path}[${i}].text`, 'must be a string');
    const text = str(seg.text, Math.max(0, max - used));
    if (!text) continue;
    used += text.length;
    const o = { text };
    if (HEX.test(String(seg.color || ''))) o.color = String(seg.color).toLowerCase();
    for (const k of ['b', 'i', 'u', 's', 'code']) if (seg[k] === true) o[k] = true;
    if (seg.link != null) o.link = url(seg.link, `${path}[${i}].link`);
    out.push(o);
  }
  return out;
}
const plainOf = v => (Array.isArray(v) ? v.map(s => s.text).join('') : String(v ?? ''));
function url(v, path) {
  let u = null;
  try { u = new URL(String(v)); } catch { /* not one */ }
  if (!u || !['https:', 'http:'].includes(u.protocol) || u.username || u.password || String(v).length > 1000) throw bad(path, 'must be an http(s) address of at most 1000 characters');
  return u.href;
}

// ---------- the nodes ----------
class Cleaner {
  constructor({ maxNodes = MAX.nodes, shared = false, icon = null } = {}) { this.maxNodes = maxNodes; this.selfIcon = icon; this.shared = shared; /* the same for everyone: a message */ this.count = 0; this.ids = new Set(); }
  text(n, k, path, max, required) {
    const v = rich(n[k], `${path}.${k}`, max);
    if (required && !plainOf(v).trim()) throw bad(`${path}.${k}`, 'is required');
    return v;
  }
  plain(n, k, max) { return n[k] === undefined || n[k] === null ? undefined : str(n[k], max); }
  id(n, path) {
    if (!ID.test(String(n.id ?? ''))) throw bad(`${path}.id`, 'is required: letters, numbers, _ . : - (at most 64)');
    const id = String(n.id);
    if (this.ids.has(id)) throw bad(`${path}.id`, `"${id}" is used twice`);
    this.ids.add(id);
    return id;
  }
  pick(n, k, list, path, dflt) {
    if (n[k] === undefined || n[k] === null) return dflt;
    if (!list.includes(n[k])) throw bad(`${path}.${k}`, `must be one of ${list.join(', ')}`);
    return n[k];
  }
  num(n, k, path, lo, hi, dflt) {
    if (n[k] === undefined || n[k] === null) return dflt;
    const v = Number(n[k]);
    if (!Number.isFinite(v)) throw bad(`${path}.${k}`, 'must be a number');
    return Math.min(Math.max(v, lo), hi);
  }
  source(n, p) {
    if (n.source === undefined || n.source === null) return undefined;
    if (!SOURCES.includes(n.source)) throw bad(`${p}.source`, `must be one of ${SOURCES.join(', ')}`);
    return n.source;
  }
  // a list of finite numbers, one per slot (never NaN / Infinity / text)
  numbers(v, path, max, min = 1, { positive = false } = {}) {
    if (!Array.isArray(v)) throw bad(path, 'must be a list of numbers');
    if (v.length > max || v.length < min) throw bad(path, `must have ${min} to ${max} numbers`);
    return v.map((x, i) => {
      if (typeof x !== 'number' || !Number.isFinite(x)) throw bad(`${path}[${i}]`, 'must be a finite number');
      if (positive && x < 0) throw bad(`${path}[${i}]`, 'must not be negative');
      return Math.min(Math.max(x, -1e15), 1e15);
    });
  }
  tint(n, p) { return { tone: this.pick(n, 'tone', TONES, p), color: HEX.test(String(n.color || '')) ? String(n.color).toLowerCase() : undefined }; }
  // a picture: an address, or 'plugin:icon' for the plugin's own icon (nothing when it has none)
  img(v, path) { return v === 'plugin:icon' ? this.selfIcon || undefined : v ? url(v, path) : undefined; }
  icon(v) { return ICONS.has(v) ? v : undefined; }
  badge(b, path) {
    const x = isObj(b) ? b : { text: b };
    const text = str(x.text ?? '', 40).replace(/\n/g, ' ').trim();
    if (!text) throw bad(`${path}.text`, 'is required');
    return { text, tone: this.pick(x, 'tone', TONES, path), color: HEX.test(String(x.color || '')) ? String(x.color).toLowerCase() : undefined, icon: this.icon(x.icon) };
  }
  badges(n, path, max = 5) { return n.badges === undefined ? undefined : this.list(n, 'badges', path, max).map((b, i) => this.badge(b, `${path}.badges[${i}]`)); }
  list(n, k, path, max, min = 0) {
    if (!Array.isArray(n[k])) throw bad(`${path}.${k}`, 'must be a list');
    if (n[k].length > max || n[k].length < min) throw bad(`${path}.${k}`, `must have ${min} to ${max} entries`);
    return n[k];
  }
  children(n, path, depth) { return this.nodes(n.children === undefined ? [] : n.children, `${path}.children`, depth + 1); }
  nodes(list, path, depth = 0) {
    if (!Array.isArray(list)) throw bad(path, 'must be a list of nodes');
    if (depth > MAX.depth) throw bad(path, `is nested deeper than ${MAX.depth}`);
    return list.map((n, i) => this.node(n, `${path}[${i}]`, depth));
  }
  field(n, path) { // what every input has
    return { id: this.id(n, path), label: this.plain(n, 'label', 100), hint: this.plain(n, 'hint', 300), disabled: n.disabled === true || undefined, required: n.required === true || undefined };
  }
  options(n, path, max) {
    const seen = new Set();
    return this.list(n, 'options', path, max, 1).map((o, i) => {
      const p = `${path}.options[${i}]`, x = isObj(o) ? o : { value: o, label: o };
      const value = str(x.value ?? '', 100), label = str(x.label ?? value, 100);
      if (!value || !label) throw bad(p, 'needs a value and a label');
      if (seen.has(value)) throw bad(`${p}.value`, `"${value}" is used twice`);
      seen.add(value);
      return { value, label, hint: this.plain(x, 'hint', 200), color: HEX.test(String(x.color || '')) ? String(x.color).toLowerCase() : undefined, group: x.group == null ? undefined : str(x.group, 60).replace(/\n/g, ' ') || undefined, disabled: x.disabled === true || undefined };
    });
  }
  node(n, path, depth) {
    if (!isObj(n)) throw bad(path, 'must be a node');
    if (++this.count > this.maxNodes) throw bad(path, `is too much: at most ${this.maxNodes} nodes`);
    const make = NODES[n.type];
    if (!Object.hasOwn(NODES, n.type)) throw bad(`${path}.type`, `unknown node "${str(n.type ?? '', 30)}"`);
    const out = { type: n.type, ...make(this, n, path, depth) };
    if (n.only !== undefined && this.shared) throw bad(`${path}.only`, 'everyone who sees a message sees all of it');
    if (n.only !== undefined) out.only = this.pick(n, 'only', ['managers'], path);
    return out;
  }
}
const box = (c, n, p, d) => ({ gap: c.pick(n, 'gap', GAPS, p), children: c.children(n, p, d) });
const NODES = {
  // layout
  column: (c, n, p, d) => ({ ...box(c, n, p, d), align: c.pick(n, 'align', ['start', 'center', 'end', 'stretch'], p) }),
  row: (c, n, p, d) => ({ ...box(c, n, p, d), align: c.pick(n, 'align', ['start', 'center', 'end', 'stretch'], p), justify: c.pick(n, 'justify', ['start', 'center', 'end', 'between'], p) }),
  grid: (c, n, p, d) => ({ ...box(c, n, p, d), columns: Math.trunc(c.num(n, 'columns', p, 1, 6, 2)) }),
  card: (c, n, p, d) => ({ title: c.text(n, 'title', p, 200), subtitle: c.text(n, 'subtitle', p, 300), icon: c.icon(n.icon), image: c.img(n.image, `${p}.image`), pixelated: n.pixelated === true || undefined, tone: c.pick(n, 'tone', TONES, p), badges: c.badges(n, p), ...box(c, n, p, d) }),
  form: (c, n, p, d) => ({ id: c.id(n, p), ...box(c, n, p, d) }),
  divider: () => ({}),
  spacer: () => ({}),
  // content
  heading: (c, n, p) => ({ text: c.text(n, 'text', p, 300, true), level: Math.trunc(c.num(n, 'level', p, 1, 3, 2)) }),
  text: (c, n, p) => ({ text: c.text(n, 'text', p, MAX.text, true), tone: c.pick(n, 'tone', [...TONES, 'muted'], p), size: c.pick(n, 'size', ['small', 'normal', 'large'], p) }),
  badge: (c, n, p) => c.badge(n, p),
  icon: (c, n, p) => ({ icon: c.icon(n.icon), tone: c.pick(n, 'tone', TONES, p), size: c.pick(n, 'size', ['small', 'normal', 'large'], p) }),
  image: (c, n, p) => ({ url: url(n.url, `${p}.url`), alt: c.plain(n, 'alt', 200) || '', width: c.num(n, 'width', p, 8, 2048), height: c.num(n, 'height', p, 8, 2048), pixelated: n.pixelated === true || undefined }),
  code: (c, n, p) => { const text = c.plain(n, 'text', 2000); if (!text?.trim()) throw bad(`${p}.text`, 'is required'); return { text, copy: n.copy !== false }; },
  notice: (c, n, p) => ({ tone: c.pick(n, 'tone', TONES, p, 'neutral'), title: c.text(n, 'title', p, 200), text: c.text(n, 'text', p, 1000, true) }),
  fields: (c, n, p) => ({ items: c.list(n, 'items', p, 50, 1).map((x, i) => ({ label: str(x?.label ?? '', 100), value: rich(x?.value ?? '', `${p}.items[${i}].value`, 500), icon: c.icon(x?.icon) })) }),
  list: (c, n, p) => {
    const id = n.id === undefined ? undefined : c.id(n, p), seen = new Set();
    return {
      id, layout: c.pick(n, 'layout', ['list', 'grid'], p), empty: c.plain(n, 'empty', 200), confirm: id ? confirmOf(n) : undefined,
      items: c.list(n, 'items', p, MAX.items).map((x, i) => {
        const q = `${p}.items[${i}]`;
        if (!isObj(x)) throw bad(q, 'must be an item');
        const value = x.value === undefined ? undefined : str(x.value, 100);
        if (id && (!value || seen.has(value))) throw bad(`${q}.value`, 'every item of a list with an id needs a value of its own');
        seen.add(value);
        return { value, title: c.text(x, 'title', q, 200, true), text: c.text(x, 'text', q, 500), image: c.img(x.image, `${q}.image`), pixelated: x.pixelated === true || undefined, icon: c.icon(x.icon), tone: c.pick(x, 'tone', TONES, q), badges: c.badges(x, q) };
      }),
    };
  },
  progress: (c, n, p) => ({ label: c.plain(n, 'label', 100), max: c.num(n, 'max', p, 0, 1e15, 100), value: c.num(n, 'value', p, 0, 1e15, 0), tone: c.pick(n, 'tone', TONES, p) }),
  // a moment clients keep up to date by themselves (an uptime needs no new view every second)
  time: (c, n, p) => { const at = c.num(n, 'at', p, 0, 8.64e15); if (at === undefined) throw bad(`${p}.at`, 'is required (milliseconds since 1970)'); return { at, style: c.pick(n, 'style', ['relative', 'duration', 'countdown', 'date', 'time'], p, 'relative'), label: c.plain(n, 'label', 100), icon: c.icon(n.icon), size: c.pick(n, 'size', ['small', 'normal', 'large'], p) }; },
  // lines sent with log.append; the view only says where they go
  log: (c, n, p) => ({ id: c.id(n, p), empty: c.plain(n, 'empty', 200), tall: n.tall === true || undefined }),
  chart: (c, n, p) => {
    const kind = c.pick(n, 'kind', CHART_KINDS, p);
    if (!kind) throw bad(`${p}.kind`, `is required: ${CHART_KINDS.join(', ')}`);
    const pie = kind === 'pie', labelsRaw = c.list(n, 'labels', p, pie ? MAX.pieLabels : MAX.chartLabels, 1);
    const labels = labelsRaw.map((l, i) => { if (typeof l !== 'string' && typeof l !== 'number') throw bad(`${p}.labels[${i}]`, 'must be a string'); return str(l, 40).replace(/\n/g, ' '); });
    const series = c.list(n, 'series', p, pie ? 1 : MAX.chartSeries, 1).map((s, i) => {
      const q = `${p}.series[${i}]`;
      if (!isObj(s)) throw bad(q, 'must be a series: { name, values }');
      const values = c.numbers(s.values, `${q}.values`, labels.length, labels.length, { positive: pie });
      return { name: str(s.name ?? `Series ${i + 1}`, 40).replace(/\n/g, ' '), values, ...c.tint(s, q) };
    });
    return {
      kind, title: c.plain(n, 'title', 100), labels, series,
      stacked: (kind === 'bar' || kind === 'area') && n.stacked === true ? true : undefined, horizontal: kind === 'bar' && n.horizontal === true ? true : undefined,
      height: c.pick(n, 'height', ['small', 'medium', 'large'], p), y_label: pie ? undefined : c.plain(n, 'y_label', 60), x_label: pie ? undefined : c.plain(n, 'x_label', 60), format: c.pick(n, 'format', CHART_FORMATS, p),
    };
  },
  sparkline: (c, n, p) => ({ values: c.numbers(n.values, `${p}.values`, MAX.spark, 2), tone: c.pick(n, 'tone', TONES, p), label: c.plain(n, 'label', 60), value_text: c.plain(n, 'value_text', 40) }),
  stat: (c, n, p) => {
    const label = c.plain(n, 'label', 60)?.replace(/\n/g, ' '), value = c.plain(n, 'value', 40)?.replace(/\n/g, ' ');
    if (!label?.trim()) throw bad(`${p}.label`, 'is required');
    if (!value?.trim()) throw bad(`${p}.value`, 'is required');
    return { label, value, delta: c.plain(n, 'delta', 20)?.replace(/\n/g, ' '), tone: c.pick(n, 'tone', TONES, p), icon: c.icon(n.icon), values: n.values === undefined || n.values === null ? undefined : c.numbers(n.values, `${p}.values`, MAX.spark, 2) };
  },
  // inputs
  input: (c, n, p) => { const max = Math.trunc(c.num(n, 'max_length', p, 1, 4000, 500)); return { ...c.field(n, p), placeholder: c.plain(n, 'placeholder', 150), value: c.plain(n, 'value', max), multiline: n.multiline === true || undefined, history: n.history === true || undefined, min_length: Math.trunc(c.num(n, 'min_length', p, 0, max, 0)) || undefined, max_length: max }; },
  number: (c, n, p) => { const min = c.num(n, 'min', p, -1e15, 1e15), max = c.num(n, 'max', p, min ?? -1e15, 1e15); return { ...c.field(n, p), placeholder: c.plain(n, 'placeholder', 100), min, max, step: c.num(n, 'step', p, 1e-6, 1e15), value: c.num(n, 'value', p, min ?? -1e15, max ?? 1e15) }; },
  slider: (c, n, p) => { const min = c.num(n, 'min', p, -1e9, 1e9, 0), max = c.num(n, 'max', p, -1e9, 1e9, 100); if (max <= min) throw bad(`${p}.max`, 'must be more than min'); return { ...c.field(n, p), min, max, step: c.num(n, 'step', p, 1e-6, max - min, 1), value: c.num(n, 'value', p, min, max, min) }; },
  toggle: (c, n, p) => ({ ...c.field(n, p), value: n.value === true }),
  select: (c, n, p) => {
    const source = c.source(n, p), multiple = n.multiple === true, options = source ? [] : c.options(n, p, MAX.options), cap = source ? MAX.options : options.length;
    const out = { ...c.field(n, p), placeholder: c.plain(n, 'placeholder', 100), source, include_everyone: source === 'roles' && n.include_everyone === true ? true : undefined, options };
    if (!multiple) { const v = n.value == null ? undefined : String(n.value); return { ...out, value: source ? v : options.some(o => o.value === v) ? v : undefined }; }
    const vals = Array.isArray(n.value) ? n.value.map(String) : [];
    return { ...out, multiple: true, value: source ? vals.slice(0, cap) : options.filter(o => vals.includes(o.value)).map(o => o.value), ...bounds(c, n, p, cap) };
  },
  radio: (c, n, p) => oneOf(c, n, p, 25),
  checkboxes: (c, n, p) => {
    const source = c.source(n, p), options = source ? [] : c.options(n, p, 25), vals = Array.isArray(n.value) ? n.value.map(String) : [], cap = source ? MAX.options : options.length;
    return { ...c.field(n, p), source, include_everyone: source === 'roles' && n.include_everyone === true ? true : undefined, options, value: source ? vals.slice(0, cap) : options.filter(o => vals.includes(o.value)).map(o => o.value), ...bounds(c, n, p, cap) };
  },
  // seconds, typed as a number and a unit; what the plugin gets is whole seconds
  duration: (c, n, p) => {
    const min = c.num(n, 'min', p, 0, 3.2e9), max = c.num(n, 'max', p, min ?? 0, 3.2e9);
    let units = ['hours', 'days', 'weeks'];
    if (n.units !== undefined && n.units !== null) {
      units = c.list(n, 'units', p, 4, 1).map((u, i) => { if (!Object.hasOwn(UNITS, u)) throw bad(`${p}.units[${i}]`, `must be one of ${Object.keys(UNITS).join(', ')}`); return u; });
      units = Object.keys(UNITS).filter(u => units.includes(u));
    }
    const v = c.num(n, 'value', p, min ?? 0, max ?? 3.2e9);
    return { ...c.field(n, p), min: min === undefined ? undefined : Math.ceil(min), max: max === undefined ? undefined : Math.floor(max), units, value: v === undefined ? undefined : Math.round(v) };
  },
  // a moment: ms since 1970 (date, datetime); in "time" mode seconds since midnight in the viewer's own time zone
  datetime: (c, n, p) => {
    const mode = c.pick(n, 'mode', ['date', 'time', 'datetime'], p, 'datetime'), hi = mode === 'time' ? 86399 : 8.64e15;
    const min = c.num(n, 'min', p, 0, hi), max = c.num(n, 'max', p, min ?? 0, hi);
    return { ...c.field(n, p), mode, min, max, value: c.num(n, 'value', p, min ?? 0, max ?? hi) };
  },
  // actions: one of id (the plugin hears about it), url (opens it) or copy (puts it on the clipboard)
  button: (c, n, p) => {
    const label = c.plain(n, 'label', 80)?.replace(/\n/g, ' '), icon = c.icon(n.icon);
    if (!label?.trim()) throw bad(`${p}.label`, 'is required');
    const kinds = ['id', 'url', 'copy'].filter(k => n[k] !== undefined && n[k] !== null);
    if (kinds.length !== 1) throw bad(p, 'a button has exactly one of id, url and copy');
    const out = { label, icon, style: c.pick(n, 'style', STYLES, p, 'secondary'), disabled: n.disabled === true || undefined };
    if (kinds[0] === 'url') return { ...out, url: url(n.url, `${p}.url`) };
    if (kinds[0] === 'copy') return { ...out, copy: str(n.copy, 2000) };
    return { ...out, id: c.id(n, p), value: c.plain(n, 'value', 100), submit: n.submit === false ? false : undefined, confirm: confirmOf(n) };
  },
};
// min / max of what a multi-pick may choose
function bounds(c, n, p, cap) { return { min: Math.trunc(c.num(n, 'min', p, 0, cap, 0)) || undefined, max: n.max === undefined ? undefined : Math.trunc(c.num(n, 'max', p, 1, Math.max(cap, 1))) }; }
// { title, text?, button? } (or only the title): clients ask before they send it
function confirmOf(n) {
  if (n.confirm === undefined || n.confirm === null) return undefined;
  const cf = isObj(n.confirm) ? n.confirm : { title: n.confirm };
  return { title: str(cf.title ?? 'Are you sure?', 100), text: cf.text === undefined ? undefined : str(cf.text, 500), button: cf.button === undefined ? undefined : str(cf.button, 40) };
}
function oneOf(c, n, p, max) {
  const options = c.options(n, p, max), v = n.value == null ? undefined : String(n.value);
  return { ...c.field(n, p), placeholder: c.plain(n, 'placeholder', 100), options, value: options.some(o => o.value === v) ? v : undefined };
}

// ---------- whole views ----------
const tidy = v => JSON.parse(JSON.stringify(v)); // (drops the undefined ones)
const sized = v => { const out = tidy(v); if (Buffer.byteLength(JSON.stringify(out)) > MAX.bytes) throw bad('view', `is over ${MAX.bytes / 1024} KB`); return out; };
// { mode: 'ui', body: [node] } or { mode: 'chat', header?: [node], notice?, placeholder?, readonly? }, both with access and settings
function cleanView(raw, icon) {
  if (!isObj(raw)) throw bad('view', 'must be an object');
  if (!['ui', 'chat'].includes(raw.mode)) throw bad('view.mode', 'must be "ui" or "chat"');
  const c = new Cleaner({ icon });
  const base = { mode: raw.mode, access: c.pick(raw, 'access', ['everyone', 'managers'], 'view', 'everyone'), settings: raw.settings === true || undefined };
  if (raw.mode === 'ui') return sized({ ...base, title: rich(raw.title, 'view.title', 100), body: c.nodes(raw.body, 'view.body') });
  const header = raw.header === undefined ? undefined : c.nodes(raw.header, 'view.header');
  const notice = raw.notice == null ? undefined : { tone: c.pick(raw.notice, 'tone', TONES, 'view.notice', 'neutral'), text: c.text(isObj(raw.notice) ? raw.notice : { text: raw.notice }, 'text', 'view.notice', 300, true) };
  return sized({ ...base, header, notice, placeholder: raw.placeholder == null ? undefined : str(raw.placeholder, 100), readonly: raw.readonly === true || undefined });
}
// what a plugin puts on a message of its own: { color, badges, style: 'message' | 'event', icon, tone, ui: [node] }
function cleanMessageExtras(raw, icon) {
  const c = new Cleaner({ icon, maxNodes: MAX.messageNodes, shared: true }), x = isObj(raw) ? raw : {};
  return sized({
    color: HEX.test(String(x.color || '')) ? String(x.color).toLowerCase() : undefined, badges: c.badges(x, 'message'),
    style: c.pick(x, 'style', ['message', 'event'], 'message') === 'event' ? 'event' : undefined, icon: c.icon(x.icon), tone: c.pick(x, 'tone', TONES, 'message'),
    ui: x.ui === undefined || x.ui === null ? undefined : c.nodes(x.ui, 'message.ui'),
  });
}
// the parts a bot puts under its message: undefined = not said, [] = none
function cleanParts(ui, icon) { return ui === undefined ? undefined : ui === null ? [] : cleanMessageExtras({ ui }, icon).ui; }
// one log line: { key?, t?, label?, tone?, text, by?: { name, avatar } }
function cleanLine(x, path) {
  if (!isObj(x)) throw bad(path, 'must be a line');
  const t = Number(x.t);
  return tidy({
    key: x.key === undefined ? undefined : str(x.key, 64), t: Number.isFinite(t) && t > 0 ? t : Date.now(), label: x.label === undefined ? undefined : str(x.label, 16).replace(/\n/g, ' '),
    tone: [...TONES, 'muted'].includes(x.tone) ? x.tone : undefined, text: rich(x.text ?? '', `${path}.text`, 2000),
    by: isObj(x.by) ? { name: str(x.by.name ?? '', 80), avatar: /^https:\/\/\S{1,500}$/.test(String(x.by.avatar || '')) ? String(x.by.avatar) : undefined } : undefined,
  });
}

// ---------- who sees what ----------
// the nodes someone gets: the ones for managers only go to managers (never sent to anyone else)
const prune = (nodes, manager) => (nodes || []).filter(n => manager || n.only !== 'managers').map(n => (n.children ? { ...n, children: prune(n.children, manager) } : n));
const viewFor = (view, manager) => (!view ? view : { ...view, ...(view.body ? { body: prune(view.body, manager) } : {}), ...(view.header ? { header: prune(view.header, manager) } : {}) });
const hasManagerNodes = nodes => (nodes || []).some(n => n.only === 'managers' || hasManagerNodes(n.children));
const splits = view => hasManagerNodes(view?.body) || hasManagerNodes(view?.header);
const rootOf = view => view?.body || view?.header || [];

// ---------- pickers ----------
// select / checkboxes with a `source` carry no options of their own: the homeserver lists the community's roles, channels or members
// when it builds the view for a person (provider(source, node) -> [{ value, label, color?, group? }]), and again when they send it back
const sourced = n => (n.type === 'select' || n.type === 'checkboxes') && !!n.source;
const hasSources = nodes => (nodes || []).some(n => sourced(n) || hasSources(n.children));
function fillSources(nodes, provider) {
  return (nodes || []).map(n => {
    let out = n;
    if (sourced(n)) {
      const options = provider(n.source, n) || [], have = new Set(options.map(o => o.value));
      out = { ...n, options, value: Array.isArray(n.value) ? n.value.filter(x => have.has(x)) : have.has(n.value) ? n.value : undefined };
    }
    return n.children ? { ...out, children: fillSources(n.children, provider) } : out;
  });
}
const fillView = (view, provider) => (!view || !hasSources(view.body) && !hasSources(view.header) ? view : { ...view, ...(view.body ? { body: fillSources(view.body, provider) } : {}), ...(view.header ? { header: fillSources(view.header, provider) } : {}) });

// ---------- someone used it ----------
const INPUTS = new Set(['input', 'number', 'slider', 'toggle', 'select', 'radio', 'checkboxes', 'duration', 'datetime']);
// the node that was used, and the form it is in (null: none)
function find(nodes, id, form = null) {
  for (const n of nodes || []) {
    if (n.id === id && (n.type === 'button' || n.type === 'list')) return { node: n, form };
    if (n.children) { const hit = find(n.children, id, n.type === 'form' ? n : form); if (hit) return hit; }
  }
  return null;
}
// the inputs a button sends: its form's, or the ones in no form
function inputsIn(nodes, out = []) {
  for (const n of nodes || []) { if (INPUTS.has(n.type)) out.push(n); else if (n.children && n.type !== 'form') inputsIn(n.children, out); }
  return out;
}
const lengthOf = s => { const u = Object.entries(UNITS).reverse().find(([, k]) => s >= k && s % k === 0) || ['seconds', 1]; return `${s / u[1]} ${u[0]}`; };
const given = v => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);
// one value -> what the plugin gets, or { error }
function checkValue(n, v) {
  if (n.type === 'toggle') return { value: v === undefined ? n.value : v === true };
  if (n.type === 'checkboxes' || (n.type === 'select' && n.multiple)) {
    const want = (v === undefined ? n.value : Array.isArray(v) ? v : [v]).map(String);
    const picked = n.options.filter(o => !o.disabled && want.includes(o.value)).map(o => o.value);
    if (n.source && v !== undefined && Array.isArray(v) && new Set(v.map(String)).size !== picked.length) return { error: 'One of those is not here anymore.' };
    const least = Math.max(n.min || 0, n.required ? 1 : 0);
    if (picked.length < least) return { error: least === 1 ? 'Pick at least one.' : `Pick at least ${least}.` };
    if (n.max && picked.length > n.max) return { error: `Pick at most ${n.max}.` };
    return { value: picked };
  }
  if (!given(v)) return n.required ? { error: n.type === 'select' || n.type === 'radio' ? 'Pick one.' : 'This is needed.' } : { value: n.type === 'input' ? '' : null };
  if (n.type === 'select' || n.type === 'radio') return n.options.some(o => o.value === String(v) && !o.disabled) ? { value: String(v) } : { error: 'Pick one of the options.' };
  if (n.type === 'duration' || n.type === 'datetime') {
    const x = Number(v);
    if (!Number.isFinite(x) || typeof v === 'boolean') return { error: n.type === 'duration' ? 'This needs to be a length of time.' : 'This needs to be a date or time.' };
    const y = n.type === 'duration' || n.mode === 'time' ? Math.round(x) : Math.trunc(x), time = n.type === 'datetime' && n.mode === 'time';
    if (time && (y < 0 || y > 86399)) return { error: 'This needs to be a time of day.' };
    if (n.min !== undefined && y < n.min) return { error: n.type === 'duration' ? `At least ${lengthOf(n.min)}.` : 'That is too early.' };
    if (n.max !== undefined && y > n.max) return { error: n.type === 'duration' ? `At most ${lengthOf(n.max)}.` : 'That is too late.' };
    return { value: y };
  }
  if (n.type === 'number' || n.type === 'slider') {
    const x = Number(v);
    if (!Number.isFinite(x)) return { error: 'This needs to be a number.' };
    if (n.min !== undefined && x < n.min) return { error: `At least ${n.min}.` };
    if (n.max !== undefined && x > n.max) return { error: `At most ${n.max}.` };
    return { value: x };
  }
  const s = str(v, n.max_length + 1);
  if (s.length > n.max_length) return { error: `At most ${n.max_length} characters.` };
  if (n.min_length && s.length < n.min_length) return { error: `At least ${n.min_length} characters.` };
  if (n.required && !s.trim()) return { error: 'This is needed.' };
  return { value: n.multiline ? s : s.replace(/\n/g, ' ') };
}
// what someone pressed, checked against the nodes they can see -> { id, value, values }. Throws when it isn't there or an input is wrong.
function resolve(nodes, id, value, values, provider) {
  if (provider) nodes = fillSources(nodes, provider);
  const hit = find(nodes, String(id ?? ''));
  if (!hit) throw err('unknown_action', 404);
  const { node, form } = hit;
  if (node.disabled) throw err('action_disabled', 409);
  if (node.type === 'list') {
    if (!node.items.some(x => x.value === String(value ?? ''))) throw err('unknown_action', 404);
    return { id: node.id, value: String(value), values: {}, node };
  }
  const out = {}, errors = {};
  if (node.submit !== false) {
    for (const n of inputsIn(form ? form.children : nodes)) {
      if (n.disabled) { out[n.id] = n.value ?? null; continue; }
      const r = checkValue(n, isObj(values) && Object.hasOwn(values, n.id) ? values[n.id] : undefined);
      if (r.error) errors[n.id] = r.error; else out[n.id] = r.value;
    }
  }
  if (Object.keys(errors).length) throw err('invalid_values', 400, { errors });
  return { id: node.id, value: node.value ?? null, values: out, node };
}

module.exports = { VERSION, SOURCES, hasSources, fillSources, fillView, MAX, TONES, ICONS, NODES, ID, rich, plainOf, cleanView, cleanMessageExtras, cleanParts, cleanLine, viewFor, splits, rootOf, prune, resolve, find, str, isObj };
