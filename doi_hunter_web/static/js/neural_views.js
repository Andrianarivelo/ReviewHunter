/*
 * Neural insights, the four views. The model they draw is built by neural.js (one small network
 * trained on the selection, on this device).
 *
 *   map        Knowledge map   every paper as a dot, themes as coloured regions
 *   synthesis  Synthesis       one card per theme: its words, its years, sentences quoted from its abstracts
 *   gaps       Hidden links    concepts whose papers sit close but that no paper combines
 *   guide      Reading guide   a route through the themes, bridges, papers that stand apart
 *
 * Every view is a function of (state, act) that returns HTML, like research.js: `act` registers
 * what a click opens in the evidence panel (a label and the papers behind it). Hovering uses the
 * same contract as research.js (data-series dims the other series, <desc> feeds the tooltip).
 */
(() => {
  'use strict';
  const NN = globalThis.ReviewNeural, {core} = NN;
  const kinds = ['map', 'synthesis', 'gaps', 'guide'];

  // ======================================================================================
  // Parameters (edit here)
  // ======================================================================================
  const VIEW = {
    width: 1000,             // map: drawing width (SVG units)
    minHeight: 430,          // map: least and most drawing height
    maxHeight: 640,
    margin: 36,              // map: empty border around the dots
    hullShare: 0.9,          // map: share of a theme's papers inside its outline (the farthest are left out)
    nearest: 6,              // papers listed with a paper when its dot is opened
    quotes: 3,               // synthesis: sentences quoted per theme
    yearTrim: 0.02,          // share of the oldest papers gathered at the start of a year axis (one paper of 1860 must not flatten it)
    yearBins: 16,            // synthesis: most bars in a theme's year strip
    pairs: NN.CONFIG.listedLinks,   // hidden links: pairs listed and drawn (set in neural.js)
    wheel: 700,              // hidden links: size of the wheel (SVG units)
    wheelRadius: 180,        // hidden links: radius of the circle of concepts
    wheelBend: 0.72,         // hidden links: how far a link bends towards the centre (0 straight, 1 through the centre)
  };
  // Theme colours: eight slots in a fixed order, checked for colour-blind separation and contrast on
  // the light and the dark panel (dataviz validator). The page reads them from CSS (--nn-0 .. --nn-7,
  // workspace.css); these copies colour an exported figure, which is always light.
  const PALETTE = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
  // Years: one hue from light to dark (old to recent). On a dark panel the order is reversed.
  const YEAR_RAMP = ['#cce3fd', '#84b9f3', '#338ced', '#1757ac', '#0e3d7e'];
  const NO_YEAR = '#9aa3ad';

  // ======================================================================================
  // Small tools
  // ======================================================================================
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);
  const trim = (value, n) => { const text = String(value ?? ''); return text.length > n ? text.slice(0, n - 1) + '…' : text; };
  const plural = n => n.toLocaleString() + (n === 1 ? ' paper' : ' papers');
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const fix = value => Number(value).toFixed(1);
  const median = list => { const sorted = [...list].sort((a, b) => a - b); return sorted[sorted.length >> 1] ?? 0; };
  const dark = () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
  const tint = theme => `style="--c:var(--nn-${theme < 0 ? 'none' : theme})"`;
  /** Attributes that make an element open `items` in the evidence panel (see insightAction in insights.js). */
  const mark = (act, label, items, description = '') => `${act({label, items, description})} aria-label="${esc(label)} · ${plural(items.length)}"`;
  const panel = (body, cls = '') => `<section class="rh-panel rs-panel ${cls}">${body}</section>`;
  const heading = (title, controls = '') => `<header><h2>${title}</h2>${controls}</header>`;
  const note = text => `<p class="rs-note">${text}</p>`;
  const choice = (s, field, options) => `<div class="rs-switch">${options.map(([value, label]) =>
    `<button type="button" data-setting="${field}" data-value="${value}" aria-pressed="${String(s[field]) === String(value)}">${label}</button>`).join('')}</div>`;

  /** "Smith 2021", "Smith & Jones 2021", "Smith et al. 2021". */
  function cite(paper) {
    const surname = name => { const text = String(name || '').trim(); return text.includes(',') ? text.split(',')[0].trim() : text.split(/\s+/).pop() || ''; };
    const authors = (paper.authors || []).filter(name => typeof name === 'string' && name.trim());
    const who = !authors.length ? 'Unknown author' : surname(authors[0]) + (authors.length > 2 ? ' et al.' : authors.length === 2 ? ' & ' + surname(authors[1]) : '');
    return who + (paper.year ? ' ' + paper.year : '');
  }
  const yearOf = paper => { const year = Number(paper.year); return Number.isInteger(year) && year > 1000 ? year : null; };
  /** A title as plain text: markup stored with it (<i>, <sub>, <scp>) is not printed. Exports keep the stored title. */
  const titleOf = paper => core.tidy(paper.title) || 'Untitled';
  const themeTitle = theme => `Theme ${theme.index + 1}: ${theme.name}`;

  /** Colour between two hex colours (t from 0 to 1). */
  function blend(a, b, t) {
    const part = (hex, i) => parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16);
    return '#' + [0, 1, 2].map(i => Math.round(part(a, i) + (part(b, i) - part(a, i)) * t).toString(16).padStart(2, '0')).join('');
  }
  /** Colour of a year on the ramp between the first and the last year of the selection. */
  function yearColour(year, first, last) {
    if (year == null) return NO_YEAR;
    const ramp = dark() ? [...YEAR_RAMP].reverse() : YEAR_RAMP;
    const place = (last > first ? clamp((year - first) / (last - first), 0, 1) : 1) * (ramp.length - 1), step = Math.min(ramp.length - 2, Math.floor(place));
    return blend(ramp[step], ramp[step + 1], place - step);
  }

  // ======================================================================================
  // State shared by the views: the model of the selection and its themes
  // ======================================================================================

  /** Show how far the training is (called while the worker runs; the panel is already on the page). */
  function progress(stage, share) {
    if (typeof document === 'undefined') return;
    const bar = document.querySelector('.nn-progress i'), label = document.querySelector('.nn-wait small');
    if (bar) bar.style.width = (stage === 'train' ? 6 + 64 * share : 84) + '%';
    if (label) label.textContent = stage === 'train' ? 'Learning which terms go together' : 'Drawing the map';
  }

  /** Panel shown while the network trains. */
  function waiting(count) {
    const layers = [[14, 30, 46], [10, 22, 34, 46], [22, 38]], xs = [14, 60, 106];
    const lines = layers.slice(0, -1).flatMap((layer, l) => layer.flatMap(a => layers[l + 1].map(b => `<line x1="${xs[l]}" y1="${a}" x2="${xs[l + 1]}" y2="${b}"/>`))).join('');
    const dots = layers.flatMap((layer, l) => layer.map((y, i) => `<circle cx="${xs[l]}" cy="${y}" r="4" style="animation-delay:${(l * 0.25 + i * 0.08).toFixed(2)}s"/>`)).join('');
    return panel(`<div class="nn-wait" role="status"><svg class="nn-net" viewBox="0 0 120 60" aria-hidden="true">${lines}${dots}</svg>
      <h2>Training a small network on ${plural(count)}</h2>
      <p>It reads the titles, keywords and abstracts of this selection on this device. No text is sent anywhere.</p>
      <div class="nn-progress"><i style="width:4%"></i></div><small>Reading the papers</small></div>`);
  }

  /** Panel shown when the selection cannot be learnt from. */
  function unable(model, count) {
    const why = model.reason === 'few'
      ? `This selection holds ${plural(count)}. The network needs at least ${NN.CONFIG.minPapers} to learn which terms go together.`
      : `These ${plural(count)} share too few terms (${model.V} found). Papers with abstracts or keywords are needed.`;
    return panel(`<div class="rs-empty nn-unable"><h2>Too little text for a network</h2><p>${why}</p><p>Choose a larger scope, or add abstracts to these papers.</p></div>`);
  }

  /**
   * The model of the selection and its themes, or the panel to show instead.
   * Themes and what derives from them are computed once per theme count and kept with the model.
   */
  function prepared(s) {
    const papers = s.data.papers || [], model = NN.cached(papers);
    if (!model) return {wait: waiting(papers.length)};
    if (!model.ready) return {wait: unable(model, papers.length)};
    model.groupings ??= new Map();
    const k = clamp(Number(s.themeCount) || core.themeCount(model.placed), 2, core.MAX_THEMES);
    if (!model.groupings.has(k)) model.groupings.set(k, core.themes(model, k));
    return {papers, model, grouping: model.groupings.get(k)};
  }

  /** Stepper that changes the number of themes (the network is not retrained). */
  function stepper(grouping) {
    const k = grouping.k, button = (to, label, sign) => `<button type="button" data-setting="themeCount" data-value="${to}" aria-label="${label}"${to < 2 || to > core.MAX_THEMES ? ' disabled' : ''}>${sign}</button>`;
    return `<div class="nn-stepper" role="group" aria-label="Number of themes">${button(k - 1, 'Fewer themes', '−')}<span>${k} themes</span>${button(k + 1, 'More themes', '+')}</div>`;
  }

  // ======================================================================================
  // The scatter shared by the Knowledge map and the Reading guide
  // ======================================================================================

  /** From map coordinates (0..1) to drawing units, keeping the shape of the map. */
  function frame(model) {
    let tall = 0;
    for (let i = 0; i < model.N; i++) if (!Number.isNaN(model.xy[2 * i])) tall = Math.max(tall, model.xy[2 * i + 1]);
    const W = VIEW.width, m = VIEW.margin, H = clamp(Math.round(tall * (W - 2 * m)) + 2 * m, VIEW.minHeight, VIEW.maxHeight);
    const scale = Math.min(W - 2 * m, (H - 2 * m) / (tall || 1)), left = (W - scale) / 2, top = (H - scale * tall) / 2;
    return {W, H, x: i => left + model.xy[2 * i] * scale, y: i => top + model.xy[2 * i + 1] * scale,
      r: model.placed <= 200 ? 5.5 : model.placed <= 600 ? 4.6 : model.placed <= 1200 ? 3.8 : 3.2};
  }

  /** Convex outline of a set of points (monotone chain), as an SVG path. */
  function outline(points) {
    if (points.length < 3) return '';
    const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const turn = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const half = list => { const out = []; for (const p of list) { while (out.length >= 2 && turn(out.at(-2), out.at(-1), p) <= 0) out.pop(); out.push(p); } out.pop(); return out; };
    const ring = [...half(sorted), ...half(sorted.reverse())];
    return ring.length < 3 ? '' : 'M' + ring.map(p => fix(p[0]) + ' ' + fix(p[1])).join('L') + 'Z';
  }

  /** The region of each theme: the outline of its papers, the farthest ones left out. */
  function regions(grouping, f) {
    return grouping.list.map(theme => {
      const points = theme.members.map(i => [f.x(i), f.y(i)]), cx = median(points.map(p => p[0])), cy = median(points.map(p => p[1]));
      const inner = points.sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy)).slice(0, Math.max(3, Math.ceil(VIEW.hullShare * points.length)));
      const path = outline(inner);
      return path ? `<path class="nn-hull" data-series="${theme.index}" ${tint(theme.index)} d="${path}"/>` : '';
    }).join('');
  }

  /** One numbered tag per theme at the middle of its papers; tags are moved down where they would overlap. */
  function tags(grouping, f, act, papers) {
    const boxes = grouping.list.map(theme => {
      const text = (theme.index + 1) + ' · ' + trim(theme.terms[0]?.label || 'theme', 24), w = 36 + 7.1 * text.length, h = 26;
      return {theme, text, w, h, x: clamp(median(theme.members.map(f.x)) - w / 2, 4, f.W - w - 4), y: clamp(median(theme.members.map(f.y)) - h / 2, 4, f.H - h - 4)};
    }).sort((a, b) => a.y - b.y);
    for (let i = 1; i < boxes.length; i++) for (let j = 0; j < i; j++) {
      const a = boxes[j], b = boxes[i];
      if (b.x < a.x + a.w + 6 && a.x < b.x + b.w + 6 && b.y < a.y + a.h + 4 && a.y < b.y + b.h + 4) b.y = Math.min(f.H - b.h - 4, a.y + a.h + 4);
    }
    return boxes.map(({theme, text, x, y, w, h}) => `<g class="nn-tag" data-series="${theme.index}" ${tint(theme.index)} ${mark(act, themeTitle(theme), theme.members.map(i => papers[i]), 'Papers of this theme, the most typical first.')}>
      <rect x="${fix(x)}" y="${fix(y)}" width="${fix(w)}" height="${h}" rx="13"/><circle cx="${fix(x + 14)}" cy="${fix(y + h / 2)}" r="5"/>
      <text x="${fix(x + 25)}" y="${fix(y + h / 2 + 4.5)}">${esc(text)}</text></g>`).join('');
  }

  /** The dots of the map. `fill` gives a fixed colour per paper (year view) or nothing (theme colour). */
  function dots(model, grouping, papers, f, act, fill = null, faint = false) {
    const k = model.near.k, out = [];
    for (const theme of grouping.list) for (let n = theme.members.length - 1; n >= 0; n--) {   // typical papers are drawn last, on top
      const i = theme.members[n], paper = papers[i], near = [];
      for (let j = 0; j < Math.min(k, VIEW.nearest); j++) if (model.near.index[i * k + j] >= 0) near.push(papers[model.near.index[i * k + j]]);
      // A dot can be clicked but is not a tab stop (there can be two thousand): the keyboard goes through the theme lists.
      const open = mark(act, titleOf(paper), [paper, ...near], `Theme ${theme.index + 1} (${theme.name}). Listed with it: its ${near.length} nearest papers, by the network and by shared rare terms.`).replace('tabindex="0"', 'tabindex="-1"');
      out.push(`<circle class="nn-dot${faint ? ' nn-faint' : ''}" data-series="${theme.index}" ${open} cx="${fix(f.x(i))}" cy="${fix(f.y(i))}" r="${f.r}" ` +
        `${fill ? `style="fill:${fill(paper)}"` : tint(theme.index)}><desc>${esc(trim(titleOf(paper), 90))} · ${esc(cite(paper))} · theme ${theme.index + 1}</desc></circle>`);
    }
    return out.join('');
  }

  /** The themes as a clickable legend: number, colour, name, size. */
  function legend(grouping, act, papers) {
    return `<div class="nn-themes">${grouping.list.map(theme => `<button type="button" class="nn-theme" data-series="${theme.index}" ${tint(theme.index)} ` +
      `${mark(act, themeTitle(theme), theme.members.map(i => papers[i]), 'Papers of this theme, the most typical first.')}>` +
      `<i></i><b>${theme.index + 1}</b><span>${esc(theme.name)}</span><small>${theme.size}</small></button>`).join('')}</div>`;
  }

  // ======================================================================================
  // 1. Knowledge map
  // ======================================================================================

  /** How the network learnt: its error on the terms it trained on and on the terms set aside, pass after pass. */
  function learning(model) {
    const {loss, checks, passes} = model.training, n = loss.length;
    if (n < 2) return '';
    const all = [...loss, ...checks], low = Math.min(...all), high = Math.max(...all);
    const W = 320, H = 112, L = 6, R = 104, T = 12, B = 22;
    const x = i => L + (W - L - R) * i / (n - 1), y = value => T + (H - T - B) * (1 - (value - low) / (high - low || 1));
    const line = values => values.map((value, i) => (i ? 'L' : 'M') + fix(x(i)) + ' ' + fix(y(value))).join('');
    let seenY = y(loss.at(-1)), asideY = checks.length ? y(checks.at(-1)) : seenY;
    if (Math.abs(seenY - asideY) < 14) { const mid = (seenY + asideY) / 2, up = seenY <= asideY ? -7 : 7; seenY = mid + up; asideY = mid - up; }
    const end = (values, at, slot, label) => `<circle cx="${fix(x(n - 1))}" cy="${fix(y(values.at(-1)))}" r="4" class="nn-end" style="--c:var(--nn-${slot})"/>` +
      `<text x="${fix(x(n - 1) + 9)}" y="${fix(at + 4)}">${label}</text>`;
    return `<svg class="nn-curve" viewBox="0 0 ${W} ${H}" role="img" aria-label="Error of the network after each of ${n} passes: on the terms it trained on and on the terms set aside">
      <line class="nn-axis" x1="${L}" y1="${H - B}" x2="${W - R}" y2="${H - B}"/>
      ${checks.length ? `<line class="nn-kept" x1="${fix(x(passes - 1))}" y1="${T - 4}" x2="${fix(x(passes - 1))}" y2="${H - B}"/>` : ''}
      <path class="nn-line" style="--c:var(--nn-0)" d="${line(loss)}"/>${checks.length ? `<path class="nn-line" style="--c:var(--nn-1)" d="${line(checks)}"/>` : ''}
      ${end(loss, seenY, 0, 'trained on')}${checks.length ? end(checks, asideY, 1, 'set aside') : ''}
      <text x="${L}" y="${H - 6}">pass 1</text><text x="${W - R}" y="${H - 6}" text-anchor="end">pass ${n}</text></svg>`;
  }

  function mapView(s, act) {
    const {papers, model, grouping, wait} = prepared(s);
    if (wait) return wait;
    const f = frame(model), byYear = s.mapColour === 'year';
    const span = yearSpan(papers), {years, first, last} = span;
    const fill = byYear && years.length ? paper => yearColour(yearOf(paper), first, last) : null;
    const controls = `<div class="nn-controls">${stepper(grouping)}${years.length ? choice({mapColour: byYear ? 'year' : 'theme'}, 'mapColour', [['theme', 'Themes'], ['year', 'Years']]) : ''}</div>`;
    const chart = `<svg class="rs-plot nn-tall nn-figure" viewBox="0 0 ${f.W} ${f.H}" role="group" aria-label="Map of ${plural(model.placed)} in ${grouping.k} themes">` +
      regions(grouping, f) + dots(model, grouping, papers, f, act, fill) + tags(grouping, f, act, papers) + '</svg>';
    const ramp = dark() ? [...YEAR_RAMP].reverse() : YEAR_RAMP;
    const key = fill ? `<div class="nn-yearkey"><span>${span.from}</span><i style="background:linear-gradient(90deg,${ramp.join(',')})"></i><span>${last}</span>` +
      (years.length < model.placed ? `<i class="nn-noyear"></i><span>no year</span>` : '') + '</div>' : '';
    const left = model.N - model.placed, t = model.training;
    const facts = [[model.placed.toLocaleString(), 'papers placed'], [model.V.toLocaleString(), 'terms it knows'], [t.weights.toLocaleString(), 'numbers learnt'],
      [(model.ms.total / 1000).toFixed(1) + ' s', 'to train and draw']].map(([value, label]) => `<div><b>${value}</b><span>${label}</span></div>`).join('');
    return panel(heading('Where each paper sits', controls) + chart + key + legend(grouping, act, papers) +
        note(`Each dot is a paper. Papers that use the same terms sit together, so a dense region is a subject. Regions are the themes the network separates; ` +
          `change their number without retraining. Trust neighbourhoods, not far distances: two regions far apart are not "more different" than two at mid distance.` +
          (left ? ` ${plural(left)} without any known term could not be placed.` : ''))) +
      '<div class="nn-about">' + panel(heading('The network behind these views') + `<div class="nn-facts">${facts}</div>` +
        note(`A shallow network (one hidden layer of ${model.dim} units) is shown part of each paper's terms and learns to guess the hidden ones. ` +
          `It was trained here, on this selection only, in ${t.ran} passes; the weights of pass ${t.passes} were kept. The same selection always gives the same result.`)) +
      panel(heading('How it learnt') + learning(model) +
        note('Error falls on the terms it trained on. Training stops when the error on terms set aside stops falling (dashed line): beyond that point the network would learn the selection by heart.')) + '</div>';
  }

  // ======================================================================================
  // 2. Synthesis
  // ======================================================================================

  /** Papers of a theme that hold a given term. */
  function holders(model, theme, term, papers) {
    const {ptr, term: ids} = model.corpus, out = [];
    for (const i of theme.members) for (let p = ptr[i]; p < ptr[i + 1]; p++) if (ids[p] === term) { out.push(papers[i]); break; }
    return out;
  }

  /**
   * The years a year axis covers. A few very old papers (or one wrong date) would flatten every strip, so
   * the axis starts where the oldest `VIEW.yearTrim` of the dated papers end and they are gathered there.
   * @returns {{years:number[], first:number, last:number, early:number, from:string}} `early` papers are older
   *   than `first`; `from` is the label of the start ("≤1990" when some are)
   */
  function yearSpan(papers) {
    const years = papers.map(yearOf).filter(year => year != null).sort((a, b) => a - b);
    if (!years.length) return {years, first: 0, last: 0, early: 0, from: ''};
    const oldest = years[0], last = years[years.length - 1], fence = years[Math.floor(VIEW.yearTrim * years.length)];
    const first = fence - oldest > 5 ? fence : oldest;            // a gap of a few years is not worth a cut
    const early = years.filter(year => year < first).length;
    return {years, first, last, early, from: (early ? '≤' : '') + first};
  }

  /** Papers per year of a theme as a strip of thin bars, binned when the years are many. */
  function yearStrip(theme, papers, span) {
    const {first, last} = span, length = last - first + 1, size = Math.ceil(length / VIEW.yearBins), bins = new Array(Math.ceil(length / size)).fill(0);
    let dated = 0;
    for (const i of theme.members) { const year = yearOf(papers[i]); if (year != null) { bins[clamp(Math.floor((year - first) / size), 0, bins.length - 1)]++; dated++; } }
    if (!dated) return '';
    const most = Math.max(...bins), mid = median(theme.members.map(i => yearOf(papers[i])).filter(year => year != null));
    return `<div class="nn-years" title="Papers per ${size > 1 ? size + ' years' : 'year'}, ${span.early ? first + ' or earlier' : first} to ${last}. Median year ${mid}.">` +
      `<span>${span.from}</span><div>${bins.map(n => `<i style="height:${n ? Math.max(8, Math.round(100 * n / most)) : 0}%"></i>`).join('')}</div><span>${last}</span></div>`;
  }

  function synthesisView(s, act) {
    const {papers, model, grouping, wait} = prepared(s);
    if (wait) return wait;
    grouping.digest ??= core.digest(model, grouping, papers, VIEW.quotes);
    const span = yearSpan(papers), years = span.years;
    // Shares of the themes as one bar: segments with a gap, the number of each theme under it.
    const W = 1000, gap = 3;
    let x = 0;
    const segments = grouping.list.map(theme => {
      const w = (W - gap * (grouping.k - 1)) * theme.size / model.placed, at = x;
      x += w + gap;
      return `<g data-series="${theme.index}" ${tint(theme.index)} ${mark(act, themeTitle(theme), theme.members.map(i => papers[i]), 'Papers of this theme, the most typical first.')}>` +
        `<rect class="nn-share" x="${fix(at)}" y="4" width="${fix(Math.max(2, w))}" height="16" rx="4"/>` +
        (w > 46 ? `<text x="${fix(at + w / 2)}" y="40" text-anchor="middle">${theme.index + 1} · ${Math.round(100 * theme.size / model.placed)}%</text>` : '') +
        `<desc>${esc(themeTitle(theme))} · ${plural(theme.size)}</desc></g>`;
    }).join('');
    const cards = grouping.list.map((theme, c) => {
      const terms = theme.terms.map(term => `<button type="button" class="nn-chip" ${mark(act, `${term.label} in theme ${theme.index + 1}`, holders(model, theme, term.term, papers), 'Papers of this theme that use this term.')}>${esc(term.label)} <b>${term.papers}</b></button>`).join('');
      const quotes = grouping.digest[c].map(quote => `<blockquote class="nn-quote" ${mark(act, cite(papers[quote.paper]), [papers[quote.paper]], 'Sentence quoted from the abstract of this paper: “' + quote.text + '”')}>` +
        `<p>${esc(quote.text)}</p><cite>${esc(cite(papers[quote.paper]))}</cite></blockquote>`).join('') ||
        `<p class="nn-none">No abstract in this theme holds a sentence the network can place. Its papers are listed by the terms above.</p>`;
      const typical = theme.members.slice(0, 3).map(i => `<button type="button" class="nn-typical" ${mark(act, titleOf(papers[i]), [papers[i]], `One of the most typical papers of theme ${theme.index + 1}.`)}>${esc(trim(titleOf(papers[i]), 110))} <small>${esc(cite(papers[i]))}</small></button>`).join('');
      return `<section class="rh-panel rs-panel nn-card" data-series="${theme.index}" ${tint(theme.index)}>
        <header><span class="nn-badge">${theme.index + 1}</span><h2>${esc(theme.name)}</h2><b>${plural(theme.size)}</b></header>
        ${years.length ? yearStrip(theme, papers, span) : ''}<div class="nn-chips">${terms}</div>
        <h3>In the authors' words</h3>${quotes}<h3>Most typical papers</h3><div class="nn-typicals">${typical}</div></section>`;
    }).join('');
    const mute = s.data.limits?.no_abstract || 0;
    return panel(heading('The selection in ' + grouping.k + ' themes', `<div class="nn-controls">${stepper(grouping)}</div>`) +
        `<svg class="rs-plot nn-figure nn-sharebar" viewBox="0 0 ${W} 46" role="group" aria-label="Share of the papers in each theme">${segments}</svg>` +
        note(`Each theme is a group of papers the network places together, named by the terms that set it apart. The sentences are quoted from the abstracts as written: ` +
          `the network only chooses, for each theme, the sentences that sit closest to its centre, one per paper. Nothing here is generated text.` +
          (mute ? ` ${plural(mute)} without an abstract cannot be quoted.` : ''))) +
      `<div class="nn-cards">${cards}</div>`;
  }

  // ======================================================================================
  // 3. Hidden links
  // ======================================================================================

  /** Papers that hold concept A or concept C together with one of their bridges. */
  function bridging(found, pair, papers) {
    const via = new Set(pair.bridges.flatMap(bridge => found.concepts[bridge.c].papers)), out = [], seen = new Set();
    for (const end of [pair.a, pair.b]) for (const i of found.concepts[end].papers) if (via.has(i) && !seen.has(i)) { seen.add(i); out.push(papers[i]); }
    return out.slice(0, 40);
  }

  function gapsView(s, act) {
    const {papers, model, grouping, wait} = prepared(s);
    if (wait) return wait;
    const found = grouping.links ??= core.links(model, grouping), pairs = found.pairs.slice(0, VIEW.pairs);
    if (!pairs.length) return panel(heading('Hidden links') + `<div class="rs-empty">No pair of concepts stands out. This needs keywords or recurring title phrases: ${found.M} concepts were found in this selection.</div>`);
    const concept = m => found.concepts[m], name = m => esc(concept(m).label);
    const describe = pair => `${concept(pair.a).label} (${plural(concept(pair.a).papers.length)}) and ${concept(pair.b).label} (${plural(concept(pair.b).papers.length)}) never appear together in this selection, ` +
      `yet their papers sit close on the map (closeness ${pair.close.toFixed(2)}) and both appear with: ${pair.bridges.map(bridge => concept(bridge.c).label).join(', ')}. ` +
      `Listed: the papers that join each concept to these bridges. Absent from this selection does not mean absent from the literature.`;
    const open = pair => mark(act, `${concept(pair.a).label} × ${concept(pair.b).label}`, bridging(found, pair, papers), describe(pair));

    // The wheel: the concepts of the listed pairs on a circle, grouped by theme.
    const nodes = [...new Set(pairs.flatMap(pair => [pair.a, pair.b]))].sort((a, b) => concept(a).theme - concept(b).theme || concept(b).papers.length - concept(a).papers.length || a - b);
    const size = VIEW.wheel, mid = size / 2, R = VIEW.wheelRadius, place = new Map(nodes.map((m, i) => {
      const angle = -Math.PI / 2 + 2 * Math.PI * (i + 0.5) / nodes.length;
      return [m, {angle, x: mid + R * Math.cos(angle), y: mid + R * Math.sin(angle)}];
    }));
    // A link bends towards the centre, less when its two ends are close: the links then spread instead of all crossing in the middle.
    const curve = (a, b) => {
      const p = place.get(a), q = place.get(b), bend = VIEW.wheelBend;
      return `M${fix(p.x)} ${fix(p.y)}Q${fix((p.x + q.x) / 2 * (1 - bend) + mid * bend)} ${fix((p.y + q.y) / 2 * (1 - bend) + mid * bend)} ${fix(q.x)} ${fix(q.y)}`;
    };
    // Context: the strongest links that do exist between these concepts (thin, grey).
    const known = [];
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const count = found.together[nodes[i] * found.M + nodes[j]];
      if (count) known.push({a: nodes[i], b: nodes[j], count});
    }
    known.sort((a, b) => b.count - a.count || a.a - b.a || a.b - b.b);
    const existing = known.slice(0, Math.round(1.5 * nodes.length)).map(link => `<path class="nn-known" d="${curve(link.a, link.b)}" stroke-width="${fix(Math.min(3.5, 0.8 + link.count / 4))}"/>`).join('');
    const missing = pairs.map((pair, i) => `<g class="nn-missing" data-series="p${i}" ${open(pair).replace('tabindex="0"', 'tabindex="-1"')}>` +
      `<path class="nn-hit" d="${curve(pair.a, pair.b)}"/><path class="nn-dash" d="${curve(pair.a, pair.b)}"/>` +
      `<desc>${name(pair.a)} × ${name(pair.b)} · never together · closeness ${pair.close.toFixed(2)}</desc></g>`).join('');
    const labels = nodes.map(m => {
      const {angle, x, y} = place.get(m), flip = Math.cos(angle) < 0, turn = angle * 180 / Math.PI + (flip ? 180 : 0);
      return `<g ${tint(concept(m).theme)}><circle class="nn-node" cx="${fix(x)}" cy="${fix(y)}" r="${fix(4 + Math.min(6, Math.sqrt(concept(m).papers.length)))}"/>` +
        `<text class="nn-node-name" transform="translate(${fix(x)} ${fix(y)}) rotate(${fix(turn)})" x="${flip ? -15 : 15}" y="5.5" text-anchor="${flip ? 'end' : 'start'}">${esc(trim(concept(m).label, 19))}</text></g>`;
    }).join('');
    const wheel = `<svg class="rs-plot nn-tall nn-figure nn-wheel" viewBox="0 0 ${size} ${size}" role="group" aria-label="${pairs.length} pairs of concepts that no paper combines">${existing}${missing}${labels}</svg>`;
    const rows = pairs.map((pair, i) => `<div class="nn-pair" data-series="p${i}" ${open(pair)}><b>${i + 1}</b>
      <span class="nn-pair-names"><i ${tint(concept(pair.a).theme)}></i>${name(pair.a)}<em>×</em><i ${tint(concept(pair.b).theme)}></i>${name(pair.b)}</span>
      <span class="nn-close" title="Closeness on the map of the papers of the two concepts (1 = same place)"><span class="nn-meter"><i style="width:${Math.round(100 * clamp((pair.close - 0.5) / 0.5, 0.04, 1))}%"></i></span>${pair.close.toFixed(2)}</span>
      <small>${concept(pair.a).papers.length} + ${concept(pair.b).papers.length} papers, none with both · via ${pair.bridges.slice(0, 3).map(bridge => name(bridge.c)).join(', ')}</small></div>`).join('');
    return '<div class="nn-gaps">' + panel(heading('Never combined, yet close') + wheel +
        `<div class="nn-key"><span><i class="nn-key-dash"></i>no paper has both</span><span><i class="nn-key-line"></i>papers that have both</span><span><i class="nn-key-dot"></i>concept, coloured by its main theme</span></div>`) +
      panel(heading('Strongest hidden links', `<span class="nn-count">${pairs.length} of ${found.candidates.toLocaleString()} candidates · bar: closeness</span>`) + `<div class="nn-pairs">${rows}</div>`) + '</div>' +
      panel(note(`<strong>How to read this.</strong> A hidden link is a pair of concepts that no paper of this selection combines, although both are well represented, ` +
        `their papers sit close on the map, and other concepts join them. Concepts are the keywords of the papers (and recurring title phrases when keywords are few). ` +
        `Two spellings of a word (behaviour, behavior) count as one concept. Tested by training on older papers only (benchmark S), listed pairs were combined by later papers ` +
        `more often than an average candidate pair on two selections of three, and no more often than a list of the most frequent concepts alone: ` +
        `read each line as a question worth a database search, not as a finding. A pair may be missing here simply because this selection is incomplete.`), 'nn-plain');
  }

  // ======================================================================================
  // 4. Reading guide
  // ======================================================================================

  /** A smooth line through the points (Catmull-Rom spline as Bezier curves). */
  function route(points) {
    if (points.length < 2) return '';
    let d = 'M' + fix(points[0][0]) + ' ' + fix(points[0][1]);
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i - 1] || points[i], p1 = points[i], p2 = points[i + 1], p3 = points[i + 2] || p2;
      d += `C${fix(p1[0] + (p2[0] - p0[0]) / 6)} ${fix(p1[1] + (p2[1] - p0[1]) / 6)} ${fix(p2[0] - (p3[0] - p1[0]) / 6)} ${fix(p2[1] - (p3[1] - p1[1]) / 6)} ${fix(p2[0])} ${fix(p2[1])}`;
    }
    return d;
  }

  function guideView(s, act) {
    const {papers, model, grouping, wait} = prepared(s);
    if (wait) return wait;
    const tour = grouping.tour ??= core.guide(model, grouping, papers), f = frame(model), list = grouping.list;
    const label = theme => `theme ${theme + 1}`, k = model.near.k;
    const why = {
      route: stop => `Most typical paper of ${label(stop.theme)} (${list[stop.theme].name}).`,
      bridges: stop => `Sits between ${label(stop.theme)} and ${label(stop.other)}: ${stop.across} of its ${k} nearest papers belong to ${label(stop.other)}.`,
      apart: stop => `Its nearest papers are only loosely related to it (mean similarity ${stop.value.toFixed(2)}): another angle, or another subject.`,
      latest: stop => `The most recent of the typical papers of ${label(stop.theme)}.`,
    };
    const glyph = {
      route: (x, y, n) => `<circle class="nn-stop" cx="${fix(x)}" cy="${fix(y)}" r="12"/><text class="nn-stop-n" x="${fix(x)}" y="${fix(y + 4.5)}" text-anchor="middle">${n}</text>`,
      bridges: (x, y) => `<path class="nn-bridge" d="M${fix(x)} ${fix(y - 9)}L${fix(x + 9)} ${fix(y)}L${fix(x)} ${fix(y + 9)}L${fix(x - 9)} ${fix(y)}Z"/>`,
      apart: (x, y) => `<circle class="nn-apart" cx="${fix(x)}" cy="${fix(y)}" r="8"/>`,
      latest: (x, y) => `<rect class="nn-latest" x="${fix(x - 6.5)}" y="${fix(y - 6.5)}" width="13" height="13" rx="2.5"/>`,
    };
    const open = (role, stop) => mark(act, titleOf(papers[stop.paper]), [papers[stop.paper]], why[role](stop));
    const markers = ['latest', 'apart', 'bridges', 'route'].flatMap(role => tour[role].map((stop, n) =>
      `<g class="nn-marker" data-series="${stop.theme}" ${tint(stop.theme)} ${open(role, stop).replace('tabindex="0"', 'tabindex="-1"')}>` +
      glyph[role](f.x(stop.paper), f.y(stop.paper), n + 1) + `<desc>${esc(trim(titleOf(papers[stop.paper]), 90))} · ${esc(cite(papers[stop.paper]))}</desc></g>`)).join('');
    const chart = `<svg class="rs-plot nn-tall nn-figure" viewBox="0 0 ${f.W} ${f.H}" role="group" aria-label="Reading route through ${grouping.k} themes">` +
      regions(grouping, f) + dots(model, grouping, papers, f, act, null, true) +
      `<path class="nn-route" d="${route(tour.route.map(stop => [f.x(stop.paper), f.y(stop.paper)]))}"/>` + markers + '</svg>';
    const icon = {route: n => `<span class="nn-badge">${n}</span>`, bridges: () => '<span class="nn-shape nn-shape-bridge"></span>',
      apart: () => '<span class="nn-shape nn-shape-apart"></span>', latest: () => '<span class="nn-shape nn-shape-latest"></span>'};
    const rows = role => tour[role].map((stop, n) => `<button type="button" class="nn-read" data-series="${stop.theme}" ${tint(stop.theme)} ${open(role, stop)}>${icon[role](n + 1)}` +
      `<span><strong>${esc(titleOf(papers[stop.paper]))}</strong><small>${esc(cite(papers[stop.paper]))} · ${esc(why[role](stop))}</small></span></button>`).join('') ||
      '<p class="nn-none">None in this selection.</p>';
    const block = (role, title, lead) => panel(heading(title) + `<p class="nn-lead">${lead}</p><div class="nn-reads">${rows(role)}</div>`);
    return panel(heading('A route through the selection', `<div class="nn-controls">${stepper(grouping)}</div>`) + chart +
        `<div class="nn-key"><span><span class="nn-badge">1</span>start here, in this order</span><span><span class="nn-shape nn-shape-bridge"></span>joins two themes</span>` +
        `<span><span class="nn-shape nn-shape-apart"></span>stands apart</span><span><span class="nn-shape nn-shape-latest"></span>latest in the core of a theme</span></div>` +
        note('The route visits the most typical paper of each theme, starting with the largest theme and moving each time to the closest theme not yet visited. ' +
          'Typical means central in wording, not best: study quality is not assessed here.')) +
      `<div class="nn-lists">${block('route', 'Start here', 'One paper per theme, in reading order.')}${block('bridges', 'Bridges', 'Papers whose neighbours belong to another theme: they connect two subjects.')}` +
      `${block('apart', 'Stand apart', 'Papers unlike the rest of the selection: outliers, or the start of something new.')}${block('latest', 'Latest in the core', 'The most recent paper among the typical ones of each theme.')}</div>`;
  }

  // ======================================================================================
  // Table and figure export
  // ======================================================================================

  /** The rows behind the current view, for the CSV export. */
  function csv(s) {
    const {papers, model, grouping, wait} = prepared(s);
    if (wait) return [['note'], ['The network is not ready for this selection.']];
    const list = grouping.list, nameOf = theme => theme < 0 ? '' : list[theme].name;
    if (s.kind === 'synthesis') {
      grouping.digest ??= core.digest(model, grouping, papers, VIEW.quotes);
      return [['theme', 'theme_name', 'papers', 'key_terms', 'row', 'paper_id', 'year', 'text'],
        ...list.flatMap((theme, c) => [
          ...grouping.digest[c].map(quote => [theme.index + 1, theme.name, theme.size, theme.terms.map(term => term.label).join(' | '), 'quoted sentence', papers[quote.paper].id, papers[quote.paper].year ?? '', quote.text]),
          ...theme.members.slice(0, 3).map(i => [theme.index + 1, theme.name, theme.size, theme.terms.map(term => term.label).join(' | '), 'typical paper', papers[i].id, papers[i].year ?? '', papers[i].title])])];
    }
    if (s.kind === 'gaps') {
      const found = grouping.links ??= core.links(model, grouping), concept = m => found.concepts[m];
      return [['rank', 'concept_a', 'papers_a', 'theme_a', 'concept_b', 'papers_b', 'theme_b', 'papers_with_both', 'closeness', 'strength', 'bridges', 'bridge_count'],
        ...found.pairs.slice(0, VIEW.pairs).map((pair, i) => [i + 1, concept(pair.a).label, concept(pair.a).papers.length, concept(pair.a).theme + 1, concept(pair.b).label, concept(pair.b).papers.length,
          concept(pair.b).theme + 1, 0, pair.close.toFixed(3), pair.score.toFixed(3), pair.bridges.map(bridge => concept(bridge.c).label).join(' | '), pair.bridgeCount])];
    }
    if (s.kind === 'guide') {
      const tour = grouping.tour ??= core.guide(model, grouping, papers);
      const names = {route: 'start here', bridges: 'bridge', apart: 'stands apart', latest: 'latest in the core'};
      return [['role', 'order', 'paper_id', 'title', 'year', 'theme', 'theme_name', 'second_theme'],
        ...Object.keys(names).flatMap(role => tour[role].map((stop, n) => [names[role], n + 1, papers[stop.paper].id, papers[stop.paper].title, papers[stop.paper].year ?? '',
          stop.theme + 1, nameOf(stop.theme), stop.other == null ? '' : stop.other + 1]))];
    }
    const k = model.near.k;
    return [['paper_id', 'title', 'year', 'theme', 'theme_name', 'typicality', 'x', 'y', 'nearest_paper_ids'],
      ...papers.map((paper, i) => {
        const theme = grouping.of[i], near = [];
        for (let j = 0; j < k; j++) if (model.near.index[i * k + j] >= 0) near.push(papers[model.near.index[i * k + j]].id);
        return [paper.id, paper.title, paper.year ?? '', theme < 0 ? '' : theme + 1, nameOf(theme), theme < 0 ? '' : list[theme].fit.get(i).toFixed(3),
          theme < 0 ? '' : model.xy[2 * i].toFixed(4), theme < 0 ? '' : model.xy[2 * i + 1].toFixed(4), near.join(';')];
      })];
  }

  // Styles of the drawings, with fixed light colours, for a figure that stands alone.
  const FIGURE_CSS = `svg{--im-panel:#fff;--im-text:#192f2c;--im-muted:#60716f;--im-border:#dde4de;--nn-none:${NO_YEAR};${PALETTE.map((hex, i) => `--nn-${i}:${hex}`).join(';')};color:#192f2c;font:14px Arial,sans-serif}
    text:not([fill]){fill:currentColor}.nn-dot{fill:var(--c);stroke:#fff;stroke-width:1.5px}.nn-faint{fill-opacity:.35}.nn-hull{opacity:.1;fill:var(--c);stroke:var(--c);stroke-width:38px;stroke-linejoin:round}
    .nn-tag rect{fill:#fff;fill-opacity:.92;stroke:var(--c);stroke-width:1.5px}.nn-tag circle,.nn-node,.nn-share{fill:var(--c)}.nn-tag text{font-size:13px;font-weight:bold}
    .nn-node{stroke:#fff;stroke-width:2px}.nn-node-name{font-size:16px}.nn-known{fill:none;stroke:#60716f;opacity:.22}.nn-dash{fill:none;stroke:#192f2c;stroke-width:2.2px;stroke-dasharray:6 6;stroke-linecap:round;opacity:.85}.nn-hit{fill:none;stroke:none}
    .nn-route{fill:none;stroke:#192f2c;stroke-width:2.5px;stroke-linecap:round}.nn-stop{fill:#fff;stroke:#192f2c;stroke-width:2.5px}.nn-stop-n{font-size:13px;font-weight:bold}
    .nn-bridge{fill:var(--c);stroke:#192f2c;stroke-width:2px}.nn-apart{fill:#fff;fill-opacity:.7;stroke:#192f2c;stroke-width:2.5px}.nn-latest{fill:#192f2c;stroke:#fff;stroke-width:1.5px}.nn-sharebar text{font-size:13px}`;

  /** A standalone figure of the current view: the drawing, the themes and one line of method. Always light. */
  function figure(s, title, {text, textLines, wrapText}) {
    const source = document.querySelector('.rs-plot.nn-figure'), state = prepared(s);
    if (!source || state.wait) throw new Error('No chart in this selection');
    const chart = source.cloneNode(true), width = 1080, {width: w, height: h} = source.viewBox.baseVal, scale = Math.min(1, 1000 / w);
    chart.querySelectorAll('.rs-dim').forEach(el => el.classList.remove('rs-dim'));
    chart.setAttribute('width', w * scale);
    chart.setAttribute('height', h * scale);
    let body = text(40, 52, title, 31, 'font-family="Georgia,serif" font-weight="bold"') + text(1040, 50, 'ReviewHunter', 18, 'text-anchor="end" fill="#198675" font-weight="bold"');
    const scope = (s.data.scope?.label || 'Whole library') + ' · ' + plural(state.model.placed) + ' · ' + state.grouping.k + ' themes';
    const lines = wrapText(scope, 990, 16);
    body += textLines(40, 82, lines, 16, 20);
    const top = 82 + lines.length * 20 + 6;
    chart.setAttribute('x', (width - w * scale) / 2);
    chart.setAttribute('y', top);
    body += new XMLSerializer().serializeToString(chart);
    let y = top + h * scale + 30;
    for (const theme of state.grouping.list) {
      const wrapped = wrapText(`${theme.index + 1}. ${theme.name} (${plural(theme.size)})`, 940, 15);
      body += `<circle cx="52" cy="${y - 5}" r="6" fill="${PALETTE[theme.index]}"/>` + textLines(70, y, wrapped, 15, 19);
      y += wrapped.length * 19 + 6;
    }
    const caption = {map: 'Each dot is a paper; papers that use the same terms sit together. Regions are the themes the network separates.',
      synthesis: 'Share of the papers in each theme. Themes are groups of papers the network places together.',
      gaps: 'Dashed: concepts that no paper of this selection combines although their papers sit close. Grey: concepts found together.',
      guide: 'Numbers: one typical paper per theme, in reading order. Diamonds join two themes, rings stand apart, squares are the latest core papers.'}[s.kind];
    for (const row of wrapText(caption + ' Network trained on this selection only.', 1000, 14)) { body += text(40, y + 12, row, 14, 'fill="#506b62"'); y += 18; }
    const height = y + 30;
    return {markup: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><style>${FIGURE_CSS}</style>
      <rect width="100%" height="100%" fill="#fff"/><rect width="100%" height="5" fill="#198675"/>${body}</svg>`, width, height};
  }

  const views = {map: mapView, synthesis: synthesisView, gaps: gapsView, guide: guideView};
  Object.assign(NN, {kinds, VIEW, PALETTE, progress, csv, figure, cite, render: (s, act) => views[s.kind](s, act)});
})();
