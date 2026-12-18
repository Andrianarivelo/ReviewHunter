/* Descriptive statistics shared between the desktop library and Pages. */
(() => {
  'use strict';
  const kinds = ['overview', 'timeline', 'authors', 'journals'];
  const palette = ['#197767', '#d87946', '#6576b2', '#b48a36', '#a76584', '#5193a5'];
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const key = name => name.trim().replace(/\s+/g,' ').normalize('NFC').toLowerCase();
  const year = paper => /^\d{4}$/.test(paper.year) && Number(paper.year) > 0 ? Number(paper.year) : null;
  const plural = n => n.toLocaleString() + (n === 1 ? ' paper' : ' papers');
  const pct = (n, total) => Math.round(n * 100 / Math.max(total, 1)) + '%';
  const symbols = {
    trends: 'M2 6c7-8 12 8 20 0 M2 12c7-8 12 8 20 0 M2 18c7-8 12 8 20 0',
    connections: 'M3 3v7 M3 14v7 M21 3v5 M21 12v9 M3 5C13 5 10 18 21 18 M3 8C12 8 11 5 21 5 M3 17C12 17 10 14 21 14',
    similar: 'M18 5a9 9 0 1 0 2 11 M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M22 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M15 11l3-2',
    overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    map: 'M8.5 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M19.5 9a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M12.5 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M13 6h.01 M19 16h.01 M5 14h.01 M15 20h.01',
    synthesis: 'M4 5h12 M4 10h16 M4 15h7 M17 13l1.2 2.8L21 17l-2.8 1.2L17 21l-1.2-2.8L13 17l2.8-1.2z',
    gaps: 'M7.5 6.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M21.5 17.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M8 9.5l1.6 1.6 M11.6 13.1l1.6 1.6 M15 16.5l.6.6',
    guide: 'M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18z M15.5 8.5l-2 5-5 2 2-5z',
    papers: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h6',
    authors: 'M15 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M12.5 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M22 21v-2a4 4 0 0 0-3-4 M16 3a4 4 0 0 1 0 8',
    journals: 'M12 6C8 3 6 3 2 4v15c4-1 6-1 10 2 4-3 6-3 10-2V4c-4-1-6-1-10 2z M12 6v15',
    timeline: 'M3 3v18h18 M6 15l4-5 4 3 7-8 M16 5h5v5',
    concepts: 'M14.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M7 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M22 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M11 7l-5 9 M13 7l5 9 M7 18h10',
    words: 'M2 19L8 4l6 15 M4 14h8 M22 19v-8 M22 15a3.5 4 0 1 1-7 0 3.5 4 0 1 1 7 0',
    goals: 'M21 12a9 9 0 1 1-9-9 M16 12a4 4 0 1 1-4-4 M12 12l9-9 M17 3v4h4',
    methods: 'M9 3h6 M10 3v7L4 20a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1L14 10V3 M8 14h8',
    keywords: 'M3 3h9l9 9-9 9-9-9z M8 8h.1',
    arrow: 'M5 12h14 M13 6l6 6-6 6', bars: 'M5 19v-6 M12 19V5 M19 19V9',
    line: 'M3 17l6-8 5 5 7-10', export: 'M12 3v12 M7 10l5 5 5-5 M4 15v5h16v-5',
    calendar: 'M3 5h18v16H3z M3 10h18 M8 3v4 M16 3v4',
    folder: 'M2 6a2 2 0 0 1 2-2h6l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z',
  };
  function icon(id) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${symbols[id]}"/></svg>`;
  }

  // A repeated keyword or contributor counts at most once in each paper.
  function group(papers, names) {
    const groups = new Map();
    for (const paper of papers) {
      const seen = new Set();
      for (const raw of names(paper) || []) {
        if (typeof raw !== 'string') continue;
        const id = key(raw);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (!groups.has(id)) groups.set(id, { label: raw.trim(), items: [] });
        groups.get(id).items.push(paper);
      }
    }
    return [...groups.values()].sort((a,b) => b.items.length - a.items.length || a.label.localeCompare(b.label));
  }

  function summarize(papers) {
    const authors = group(papers, p => p.authors), journals = group(papers, p => [p.journal]);
    const keywords = group(papers, p => p.keywords);
    const dated = papers.filter(year), unknown = papers.filter(p => !year(p));
    const dates = dated.map(year);
    const start = dates.reduce((a,b)=>Math.min(a,b),Infinity), end = dates.reduce((a,b)=>Math.max(a,b),-Infinity);
    // Keep ancient collections usable. Empty intermediate periods are real zeroes.
    const step = Math.max(1, Math.ceil((end - start + 1) / 24));
    const periods = [];
    for (let from = start; from <= end; from += step) {
      const to = Math.min(end, from + step - 1);
      const items = dated.filter(p => year(p) >= from && year(p) <= to);
      periods.push({ label: from === to ? String(from) : from + '–' + to, items, from, to });
    }
    return { papers, authors, journals, keywords, periods, unknown, start, end };
  }

  function collaborators(authors) {
    // Limit expansion on large consortia. Each partner list is complete for the focal name.
    const seen = new Set(), pairs = [];
    for (const author of authors.filter(a => a.items.length > 1).slice(0, 40)) {
      for (const other of group(author.items, p => p.authors)) {
        const names = [key(author.label), key(other.label)].sort();
        const id = JSON.stringify(names);
        if (names[0] === names[1] || seen.has(id) || other.items.length < 2) continue;
        seen.add(id);
        pairs.push({ label: author.label + ' & ' + other.label, items: other.items });
      }
    }
    return pairs.sort((a,b) => b.items.length - a.items.length);
  }

  const jump = (id, label) => `<button type="button" class="rh-go" data-go="${id}" aria-label="${label}">${icon('arrow')}</button>`;
  const heading = (name, action = '') => `<header><h2>${name}</h2>${action}</header>`;
  const empty = message => `<p class="rh-blank">${message}</p>`;
  const attribs = (item, action) => `${action(item)} aria-label="${escape(item.label)} · ${plural(item.items.length)}"`;

  function metrics(data, action) {
    const fields = [['papers','Papers','timeline'], ['authors','Authors','authors'], ['journals','Journals','journals'], ['keywords','Keywords','concepts']];
    return '<div class="rh-metrics">' + fields.map(([field,label,go], i) => {
      const series = data.periods.map(p => field === 'papers' ? p.items.length :
        group(p.items, item => field === 'journals' ? [item.journal] : item[field]).length);
      const max = Math.max(1, ...series);
      return `<button class="rh-metric" data-go="${go}" style="--tint:${palette[i]}">
        <span class="rh-ico">${icon(field)}</span>
        <span><span>${label}</span><b>${data[field].length.toLocaleString()}</b></span>
        <span class="rh-spark" title="${label} by publication year">${series.map(n => `<i style="height:${n/max*100}%;opacity:${.33 + .6*n/max}"></i>`).join('')}</span>
      </button>`;
    }).join('') + '</div>';
  }

  function trend(data, s, action) {
    const periods = data.periods, bars = s.plot === 'bars';
    if (!periods.length) return empty('Add publication years to see a timeline.');
    const w=620, h=220, left=36, dx=(w-62)/Math.max(1,periods.length);
    const max = Math.max(...periods.map(p => p.items.length));
    const tick = Math.ceil(max/4), steps = Math.ceil(max/tick);
    const points = periods.map((p,i) => [left+dx*(i+.5), h-(h-24)*p.items.length/(tick*steps)]);
    let line = '', marks = '', grid = '';
    for (let i=0; i<=steps; i++) {
      const y = h-(h-24)*i/steps;
      grid += `<text x="20" y="${y+4}" text-anchor="end">${i*tick}</text><path d="M32 ${y}H610" stroke="currentColor" stroke-dasharray="4 5" opacity=".19"/>`;
    }
    points.forEach(([x,y],i) => {
      const p=periods[i], prev=points[i-1], bw=Math.min(46,dx*.66);
      // Horizontal tangents prevent overshoot at local maxima and minima.
      line += prev ? ` C${x-dx*.54} ${prev[1]},${x-dx*.46} ${y},${x} ${y}` : `M${x} ${y}`;
      const label = i % Math.ceil(periods.length/13) === 0;
      marks += `<g class="rh-point" ${attribs(p,action)}>
        <title>${p.label} · ${plural(p.items.length)}</title>
        <rect x="${x-dx/2}" y="0" height="250" width="${dx}" fill="transparent"/>
        ${bars ? `<rect x="${x-bw/2}" y="${y}" width="${bw}" height="${h-y}" rx="4" fill="var(--plot)"/>` :
        `<circle cx="${x}" cy="${y}" r="4.3" stroke="var(--plot)" stroke-width="2.6" fill="var(--im-panel)"/>`}
        ${label ? `<text x="${x}" y="245" text-anchor="middle">${p.from}</text>` : ''}
        <text class="rh-tip" x="${x}" y="${y-11}" text-anchor="middle" font-weight="700">${p.items.length}</text></g>`;
    });
    const area = `<path d="${line}V${h}H${points[0][0]}Z" fill="url(#rh-gradient)"/><path d="${line}" fill="none" stroke="var(--plot)" stroke-width="3"/>`;
    const toggle = ['line','bars'].map(mode => `<button data-plot="${mode}" aria-label="${mode==='line'?'Line chart':'Bar chart'}" aria-pressed="${mode===s.plot}">${icon(mode)}</button>`).join('');
    return heading('Publication timeline', `<div class="rh-toggle">${toggle}</div>`) +
      `<svg class="rh-trend" viewBox="0 0 620 254" role="group" aria-label="Papers per publication period">
       <defs><linearGradient id="rh-gradient" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#4cab88" stop-opacity=".38"/><stop offset="1" stop-color="#4cab88" stop-opacity=".025"/></linearGradient></defs>
       ${grid}${bars ? '' : area}${marks}</svg>` +
      `<footer><span><i class="rh-dot"></i>Papers per ${periods[0].to===periods[0].from?'year':'period'}</span>
       ${data.unknown.length ? `<button ${action({label:'Year unknown',items:data.unknown})}>${data.unknown.length} undated</button>` : ''}
       ${s.kind === 'overview' ? `<button class="rh-link" data-go="timeline">View timeline ${icon('arrow')}</button>` : ''}</footer>`;
  }

  // Fixed label anchors prevent collisions. Edges and satellites only exist for
  // observed co-occurrences. Small nodes are additional, clickable keywords.
  function network(groups, action) {
    const anchors = [[195,109],[72,50],[313,54],[68,173],[316,177],[193,21],[196,204]];
    const nodes = groups.slice(0,40).map((g,i) => {
      const a = i % anchors.length, [cx,cy] = anchors[a], t = 2.4*i;
      const r = i < anchors.length ? 0 : 32 + (i % 5)*5;
      return { ...g, x:cx+Math.cos(t)*r, y:Math.min(230, Math.max(10,cy+Math.sin(t)*r)),
        radius: i < anchors.length ? 7 + 11 * Math.sqrt(g.items.length / groups[0].items.length) : 2.3 + 3.2*Math.sqrt(g.items.length/groups[0].items.length),
        tint:palette[a%6], ids:new Set(g.items.map(p=>p.id)) };
    });
    if (!nodes.length) return empty('Add keywords or tags to connect papers.');
    let edges='', dots='', labels='';
    nodes.forEach((n,i) => {
      const links = nodes.slice(0,i).map(other => ({other, count:n.items.filter(p=>other.ids.has(p.id)).length}));
      for (const {other:o,count} of links.sort((a,b)=>b.count-a.count).slice(0,3)) {
        if (count) edges += `<path d="M${n.x} ${n.y}L${o.x} ${o.y}" stroke="${n.tint}" stroke-width="${.65+Math.min(1.7,count/6)}" opacity=".25"/>`;
      }
      const lines = [''];
      for (const word of n.label.split(/\s+/)) {
        const last=lines.length-1;
        if (lines[last] && lines[last].length+word.length>19) lines.push(word);
        else lines[last]+=(lines[last]?' ':'')+word;
      }
      const label = lines.slice(0,2).map((line,j) => {
        const limited = line.length > 20 || (j===1 && lines.length>2) ? line.slice(0,18)+'…' : line;
        return `<tspan x="${n.x}" dy="${j?13:0}">${escape(limited)}</tspan>`;
      }).join('');
      const tag = i < anchors.length ? `<text x="${n.x}" y="${n.y+n.radius+15}" text-anchor="middle">${label}</text>` : '';
      const dot = `<g class="rh-node" ${attribs(n,action)}><title>${escape(n.label)} · ${plural(n.items.length)}</title>
        <circle cx="${n.x}" cy="${n.y}" r="${n.radius*1.48}" fill="${n.tint}" opacity=".13"/>
        <circle cx="${n.x}" cy="${n.y}" r="${n.radius}" fill="${n.tint}"/>${tag}</g>`;
      if (tag) labels += dot; else dots += dot;
    });
    return `<svg viewBox="0 0 390 251" class="rh-web" role="group" aria-label="Shared keywords">${edges+dots+labels}</svg>`;
  }

  function ranking(title, entries, action, options = {}) {
    const {limit=5, go='', avatars=false, total, start=0} = options;
    return heading(title, go ? jump(go,'Open '+go) : '') +
      (entries.length ? entries.slice(start,start+limit).map((g,i) => {
        const initials = g.label.split(/[\s,]+/).filter(Boolean).slice(0,2).map(p=>p[0]).join('');
        const value = g.items.length, name = escape(g.label);
        return `<button class="rh-rank" style="--tint:${palette[i%6]}" ${attribs(g, action)}>
          ${avatars ? `<span class="rh-avatar">${escape(initials)}</span>` : `<span class="rh-index">${String(i+start+1).padStart(2,'0')}</span>`}
          <span title="${name}">${name}</span><i><em style="width:${pct(value,entries[0].items.length)}"></em></i>
          <b>${value}</b>${total ? `<small>${pct(value,total)}</small>` : ''}</button>`;
      }).join('') : empty('No matching records in this selection.'));
  }

  function render(s, action) {
    const data = summarize(s.data.papers || []), { papers, periods, authors, journals, keywords } = data;
    const panel = (body, extra='') => `<section class="rh-panel ${extra}">${body}</section>`;
    const grid = body => `<div class="rh-grid">${body}</div>`;
    const cards = metrics(data,action);
    const timeline = panel(trend(data,s,action), 'rh-timeline');
    if (s.kind === 'overview') {
      return cards + grid(timeline +
        panel(heading('Keyword network',jump('concepts','Explore concepts')) + network(keywords,action) +
        '<footer><span>Links show shared papers</span></footer>', 'rh-network')) +
        '<div class="rs-shortcuts">'+[['trends','Topic trends','Compare periods'],['connections','Research connections','Trace shared papers'],['similar','Similar papers','Find related work']].map(([id,title,sub],i)=>
          `<button data-go="${id}" style="--tint:${palette[i]}"><span>${icon(id)}</span><span>${title}<small>${sub}</small></span>${icon('arrow')}</button>`).join('')+'</div>'+
        grid(panel(ranking('Leading authors',authors,action,{go:'authors',avatars:true})) +
             panel(ranking('Top journals',journals,action,{go:'journals'})));
    }
    if (s.kind === 'timeline') {
      const peak = [...periods].sort((a,b)=>b.items.length-a.items.length)[0];
      const stats = peak ? `<p class="rh-note">Peak period · <b>${peak.label}</b> with ${plural(peak.items.length)}.
          Counts reflect the selected library. Select a period to see its papers.</p>` : '';
      return timeline + stats + grid(panel(ranking('By period',[...periods].reverse(),action,{limit:24,total:papers.length})) +
        panel(ranking('Keywords in the latest period',group( (peak ? periods.at(-1).items : []),p=>p.keywords),action,{limit:10})));
    }
    const people = s.kind==='authors', entries=people ? authors : journals;
    const matches = entries.filter(e => key(e.label).includes(key(s.profileQuery)));
    const pageSize=12, start=s.page*pageSize;
    const pages = Math.ceil(matches.length/pageSize);
    const pagination = pages>1 ? `<footer><button data-delta="-1" ${start===0?'disabled':''}>Previous</button> ${s.page+1} / ${pages} <button data-delta="1" ${s.page+1>=pages?'disabled':''}>Next</button></footer>` : '';
    const missing = papers.filter(p => people ? !(p.authors || []).length : !p.journal);
    const note = `<p class="rh-note">${people ? 'Author names are matched by spelling. Different people can share a name.' : 'Journal names include publishers when journal metadata is missing.'}
      ${missing.length ? `<button ${action({label:'Missing metadata', items:missing})}>${missing.length} without ${people?'authors':'a journal'}</button>` : ''}</p>`;
    const right = people ? ranking('Recurring co-authors',collaborators(authors),action,{limit:8}) +
      '<p class="rh-note">Pairs with at least two joint papers among the 40 most frequent contributors and their collaborators.</p>' :
      ranking('Journal concentration', [
        {label:'Top 3 journals',items:journals.slice(0,3).flatMap(g=>g.items)},
        {label:'Other journals',items:journals.slice(3).flatMap(g=>g.items)},
        {label:'Unknown',items:missing}
      ].sort((a,b)=>b.items.length-a.items.length),action,{total:papers.length}) +
      ranking('Single-paper journals',journals.filter(g=>g.items.length===1),action,{limit:5});
    return note + grid(panel(ranking(people?'Authors by paper count':'Journals by paper count',matches,action,
      {avatars:people,limit:pageSize,start,total:papers.length}) + pagination) + panel(right));
  }

  function csv(s) {
    const data = summarize(s.data.papers);
    if (s.kind === 'overview') return [['id','title','year','authors','journal','keywords'],
      ...data.papers.map(p => [p.id,p.title,p.year,p.authors.join('; '),p.journal,p.keywords.join('; ')])];
    const rows = s.kind === 'timeline' ? [...data.periods,{label:'Undated',items:data.unknown}] : data[s.kind];
    return [['group','papers','paper_ids'], ...rows.map(g=>[g.label,g.items.length,g.items.map(p=>p.id).join(';')])];
  }
  globalThis.ReviewProfile = { kinds, render, summarize, collaborators, csv, icon, group };
})();

