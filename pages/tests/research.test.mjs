import test from 'node:test';
import assert from 'node:assert/strict';
import '../../doi_hunter_web/static/js/profile.js';
import '../../doi_hunter_web/static/js/research.js';

const {trends,connections,nearest,csv,render} = globalThis.ReviewResearch;
const papers = [
  {id:1,title:'Effects of sleep',keywords:['REM','rem ','sleep'],year:2020,journal:'A',authors:['Sam','sam']},
  {id:2,title:'Deep sleep',keywords:['sleep'],year:2020,journal:'A',authors:['Sam']},
  {id:3,title:'Sleep and memory',keywords:['memory'],year:2021,journal:'B',authors:['Chris']},
  {id:4,title:'Memory memory',keywords:['Memory','REM'],year:2022,journal:'B',authors:['Chris']},
  {id:5,title:'other words',keywords:['memory'],year:null,journal:'B',authors:['Chris']},
  {id:6,title:'the study',year:2020},
];
const state = kind=>({kind,topicSource:'keywords',linkDest:'journals',trendOrder:'volume',
  seedIndex:0,matchBasis:'both',data:{papers}});

test('trends measure change in paper share, excluding unknown dates and the middle bin',()=>{
  const d=trends(papers);
  assert.deepEqual([d.first,d.last,d.early,d.late],[3,1,'2020','2022']);
  assert.deepEqual(d.unknown.map(p=>p.id),[5]);
  const rem=d.topics.find(t=>t.label==='REM');
  assert.deepEqual(rem.cells.map(items=>items.length),[1,0,1]);
  assert.equal(rem.delta,1-1/3);
  assert.equal(trends(papers,'keywords','rising').topics[0].label,'memory');
  assert.equal(trends(papers,'keywords','falling').topics[0].label,'sleep');
  const words=trends(papers,'terms').topics;
  assert.equal(words.find(t=>t.label==='memory').items.length,2);
  assert.ok(!words.some(t=>t.label==='effects'));
  const rows=csv(state('trends'));
  assert.deepEqual(rows.find(r=>r[0]==='REM' && r[1]==='2020'),['REM','2020',1,3,1/3,1/3,'1']);
});

test('connections use distinct papers and the eligible population for expected overlap',()=>{
  const d=connections(papers);
  assert.equal(d.eligible,5);
  const a=d.links.find(e=>e.l.label==='sleep' && e.r.label==='A');
  assert.equal(a.lift,2.5);
  assert.deepEqual(a.items.map(p=>p.id),[1,2]);
  assert.deepEqual(csv(state('connections')).find(r=>r[0]==='sleep'),['sleep','A',2,2,2,5,2.5,'1;2']);
  const authors=connections(papers,'keywords','authors');
  assert.equal(authors.links.find(e=>e.l.label==='REM' && e.r.label==='Sam').items.length,1);
});

test('similarity scores normalise repeated words, use inverse frequency and respect the field selector',()=>{
  const docs=['rare common','rare','common','common common','other','RARE common common'].map((title,id)=>({title,id}));
  const scores=nearest(docs);
  assert.deepEqual(scores.map(r=>r.index),[5,1,2,3]);
  assert.ok(Math.abs(scores[0].score-1)<1e-10);
  assert.ok(scores[1].score>scores[2].score);
  assert.equal(scores[2].score,scores[3].score);
  assert.deepEqual(nearest(papers,0,'keywords').map(r=>r.index).sort(),[1,3]);
  assert.deepEqual(nearest(papers,0,'titles').map(r=>r.index).sort(),[1,2]);
  assert.equal(csv(state('similar'))[1][0],1);
  assert.deepEqual(nearest(papers,5),[]);
});

test('renderers handle empty scopes, missing years, gaps and untrusted metadata',()=>{
  const payload='"><img src=x onerror=alert(1)>';
  const data={papers:[{id:1,title:payload,keywords:[payload],year:1850,journal:payload},
    {id:2,title:payload,keywords:[payload],year:2024,journal:payload}]};
  const act=()=>'';
  for (const kind of ReviewResearch.kinds) {
    const s=state(kind);
    const html=render({...s,data},act);
    assert.ok(html.includes('rs-plot'));
    assert.ok(!html.includes('<img') && !html.includes('NaN') && !html.includes('Infinity'));
    assert.match(render({...s,data:{papers:[]}},act),/rs-empty/);
  }
  assert.match(render({...state('trends'),data:{papers:papers.slice(0,2)}},act),/two publication years/);
  assert.ok(trends(data.papers).periods.length<=24);
});
