// Benchmark S, measurement part: the neural insights of 2.15.0 against 2.14.0 and against plain term matching.
//
// Three questions.
//   A. Does the network find the right neighbours of a paper?  (precision of the 10 nearest papers)
//      The keywords of every paper are hidden from all methods and used as the answer key: a
//      neighbour is right when it shares at least one keyword with the paper. On a private library
//      the collections are a second answer key. Methods, all on the same papers:
//        previous  "Similar papers" of 2.14.0 (research.js nearest, title words)
//        tfidf     shared rare terms of title and abstract (TF-IDF cosine), no network
//        network   cosine of the paper vectors of the network alone
//        blend     what 2.15.0 ships for "nearest papers": half network, half tfidf
//        smoothed  the vectors the map and the themes use (network vectors after one step of
//                  averaging over the blend's neighbours)
//   B. Is it fast?  build() and the four views' computations, timed at several selection sizes.
//   C. Do hidden links mean anything?  The network is trained on the older papers only; a hidden
//      link is right when its two concepts appear together in a later paper. Rankings compared:
//        shipped        ln(papers of A x papers of C) + 4 x closeness of their papers in the network's space
//        closeness      the closeness alone
//        popularity     papers of A x papers of C (no network)
//        bridges        number of concepts met with both A and C (no network)
//        network_guess  the network's direct answer for C when shown A (first design, rejected)
//      The weight 4 of the shipped ranking was chosen on these same corpora (see the README).
//
// The public sample (pages/sample.json) is always measured. A private library can be added with
// --private <file.json> (a read-only export written by benchmarks/export_library_text.py:
// [{title, abstract, keywords, tags, year, collections}]; keywords are what the app gives the network):
// only numbers are written for it, never a title, a keyword or an id.
//
// Usage:  node benchmarks/neural_insights_eval.mjs [--private <file.json>]
// Output: benchmarks/results/S_neighbours_per_paper.csv, S_neighbours_seeds.csv, S_speed_runs.csv,
//         S_links_candidates.csv, S_links_shown.csv   (the plots and statistics: benchmark_neural_insights.py)
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

// ======================================================================================
// Parameters (edit here)
// ======================================================================================
const TOP = 10;                         // A: neighbours judged per paper
const EXTRA_SEEDS = 4;                  // A: other training seeds, to see how much the result moves
const PRIVATE_SIZES = [500, 2000];      // A, B: first N papers of the private library
const REPEATS = 5;                      // B: timed runs per size
const TRAIN_SHARE = 0.7;                // C: share of the dated papers the network may see (the oldest)
const MIN_POOL = 20;                    // A: fewest papers with an answer key for a comparison

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'benchmarks', 'results');
await import('../doi_hunter_web/static/js/research.js');
await import('../doi_hunter_web/static/js/neural.js');
const {core, CONFIG} = globalThis.ReviewNeural;
const previous = globalThis.ReviewResearch.nearest;