// An original, deterministic woodcut for the workspace masthead.
ReviewProfile.landscape = (() => {
  let seed = 43;
  const rnd = () => (seed = seed*16807%2147483647)/2147483647;
  const round = x => Math.round(x*10)/10;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 180" preserveAspectRatio="xMaxYMax slice" aria-hidden="true">
    <defs>
      <linearGradient id="sky" x2="0" y2="1"><stop stop-color="#f6eee0" stop-opacity="0"/><stop offset="1" stop-color="#f1ddbd"/></linearGradient>
      <linearGradient id="sun" x2="0" y2="1"><stop stop-color="#ed935e"/><stop offset="1" stop-color="#f3bd82"/></linearGradient>
      <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency=".7" numOctaves="3" stitchTiles="stitch"/></filter>
    </defs>
    <rect width="900" height="180" fill="url(#sky)"/>
    <circle cx="595" cy="79" r="41" fill="url(#sun)"/>`;
  for (const [x,y,r] of [[462,48,1],[489,38,.68],[505,55,.52],[664,31,.6],[681,40,.4]]) {
    svg+=`<path d="M-10 -3Q-3 -3 0 2Q3 -3 10 -3Q3 -1 0 5Q-4 -1 -10 -3" fill="#355751" transform="translate(${x} ${y}) scale(${r}) rotate(-8)"/>`;
  }
  const ridges = [
    [148,124,134,94,111,85,101,70,91,112,86,94,69,76,45,65,56],
    [125,112,124,105,116,76,99,108,116,97,110,125,94,85,100,77,66],
    [140,132,119,135,110,119,139,112,121,135,135,124,106,82,75,92,69],
    [151,162,136,157,153,126,133,145,160,151,143,127,136,117,127,101,83],
    [184,180,185,176,158,148,152,163,164,177,169,159,153,137,128,134,121],
    [200,200,200,200,200,200,195,192,185,183,181,173,170,164,152,143,137]
  ];
  ridges.forEach((levels,i)=>{
    const tint = ['#d4d7c4','#b3c9b9','#89ad9f','#568b80','#35695f','#154940'][i];
    let path='', pines='';
    for (let x=0;x<=900;x++) {
      const t = x/900*(levels.length-1), j=Math.floor(t);
      const y = round(levels[j]+((levels[j+1]||levels[j])-levels[j])*(t-j)+
        3*Math.sin(x*.062+i*2)+1.2*Math.sin(x*.29+i*3)+rnd()*2);
      path+=`${x},${y} `;
      if (i<2 || rnd() > .36 || y>182) continue;
      const h=round((.4+rnd()**3)*[0,0,4,8,15,28][i]), w=round(h*.15);
      pines+=`M${x} ${round(y-h)}l${w} ${h+4}h-${w*2}Z`;
      if(h>12) {
        for(let b=1;b<5;b++) {
          const bw=round(w*(.4+b*.21));
          pines+=`M${x} ${round(y-h*(1-b*.145))}l${bw} ${round(h*.33)}l-${bw} -2l-${bw} 2Z`;
        }
      }
    }
    svg+=`<path d="M${path}L900 202H0Z${pines}" fill="${tint}"/>`;
  });
  return svg+'<rect width="900" height="180" filter="url(#grain)" opacity=".115"/></svg>';
})();
