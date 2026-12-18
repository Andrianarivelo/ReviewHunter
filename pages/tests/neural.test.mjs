// Neural insights: the model (neural.js) and the four views (neural_views.js), on the public sample.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import '../../doi_hunter_web/static/js/neural.js';
import '../../doi_hunter_web/static/js/neural_views.js';

const NN = globalThis.ReviewNeural, {core, CONFIG} = NN;
const papers = JSON.parse(readFileSync(new URL('../sample.json', import.meta.url), 'utf8'));
const model = await NN.prepare(papers);                 // no Worker in Node: built on the spot
const grouping = core.themes(model);
const key = text => String(text || '').trim().toLowerCase();

/** A view rendered as the page does it: `act` registers what a click opens. */
function draw(kind, extra = {}) {
  const actions = [], state = {kind, themeCount: 0, mapColour: 'theme', data: {papers, limits: {no_abstract: 0}}, ...extra};
  const html = NN.render(state, detail => { actions.push(detail); return `data-index="${actions.length - 1}" tabindex="0" role="button"`; });
  return {html, actions, state};
}

test('terms: stop words end a phrase, plurals fold, a keyword is one term only when no word is lost', () => {
  const terms = [];
  core.eachTerm('Effects of sleep spindles, and memory.', term => terms.push(term));
  assert.deepEqual(terms, ['sleep', 'spindle', 'sleep spindle', 'memory']);
  assert.equal(core.phraseOf('Sleep Deprivation'), 'sleep deprivation');
  assert.equal(core.phraseOf('effect size'), '');
  assert.equal(core.tidy('<jats:p>Abstract: Sleep &amp; memory, p < 0.05.</jats:p>'), 'Sleep & memory, p < 0.05.');
  assert.equal(core.tidy('Δ<sup>9</sup>-THC and <i>N</i>-methyl in H<sub>2</sub>O<jats:p>Next</jats:p>'), 'Δ9-THC and N-methyl in H2O Next');
  assert.deepEqual(core.sentences('Background: Sleep helps, e.g. in rats. It was shown by J. Smith in 2020! Is it so?'),
    ['Sleep helps, e.g. in rats.', 'It was shown by J. Smith in 2020!', 'Is it so?']);
});

