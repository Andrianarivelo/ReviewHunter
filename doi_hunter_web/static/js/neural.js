/*
 * Neural insights: one small neural network, trained on the selected papers, feeds four views.
 *
 *   Knowledge map   where each paper sits among the others (papers that talk alike sit together)
 *   Synthesis       the themes of the selection, each with its own words and its most typical sentences
 *   Hidden links    pairs of concepts the network expects together that no selected paper combines
 *   Reading guide   where to start, which papers join two themes, which stand apart
 *
 * The network (see train below) reads the title, keywords and abstract of each paper. It is shown
 * part of a paper's terms and learns to predict the terms that were hidden. What it learns is a
 * vector of DIM numbers per term and, by averaging, per paper. Everything runs on this device, on
 * the selection only: no model is downloaded and no text leaves the page. A fixed seed makes the
 * same selection give the same result every time.
 *
 * This file is loaded three ways: as a page script (views + model), as a Web Worker (model only,
 * so that training never freezes the page) and by Node for the tests and the benchmark.
 */
(() => {
  'use strict';

  // ======================================================================================
  // Parameters (edit here)
  // ======================================================================================
  const CONFIG = {
    dim: 32,                 // numbers per term and per paper (units of the hidden layer)
    minPapers: 12,           // fewer papers than this: too little text to learn from
    maxVocabulary: 4000,     // most terms the network may know
    maxPhrases: 1500,        // most two-word phrases added to the vocabulary
    titleWeight: 3,          // a title word counts this many times
    keywordWeight: 3,        // a keyword counts this many times
    abstractChars: 2400,     // characters of abstract read per paper
    keep: 0.6,               // share of a paper's terms shown to the network at each step
    negatives: 5,            // wrong answers shown for each right one
    budget: 6e5,             // term predictions planned for training (sets the number of passes)
    minPasses: 8,            // passes over the papers: at least
    maxPasses: 24,           // ... and at most (more passes learn the selection by heart, see benchmark S)
    patience: 3,             // stop after this many passes without progress on the terms set aside
    rate: 0.08,              // learning rate at the start
    rateEnd: 0.008,          // learning rate at the end
    neighbours: 12,          // nearest papers kept per paper
    blend: 0.5,              // share of the network in "nearest papers" (the rest is shared rare terms, TF-IDF)
    smooth: 1,               // how much each paper's vector takes from its nearest papers (0 = nothing)
    layoutPasses: 220,       // passes of the map layout (fewer above 500 papers)
    layoutRepels: 4,         // random papers pushed away for each pair pulled together
    maxConcepts: 140,        // concepts considered for hidden links
    conceptShare: 0.3,       // a concept held by a larger share of the papers is too broad to name a gap
    enoughKeywords: 60,      // with this many keyword concepts, phrases from titles are not needed
    listedLinks: 14,         // hidden links listed (the list judged against later papers in benchmark S)
    sameConcept: 0.7,        // two phrases that share a word and this share of their papers are one concept
    linkCloseness: 4,        // hidden links: weight of closeness on the map against the number of papers (benchmark S)
    seed: 20261218,          // start of every random draw: same selection, same result
  };

  // Words that say nothing about a topic: grammar, and the common wording of abstracts.
  const STOP = new Set(('a about above after again against all almost also although always am among an and any are as at ' +
    'be became because become been before being below between both but by can cannot could did do does doing done down due during ' +
    'each either et al etc ever few for from further had has have having he her here hers him his how however i if in into is it ' +
    'its itself just least less may might more most much must my no nor not of off often on once only or other our ours out over ' +
    'own per rather same she should since so some such than that the their theirs them then there these they this those through ' +
    'thus to too toward towards under until up upon us very was we were what when where whereas whether which while who whom ' +
    'whose why will with within without would yet you your ' +
    'study studies studied using used use uses analysis analyses analyzed analysed result results conclusion conclusions ' +
    'background objective objectives aim aims aimed method methods purpose introduction finding findings found show shows showed ' +
    'shown suggest suggests suggested suggesting demonstrate demonstrated demonstrates report reported reports observed investigate ' +
    'investigated examined examine evaluate evaluated assessed assess based associated association compared comparison respectively ' +
    'significantly significant including included include present presented paper article data new novel one two three four five ' +
    'six first second third high higher low lower increased decreased increase decrease increases decreases effect effects role ' +
    'important previous previously recent recently well known potential potentially different various several many here therefore ' +
    'moreover furthermore total overall common commonly general particular particularly possible provide provides provided across ' +
    'whether among versus vs via may can could remain remains remained unclear understood understanding little much many better ' +
    'best further need needed needs future current currently work review overview evidence research revealed reveal reveals ' +
    'indicate indicates indicated indicating addition additionally importantly finally together following followed respectively ' +
    'copyright rights reserved elsevier wiley springer authors author published license abstract keywords doi http https www ' +
    // leftovers of file names and addresses in titles ("A book (z-lib.org).pdf")
    'pdf epub djvu mobi docx z-lib zlib libgen org com html htm').split(' '));

  // ======================================================================================
  // Small tools
  // ======================================================================================

  /** Seeded random numbers in [0, 1) (mulberry32): the same seed always gives the same draws. */
  function random(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Lower case, one spelling, single spaces. */
  const clean = value => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();

  /** An abstract as plain text: markup and entities removed, a leading "Abstract" label dropped. */
  const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '};
  const INLINE = /<\/?(?:[a-z]+:)?(?:i|b|em|strong|sub|sup|scp|sc|u|span|italic|bold|underline|smallcaps|monospace)(?:\s[^<>]*)?\/?>/gi;
  function tidy(text) {
    // Markup inside a word leaves no gap ("H<sub>2</sub>O" is "H2O"); any other tag separates words.
    return clean(String(text ?? '').replace(INLINE, '').replace(/<\/?[a-zA-Z][a-zA-Z0-9:._-]*(?:\s[^<>]*)?\/?>/g, ' ')
      .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name) => ENTITIES[name])
      .replace(/&#(\d{2,5});/g, (_, code) => String.fromCharCode(Number(code))))
      .replace(/^(?:abstract|summary)\b[\s:.\u2013-]*/i, '');
  }

  /**
   * British spelling written the American way, so that "behaviour" and "behavior" are one term. Without
   * this, a concept spelt one way can never share a paper with a concept spelt the other way, and
   * Hidden links reports the two as never combined ("signaling" and "behaviour" on a real library).
   * The result is only a key: the views show each word in the spelling most used in the selection.
   * The rules are stems and endings, not a dictionary: a word that is not British can get a key that
   * is not a word ("exercise" gives "exercize"), which changes nothing since no other word has that key.
   */
  const AMERICAN = [
    [/^(behavi|tum|col|fav|flav|neighb|lab|od|hum|vig|rum|harb|hon|arm)our/, '$1or'],                    // behaviour, tumour, colour
    [/^(signal|model|label|travel|channel|counsel|cancel|level|fuel|tunnel)l(ing|ed|er|ers)$/, '$1$2'],  // signalling, modelling
    [/([a-z]{3})is(e|ed|es|ing|er|ers|ation|ations|ational)$/, '$1iz$2'],                                // organisation, optimised
    [/([a-z]{3})ys(e|ed|es|ing)$/, '$1yz$2'],                                                            // analyse, catalysed
    [/aemi/, 'emi'], [/haem/, 'hem'], [/anaesth/, 'anesth'], [/paed/, 'ped'], [/aetio/, 'etio'], [/foet/, 'fet'],
    [/^oe(dema|strogen|strus|sophag)/, 'e$1'], [/sulph/, 'sulf'],                                        // oedema, sulphate
    [/^(cent|fib|lit|theat)re(s?)$/, '$1er$2'], [/^(anal|catal|dial)ogue(s?)$/, '$1og$2'],               // centre, analogue
    [/^grey/, 'gray'], [/^programme(s?)$/, 'program$1'], [/^ageing$/, 'aging'],
  ];
  const american = word => { for (const [from, to] of AMERICAN) word = word.replace(from, to); return word; };

  /** A plural folded onto its singular ("receptors" is "receptor"). */
  function singular(word) {
    if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
    if (word.length > 4 && word.endsWith('sses')) return word.slice(0, -2);
    if (word.length > 3 && word.endsWith('s') && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
    return word;
  }

  /**
   * One key per word: American spelling, then singular. Keys are remembered, because the same few
   * thousand words come back hundreds of thousands of times while a selection is read.
   */
  const KEYS = new Map();
  function fold(word) {
    let key = KEYS.get(word);
    if (key === undefined) {
      if (KEYS.size > 200000) KEYS.clear();              // a worker can live through many selections
      KEYS.set(word, key = singular(american(word)));
    }
    return key;
  }

  /**
   * Split a text into terms: single words and the two-word phrases they form.
   * A stop word, a number alone or punctuation ends a phrase.
   * @param {string} text
   * @param {(term:string, raw:string|null, phrase?:string) => void} emit raw is the word as written
   *   (null for a phrase, whose two words as written come third)
   */
  function eachTerm(text, emit) {
    // Punctuation separates pieces: a phrase never crosses a comma, a bracket or a full stop.
    for (const piece of clean(text).split(/[^\p{L}\p{N}\s'’\-]+/u)) {
      let previous = null, before = '';              // the word before: its key and how it is written
      for (const raw of piece.split(/\s+/)) {
        const bare = raw.replace(/^['’\-]+|['’\-]+$/g, '');
        const lower = bare.toLowerCase();
        if (bare.length < 3 || STOP.has(lower) || !/\p{L}/u.test(bare)) { previous = null; continue; }
        const word = fold(lower);
        if (STOP.has(word)) { previous = null; continue; }
        emit(word, bare);
        if (previous) emit(previous + ' ' + word, null, before + ' ' + bare);
        previous = word; before = bare;
      }
    }
  }

  /**
   * A keyword as one term: its words folded and joined ("Sleep Deprivation" -> "sleep deprivation").
   * Empty when a word of the keyword is not a term ("effect size" must not become "size") or when
   * it is longer than four words.
   */
  function phraseOf(keyword) {
    const words = [];
    eachTerm(keyword, (term, raw) => { if (raw !== null) words.push(term); });
    const written = clean(keyword).split(/[^\p{L}\p{N}'’\-]+/u).filter(Boolean).length;
    return words.length === written && words.length >= 1 && words.length <= 4 ? words.join(' ') : '';
  }

  // ======================================================================================
  // 1. Text -> vocabulary -> one weighted list of terms per paper
  // ======================================================================================

  /**
   * The terms of one paper with their weighted counts: title, abstract and, unless left out, keywords.
   * @param {(term:string, raw:string) => void} note called with each word as written (optional)
   * @param {Set<string>} fromKeyword collects the keywords met, as terms (optional)
   * @returns {Map<string, number>} term -> weighted count
   */
  function termsOf(paper, config = CONFIG, useKeywords = true, note = null, fromKeyword = null) {
    const tally = new Map();
    const add = (term, weight) => tally.set(term, (tally.get(term) || 0) + weight);
    // `names`: titles and keywords also tell how a phrase is written ("animal models", not "animals model").
    const see = (weight, names = false) => (term, raw, phrase) => {
      add(term, weight);
      if (note && raw !== null) note(term, raw); else if (note && names && phrase) note(term, phrase);
    };
    eachTerm(tidy(paper.title), see(config.titleWeight, true));          // tidy: markup in a title is not a word
    eachTerm(tidy(paper.abstract).slice(0, config.abstractChars), see(1));
    if (useKeywords) for (const keyword of paper.keywords || []) {
      if (typeof keyword !== 'string') continue;
      eachTerm(keyword, see(config.keywordWeight, true));
      const phrase = phraseOf(keyword);
      if (!phrase) continue;
      fromKeyword?.add(phrase);
      if (phrase.includes(' ')) { add(phrase, config.keywordWeight); if (note) note(phrase, clean(keyword)); }
    }
    return tally;
  }

  /**
   * Read the papers and build what the network trains on.
   * @param {Array} papers [{id, title, abstract, keywords, year, ...}]
   * @param {object} options {keywords:false} leaves keywords out (used to score the network on them)
   * @returns {object} corpus: N papers, V terms (df papers each, keyword = chosen as a keyword by someone,
   *   titled = number of titles holding it), and per paper the ids and weights of its terms
   *   (ptr/term/weight are one long list cut at ptr[i]..ptr[i+1], weights of a paper sum to 1)
   */
  function read(papers, options = {}) {
    const config = {...CONFIG, ...options};
    const useKeywords = options.keywords !== false;
    const N = papers.length;
    const counts = [];                       // per paper: Map term -> weighted count
    const df = new Map();                    // term -> number of papers that contain it
    const written = new Map();               // word -> Map spelling -> count (to display it as people write it)
    const fromKeyword = new Set();           // terms that someone chose as a keyword
    const note = (term, raw) => {            // remember how each word is written
      let forms = written.get(term);
      if (!forms) written.set(term, forms = new Map());
      forms.set(raw, (forms.get(raw) || 0) + 1);
    };
    for (const paper of papers) {
      const tally = termsOf(paper, config, useKeywords, note, fromKeyword);
      for (const term of tally.keys()) df.set(term, (df.get(term) || 0) + 1);
      counts.push(tally);
    }

    // Keep terms seen in enough papers to learn from, but not in so many that they tell papers apart no more.
    const minDf = N < 400 ? 2 : 3;
    const maxDf = N < 20 ? N : Math.max(minDf + 1, Math.floor(N * 0.5));
    const cohesive = term => {             // a phrase must hold together: its words mostly come as a pair
      const [a, b] = [term.slice(0, term.lastIndexOf(' ')), term.slice(term.lastIndexOf(' ') + 1)];
      return fromKeyword.has(term) || df.get(term) >= 0.2 * Math.min(df.get(a) || Infinity, df.get(b) || Infinity);
    };
    const byFrequency = (a, b) => df.get(b) - df.get(a) || (a < b ? -1 : 1);
    const eligible = [...df.keys()].filter(term => df.get(term) >= minDf && df.get(term) <= maxDf);
    const phrases = eligible.filter(term => term.includes(' ') && cohesive(term)).sort(byFrequency).slice(0, config.maxPhrases);
    const words = eligible.filter(term => !term.includes(' ')).sort(byFrequency).slice(0, config.maxVocabulary - phrases.length);
    const terms = [...words, ...phrases].sort(byFrequency);
    const V = terms.length;
    const index = new Map(terms.map((term, i) => [term, i]));

    // How each word is written: an acronym keeps its capitals, an ordinary word is lower case.
    const spelling = word => {
      const forms = written.get(word);
      if (!forms) return word;
      let best = word, most = 0, lower = 0;
      for (const [form, n] of forms) {
        if (form === form.toLowerCase()) lower += n;
        if (n > most || (n === most && form < best)) { best = form; most = n; }
      }
      const capitals = (best.match(/\p{Lu}/gu) || []).length;
      if (capitals >= 2) return best;                              // REM, fMRI, GABA
      return capitals === 1 && !lower ? best : best.toLowerCase(); // Parkinson stays, Sleep becomes sleep
    };
    // A phrase is shown as titles and keywords write it most often; one met in abstracts only, word by word.
    const phrasing = term => {
      const forms = written.get(term);
      if (!forms) return term.split(' ').map(spelling).join(' ');
      const tally = new Map();                              // the phrase in lower case -> times written
      for (const [form, n] of forms) tally.set(form.toLowerCase(), (tally.get(form.toLowerCase()) || 0) + n);
      let best = '', most = 0;
      for (const [form, n] of tally) if (n > most || (n === most && form < best)) { best = form; most = n; }
      // Capitals as for single words: an acronym or a name keeps them (REM sleep, Parkinson disease).
      return best.split(' ').map(word => { const shown = spelling(fold(word)); return shown.toLowerCase() === word ? shown : word; }).join(' ');
    };
    const labels = terms.map(term => term.includes(' ') ? phrasing(term) : spelling(term));

    // One weighted list per paper: rare terms weigh more (inverse document frequency), repeats weigh a little more.
    const ptr = new Int32Array(N + 1);
    const idf = new Float32Array(V);
    for (let i = 0; i < V; i++) idf[i] = Math.log((N + 1) / (df.get(terms[i]) + 1)) + 1;
    const ids = [], weights = [];
    counts.forEach((tally, d) => {
      const start = ids.length;
      let sum = 0;
      for (const [term, count] of tally) {
        const i = index.get(term);
        if (i === undefined) continue;
        const w = (1 + Math.log(count)) * idf[i];
        ids.push(i); weights.push(w); sum += w;
      }
      for (let p = start; p < ids.length; p++) weights[p] /= sum;
      ptr[d + 1] = ids.length;
    });
    const frequency = new Int32Array(V);
    for (let i = 0; i < V; i++) frequency[i] = df.get(terms[i]);
    const keyword = new Uint8Array(V);
    for (let i = 0; i < V; i++) keyword[i] = fromKeyword.has(terms[i]) ? 1 : 0;
    const titled = new Int32Array(V);          // number of titles that hold each term
    for (const paper of papers) {
      const seen = new Set();
      eachTerm(paper.title, term => { const i = index.get(term); if (i !== undefined) seen.add(i); });
      for (const i of seen) titled[i]++;
    }
    return {N, V, terms, labels, idf, df: frequency, keyword, titled, ptr, term: Int32Array.from(ids), weight: Float32Array.from(weights)};
  }

  // ======================================================================================
  // 2. The network
  // ======================================================================================

  /**
   * Train the network on the corpus.
   *
   * Architecture (a shallow network, about 2 x V x DIM weights):
   *   input   the terms of one paper, part of them hidden at random (keep)
   *   hidden  DIM units: the weighted average of the input vectors E of the visible terms
   *   output  one sigmoid unit per term (vectors O): "does this paper contain this term?"
   * Learning: for each hidden term the right answer is pushed up and a few random wrong terms are
   * pushed down (negative sampling), by stochastic gradient descent with a falling learning rate.
   * Because the hidden terms must be guessed from the visible ones, terms used in the same kind of
   * paper end up with close vectors, and so do the papers. Training stops by itself (see check).
   *
   * @param {object} corpus from read()
   * @param {object} config CONFIG or an override
   * @param {(share:number) => void} onProgress called a few times with the share done (0..1)
   * @returns {{E:Float32Array, O:Float32Array, loss:number[], checks:number[], passes:number, ran:number}}
   *   loss: mean error per prediction after each pass (it should fall); checks: the same on the
   *   terms set aside; passes: the pass whose weights were kept; ran: passes actually run
   */
  function train(corpus, config = CONFIG, onProgress = null) {
    const {N, V, ptr, term, weight, df} = corpus, D = config.dim, K = config.negatives;
    const draw = random(config.seed);
    const E = new Float32Array(V * D), O = new Float32Array(V * D);
    // Starting point: each term starts from the papers it occurs in (every paper gets a random
    // signature of +1 and -1, a term sums the signatures of its papers), scaled to length 1.
    // Terms that share papers therefore start close: training refines this instead of starting from noise.
    const signature = new Float32Array(N * D);
    for (let i = 0; i < signature.length; i++) signature[i] = draw() < 0.5 ? -1 : 1;
    for (let d = 0; d < N; d++) for (let p = ptr[d]; p < ptr[d + 1]; p++) {
      const row = term[p] * D, a = weight[p];
      for (let k = 0; k < D; k++) E[row + k] += a * signature[d * D + k];
    }
    for (let i = 0; i < V; i++) {
      let length = 0;
      for (let k = 0; k < D; k++) length += E[i * D + k] ** 2;
      length = Math.sqrt(length) || 1;
      for (let k = 0; k < D; k++) E[i * D + k] /= length;
    }

    // Wrong answers are drawn in proportion to (document frequency)^0.75: common terms more often, not always.
    const TABLE = 1 << 16, table = new Int32Array(TABLE);
    let mass = 0;
    for (let i = 0; i < V; i++) mass += Math.pow(df[i], 0.75);
    for (let i = 0, slot = 0, cumulated = 0; i < V; i++) {
      cumulated += Math.pow(df[i], 0.75) / mass;
      while (slot < TABLE && slot / TABLE < cumulated) table[slot++] = i;
    }
    // Sigmoid by table: exact enough and much faster than Math.exp in the inner loop.
    const SIG = 1024, RANGE = 8, sigmoid = new Float32Array(SIG + 1);
    for (let i = 0; i <= SIG; i++) sigmoid[i] = 1 / (1 + Math.exp(-(i / SIG * 2 - 1) * RANGE));
    const squash = x => x >= RANGE ? 1 : x <= -RANGE ? 0 : sigmoid[((x + RANGE) / (2 * RANGE) * SIG) | 0];

    let longest = 0;
    for (let d = 0; d < N; d++) longest = Math.max(longest, ptr[d + 1] - ptr[d]);
    // Early stopping. One term of each paper with enough text is set aside. The network never trains
    // on it; after each pass it must guess it (check). From pass minPasses on, training stops when
    // these guesses stop improving and the best weights are kept: a small selection is otherwise
    // learnt by heart.
    const aside = new Int32Array(N).fill(-1), wrong = new Int32Array(N * K);
    if (config.patience) for (let d = 0; d < N; d++) {
      if (ptr[d + 1] - ptr[d] >= 5) aside[d] = ptr[d] + ((draw() * (ptr[d + 1] - ptr[d])) | 0);
      for (let k = 0; k < K; k++) wrong[d * K + k] = table[(draw() * TABLE) | 0];
    }
    const check = () => {
      let error = 0, count = 0;
      for (let d = 0; d < N; d++) {
        if (aside[d] < 0) continue;
        let total = 0;
        for (let p = ptr[d]; p < ptr[d + 1]; p++) if (p !== aside[d]) total += weight[p];
        h.fill(0);
        for (let p = ptr[d]; p < ptr[d + 1]; p++) {
          if (p === aside[d]) continue;
          const a = weight[p] / total, row = term[p] * D;
          for (let k = 0; k < D; k++) h[k] += a * E[row + k];
        }
        for (let k = 0; k <= K; k++) {
          const candidate = k ? wrong[d * K + k - 1] : term[aside[d]];
          if (k && candidate === term[aside[d]]) continue;
          let dot = 0;
          for (let u = 0; u < D; u++) dot += h[u] * O[candidate * D + u];
          const answer = squash(dot);
          error -= Math.log(Math.max(1e-7, k ? 1 - answer : answer));
          count++;
        }
      }
      return count ? error / count : 0;
    };
    let best = Infinity, bestPass = 0, bestE = null, bestO = null;
    const checks = [];
    const shown = new Int32Array(longest), hidden = new Int32Array(longest);
    const h = new Float32Array(D), back = new Float32Array(D);
    const order = Int32Array.from({length: N}, (_, i) => i);
    // The number of passes follows the budget: a small selection is read many times, a large one a few.
    const perPass = Math.max(1, (1 - config.keep) * ptr[N]);
    const passes = Math.min(config.maxPasses, Math.max(config.minPasses, Math.round(config.budget / perPass)));
    const steps = passes * N, loss = [];
    let step = 0;

    for (let pass = 0; pass < passes; pass++) {
      for (let i = N - 1; i > 0; i--) {                 // shuffle the papers (Fisher-Yates)
        const j = (draw() * (i + 1)) | 0, swap = order[i];
        order[i] = order[j]; order[j] = swap;
      }
      let error = 0, predictions = 0;
      for (let n = 0; n < N; n++, step++) {
        const d = order[n], start = ptr[d], end = ptr[d + 1];
        if (end - start < 2) continue;                  // one term alone: nothing to guess from
        const rate = config.rate + (config.rateEnd - config.rate) * step / steps;
        // Hide part of the terms. At least one stays visible and at least one is hidden.
        let ns = 0, nh = 0;
        for (let p = start; p < end; p++) {
          if (p === aside[d]) continue;
          if (draw() < config.keep) shown[ns++] = p; else hidden[nh++] = p;
        }
        if (!ns) shown[ns++] = hidden[--nh];
        if (!nh) hidden[nh++] = shown[--ns];
        // Hidden layer: weighted average of the visible terms' vectors.
        let total = 0;
        for (let s = 0; s < ns; s++) total += weight[shown[s]];
        h.fill(0);
        for (let s = 0; s < ns; s++) {
          const a = weight[shown[s]] / total, row = term[shown[s]] * D;
          for (let k = 0; k < D; k++) h[k] += a * E[row + k];
        }
        back.fill(0);
        // Output layer: the hidden term should answer 1, K random terms should answer 0.
        for (let t = 0; t < nh; t++) {
          const target = term[hidden[t]];
          for (let k = 0; k <= K; k++) {
            const candidate = k ? table[(draw() * TABLE) | 0] : target;
            if (k && candidate === target) continue;
            const row = candidate * D;
            let dot = 0;
            for (let u = 0; u < D; u++) dot += h[u] * O[row + u];
            const answer = squash(dot), slope = ((k ? 0 : 1) - answer) * rate;
            error -= Math.log(Math.max(1e-7, k ? 1 - answer : answer));
            predictions++;
            for (let u = 0; u < D; u++) { back[u] += slope * O[row + u]; O[row + u] += slope * h[u]; }
          }
        }
        // Send the correction back to the visible terms, each according to its share of the average.
        for (let s = 0; s < ns; s++) {
          const a = weight[shown[s]] / total * ns, row = term[shown[s]] * D;
          for (let k = 0; k < D; k++) E[row + k] += back[k] * a;
        }
      }
      loss.push(predictions ? error / predictions : 0);
      if (onProgress && (pass % 4 === 3 || pass === passes - 1)) onProgress((pass + 1) / passes);
      if (config.patience) {
        const value = check();
        checks.push(value);
        if (pass + 1 < config.minPasses) continue;      // the first passes always run: one check alone is noisy
        if (value < best) { best = value; bestPass = pass + 1; bestE = E.slice(); bestO = O.slice(); }
        else if (pass + 1 - bestPass >= config.patience) break;
      }
    }
    if (bestE) return {E: bestE, O: bestO, loss, checks, passes: bestPass, ran: loss.length};
    return {E, O, loss, checks, passes: loss.length, ran: loss.length};
  }

  /**
   * The vector of each paper: the weighted average of its terms' vectors, scaled to length 1.
   * A paper with no known term gets a zero vector (it cannot be placed).
   */
  function embed(corpus, E, D = CONFIG.dim) {
    const {N, ptr, term, weight} = corpus;
    const Z = new Float32Array(N * D);
    for (let d = 0; d < N; d++) {
      const row = d * D;
      for (let p = ptr[d]; p < ptr[d + 1]; p++) {
        const a = weight[p], from = term[p] * D;
        for (let k = 0; k < D; k++) Z[row + k] += a * E[from + k];
      }
      let length = 0;
      for (let k = 0; k < D; k++) length += Z[row + k] * Z[row + k];
      length = Math.sqrt(length);
      if (length > 1e-9) for (let k = 0; k < D; k++) Z[row + k] /= length;
    }
    return Z;
  }

  /**
   * The nearest papers of each paper.
   * Two notions of "near" are blended: the network's (cosine of the paper vectors) and shared rare
   * terms (TF-IDF cosine). The blend is at least as good as either alone in benchmark S.
   * @param {object} corpus from read()
   * @param {Float32Array} Z paper vectors from embed()
   * @returns {{index:Int32Array, score:Float32Array, k:number}} k neighbours per paper, nearest first
   *   (index -1 where a paper has fewer neighbours)
   */
  function neighbours(corpus, Z, config = CONFIG) {
    const {N, V, ptr, term, weight} = corpus, D = config.dim, blend = config.blend;
    const k = Math.max(0, Math.min(config.neighbours, N - 1));
    const index = new Int32Array(N * k).fill(-1), score = new Float32Array(N * k).fill(-2);
    // Shared rare terms: weights of a paper scaled to length 1, then listed per term (who uses it, how much).
    const value = new Float32Array(ptr[N]), start = new Int32Array(V + 1);
    for (let d = 0; d < N; d++) {
      let length = 0;
      for (let p = ptr[d]; p < ptr[d + 1]; p++) length += weight[p] * weight[p];
      length = Math.sqrt(length) || 1;
      for (let p = ptr[d]; p < ptr[d + 1]; p++) { value[p] = weight[p] / length; start[term[p] + 1]++; }
    }
    for (let t = 0; t < V; t++) start[t + 1] += start[t];
    const fill = start.slice(0, V), users = new Int32Array(ptr[N]), amount = new Float32Array(ptr[N]);
    for (let d = 0; d < N; d++) for (let p = ptr[d]; p < ptr[d + 1]; p++) {
      const slot = fill[term[p]]++;
      users[slot] = d; amount[slot] = value[p];
    }
    const shared = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (ptr[i + 1] === ptr[i]) continue;              // no known term: no neighbours
      shared.fill(0);
      for (let p = ptr[i]; p < ptr[i + 1]; p++) {
        const t = term[p], v = value[p];
        for (let s = start[t]; s < start[t + 1]; s++) shared[users[s]] += v * amount[s];
      }
      const a = i * D, base = i * k;
      for (let j = 0; j < N; j++) {
        if (i === j || ptr[j + 1] === ptr[j]) continue;
        const b = j * D;
        let dot = 0;
        for (let u = 0; u < D; u++) dot += Z[a + u] * Z[b + u];
        const both = blend * dot + (1 - blend) * shared[j];
        if (both <= score[base + k - 1]) continue;
        let slot = base + k - 1;                        // insert in order, pushing the last one out
        while (slot > base && score[slot - 1] < both) { score[slot] = score[slot - 1]; index[slot] = index[slot - 1]; slot--; }
        score[slot] = both; index[slot] = j;
      }
    }
    return {index, score, k};
  }

  /**
   * Let each paper's vector lean towards its nearest papers (one step of averaging over the
   * neighbour graph). The shared rare terms thereby enter the vectors used for themes and the map.
   */
  function smooth(Z, near, N, config = CONFIG) {
    const D = config.dim, k = near.k, out = new Float32Array(Z);
    if (!config.smooth) return out;
    for (let i = 0; i < N; i++) {
      const row = i * D;
      for (let n = 0; n < k; n++) {
        const j = near.index[i * k + n];
        if (j < 0) break;
        const w = config.smooth * Math.max(0, near.score[i * k + n]);
        for (let u = 0; u < D; u++) out[row + u] += w * Z[j * D + u];
      }
      let length = 0;
      for (let u = 0; u < D; u++) length += out[row + u] ** 2;
      length = Math.sqrt(length);
      if (length > 1e-9) for (let u = 0; u < D; u++) out[row + u] /= length;
    }
    return out;
  }

  // ======================================================================================
  // 3. The map: two coordinates per paper
  // ======================================================================================

  /**
   * Place the papers on a plane so that nearest papers stay close (the layout step of UMAP with
   * its simplest curve, 1 / (1 + distance²): neighbours pull each other, random papers push each
   * other away, with a falling step size).
   * The start is the two main directions of the vectors (principal components), so the overall
   * shape is stable; the final picture is turned so that its longest side is horizontal.
   * @returns {Float32Array} x and y per paper in 0..1 (NaN for a paper without text)
   */
  function layout(Z, near, N, config = CONFIG) {
    const D = config.dim, k = near.k, draw = random(config.seed + 1);
    const placed = [];
    for (let i = 0; i < N; i++) if (k && near.index[i * k] >= 0) placed.push(i);
    const xy = new Float32Array(2 * N).fill(NaN);
    if (!placed.length) return xy;
    // Two main directions of the vectors, by power iteration on their D x D covariance.
    const mean = new Float64Array(D), cov = new Float64Array(D * D);
    for (const i of placed) for (let u = 0; u < D; u++) mean[u] += Z[i * D + u] / placed.length;
    for (const i of placed) for (let u = 0; u < D; u++) {
      const a = Z[i * D + u] - mean[u];
      for (let v = u; v < D; v++) cov[u * D + v] += a * (Z[i * D + v] - mean[v]);
    }
    for (let u = 0; u < D; u++) for (let v = 0; v < u; v++) cov[u * D + v] = cov[v * D + u];
    const axes = [];
    for (let c = 0; c < 2; c++) {
      let axis = Float64Array.from({length: D}, () => draw() - 0.5);
      for (let round = 0; round < 60; round++) {
        const next = new Float64Array(D);
        for (let u = 0; u < D; u++) for (let v = 0; v < D; v++) next[u] += cov[u * D + v] * axis[v];
        for (const done of axes) {                      // stay at right angles to the first direction
          let dot = 0;
          for (let u = 0; u < D; u++) dot += next[u] * done[u];
          for (let u = 0; u < D; u++) next[u] -= dot * done[u];
        }
        const length = Math.hypot(...next) || 1;
        axis = next.map(value => value / length);
      }
      axes.push(axis);
    }
    let spread = 1e-9;
    for (const i of placed) for (let c = 0; c < 2; c++) {
      let value = 0;
      for (let u = 0; u < D; u++) value += (Z[i * D + u] - mean[u]) * axes[c][u];
      xy[2 * i + c] = value;
      spread = Math.max(spread, Math.abs(value));
    }
    for (const i of placed) { xy[2 * i] *= 10 / spread; xy[2 * i + 1] *= 10 / spread; }

    // Pull neighbours together, push random pairs apart. Large selections need fewer passes.
    const clip = value => value > 4 ? 4 : value < -4 ? -4 : value;
    const passes = Math.max(60, Math.round(config.layoutPasses * Math.min(1, Math.sqrt(500 / placed.length))));
    for (let pass = 0; pass < passes; pass++) {
      const step = 1 - pass / passes;
      for (const i of placed) for (let n = 0; n < k; n++) {
        const j = near.index[i * k + n];
        if (j < 0) break;
        let dx = xy[2 * i] - xy[2 * j], dy = xy[2 * i + 1] - xy[2 * j + 1], d2 = dx * dx + dy * dy;
        if (d2 > 0) {
          const pull = -2 / (1 + d2);
          const mx = clip(pull * dx) * step, my = clip(pull * dy) * step;
          xy[2 * i] += mx; xy[2 * i + 1] += my; xy[2 * j] -= mx; xy[2 * j + 1] -= my;
        }
        for (let r = 0; r < config.layoutRepels; r++) {
          const other = placed[(draw() * placed.length) | 0];
          if (other === i) continue;
          dx = xy[2 * i] - xy[2 * other]; dy = xy[2 * i + 1] - xy[2 * other + 1]; d2 = dx * dx + dy * dy;
          const push = d2 > 0 ? 2 / ((0.001 + d2) * (1 + d2)) : 0;
          xy[2 * i] += (d2 > 0 ? clip(push * dx) : 4) * step;
          xy[2 * i + 1] += (d2 > 0 ? clip(push * dy) : 4) * step;
        }
      }
    }
    // Turn the picture so that its longest side is horizontal, then fit it in the unit square.
    let cx = 0, cy = 0, sxx = 0, sxy = 0, syy = 0;
    for (const i of placed) { cx += xy[2 * i] / placed.length; cy += xy[2 * i + 1] / placed.length; }
    for (const i of placed) {
      const x = xy[2 * i] - cx, y = xy[2 * i + 1] - cy;
      sxx += x * x; sxy += x * y; syy += y * y;
    }
    const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy), cos = Math.cos(angle), sin = Math.sin(angle);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const i of placed) {
      const x = xy[2 * i] - cx, y = xy[2 * i + 1] - cy;
      const rx = Math.fround(x * cos + y * sin), ry = Math.fround(-x * sin + y * cos);   // as stored, so that the fit is exact
      xy[2 * i] = rx; xy[2 * i + 1] = ry;
      minX = Math.min(minX, rx); maxX = Math.max(maxX, rx); minY = Math.min(minY, ry); maxY = Math.max(maxY, ry);
    }
    const size = Math.max(maxX - minX, maxY - minY) || 1;
    for (const i of placed) {
      xy[2 * i] = (xy[2 * i] - minX) / size;
      xy[2 * i + 1] = (xy[2 * i + 1] - minY) / size;
    }
    return xy;
  }

  // ======================================================================================
  // 4. The model: everything the four views need, built once per selection
  // ======================================================================================

  /**
   * Read, train and place a selection.
   * @param {Array} papers [{id, title, abstract, keywords, year, authors, journal}]
   * @param {object} options overrides of CONFIG ({keywords:false} leaves keywords out)
   * @param {(stage:string, share:number) => void} onProgress
   * @returns {object} model (plain data, so it can cross from the worker to the page)
   */
  function build(papers, options = {}, onProgress = null) {
    const config = {...CONFIG, ...options}, clock = () => (globalThis.performance || Date).now();
    const began = clock();
    const corpus = read(papers, options);
    const tRead = clock();
    if (corpus.N < config.minPapers || corpus.V < 2 * config.dim)
      return {ready: false, reason: corpus.N < config.minPapers ? 'few' : 'thin', N: corpus.N, V: corpus.V};
    const net = train(corpus, config, onProgress && (share => onProgress('train', share)));
    const tTrain = clock();
    const raw = embed(corpus, net.E, config.dim);
    const near = neighbours(corpus, raw, config);
    const Z = smooth(raw, near, corpus.N, config);
    if (onProgress) onProgress('map', 0);
    const xy = layout(Z, near, corpus.N, config);
    const done = clock();
    let placed = 0;
    for (let i = 0; i < corpus.N; i++) if (!Number.isNaN(xy[2 * i])) placed++;
    return {ready: true, dim: config.dim, N: corpus.N, V: corpus.V, placed, corpus, E: net.E, O: net.O, Z, near, xy,
      training: {loss: net.loss, checks: net.checks, passes: net.passes, ran: net.ran, weights: 2 * corpus.V * config.dim,
        uses: corpus.ptr[corpus.N]},
      ms: {read: tRead - began, train: tTrain - tRead, map: done - tTrain, total: done - began}};
  }

  // ======================================================================================
  // 5. Themes: groups of papers with close vectors, named by their own words
  // ======================================================================================

  /** A sensible number of themes for N papers, between 3 and MAX_THEMES (one colour each, and no more). */
  const MAX_THEMES = 8;
  const themeCount = N => Math.max(3, Math.min(MAX_THEMES, Math.round(Math.sqrt(N / 3))));

  /**
   * Group the placed papers into k themes (spherical k-means with k-means++ starts, best of 4)
   * and name each theme with the terms that set it apart from the rest of the selection.
   * @returns {{k:number, of:Int32Array, list:Array}} of[i] = theme of paper i (-1 if not placed);
   *   list[c] = {index, size, members (most typical first), fit (cosine to the centre per member),
   *   centre (Float32Array), terms [{label, term, papers}], name}
   */
  function themes(model, k = 0) {
    const {N, Z, xy, corpus} = model, D = model.dim;
    const placed = [];
    for (let i = 0; i < N; i++) if (!Number.isNaN(xy[2 * i])) placed.push(i);
    k = Math.max(1, Math.min(k || themeCount(placed.length), MAX_THEMES, Math.floor(placed.length / 2) || 1));
    const draw = random(CONFIG.seed + 7 + k);
    const similarity = (i, centre, c) => {
      let dot = 0;
      for (let u = 0; u < D; u++) dot += Z[i * D + u] * centre[c * D + u];
      return dot;
    };
    let best = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      // k-means++: each new centre is drawn far from the centres already chosen.
      const centre = new Float32Array(k * D), far = new Float64Array(placed.length).fill(2);
      for (let c = 0; c < k; c++) {
        let total = 0;
        for (const value of far) total += value;
        let pick = draw() * total, chosen = placed.length - 1;
        for (let n = 0; n < placed.length; n++) { pick -= far[n]; if (pick <= 0) { chosen = n; break; } }
        for (let u = 0; u < D; u++) centre[c * D + u] = Z[placed[chosen] * D + u];
        for (let n = 0; n < placed.length; n++) far[n] = Math.min(far[n], Math.max(0, 1 - similarity(placed[n], centre, c)) ** 2);
      }
      const of = new Int32Array(placed.length).fill(-1);
      let fit = 0;
      for (let round = 0; round < 40; round++) {
        let moved = 0;
        fit = 0;
        for (let n = 0; n < placed.length; n++) {
          let top = -2, at = 0;
          for (let c = 0; c < k; c++) { const s = similarity(placed[n], centre, c); if (s > top) { top = s; at = c; } }
          if (of[n] !== at) { of[n] = at; moved++; }
          fit += top;
        }
        if (!moved) break;
        centre.fill(0);                                 // new centre = mean direction of the members
        for (let n = 0; n < placed.length; n++) for (let u = 0; u < D; u++) centre[of[n] * D + u] += Z[placed[n] * D + u];
        for (let c = 0; c < k; c++) {
          let length = 0;
          for (let u = 0; u < D; u++) length += centre[c * D + u] ** 2;
          length = Math.sqrt(length) || 1;
          for (let u = 0; u < D; u++) centre[c * D + u] /= length;
        }
      }
      if (!best || fit > best.fit) best = {fit, of, centre};
    }
    // Largest theme first: theme 0 is the main subject of the selection.
    const groups = Array.from({length: k}, (_, c) => ({old: c, members: []}));
    best.of.forEach((c, n) => groups[c].members.push(placed[n]));
    const kept = groups.filter(g => g.members.length).sort((a, b) => b.members.length - a.members.length || a.old - b.old);
    const of = new Int32Array(N).fill(-1);
    const list = kept.map((group, index) => {
      const centre = best.centre.slice(group.old * D, (group.old + 1) * D);
      const fit = new Map(group.members.map(i => [i, similarity(i, centre, 0)]));
      const members = group.members.sort((a, b) => fit.get(b) - fit.get(a) || a - b);
      for (const i of members) of[i] = index;
      return {index, size: members.length, members, fit, centre};
    });
    // Name each theme: terms much more frequent inside than outside (share x log ratio). Terms that
    // people chose as keywords or put in titles come first, and a word gives way to the phrase it
    // usually comes in ("deprivation" -> "sleep deprivation"). No word is used twice in a name.
    const inside = list.map(() => new Float64Array(corpus.V));
    for (let i = 0; i < N; i++) if (of[i] >= 0) for (let p = corpus.ptr[i]; p < corpus.ptr[i + 1]; p++) inside[of[i]][corpus.term[p]]++;
    const total = list.reduce((n, theme) => n + theme.size, 0);
    const phrases = [];
    for (let t = 0; t < corpus.V; t++) if (corpus.terms[t].includes(' ')) phrases.push(t);
    list.forEach((theme, c) => {
      const scored = [];
      for (let t = 0; t < corpus.V; t++) {
        const here = inside[c][t];
        if (here < Math.max(2, 0.08 * theme.size)) continue;
        const share = here / theme.size, elsewhere = (corpus.df[t] - here + 0.5) / (total - theme.size + 1);
        const subject = corpus.keyword[t] ? 1.5 : corpus.titled[t] >= 2 ? 1.2 : 1;
        scored.push([subject * share * Math.log(share / elsewhere), t]);
      }
      scored.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
      const words = new Set();
      theme.terms = [];
      for (let [value, t] of scored) {
        if (value <= 0 || theme.terms.length >= 6) break;
        if (!corpus.terms[t].includes(' ')) {             // a bare word: is there a phrase that carries most of its uses here?
          let best = -1;
          for (const p of phrases)
            if (inside[c][p] >= 0.6 * inside[c][t] && corpus.terms[p].split(' ').includes(corpus.terms[t]) &&
                (best < 0 || inside[c][p] > inside[c][best])) best = p;
          if (best >= 0) t = best;
        }
        const parts = corpus.terms[t].split(' ');
        if (parts.some(word => words.has(word))) continue;
        parts.forEach(word => words.add(word));
        theme.terms.push({label: corpus.labels[t], term: t, papers: inside[c][t]});
      }
      theme.name = theme.terms.slice(0, 3).map(term => term.label).join(' · ') || 'Theme ' + (c + 1);
    });
    return {k: list.length, of, list};
  }

  // ======================================================================================
  // 6. Synthesis: the sentences that best speak for each theme (quoted, never written)
  // ======================================================================================

  const ABBREVIATION = /(?:\b(?:e\.g|i\.e|et al|vs|fig|figs|approx|ca|cf|dr|prof|no|st|resp)|\b\p{Lu})\.$/iu;
  const SECTION = /^(?:background|objectives?|aims?|purpose|introduction|methods?|materials and methods|design|setting|participants|measurements|results?|findings|conclusions?|significance|importance|interpretation|context|rationale|summary)\s*[:.–-]\s*/i;
  const BOILERPLATE = /©|copyright|all rights reserved|trial registration|clinicaltrials\.gov|funded by|funding:|supplementary/i;
  // A synthesis should say what was found: sentences that state a finding are preferred, sentences
  // that announce an aim, a plan or an open question are held back (wording cues, a rule of thumb).
  const FINDING = /\b(?:we (?:found|show|showed|demonstrate|demonstrated|observed|report|conclude)|(?:results?|findings?|data|evidence|studies|analys[ie]s) (?:show|showed|suggest|suggests|suggested|indicate|indicates|indicated|demonstrate|demonstrated|reveal|revealed|support|supports)|these (?:results|findings|data)|our (?:results|findings|data)|was associated|were associated|led to|resulted in|impaired|improved|enhanced|reduced|increased|predicted|correlated)\b/i;
  const ANNOUNCING = /\b(?:we (?:aimed|sought|tested|test|investigated|investigate|examined|examine|review|discuss|propose|hypothesi[sz]ed)|this (?:review|article|paper|chapter|study) |here,? we|aim of|will be|remains? (?:unclear|unknown|poorly|to be|less)|is (?:still )?(?:unclear|unknown|poorly understood)|future (?:research|studies|work)|further (?:research|studies|work))\b/i;
  const CUE = 0.08;                        // what a finding gains and an announcement loses (fit is a cosine, 0..1)

  /** Cut an abstract into sentences. Section labels ("Results:") start a new sentence and are left out. */
  function sentences(text) {
    const out = [];
    let start = 0;
    // A comma right after the full stop is the mark of joined highlights ("... falls., Sleep rises."): cut there too.
    const source = clean(text), cut = /[.!?]+["')\]]*,?\s+(?=[\p{Lu}\d(\["'])/gu;
    const push = end => {
      let piece = source.slice(start, end).trim().replace(/([.!?]["')\]]*),$/, '$1');
      while (SECTION.test(piece)) piece = piece.replace(SECTION, '');
      if (piece) out.push(piece);
      start = end;
    };
    for (let match; (match = cut.exec(source));) {
      const end = match.index + match[0].length, before = source.slice(start, match.index + 1);
      // (match.index + 1 ends on the first full stop, so "et al., Smith" and "e.g., Smith" are still recognised below)
      if (ABBREVIATION.test(before)) continue;          // "e.g. Smith" or "J. Smith": not the end
      push(end);
    }
    push(source.length);
    return out;
  }

  /** The vector of a piece of text in the network's space and its number of known terms, or null below `least` known terms. */
  function vectorOf(model, text, least = 4) {
    const {corpus, E} = model, D = model.dim;
    model.lookup ??= new Map(corpus.terms.map((term, i) => [term, i]));
    const out = new Float32Array(D);
    let known = 0;
    eachTerm(text, term => {
      const i = model.lookup.get(term);
      if (i === undefined) return;
      known++;
      for (let u = 0; u < D; u++) out[u] += corpus.idf[i] * E[i * D + u];
    });
    if (known < least) return null;
    const length = Math.hypot(...out) || 1;
    return {vector: out.map(value => value / length), known};
  }

  /**
   * For each theme, pick up to `count` sentences from the abstracts of its most typical papers:
   * the sentences whose vector is closest to the theme's centre, each from a different paper and
   * not repeating one another (maximal marginal relevance). A sentence that states a finding is
   * preferred to one that announces an aim. The sentences are quoted as written.
   * @returns {Array<Array<{paper:number, text:string, fit:number}>>} per theme; paper = index in papers
   */
  function digest(model, grouping, papers, count = 3) {
    const D = model.dim, dot = (a, b) => { let s = 0; for (let u = 0; u < D; u++) s += a[u] * b[u]; return s; };
    return grouping.list.map(theme => {
      const candidates = [];
      for (const i of theme.members.slice(0, 40)) {
        for (const text of sentences(tidy(papers[i].abstract).slice(0, CONFIG.abstractChars))) {
          if (text.length < 70 || text.length > 380 || BOILERPLATE.test(text) || !/[.!?]["')\]]*$/.test(text)) continue;
          const placed = vectorOf(model, text, 5);
          if (!placed) continue;
          const cue = (FINDING.test(text) ? CUE : 0) - (ANNOUNCING.test(text) ? CUE : 0);
          candidates.push({paper: i, text, vector: placed.vector, fit: dot(placed.vector, theme.centre), cue});
        }
      }
      const chosen = [];
      while (chosen.length < count && candidates.length) {
        let best = -Infinity, at = -1;
        candidates.forEach((candidate, n) => {
          if (chosen.some(done => done.paper === candidate.paper)) return;
          const repeat = Math.max(0, ...chosen.map(done => dot(done.vector, candidate.vector)));
          const value = 0.7 * candidate.fit - 0.3 * repeat + candidate.cue;
          if (value > best) { best = value; at = n; }
        });
        if (at < 0) break;
        chosen.push(candidates.splice(at, 1)[0]);
      }
      return chosen.map(({paper, text, fit}) => ({paper, text, fit}));
    });
  }

  // ======================================================================================
  // 7. Hidden links: concepts the network expects together that no selected paper combines
  // ======================================================================================

  /** Two terms that are variants of one another ("sleep" / "sleep deprivation", "neuron" / "neuronal"). */
  function variants(a, b) {
    const wa = a.split(' '), wb = b.split(' ');
    return wa.some(x => wb.some(y => x === y || (x.length > 4 && y.length > 4 && x.slice(0, 5) === y.slice(0, 5))));
  }

  /**
   * Find pairs of concepts that never share a paper in the selection although their papers sit
   * close together in the network's space, and that are joined by other concepts ("bridges": A
   * occurs with B, B with C, A never with C). Concepts are the keywords and the two-word phrases
   * of the selection.
   *
   * Ranking: ln(papers of A x papers of C) + linkCloseness x closeness, where closeness is the
   * cosine between the mean paper vector of A and that of C. Trained on older papers, this
   * ranking finds the pairs that later papers do combine better than the number of bridges or
   * the popularity of the concepts alone (benchmark S). The network's direct guess (show it A,
   * read its answer for C) was tested too and did no better than chance: it is not used.
   * @returns {{concepts:Array, pairs:Array}} concepts [{term, label, papers (indices), theme}];
   *   pairs [{a, b, raw, score (0..1 among the candidates), close (-1..1), expected (papers with
   *   both if A and C were independent), bridges:[{c, withA, withB}], bridgeCount}] best first
   */
  function links(model, grouping, config = CONFIG) {
    const {corpus, Z, N} = model, D = model.dim;
    const least = Math.max(3, Math.ceil(0.01 * N));
    // A concept is a keyword someone chose, or a two-word phrase that titles use (abstract-only phrases
    // such as "control group" are wording, not subjects).
    const specific = t => corpus.df[t] >= least && corpus.df[t] <= config.conceptShare * N;
    let chosen = [];
    for (let t = 0; t < corpus.V; t++) if (specific(t) && corpus.keyword[t]) chosen.push(t);
    if (chosen.length < config.enoughKeywords)
      for (let t = 0; t < corpus.V; t++)
        if (specific(t) && !corpus.keyword[t] && corpus.terms[t].includes(' ') && corpus.titled[t] >= 2) chosen.push(t);
    if (chosen.length < 12) {                           // no keywords and few phrases: fall back on single words
      chosen = [];
      for (let t = 0; t < corpus.V; t++) if (specific(t)) chosen.push(t);
    }
    chosen.sort((a, b) => corpus.df[b] - corpus.df[a] || a - b);
    // Two phrases cut from one longer name ("ventral tegmental" and "tegmental area", from "ventral tegmental
    // area") are held by the same papers: keep the more frequent one, or every link would be listed twice.
    const wanted = new Int32Array(corpus.V).fill(-1), lists = chosen.map(() => []);
    chosen.forEach((t, m) => { wanted[t] = m; });
    for (let d = 0; d < N; d++) for (let p = corpus.ptr[d]; p < corpus.ptr[d + 1]; p++) if (wanted[corpus.term[p]] >= 0) lists[wanted[corpus.term[p]]].push(d);
    const shared = (x, y) => { let i = 0, j = 0, n = 0; while (i < x.length && j < y.length) { if (x[i] === y[j]) { n++; i++; j++; } else if (x[i] < y[j]) i++; else j++; } return n; };
    const kept = [];
    for (let m = 0; m < chosen.length && kept.length < config.maxConcepts; m++) {
      const twin = kept.some(k => {
        if (!variants(corpus.terms[chosen[k]], corpus.terms[chosen[m]])) return false;
        const both = shared(lists[k], lists[m]);
        return both / (lists[k].length + lists[m].length - both) >= config.sameConcept;
      });
      if (!twin) kept.push(m);
    }
    chosen = kept.map(m => chosen[m]);
    const M = chosen.length, slot = new Int32Array(corpus.V).fill(-1);
    chosen.forEach((t, m) => { slot[t] = m; });
    // Which papers hold each concept, and how often two concepts share a paper.
    const holders = chosen.map(() => []), together = new Uint16Array(M * M), present = [];
    for (let d = 0; d < N; d++) {
      present.length = 0;
      for (let p = corpus.ptr[d]; p < corpus.ptr[d + 1]; p++) if (slot[corpus.term[p]] >= 0) present.push(slot[corpus.term[p]]);
      for (const a of present) { holders[a].push(d); for (const b of present) if (a !== b) together[a * M + b]++; }
    }
    const concepts = chosen.map((t, m) => {
      const votes = new Map();
      for (const d of holders[m]) if (grouping.of[d] >= 0) votes.set(grouping.of[d], (votes.get(grouping.of[d]) || 0) + 1);
      const theme = [...votes].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? -1;
      return {term: t, label: corpus.labels[t], papers: holders[m], theme};
    });
    // Where the papers of each concept sit on average in the network's space (length 1).
    const centre = holders.map(list => {
      const mean = new Float64Array(D);
      for (const d of list) for (let u = 0; u < D; u++) mean[u] += Z[d * D + u];
      const length = Math.hypot(...mean) || 1;
      return mean.map(value => value / length);
    });
    const closeness = (a, b) => { let dot = 0; for (let u = 0; u < D; u++) dot += centre[a][u] * centre[b][u]; return dot; };
    const pairs = [];
    for (let a = 0; a < M; a++) for (let b = a + 1; b < M; b++) {
      if (together[a * M + b] || variants(corpus.terms[chosen[a]], corpus.terms[chosen[b]])) continue;
      const bridges = [];
      for (let c = 0; c < M; c++) {
        const withA = together[a * M + c], withB = together[b * M + c];
        if (withA && withB) bridges.push({c, withA, withB});
      }
      if (!bridges.length) continue;
      bridges.sort((x, y) => Math.min(y.withA, y.withB) - Math.min(x.withA, x.withB) || x.c - y.c);
      const close = closeness(a, b);
      pairs.push({a, b, raw: Math.log(holders[a].length * holders[b].length) + config.linkCloseness * close, close,
        bridges: bridges.slice(0, 5), bridgeCount: bridges.length, expected: holders[a].length * holders[b].length / N});
    }
    pairs.sort((x, y) => y.raw - x.raw || x.a - y.a || x.b - y.b);
    const lowest = pairs.at(-1)?.raw ?? 0, range = (pairs[0]?.raw ?? 1) - lowest || 1;
    for (const pair of pairs) pair.score = (pair.raw - lowest) / range;
    // Keep the best pairs, each concept at most three times so that one concept does not fill the list.
    const uses = new Map(), top = [];
    for (const pair of pairs) {
      if ((uses.get(pair.a) || 0) >= 3 || (uses.get(pair.b) || 0) >= 3) continue;
      uses.set(pair.a, (uses.get(pair.a) || 0) + 1); uses.set(pair.b, (uses.get(pair.b) || 0) + 1);
      top.push(pair);
      if (top.length >= config.listedLinks) break;
    }
    return {concepts, pairs: top, candidates: pairs.length, together, M, ranked: config.keepAll ? pairs : null};
  }

  // ======================================================================================
  // 8. Reading guide: where to start, what joins two themes, what stands apart
  // ======================================================================================

  /**
   * @returns {{route:Array, bridges:Array, apart:Array, latest:Array}} lists of {paper, theme, ...}:
   *   route   one most typical paper per theme, themes ordered so that each is close to the previous one
   *   bridges papers almost as close to a second theme as to their own (other = the second theme)
   *   apart   papers whose nearest papers are the least similar to them (isolation)
   *   latest  the most recent paper among the typical third of each theme
   */
  function guide(model, grouping, papers) {
    const {Z, near, N} = model, D = model.dim, list = grouping.list;
    const toCentre = (i, c) => { let s = 0; for (let u = 0; u < D; u++) s += Z[i * D + u] * list[c].centre[u]; return s; };
    // Order of the themes: start with the largest, then always the closest theme not yet visited.
    const order = [0], left = new Set(list.map(theme => theme.index).slice(1));
    while (left.size) {
      const from = list[order.at(-1)].centre;
      let best = -2, next = -1;
      for (const c of left) {
        let s = 0;
        for (let u = 0; u < D; u++) s += from[u] * list[c].centre[u];
        if (s > best) { best = s; next = c; }
      }
      order.push(next); left.delete(next);
    }
    const route = order.map(c => ({paper: list[c].members[0], theme: c, fit: list[c].fit.get(list[c].members[0])}));
    const bridges = [], apart = [];
    for (let i = 0; i < N; i++) {
      const own = grouping.of[i];
      if (own < 0) continue;
      let second = -2, other = -1;
      for (let c = 0; c < list.length; c++) if (c !== own) { const s = toCentre(i, c); if (s > second) { second = s; other = c; } }
      const first = toCentre(i, own);
      // A bridge sits between two themes: close to the second one, and some of its nearest papers live there.
      let across = 0, sum = 0, count = 0;
      for (let n = 0; n < near.k; n++) {
        const j = near.index[i * near.k + n];
        if (j < 0) break;
        if (grouping.of[j] === other) across++;
        sum += near.score[i * near.k + n]; count++;
      }
      if (other >= 0 && across >= 2) bridges.push({paper: i, theme: own, other, value: second / Math.max(first, 1e-6) * second, across});
      if (count && model.corpus.ptr[i + 1] - model.corpus.ptr[i] >= 5) apart.push({paper: i, theme: own, value: sum / count});
    }
    bridges.sort((a, b) => b.value - a.value || a.paper - b.paper);
    const seen = new Set(), joined = [];
    for (const bridge of bridges) {                     // one bridge per pair of themes first
      const pair = Math.min(bridge.theme, bridge.other) + ':' + Math.max(bridge.theme, bridge.other);
      if (seen.has(pair)) continue;
      seen.add(pair); joined.push(bridge);
      if (joined.length >= 6) break;
    }
    apart.sort((a, b) => a.value - b.value || a.paper - b.paper);
    const latest = [];
    for (const theme of list) {
      const typical = theme.members.slice(0, Math.max(3, Math.ceil(theme.size / 3)));
      const dated = typical.filter(i => Number(papers[i]?.year)).sort((a, b) => papers[b].year - papers[a].year || theme.fit.get(b) - theme.fit.get(a));
      if (dated.length && !route.some(stop => stop.paper === dated[0])) latest.push({paper: dated[0], theme: theme.index, year: papers[dated[0]].year});
    }
    latest.sort((a, b) => b.year - a.year || a.paper - b.paper);
    return {route, bridges: joined, apart: apart.slice(0, 6), latest: latest.slice(0, 6)};
  }

  // ======================================================================================
  // 9. Running it: in a Web Worker when the page allows it, and once per selection
  // ======================================================================================

  // Where this file was loaded from: the page starts the same file again as a worker.
  const scriptURL = typeof document !== 'undefined' && document.currentScript ? document.currentScript.src : '';

  // Worker side: build the model of the papers received, report progress, send the model back.
  if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
    globalThis.onmessage = event => {
      try {
        const model = build(event.data.papers, event.data.options || {}, (stage, share) => postMessage({stage, share}));
        postMessage({model});
      } catch (error) { postMessage({error: String((error && error.message) || error)}); }
    };
  }

  const KEEP = 3;                          // models kept in memory (the latest selections)
  const kept = new Map();                  // signature of a selection -> its model
  const marks = new WeakMap();             // list of papers -> its signature
  let running = null;                      // the model being built: {key, worker, promise}

  /** A short fingerprint of what the network reads: it changes when a paper or its text changes. */
  function signature(papers) {
    if (marks.has(papers)) return marks.get(papers);
    let hash = 0x811c9dc5;
    const mix = text => { for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0; };
    for (const paper of papers) {
      mix(String(paper.id ?? '') + '|' + String(paper.title ?? '') + '|' + String(paper.abstract ?? '').length + '|');
      for (const keyword of paper.keywords || []) mix(String(keyword) + ';');
    }
    const mark = papers.length + ':' + hash.toString(36);
    marks.set(papers, mark);
    return mark;
  }

  /** The model of these papers if it is already built, else null. */
  const cached = papers => kept.get(signature(papers)) || null;

  /**
   * Build the model of a selection, once. The work runs in a Web Worker so that the page stays
   * responsive; where a worker cannot start (or fails) it runs on the page after a short pause.
   * A new selection replaces one still being built.
   * @param {Array} papers the selection
   * @param {(stage:string, share:number) => void} onProgress 'train' with the share done, then 'map'
   * @returns {Promise<object>} the model (see build)
   */
  function prepare(papers, onProgress = null) {
    const key = signature(papers);
    if (kept.has(key)) return Promise.resolve(kept.get(key));
    if (running && running.key === key) return running.promise;
    if (running && running.worker) running.worker.terminate();
    const text = papers.map(({title, abstract, keywords}) => ({title, abstract, keywords}));
    const store = model => {
      kept.set(key, model);
      while (kept.size > KEEP) kept.delete(kept.keys().next().value);
      return model;
    };
    const onPage = () => new Promise(resolve => setTimeout(() => resolve(store(build(text, {}, onProgress))), 30));
    const job = {key, worker: null, promise: null};
    job.promise = new Promise(resolve => {
      try { job.worker = scriptURL && typeof Worker !== 'undefined' ? new Worker(scriptURL) : null; } catch { job.worker = null; }
      if (!job.worker) return resolve(onPage());
      job.worker.onmessage = ({data}) => {
        if (data.stage) { if (onProgress) onProgress(data.stage, data.share); return; }
        job.worker.terminate();
        resolve(data.model ? store(data.model) : onPage());
      };
      job.worker.onerror = () => { job.worker.terminate(); resolve(onPage()); };
      job.worker.postMessage({papers: text});
    }).finally(() => { if (running === job) running = null; });
    running = job;
    return job.promise;
  }

  const core = {MAX_THEMES, random, tidy, eachTerm, phraseOf, termsOf, read, train, embed, neighbours, smooth, layout, build, themeCount, themes,
    sentences, vectorOf, digest, variants, links, guide};
  globalThis.ReviewNeural = {CONFIG, core, signature, cached, prepare};
})();
