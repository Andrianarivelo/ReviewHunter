import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize, parseText, selectScope, uniqueItems } from '../library.js';
import '../../doi_hunter_web/static/js/profile.js';

const papers = [
  {id:1,title:'First',year:2018,authors:['A Smith','J Doe','A Smith'],journal:'Nature',keywords:['EEG','eeg'],collections:['A','B']},
  {id:2,title:'Second',year:2020,authors:['J Doe','a smith'],journal:'nature',keywords:['Sleep'],collections:['A']},
  {id:3,title:'Third',year:null,authors:['J Doe'],journal:'',keywords:[],collections:[]},
];

test('preserves gaps in time and keeps undated papers separate',()=>{
  const data = ReviewProfile.summarize(papers);
  assert.deepEqual(data.periods.map(p=>p.items.length),[1,0,1]);
  assert.equal(data.unknown[0].id,3);
  assert.deepEqual(ReviewProfile.summarize([]).periods,[]);
});

test('counts distinct papers for contributors, collaborations, journals and keywords',()=>{
  const data = ReviewProfile.summarize(papers);
  assert.deepEqual(data.authors.map(g=>g.items.length),[3,2]);
  assert.equal(data.journals.length,1);
  assert.equal(data.journals[0].items.length,2);
  assert.equal(data.keywords[0].items.length,1);
  const pairs = ReviewProfile.collaborators(data.authors);
  assert.equal(pairs.length,1);
  assert.equal(pairs[0].items.length,2);
});

test('collection unions are disjoint from the comparison set',()=>{
  const collections = [{id:1,name:'A'},{id:2,name:'B'}];
  const {inside,outside} = selectScope(papers,{collection_ids:[1,2]},collections);
  assert.deepEqual(inside.map(p=>p.id),[1,2]);
  assert.deepEqual(outside.map(p=>p.id),[3]);
  assert.equal(selectScope(papers,{collection_id:3},collections).inside.length,0);
});

test('parses formats locally and recognizes duplicate DOI URLs',()=>{
  const [a] = parseText('a.csv','title,year,authors,doi\n"One, two",2022,Jan; Kim,10.1234/ONE\n');
  assert.equal(a.title,'One, two');
  assert.deepEqual(a.authors,['Jan','Kim']);
  const b = normalize({title:'Different spelling',doi:'https://doi.org/10.1234/one'});
  assert.equal(uniqueItems([], [a,b]).length,1);
  assert.equal(parseText('a.ris','TY  - JOUR\nTI  - Study\nAU  - Collins, Joe\nPY  - 2026\nER  -\n')[0].year,2026);
  assert.equal(parseText('a.bib','@article{key, title={Study},author={Jones, Tom},year={2000}}')[0].authors[0],'Tom Jones');
  assert.deepEqual(parseText('a.json', JSON.stringify([a])),[a]);
  assert.throws(()=>parseText('a.csv','year\n2026'));
});

test('labels are escaped in HTML and SVG',()=>{
  const unsafe = '<img src=x onerror=alert(1)>';
  const data = {papers:[{...papers[0],authors:[unsafe],keywords:[unsafe],journal:unsafe}]};
  const html = ReviewProfile.render({kind:'overview',plot:'line',data},()=> 'data-index="1"');
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('<img'));
});