test('real libraries: file names, both spellings, joined highlights, one very old paper and markup in titles', async () => {
  // A title that is a file name ("A book (z-lib.org).pdf") must not produce a theme called "pdf".
  const terms = [];
  core.eachTerm('Python for neuroscience (z-lib.org).pdf', (term, raw) => { if (raw !== null) terms.push(term); });
  assert.deepEqual(terms, ['python', 'neuroscience']);
  // British and American spellings are one term, shown in the spelling most used.
  const keys = [];
  core.eachTerm('Behaviour, behaviors, signalling; tumour organisation was analysed in the fibre centre. Exercise noise rises.', (term, raw) => { if (raw !== null) keys.push(term); });
  assert.deepEqual(keys, ['behavior', 'behavior', 'signaling', 'tumor', 'organization', 'fiber', 'center', 'exercize', 'noise', 'rise']);
  const mixed = core.read([
    {title: 'Behaviour of rats', abstract: '', keywords: []}, {title: 'Rat behavior', abstract: '', keywords: []}, {title: 'Behavior in rats', abstract: '', keywords: []},
  ]);
  assert.deepEqual(mixed.labels.slice().sort(), ['behavior', 'rats']);
  // A phrase is shown as titles write it most often, not word by word ("animals model" would join the most
  // frequent form of each word), and markup in a title is not a word.
  const shown = core.read([
    {title: 'Animal models of <i>REM</i> sleep', abstract: 'Animals sleep.', keywords: []}, {title: 'An animal model of REM sleep', abstract: 'Animals sleep. Animals rest.', keywords: []},
    {title: 'Animal models and REM sleep', abstract: 'Animals sleep, animals rest.', keywords: []},
  ]).labels;
  assert.ok(shown.includes('animal models') && shown.includes('REM sleep') && shown.includes('animals'), shown.join(' | '));
  // Highlights joined by ".," are separate sentences, and the comma is not quoted.
  assert.deepEqual(core.sentences('Arousal falls during sleep., Memory improves after it. As shown by Smith et al., sleep helps.'),
    ['Arousal falls during sleep.', 'Memory improves after it.', 'As shown by Smith et al., sleep helps.']);
  // One paper dated 1860: the year strips start at the bulk of the selection and say so.
  const aged = papers.map((paper, i) => i ? paper : {...paper, year: 1860});
  const {html} = draw('synthesis', {data: {papers: aged, limits: {no_abstract: 0}}});
  assert.match(html, /<span>≤(19|20)\d\d<\/span>/);
  assert.doesNotMatch(html, /<span>1860<\/span>/);
  assert.match(draw('map', {mapColour: 'year', data: {papers: aged, limits: {no_abstract: 0}}}).html, /nn-yearkey"><span>≤/);
  // Markup stored in a title (<i>, <sub>) is not printed by the views; the CSV keeps the stored title.
  const marked = papers.map(paper => ({...paper, title: `<i>${paper.title}</i> in H<sub>2</sub>O`}));
  await NN.prepare(marked);
  const state = kind => ({data: {papers: marked, limits: {no_abstract: 0}}, kind});
  assert.doesNotMatch(['map', 'synthesis', 'guide'].map(kind => draw(kind, state(kind)).html).join(''), /&lt;\/?(i|sub)&gt;/);
  assert.match(JSON.stringify(NN.csv({...state('guide'), themeCount: 0, mapColour: 'theme'})), /<i>/);
});

test('the same selection always gives the same model', () => {
  const again = core.build(papers);
  assert.deepEqual(Array.from(again.xy), Array.from(model.xy));
  assert.deepEqual(Array.from(again.Z.slice(0, 64)), Array.from(model.Z.slice(0, 64)));
  assert.equal(NN.signature(papers), NN.signature(papers.map(paper => ({...paper}))));
  assert.notEqual(NN.signature(papers), NN.signature([{...papers[0], title: 'Another title'}, ...papers.slice(1)]));
  assert.equal(NN.cached(papers), model);
});

test('training lowers the error and keeps the weights of the best pass on the terms set aside', () => {
  const {loss, checks, passes, ran} = model.training;
  assert.ok(ran >= CONFIG.minPasses && ran <= CONFIG.maxPasses);
  assert.ok(loss.at(-1) < loss[0]);
  assert.equal(checks.length, ran);
  assert.equal(Math.min(...checks.slice(CONFIG.minPasses - 1)), checks[passes - 1]);
});

test('every paper is placed inside the map and belongs to one theme', () => {
  assert.equal(model.placed, papers.length);
  for (const value of model.xy) assert.ok(value >= 0 && value <= 1);
  assert.ok(grouping.k >= 3 && grouping.k <= core.MAX_THEMES);
  assert.equal(grouping.list.reduce((sum, theme) => sum + theme.size, 0), papers.length);
  assert.deepEqual(grouping.list.map(theme => theme.size), grouping.list.map(theme => theme.size).sort((a, b) => b - a));
  for (const theme of grouping.list) assert.ok(theme.name && theme.terms.length);
});

test('neighbours: papers that share a keyword are found well above chance', () => {
  const held = core.build(papers, {keywords: false}), k = held.near.k;
  const labels = papers.map(paper => new Set((paper.keywords || []).map(key)));
  const shares = (i, j) => [...labels[i]].some(label => labels[j].has(label));
  let hits = 0, chance = 0;
  for (let i = 0; i < papers.length; i++) {
    for (let n = 0; n < k; n++) if (shares(i, held.near.index[i * k + n])) hits++;
    for (let j = 0; j < papers.length; j++) if (j !== i && shares(i, j)) chance++;
  }
  const found = hits / (papers.length * k), random = chance / (papers.length * (papers.length - 1));
  assert.ok(found > 0.7, `precision ${found.toFixed(3)}`);
  assert.ok(found > random + 0.15, `precision ${found.toFixed(3)} against chance ${random.toFixed(3)}`);
});

test('synthesis quotes sentences exactly as the abstracts have them, one per paper', () => {
  const digest = core.digest(model, grouping, papers, 3);
  assert.equal(digest.length, grouping.k);
  assert.ok(digest.flat().length >= grouping.k);
  digest.forEach((quotes, c) => {
    assert.equal(new Set(quotes.map(quote => quote.paper)).size, quotes.length);
    for (const quote of quotes) {
      assert.ok(core.tidy(papers[quote.paper].abstract).includes(quote.text), quote.text);
      assert.equal(grouping.of[quote.paper], c);
    }
  });
});

test('hidden links: the two concepts never share a paper and are joined by concepts that meet both', async () => {
  const found = core.links(model, grouping);
  assert.ok(found.pairs.length >= 10);
  const has = (paper, label) => core.termsOf(paper).has(label);
  for (const pair of found.pairs) {
    const a = found.concepts[pair.a], b = found.concepts[pair.b];
    assert.ok(!a.papers.some(i => b.papers.includes(i)), `${a.label} / ${b.label}`);
    assert.ok(!papers.some(paper => has(paper, model.corpus.terms[a.term]) && has(paper, model.corpus.terms[b.term])));
    assert.ok(pair.bridges.length && pair.score >= 0 && pair.score <= 1);
    for (const bridge of pair.bridges) {
      const via = found.concepts[bridge.c].papers;
      assert.ok(via.some(i => a.papers.includes(i)) && via.some(i => b.papers.includes(i)));
    }
  }
  assert.deepEqual(found.pairs.map(pair => pair.raw), found.pairs.map(pair => pair.raw).sort((x, y) => y - x));
  // Two phrases cut from one longer name ("ventral tegmental", "tegmental area") are one concept, not two.
  // (Without keywords the concepts are the phrases of the titles; 15 titles get the same three-word name.)
  const named = papers.map((paper, i) => ({...paper, keywords: [], title: (i < 15 ? 'Ventral tegmental area and ' : '') + paper.title}));
  const other = await NN.prepare(named);
  const names = core.links(other, core.themes(other)).concepts.map(concept => concept.label);
  assert.equal(names.filter(name => name.includes('tegmental')).length, 1, names.join(' | '));
  const uses = new Map();
  for (const pair of found.pairs) for (const end of [pair.a, pair.b]) uses.set(end, (uses.get(end) || 0) + 1);
  assert.ok(Math.max(...uses.values()) <= 3);
});

test('reading guide: one stop per theme, each the most typical paper of its theme', () => {
  const tour = core.guide(model, grouping, papers);
  assert.deepEqual(tour.route.map(stop => stop.theme).sort((a, b) => a - b), grouping.list.map(theme => theme.index));
  assert.equal(tour.route[0].theme, 0);
  for (const stop of tour.route) assert.equal(stop.paper, grouping.list[stop.theme].members[0]);
  for (const stop of tour.bridges) assert.ok(stop.other !== stop.theme && grouping.of[stop.paper] === stop.theme);
  assert.ok(tour.apart.length && tour.latest.every(stop => Number(papers[stop.paper].year) === stop.year));
});

test('the four views draw the selection and open the right papers', () => {
  const map = draw('map');
  assert.equal((map.html.match(/class="nn-dot"/g) || []).length, papers.length);
  assert.equal((map.html.match(/class="nn-tag"/g) || []).length, grouping.k);
  assert.ok(map.html.includes('<svg class="rs-plot'));
  assert.ok(!map.html.includes('NaN') && !map.html.includes('undefined'));
  const dot = map.actions.find(action => action.label === papers[0].title);
  assert.equal(dot.items[0], papers[0]);
  assert.equal(dot.items.length, 1 + NN.VIEW.nearest);
  assert.ok(draw('map', {mapColour: 'year'}).html.includes('nn-yearkey'));

  const fewer = draw('map', {themeCount: 4});
  assert.equal((fewer.html.match(/class="nn-tag"/g) || []).length, 4);
  assert.ok(fewer.html.includes('4 themes'));

  const synthesis = draw('synthesis');
  assert.equal((synthesis.html.match(/nn-card"/g) || []).length, grouping.k);
  const quote = synthesis.actions.find(action => action.description.startsWith('Sentence quoted'));
  assert.equal(quote.items.length, 1);
  assert.ok(core.tidy(quote.items[0].abstract).includes(quote.description.slice(quote.description.indexOf('“') + 1, -1)));

  const gaps = draw('gaps');
  assert.equal((gaps.html.match(/class="nn-pair"/g) || []).length, NN.VIEW.pairs);
  assert.ok(gaps.html.includes('never together') && gaps.actions.some(action => action.label.includes(' × ') && action.items.length));

  const guide = draw('guide');
  assert.equal((guide.html.match(/class="nn-stop"/g) || []).length, grouping.k);
  assert.ok(guide.html.includes('nn-route') && !guide.html.includes('NaN'));
  for (const view of [synthesis, gaps, guide]) assert.ok(!view.html.includes('undefined'));
});

test('tables: one row per paper on the map, quoted sentences, pairs and reading roles', () => {
  const rows = kind => NN.csv(draw(kind).state);
  const map = rows('map');
  assert.equal(map.length, papers.length + 1);
  assert.deepEqual(map[0].slice(0, 5), ['paper_id', 'title', 'year', 'theme', 'theme_name']);
  assert.ok(rows('synthesis').some(row => row[4] === 'quoted sentence'));
  assert.equal(rows('gaps').length, NN.VIEW.pairs + 1);
  assert.ok(rows('gaps').slice(1).every(row => row[7] === 0));
  assert.deepEqual([...new Set(rows('guide').slice(1).map(row => row[0]))], ['start here', 'bridge', 'stands apart', 'latest in the core']);
});

test('a selection too small for a network says so instead of drawing', async () => {
  const few = papers.slice(0, 5);
  const small = await NN.prepare(few);
  assert.deepEqual([small.ready, small.reason], [false, 'few']);
  for (const kind of NN.kinds) {
    const html = NN.render({kind, themeCount: 0, data: {papers: few}}, () => '');
    assert.ok(html.includes('rh-panel') && html.includes('Too little text'));
  }
  const waiting = NN.render({kind: 'map', themeCount: 0, data: {papers: papers.slice(0, 40)}}, () => '');
  assert.ok(waiting.includes('nn-progress') && waiting.includes('rh-panel'));
});
