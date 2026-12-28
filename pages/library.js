import Papa from 'papaparse';
import { Cite } from '@citation-js/core';
import '@citation-js/plugin-bibtex';
import '@citation-js/plugin-ris';

const clean = value => String(value ?? '').trim();
const list = (value, separator = /[;\n]/) =>
  (Array.isArray(value) ? value : String(value || '').split(separator)).map(clean).filter(Boolean);
const doi = value => clean(value).replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '');

export function normalize(raw) {
  const title = clean(raw.title);
  if (!title) throw new Error('Every reference needs a title.');
  const year = String(raw.year || raw.issued?.['date-parts']?.[0]?.[0] || '').match(/\d{4}/)?.[0];
  const authors = Array.isArray(raw.author) ? raw.author.map(a => typeof a==='string' ? a :
    a.literal || a.name || [a.given,a.family].filter(Boolean).join(' ')) : raw.authors || raw.author;
  const record = {
    title, authors:list(authors), year:year ? Number(year) : null,
    doi:doi(raw.doi || raw.DOI), journal:clean(raw.journal || raw['container-title'] || raw.publisher),
    keywords:list(raw.keywords || raw.keyword || raw.tags, /[,;\n]/),
    abstract:clean(raw.abstract), note:clean(raw.note), starred:raw.starred === true,
    collections:list(raw.collections || raw.collection), fulltext:String(raw.fulltext || ''),
    license:clean(raw.license),
  };
  if (raw.pdf instanceof Blob) record.pdf = raw.pdf;
  return record;
}

export function parseText(name, text) {
  const ext = name.split('.').pop().toLowerCase();
  let rows;
  if (ext==='json') {
    const json = JSON.parse(text);
    rows = Array.isArray(json) ? json : json.papers;
  } else if (ext==='csv') {
    const parsed = Papa.parse(text, {header:true,skipEmptyLines:'greedy',transformHeader:h=>h.trim().toLowerCase()});
    if (parsed.errors.some(e => e.type !== 'Delimiter')) throw new Error(parsed.errors[0].message);
    rows = parsed.data;
  } else if (ext==='bib' || ext==='ris') rows = new Cite(text).data;
  if (!Array.isArray(rows) || !rows.length) throw new Error('No references found. Try BibTeX, RIS, CSV with a title column, or JSON.');
  return rows.map(normalize);
}

export async function readPDF(file) {
  const pdfjs = await import('./pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.mjs',location.href).href;
  // A document provider's temporary read grant can expire when the app closes.
  const bytes = await file.arrayBuffer();
  const pdfFile = new Blob([bytes], {type:'application/pdf'});
  const task = pdfjs.getDocument({data: bytes,isEvalSupported:false});
  try {
    const pdf = await task.promise;
    const {info} = await pdf.getMetadata();
    const pages = [];
    for (let n=1;n<=pdf.numPages;n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      pages.push(content.items.map(t=>t.str + (t.hasEOL ? '\n' : ' ')).join('').replace(/-\n(?=[a-z])/g,''));
      page.cleanup();
    }
    const fulltext = pages.join('\n');
    return normalize({title:info.Title || file.name.replace(/\.pdf$/i,''), authors:info.Author,
      abstract:fulltext.match(/\babstract\b\s*[:.—-]?\s*([\s\S]{80,3500}?)\s*(?:\bkeywords\b|\bintroduction\b)/i)?.[1],
      fulltext,pdf:pdfFile});
  } finally { await task.destroy(); }
}

export function uniqueItems(current, added) {
  const keys = new Set();
  const identity = p => [p.doi && 'doi:' + doi(p.doi).toLowerCase(),
    'title:' + p.title.toLowerCase().replace(/\s+/g,' ') + '|' + (p.year || '')].filter(Boolean);
  for (const p of current) identity(p).forEach(id=>keys.add(id));
  return added.filter(p => {
    const ids = identity(p);
    if (ids.some(id=>keys.has(id))) return false;
    ids.forEach(id=>keys.add(id));
    return true;
  });
}

// Never include notes, files or the unselected library in a network request.
export async function fetchDOI(value) {
  const id = doi(value);
  if (!/^10\.\d{4,9}\/\S+$/i.test(id)) throw new Error('Enter a DOI such as 10.1038/nature12373.');
  const response = await fetch('https://api.crossref.org/works/' + encodeURIComponent(id), {signal:AbortSignal.timeout(16000)});
  if (!response.ok) throw new Error('Crossref lookup failed. Check the DOI or enter the reference by hand.');
  const {message:m} = await response.json();
  const plain = text => clean(text).replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');
  return normalize({...m,title:plain(m.title?.[0]),abstract:plain(m.abstract),journal:m['container-title']?.[0],keywords:m.subject});
}

export function selectScope(papers, params, collections) {
  const ids = params.collection_ids || (params.collection_id ? [params.collection_id] : []);
  const names = new Set(collections.filter(c=>ids.includes(c.id)).map(c=>c.name));
  const inside = [], outside = [];
  for (const paper of papers) {
    const included = (!ids.length || paper.collections?.some(name=>names.has(name))) &&
      (!params.author || paper.authors.includes(params.author)) && (!params.tag || paper.keywords.includes(params.tag));
    (included ? inside : outside).push(paper);
  }
  return {inside, outside, label:[...names].join(' + ') || params.author || params.tag || 'Whole library'};
}