const key = text => String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');
const mean = list => list.reduce((sum, value) => sum + value, 0) / (list.length || 1);
const csv = rows => rows.map(row => row.map(cell => /[",\n]/.test(String(cell)) ? '"' + String(cell).replace(/"/g, '""') + '"' : cell).join(',')).join('\n') + '\n';

// ---- The corpora ----
const at = process.argv.indexOf('--private');
const corpora = [{name: 'sample', open: true, papers: JSON.parse(readFileSync(join(root, 'pages', 'sample.json'), 'utf8'))}];
if (!Array.isArray(corpora[0].papers)) corpora[0].papers = corpora[0].papers.items || corpora[0].papers.papers;
if (at > 0) {
  const loaded = JSON.parse(readFileSync(process.argv[at + 1], 'utf8'));
  const papers = Array.isArray(loaded) ? loaded : loaded.papers;
  for (const size of PRIVATE_SIZES) if (papers.length >= size) corpora.push({name: 'library-' + size, open: false, papers: papers.slice(0, size)});
}

// ======================================================================================
// A. Neighbours
// ======================================================================================
const perPaper = [['corpus', 'papers', 'answer_key', 'paper', 'method', 'precision_at_' + TOP]];
const perSeed = [['corpus', 'answer_key', 'seed', 'method', 'mean_precision_at_' + TOP]];

/** Precision of the TOP best-scored papers of the pool for each paper of the pool. */
function precision(pool, labels, score) {
  return pool.map((i, a) => {
    const ranked = pool.map((j, b) => [b === a ? -Infinity : score(a, b, i, j), j])
      .sort((x, y) => y[0] - x[0] || x[1] - y[1]).slice(0, TOP);
    return ranked.filter(([value, j]) => value > -Infinity && [...labels[i]].some(label => labels[j].has(label))).length / TOP;
  });
}

for (const {name, papers} of corpora) {
  // Answer key: the keywords, plus the user's own tags of a private library (the app never gives tags to the network).
  // The key is named after what it holds: a library without keywords is judged by its owner's tags.
  const hasKeywords = papers.some(p => p.keywords?.length), hasTags = papers.some(p => p.tags?.length);
  const answers = {[hasKeywords && hasTags ? 'keywords+tags' : hasTags ? 'tags' : 'keywords']:
    papers.map(p => new Set([...(p.keywords || []), ...(p.tags || [])].map(key).filter(Boolean)))};
  if (papers.some(p => p.collections?.length)) answers.collections = papers.map(p => new Set(p.collections || []));
  const corpus = core.read(papers, {keywords: false});      // keywords hidden from every method
  const hidden = papers.map(p => ({...p, keywords: []}));
  // tfidf: each paper's weights scaled to length 1.
  const rows = Array.from({length: corpus.N}, (_, d) => {
    let norm = 0;
    const row = new Map();
    for (let p = corpus.ptr[d]; p < corpus.ptr[d + 1]; p++) norm += corpus.weight[p] ** 2;
    norm = Math.sqrt(norm) || 1;
    for (let p = corpus.ptr[d]; p < corpus.ptr[d + 1]; p++) row.set(corpus.term[p], corpus.weight[p] / norm);
    return row;
  });
  const tfidf = (i, j) => {
    const [small, large] = rows[i].size < rows[j].size ? [rows[i], rows[j]] : [rows[j], rows[i]];
    let sum = 0;
    for (const [term, weight] of small) { const other = large.get(term); if (other) sum += weight * other; }
    return sum;
  };
  for (const [answer, labels] of Object.entries(answers)) {
    const pool = [...labels.keys()].filter(i => labels[i].size);
    if (pool.length < MIN_POOL) continue;
    const place = new Map(pool.map((i, a) => [i, a]));
    const shared = pool.map(i => pool.map(j => tfidf(i, j)));
    // previous: scores of 2.14.0's "Similar papers" (title words); papers it does not list score nothing.
    const before = pool.map(i => {
      const row = new Float64Array(pool.length).fill(-Infinity);
      for (const match of previous(hidden, i, 'titles')) if (place.has(match.index)) row[place.get(match.index)] = match.score;
      return row;
    });
    for (let s = 0; s <= EXTRA_SEEDS; s++) {
      const config = {...CONFIG, seed: CONFIG.seed + s};
      const net = core.train(corpus, config);
      const raw = core.embed(corpus, net.E, config.dim);
      const Z = core.smooth(raw, core.neighbours(corpus, raw, config), corpus.N, config);
      const cosine = vectors => (a, b, i, j) => { let v = 0; for (let u = 0; u < config.dim; u++) v += vectors[i * config.dim + u] * vectors[j * config.dim + u]; return v; };
      const methods = {
        previous: (a, b) => before[a][b],
        tfidf: (a, b) => shared[a][b],
        network: cosine(raw),
        blend: (a, b, i, j) => config.blend * cosine(raw)(a, b, i, j) + (1 - config.blend) * shared[a][b],
        smoothed: cosine(Z),
      };
      for (const [method, score] of Object.entries(methods)) {
        if (s && (method === 'previous' || method === 'tfidf')) continue;   // no training involved
        const values = precision(pool, labels, score);
        perSeed.push([name, answer, config.seed, method, mean(values).toFixed(4)]);
        if (!s) values.forEach((value, n) => perPaper.push([name, papers.length, answer, n, method, value]));
        if (!s) console.log(`A ${name} ${answer} (${pool.length} papers) ${method}: ${mean(values).toFixed(3)}`);
      }
    }
  }
}

// ======================================================================================
// B. Speed
// ======================================================================================
const speed = [['corpus', 'papers', 'terms', 'run', 'read_ms', 'train_ms', 'map_ms', 'themes_ms', 'digest_ms', 'links_ms', 'guide_ms', 'total_ms', 'passes']];
for (const {name, papers} of corpora) {
  for (let run = 0; run <= REPEATS; run++) {              // run 0 warms the engine up and is not kept
    const clock = performance.now();
    const model = core.build(papers);
    const t1 = performance.now(), grouping = core.themes(model);
    const t2 = performance.now(); core.digest(model, grouping, papers, 3);
    const t3 = performance.now(); core.links(model, grouping);
    const t4 = performance.now(); core.guide(model, grouping, papers);
    const t5 = performance.now();
    if (!run) continue;
    speed.push([name, papers.length, model.V, run, model.ms.read, model.ms.train, model.ms.map, t2 - t1, t3 - t2, t4 - t3, t5 - t4, t5 - clock, model.training.ran]
      .map(value => typeof value === 'number' && !Number.isInteger(value) ? value.toFixed(1) : value));
  }
  const kept = speed.filter(row => row[0] === name);
  console.log(`B ${name} (${papers.length} papers): total ${mean(kept.map(row => Number(row[11]))).toFixed(0)} ms, training ${mean(kept.map(row => Number(row[5]))).toFixed(0)} ms`);
}

// ======================================================================================
// C. Hidden links, judged by later papers
// ======================================================================================
const candidates = [['corpus', 'train_papers', 'test_papers', 'last_train_year', 'concept_a', 'concept_b', 'together_later', 'across_themes',
  'shipped', 'closeness', 'network_guess', 'bridges', 'bridge_strength', 'popularity']];
const shown = [['corpus', 'rank', 'concept_a', 'concept_b', 'together_later', 'across_themes']];
for (const {name, open, papers} of corpora) {
  const dated = papers.filter(paper => Number(paper.year));
  const years = dated.map(paper => Number(paper.year)).sort((a, b) => a - b);
  const last = years[Math.floor(TRAIN_SHARE * years.length) - 1];       // the network sees papers up to this year
  const train = dated.filter(paper => Number(paper.year) <= last), test = dated.filter(paper => Number(paper.year) > last);
  if (train.length < 60 || test.length < 20) { console.log(`C ${name}: too few dated papers (${train.length} + ${test.length})`); continue; }
  const model = core.build(train);
  const grouping = core.themes(model);
  const found = core.links(model, grouping, {...CONFIG, keepAll: true});
  const M = found.M, slot = new Map(found.concepts.map((concept, m) => [model.corpus.terms[concept.term], m]));
  const later = new Set();                                               // pairs of concepts met together after the cut
  for (const paper of test) {
    const present = [...core.termsOf(paper).keys()].map(term => slot.get(term)).filter(m => m !== undefined);
    for (const a of present) for (const b of present) if (a < b) later.add(a * M + b);
  }
  const D = model.dim, E = model.E, O = model.O;
  // The network's direct guess: shown term a alone, how strongly does it answer term b (mean of both directions).
  const guess = (a, b) => {
    let ab = 0, ba = 0;
    for (let u = 0; u < D; u++) { ab += E[a * D + u] * O[b * D + u]; ba += E[b * D + u] * O[a * D + u]; }
    return 0.5 * (1 / (1 + Math.exp(-ab)) + 1 / (1 + Math.exp(-ba)));
  };
  const label = m => open ? found.concepts[m].label : 'c' + m;
  let hits = 0;
  for (const pair of found.ranked) {
    const {a, b} = pair, positive = later.has(a * M + b) ? 1 : 0;
    hits += positive;
    let strength = 0;
    for (let c = 0; c < M; c++) strength += Math.min(found.together[a * M + c], found.together[b * M + c]);
    candidates.push([name, train.length, test.length, last, label(a), label(b), positive,
      found.concepts[a].theme !== found.concepts[b].theme ? 1 : 0, pair.raw.toFixed(5), pair.close.toFixed(4),
      guess(found.concepts[a].term, found.concepts[b].term).toFixed(5), pair.bridgeCount, strength,
      found.concepts[a].papers.length * found.concepts[b].papers.length]);
  }
  found.pairs.forEach((pair, rank) => shown.push([name, rank + 1, label(pair.a), label(pair.b), later.has(pair.a * M + pair.b) ? 1 : 0,
    found.concepts[pair.a].theme !== found.concepts[pair.b].theme ? 1 : 0]));
  const listed = found.pairs.filter(pair => later.has(pair.a * M + pair.b)).length;
  console.log(`C ${name}: trained on ${train.length} papers up to ${last}, judged on ${test.length} later papers; ` +
    `${found.ranked.length} candidate pairs, ${hits} met later (${(100 * hits / found.ranked.length).toFixed(1)}%); ` +
    `shown list: ${listed}/${found.pairs.length} met later (${(100 * listed / found.pairs.length).toFixed(0)}%)`);
}

mkdirSync(out, {recursive: true});
writeFileSync(join(out, 'S_neighbours_per_paper.csv'), csv(perPaper));
writeFileSync(join(out, 'S_neighbours_seeds.csv'), csv(perSeed));
writeFileSync(join(out, 'S_speed_runs.csv'), csv(speed));
writeFileSync(join(out, 'S_links_candidates.csv'), csv(candidates));
writeFileSync(join(out, 'S_links_shown.csv'), csv(shown));
console.log('written to', out);
