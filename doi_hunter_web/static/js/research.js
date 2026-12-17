/* Advanced, local analyses of the same scoped metadata on desktop and Pages. */
(() => {
  'use strict';
  const kinds = ['trends','connections','similar'];
  const colors = ['#198675','#e39352','#637ec5','#b55d83','#47a8b8','#c2a049','#8170b3','#608d53'];
  const esc = value => String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const trim = (v,n) => v.length>n?v.slice(0,n-1)+'…':v;
  const pct = n => (n*100).toFixed(1)+'%';
  const plural = n => n.toLocaleString()+(n===1?' paper':' papers');
  const ids = list => list.map(p=>p.id).join(';');
  const key = s=>String(s||'').trim().normalize('NFC').replace(/\s+/g,' ').toLowerCase();
  const stop = new Set(('the and for are has had were from with into under that this these those than their after before during between through effects effect role study studies using analysis evidence its our your how why what can may not but more new via based overview review systematic research results findings case use both two one among about changes associated association impact influence').split(' '));
  const terms = p => [...new Set((key(p.title).match(/[\p{L}\p{N}]+(?:[-’][\p{L}\p{N}]+)*/gu)||[])
    .filter(t=>t.length>=3 && !stop.has(t) && /\p{L}/u.test(t)))];
  const keywords = p => (p.keywords||[]).filter(v=>typeof v==='string' && key(v));
  const sources = {keywords,terms,authors:p=>p.authors||[],journals:p=>p.journal?[p.journal]:[]};
  const sourceNames = {keywords:'Keywords',terms:'Title words',authors:'Authors',journals:'Journals'};
  const mark = (act,label,items,description='') => `${act({label,items,description})} aria-label="${esc(label)} · ${plural(items.length)}"`;
  const svg = (width,height,label,content,size='') => `<svg class="rs-plot ${size}" viewBox="0 0 ${width} ${height}" role="group" aria-label="${esc(label)}">${content}</svg>`;
  const panel = (body,cls='') => `<section class="rh-panel rs-panel ${cls}">${body}</section>`;
  const choice = (s,field,options) => `<div class="rs-switch">${options.map(([k,label])=>
    `<button data-setting="${field}" data-value="${k}" aria-pressed="${s[field]===k}">${label}</button>`).join('')}</div>`;
  const heading = (title,controls='') => `<header><h2>${title}</h2>${controls}</header>`;
  const note = msg => `<p class="rs-note">${msg}</p>`;
  const blank = msg => `<div class="rs-empty">${msg}</div>`;
  const dot = i=>`<i class="rs-dot" style="background:${colors[i]}"></i>`;
  const rangeLabel = periods => !periods.length?'':periods.length===1 ? periods[0].label : periods[0].from+'–'+periods.at(-1).to;
  const topicControls = s=>choice(s,'topicSource',[['keywords','Keywords'],['terms','Title words']]);

  function trends(papers, source='keywords', order='volume') {
    const {periods,unknown} = ReviewProfile.summarize(papers);
    const dated=periods.flatMap(p=>p.items);
    const groups=ReviewProfile.group(dated,sources[source]);
    const half=Math.floor(periods.length/2);
    const left=periods.slice(0,half), right=periods.slice(periods.length-half);
    const first=left.flatMap(p=>p.items).length, last=right.flatMap(p=>p.items).length;
    const bin=new Map(periods.flatMap((p,i)=>p.items.map(v=>[v.id,i])));
    // Only allocate per-period arrays for candidates that can appear in the view.
    const candidates=order==='volume'?groups.slice(0,6):groups.filter(g=>g.items.length>=2);
    const topics=candidates.map(g=>{
      const cells=periods.map(()=>[]);
      for (const paper of g.items) cells[bin.get(paper.id)].push(paper);
      const old=cells.slice(0,half).flat(), recent=cells.slice(cells.length-half).flat();
      const delta=first && last ? recent.length/last-old.length/first : null;
      return {...g,cells,old,recent,delta};
    });
    const display=order==='volume'?topics:topics.filter(t=>order==='rising'?t.delta>0:t.delta<0)
      .sort((a,b)=>order==='rising'?b.delta-a.delta:a.delta-b.delta);
    return {periods,unknown,topics:display.slice(0,6),first,last,early:rangeLabel(left),late:rangeLabel(right)};
  }

  // Identical horizontal tangents on the upper and lower boundaries keep
  // adjacent bands continuous and preserve the measured thickness at each tick.
  function curve(points) {
    return points.map(([x,y],i)=>{
      if (!i) return `${x},${y}`;
      const [u,v]=points[i-1], m=(u+x)/2;
      return ` C${m},${v} ${m},${y} ${x},${y}`;
    }).join('');
  }

  function river(d,s,act,compact=false) {
    const {topics,periods}=d;
    const totals=periods.map((_,j)=>topics.reduce((n,t)=>n+t.cells[j].length,0));
    const share=s.trendMeasure==='share', width=compact?450:960;
    const denominator=periods.map(p=>share?Math.max(1,p.items.length):1);
    const max=Math.max(...totals.map((n,j)=>n/denominator[j]));
    const scale=denominator.map(n=>232/(n*max));
    const xs=periods.map((_,j)=>38+(j*(width-76))/(periods.length-1));
    const base=totals.map((n,j)=>136-n*scale[j]/2);
    const ticks=Math.min(periods.length,compact?5:12);
    const labelled=new Set(Array.from({length:ticks},(_,i)=>Math.round(i*(periods.length-1)/(ticks-1))));
    const grid=periods.map((p,j)=>`<path d="M${xs[j]} 10V264" stroke="currentColor" stroke-dasharray="3 5" opacity=".16"/>
      ${labelled.has(j)?`<text x="${xs[j]}" y="292" text-anchor="middle">${p.from}</text>`:''}`).join('');
    let bands='', points='';
    topics.forEach((t,i)=>{
      const top=xs.map((x,j)=>[x,base[j]]);
      const bottom=xs.map((x,j)=>{
        const list=t.cells[j], thickness=list.length*scale[j], y=base[j]+thickness/2;
        base[j]+=thickness;
        const label=t.label+' · '+periods[j].label;
        if (list.length) {
          const message=plural(list.length)+' of '+periods[j].items.length+' in this period ('+pct(list.length/periods[j].items.length)+')';
          points+=`<g class="rs-mark" data-series="${i}" ${mark(act,label,list,message)}>
            <desc>${esc(label)} · ${message}</desc><circle cx="${x}" cy="${y}" r="${Math.min(10,thickness/2)}" fill="transparent"/>
            <circle cx="${x}" cy="${y}" r="${Math.min(3.2,thickness/3)}" fill="white" stroke="${colors[i]}" stroke-width="1.5"/></g>`;
        }
        return [x,base[j]];
      });
      bands+=`<path class="rs-band" data-series="${i}" ${mark(act,t.label,t.items)}
        d="M${curve(top)} L${curve(bottom.reverse())}Z" fill="${colors[i]}" stroke="var(--im-panel)" stroke-width="1.5">
        <desc>${esc(t.label)} · ${plural(t.items.length)}</desc></path>`;
    });
    return svg(width,304,'Topic frequency across publication periods',grid+bands+points,compact?'rs-compact':'rs-wide');
  }

  function trendView(s,act) {
    const d=trends(s.data.papers,s.topicSource,s.trendOrder), {topics,periods,first,last,early,late}=d;
    const header=heading('Topic evolution',topicControls(s));
    if (periods.filter(p=>p.items.length).length<2) return panel(header+blank('Select papers from at least two publication years to compare topics.'));
    const controls=`<div class="rs-tools">${choice(s,'trendOrder',[['volume','Most frequent'],['rising','Rising'],['falling','Declining']])}
      ${choice(s,'trendMeasure',[['count','Count'],['share','Share']])}</div>`;
    if (!topics.length) return panel(header+controls+blank('No matching topics. Try title words, most frequent topics or a broader selection.'));
    const legend=topics.map((t,i)=>`<button data-series="${i}" ${mark(act,t.label,t.items)}>${dot(i)} ${esc(t.label)} <b>${t.items.length}</b></button>`).join('');
    const measure=s.trendMeasure==='share'?'Band thickness shows the share of all papers in each period that mention the topic.':'Band thickness shows papers per topic at each date.';
    const chart=panel(header+controls+`<div class="rs-scroll">${river(d,s,act)}${river(d,s,act,true)}</div><div class="rs-key">${legend}</div>`+
      note(measure+(periods[0].from!==periods[0].to?' Labels show the first year of each period.':'')+' Each paper counts once per topic. Select a band for all its papers or a dot for one period.'+
        (d.unknown.length?' '+d.unknown.length+' undated papers excluded.':'')));
    const half=(t,name,total,range,i)=>{
      const items=t[name], w=items.length/total;
      return `<button class="rs-period" ${items.length?mark(act,t.label+' · '+range,items,plural(items.length)+' of '+total):'disabled'}>
        <span>${items.length}/${total}</span><b>${pct(w)}</b><i style="width:${w*100}%;background:${colors[i]}"></i></button>`;
    };
    return chart+panel(heading('Change in paper share')+
      `<div class="rs-compare"><span>Topic</span><span>${early}</span><span>${late}</span><span>Change</span></div>`+
      topics.map((t,i)=>`<div class="rs-compare">
        <button data-series="${i}" ${mark(act,t.label,t.items)}>${dot(i)}${esc(t.label)}</button>
        ${half(t,'old',first,early,i)}${half(t,'recent',last,late,i)}
        <strong class="${t.delta>0?'rs-up':''}">${t.delta>0?'+':''}${(t.delta*100).toFixed(1)} pp</strong></div>`).join('')+
      note('Share of all dated papers in each window. Change is in percentage points (pp). Rising and declining topics need at least two papers.'+
        (periods.length%2?' The middle period is excluded from this comparison.':'')+' Small selections can magnify changes.'));
  }

  function connections(papers, source='keywords', dest='journals') {
    const eligible=papers.filter(p=>sources[source](p).some(key) && sources[dest](p).some(key));
    const a=ReviewProfile.group(eligible,sources[source]).slice(0,7);
    const b=ReviewProfile.group(eligible,sources[dest]);
    const memberships=new Set(a.flatMap(g=>g.items.map(p=>p.id)));
    const right=b.map(g=>({...g,covered:g.items.filter(p=>memberships.has(p.id)).length}))
      .filter(g=>g.covered).sort((x,y)=>y.covered-x.covered).slice(0,7);
    for (const g of right) g.ids=new Set(g.items.map(p=>p.id));
    const links=[];
    for (const l of a) for (const r of right) {
      const items=l.items.filter(p=>r.ids.has(p.id));
      if (items.length) links.push({l,r,items,lift:items.length*eligible.length/(l.items.length*r.items.length)});
    }
    const left=a.filter(g=>links.some(link=>link.l===g));
    const centre=g=>links.filter(e=>e.r===g).reduce((n,e)=>n+left.indexOf(e.l)*e.items.length,0)/
      links.filter(e=>e.r===g).reduce((n,e)=>n+e.items.length,0);
    right.sort((g,h)=>centre(g)-centre(h));
    links.sort((a,b)=>left.indexOf(a.l)-left.indexOf(b.l)||right.indexOf(a.r)-right.indexOf(b.r));
    return {left,right,links,eligible:eligible.length};
  }

  function flowLabel(label,x,mid,limit) {
    // Limit line length in the chart. The evidence panel keeps the entire name.
    const maxWidth=limit===15?124:232;
    const lines=globalThis.InsightLayouts?.wrapText(label,maxWidth,14,550) || [trim(label,limit)];
    if (lines.length>2) {
      lines.length=2;
      lines[1]=trim(lines[1],limit-1).replace(/…?$/,'…');
    }
    return lines.map((line,i)=>`<tspan x="${x}" y="${mid+5+(i-(lines.length-1)/2)*17}">${esc(line)}</tspan>`).join('');
  }

  function flow(d,act,compact=false) {
    const {left,right,links}=d;
    const width=compact?440:1000, x1=compact?139:252, x2=width-x1;
    const n=Math.max(left.length,right.length), height=(compact?78:64)*n+52;
    const scale=(height-52-(n-1)*38)/links.reduce((n,e)=>n+e.items.length,0);
    const nodes=(groups,side)=>{
      let y=26+(n-groups.length)*19;
      return groups.map((group,i)=>{
        const edges=links.filter(e=>e[side]===group);
        group.idx=i;
        const h=edges.reduce((a,e)=>a+e.items.length*scale,0);
        const mid=y+h/2;
        const items=[...new Map(edges.flatMap(e=>e.items.map(p=>[p.id,p]))).values()];
        for (const edge of edges) {
          edge[side+'y']=y;
          y+=edge.items.length*scale;
        }
        const start=y-h; y+=38;
        const l=side==='l', label=esc(group.label);
        return `<g class="rs-flow-node" data-${side}="${i}" ${mark(act,group.label,items,plural(items.length)+' across the displayed connections.')}>
          <desc>${label} · ${plural(items.length)}</desc>
          <rect x="${l?x1-10:x2}" y="${start}" width="10" height="${h}" rx="3" fill="${colors[i]}"/>
          <text text-anchor="${l?'end':'start'}">${flowLabel(group.label,l?x1-19:x2+19,mid,compact?15:26)}</text></g>`;
      }).join('');
    };
    const labels=nodes(left,'l')+nodes(right,'r');
    const paths=links.map(e=>{
      const a=e.ly, b=e.ry, h=e.items.length*scale;
      const name=e.l.label+' × '+e.r.label;
      const info=plural(e.items.length)+' · '+e.lift.toFixed(2)+'× expected from their individual frequencies';
      return `<path class="rs-flow" data-l="${e.l.idx}" data-r="${e.r.idx}" ${mark(act,name,e.items,info)}
        d="M${x1} ${a} C${width/2} ${a} ${width/2} ${b} ${x2} ${b} v${h} C${width/2} ${b+h} ${width/2} ${a+h} ${x1} ${a+h}Z" fill="${colors[e.l.idx]}">
        <desc>${esc(name)} · ${info}</desc></path>`;
    }).join('');
    return svg(width,height,'Shared papers by topic and contributor or journal',paths+labels,compact?'rs-compact':'rs-wide');
  }

  function flowView(s,act) {
    const d=connections(s.data.papers,s.topicSource,s.linkDest);
    const head=heading('Where topics appear',topicControls(s))+
      `<div class="rs-tools"><span>${sourceNames[s.topicSource]} → ${sourceNames[s.linkDest]}</span>${choice(s,'linkDest',[['journals','Journals'],['authors','Authors']])}</div>`;
    if (!d.links.length) return panel(head+blank('No papers have both fields. Select title words, try another destination or broaden the scope.'));
    const chart=panel(head+`<div class="rs-scroll rs-alluvial">${flow(d,act)}${flow(d,act,true)}</div>`+
      note('Width counts shared papers. One paper can contribute to several ribbons. Select any ribbon to inspect the overlap. Showing up to seven topics and destinations from '+plural(d.eligible)+' with both fields.'));
    const byLift=s.linkOrder==='lift';
    const links=d.links.filter(e=>!byLift||e.items.length>=2).sort((a,b)=>byLift?b.lift-a.lift:b.items.length-a.items.length);
    return chart+panel(heading('Strongest connections',choice(s,'linkOrder',[['count','Shared papers'],['lift','Lift']]))+
      (links.slice(0,8).map(e=>`<button class="rs-pair" data-l="${e.l.idx}" data-r="${e.r.idx}" ${mark(act,e.l.label+' × '+e.r.label,e.items,
          plural(e.items.length)+' shared out of '+e.l.items.length+' on this topic and '+e.r.items.length+' for this destination.')}>
          <span>${dot(e.l.idx)}${esc(e.l.label)}</span><span>${esc(e.r.label)}</span><b>${plural(e.items.length)}</b><strong>${e.lift.toFixed(2)}×</strong></button>`).join('')||
          blank('Lift ranking needs at least two papers on the same connection.'))+
      note('Lift divides the observed overlap by the overlap expected if the two fields were independent. 1× is the baseline. Lift ranking requires two shared papers. Small groups can yield high ratios.'));
  }

  // Binary TF with smoothed inverse document frequency. Phrase and title features
  // have different namespaces, so a keyword cannot double-match a title word.
  function nearest(papers,index=0,basis='both') {
    const df=new Map();
    const features=papers.map(p=>{
      const set=new Set();
      if (basis!=='keywords') for (const t of terms(p)) set.add('t:'+t);
      if (basis!=='titles') for (const k of keywords(p)) set.add('k:'+key(k));
      for (const token of set) df.set(token,(df.get(token)||0)+1);
      return set;
    });
    const weights=new Map([...df].map(([token,n])=>[token,(1+Math.log((1+papers.length)/(1+n)))**2]));
    const norms=features.map(set=>Math.sqrt([...set].reduce((a,t)=>a+weights.get(t),0)));
    if (!norms[index]) return [];
    const result=[];
    features.forEach((v,j)=>{
      if (index===j || !norms[j]) return;
      const shared=[...v].filter(t=>features[index].has(t)).sort((a,b)=>weights.get(b)-weights.get(a));
      if (!shared.length) return;
      const score=Math.min(1,shared.reduce((a,t)=>a+weights.get(t),0)/(norms[j]*norms[index]));
      result.push({paper:papers[j],index:j,score,shared:[...new Set(shared.map(t=>t.slice(2)))]});
    });
    return result.sort((a,b)=>b.score-a.score || a.index-b.index);
  }

  function orbit(focus,results,act) {
    const rings=[0,1,2,3].map(i=>`<circle cx="242" cy="218" r="${52+i*49}" fill="var(--plot)" fill-opacity=".034" stroke="var(--plot)" stroke-opacity=".24" stroke-dasharray="3 4"/>`).join('');
    let lines='', nodes='';
    results.forEach((r,i)=>{
      const theta=2*Math.PI*i/results.length-Math.PI/2, dist=65+133*(1-r.score);
      const x=242+dist*Math.cos(theta),y=218+dist*Math.sin(theta);
      lines+=`<path d="M242 218L${x} ${y}" stroke="${colors[i]}" stroke-width="${1+5*r.score}" opacity=".57"/>`;
      nodes+=`<g class="rs-satellite" data-series="${i}" ${mark(act,r.paper.title,[focus,r.paper],explain(r))}>
        <desc>${esc(r.paper.title)} · ${pct(r.score)} similarity</desc>
        <circle cx="${x}" cy="${y}" r="23" fill="${colors[i]}" opacity=".17"/>
        <circle cx="${x}" cy="${y}" r="16" stroke="var(--im-panel)" stroke-width="2" fill="${colors[i]}"/>
        <text x="${x}" y="${y+5}" text-anchor="middle" fill="white" font-weight="700">${i+1}</text></g>`;
    });
    return svg(484,436,'Nearest papers by cosine similarity',rings+lines+nodes+
      `<g class="rs-satellite" data-series="reference" ${mark(act,focus.title,[focus])}><desc>${esc(focus.title)}</desc>
        <circle cx="242" cy="218" r="36" fill="#163e37" stroke="#77c2a8" stroke-width="3"/>
        <path d="M232 204h13l7 7v21h-20z M245 204v7h7 M237 217h10 M237 223h8" stroke="#ffe0a2" stroke-width="2" fill="none" stroke-linejoin="round"/></g>`);
  }
  const explain = r => `${pct(r.score)} similarity. Shared features include ${r.shared.slice(0,8).join(', ')}.`;

  function similarView(s,act) {
    const papers=s.data.papers, index=Number(s.seedIndex)||0, focus=papers[index];
    if (!focus) return blank('Choose a paper to begin.');
    const matches=nearest(papers,index,s.matchBasis), best=matches.slice(0,8);
    const head=heading('Reference paper',choice(s,'matchBasis',[['both','Both'],['titles','Titles'],['keywords','Keywords']]));
    const info=`<button class="rs-reference" data-series="reference" ${mark(act,focus.title,[focus])}>${esc(focus.title)}</button>`+
      note(esc([focus.authors?.slice(0,2).join(', '),focus.journal,focus.year].filter(Boolean).join(' · ')));
    if (!best.length) return panel(head+info+blank('No shared terms in this selection. Try another reference paper, both fields or a wider scope.'));
    const left=panel(head+info+orbit(focus,best,act)+note('Closer papers have higher cosine similarity. Angle only separates the points. Select a number to compare the two papers.'),'rs-orbit');
    const cards=best.map((r,i)=>`<div class="rs-match" data-series="${i}">
      <button class="rs-match-body" ${mark(act,r.paper.title,[focus,r.paper],explain(r))}>
        <b style="background:${colors[i]}">${i+1}</b>
        <span><strong>${esc(r.paper.title)}</strong><small>${esc(r.shared.slice(0,4).join(' · '))}</small></span>
        <em>${pct(r.score)}</em></button>
      <button data-seed="${r.index}" title="Use as reference" aria-label="Use paper ${i+1} as reference">${ReviewProfile.icon('arrow')}</button></div>`).join('');
    return `<div class="rs-neighbours">${left}${panel(heading('Closest matches')+cards+
      note('Showing '+best.length+' of '+matches.length+' matches. Use an arrow to choose a new reference.'))}</div>`+
      note('Cosine similarity uses distinct title words and exact keyword phrases weighted by inverse document frequency (TF–IDF). Common English words are excluded from titles. A high score indicates similar language. Assess study quality and agreement separately.');
  }

  function csv(s) {
    const papers=s.data.papers;
    if (s.kind==='trends') {
      const d=trends(papers,s.topicSource,s.trendOrder);
      return [['topic','period','matches','all_papers','share_of_papers','share_of_displayed_mentions','paper_ids'],
        ...d.topics.flatMap(t=>t.cells.map((list,i)=>{
          const total=d.periods[i].items.length, mentions=d.topics.reduce((n,g)=>n+g.cells[i].length,0);
          return [t.label,d.periods[i].label,list.length,total,total?list.length/total:'',mentions?list.length/mentions:'',ids(list)];
        }))];
    }
    if (s.kind==='connections') {
      const d=connections(papers,s.topicSource,s.linkDest);
      return [['topic','destination','shared_papers','topic_papers','destination_papers','eligible_papers','lift','paper_ids'],
        ...d.links.map(e=>[e.l.label,e.r.label,e.items.length,e.l.items.length,e.r.items.length,d.eligible,e.lift,ids(e.items)])];
    }
    const i=Number(s.seedIndex)||0;
    return [['reference_id','paper_id','title','cosine_similarity','shared_features'],
      ...nearest(papers,i,s.matchBasis).map(r=>[papers[i].id,r.paper.id,r.paper.title,r.score,r.shared.join(' | ')])];
  }

  // Lay out a standalone, light-background figure, even on a narrow or dark screen.
  function figure(s,title,{text,textLines,wrapText}) {
    const source=document.querySelector('.rs-plot:not(.rs-compact)');
    if (!source) throw new Error('No chart in this selection');
    const chart=source.cloneNode(true), width=1080;
    chart.querySelectorAll('.rs-dim').forEach(el=>el.classList.remove('rs-dim'));
    const {width:w,height:h}=source.viewBox.baseVal;
    chart.setAttribute('width',w);
    chart.setAttribute('height',h);
    const orbit=s.kind==='similar';
    const caption=s.kind==='trends'?
      (s.trendMeasure==='share'?'Share of papers':'Paper counts')+' by publication period. A paper can contribute to multiple topics.':
      orbit?'Distance from the reference reflects cosine similarity of the selected terms. Angle separates the points.':
        'Ribbon width shows shared paper counts. One paper can contribute to multiple connections.';
    const filters=[...document.querySelectorAll('.rs-switch [aria-pressed=true]')].map(b=>b.textContent==='Both'?'Titles and keywords':b.textContent);
    const scope=(s.data.scope?.label||'Whole library')+' · '+plural(s.data.papers.length)+' · '+filters.join(' · ');
    let body=text(40,52,title,31,'font-family="Georgia,serif" font-weight="bold"')+
      text(1040,50,'ReviewHunter',18,'text-anchor="end" fill="#198675" font-weight="bold"');
    let top=82;
    for (const str of [scope,orbit?s.data.papers[s.seedIndex].title:''].filter(Boolean)) {
      const lines=wrapText(str,990,16);
      body+=textLines(40,top,lines,16,20);
      top+=lines.length*20+5;
    }
    chart.setAttribute('x',orbit?28:(width-w)/2);
    chart.setAttribute('y',top);
    body+=new XMLSerializer().serializeToString(chart);
    let y=top+h+24;
    if (orbit) {
      let row=top+20;
      document.querySelectorAll('.rs-match-body').forEach((el,i)=>{
        const lines=wrapText(el.querySelector('strong').textContent,440,14);
        body+=`<circle cx="550" cy="${row-5}" r="12" fill="${colors[i]}"/>`+
          text(550,row,i+1,14,'fill="white" text-anchor="middle"')+textLines(573,row,lines,14,17)+
          text(1040,row,el.querySelector('em').textContent,14,'text-anchor="end" font-weight="bold"');
        row+=Math.max(51,lines.length*17+13);
      });
      y=Math.max(y,row);
    } else if (s.kind==='trends') {
      document.querySelectorAll('.rs-key button').forEach((el,i)=>{
        const lines=wrapText(el.getAttribute('aria-label'),945,15);
        body+=`<circle cx="55" cy="${y-5}" r="6" fill="${colors[i]}"/>`+textLines(72,y,lines,15,19);
        y+=lines.length*19+8;
      });
    }
    body+=text(40,y+16,caption,15,'fill="#506b62"');
    const height=y+48;
    const markup=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
      <style>svg{--im-panel:white;--plot:#21836c;color:#192f2c;font:15px Arial,sans-serif}text:not([fill]){fill:currentColor}
        .rs-band{fill-opacity:.89}.rs-flow{stroke:white;stroke-width:.65px;opacity:.63}.rs-flow-node{font-size:14px}</style>
      <rect width="100%" height="100%" fill="#fff"/><rect width="100%" height="5" fill="#198675"/>${body}</svg>`;
    return {markup,width,height};
  }

  function highlight(event) {
    const root=event.currentTarget;
    const target=event.target.closest('[data-series],[data-l],[data-r]');
    const active=target && !['mouseleave','focusout'].includes(event.type);
    const tooltip=root.querySelector('.rs-tooltip');
    const info=active && target.querySelector('desc');
    if (info) {
      const tip=tooltip||document.createElement('span');
      tip.className='rs-tooltip';
      tip.textContent=info.textContent;
      if (!tooltip) root.append(tip);
      const rect=target.getBoundingClientRect();
      const x=event.clientX||rect.left+rect.width/2, y=event.clientY||rect.top;
      tip.style.left=Math.max(8,Math.min(x-tip.offsetWidth/2,innerWidth-tip.offsetWidth-8))+'px';
      tip.style.top=(y-tip.offsetHeight>16?y-tip.offsetHeight-12:y+14)+'px';
    } else tooltip?.remove();
    const selected=active?target.dataset:{};
    const filter=['series','l','r'].filter(k=>selected[k]!=null);
    root.querySelectorAll('[data-series],[data-l],[data-r]').forEach(node=>{
      const shared=filter.filter(k=>node.dataset[k]!=null);
      node.classList.toggle('rs-dim',!!shared.length && shared.some(k=>node.dataset[k]!==selected[k]));
    });
  }

  globalThis.ReviewResearch = {kinds,trends,connections,nearest,csv,highlight,figure,
    render:(s,act)=>({trends:trendView,connections:flowView,similar:similarView})[s.kind](s,act)};
})();
