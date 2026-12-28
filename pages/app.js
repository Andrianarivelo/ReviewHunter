import {syncControls} from './sync.js';
import {createStore,get,set} from 'idb-keyval';
import {normalize,parseText,readPDF,uniqueItems,fetchDOI,selectScope} from './library.js';

const storage = createStore('reviewhunter-web-v1','library');
// Longest wait for a paired desktop library before the page shows the browser library instead.
const PAIRED_BOOT_MS = 20000;
// After a deployment the page reloads by itself. While a dialog is open it checks again this often.
const UPDATE_RETRY_MS = 2000;
let worker, pending, toastTimer, pdfUrl;
const raw = x => Alpine.raw(x);
const distinct = list => [...new Set(list)].filter(Boolean).sort((a,b)=>a.localeCompare(b));
const blank = () => ({title:'', authors:'', year:'', journal:'', doi:'', keywords:'', collections:'', note:'', abstract:''});

function stopAnalysis() {
  worker?.terminate();
  worker = null;
  pending?.reject(new Error('Analysis cancelled'));
  pending = null;
}

function analyse(payload) {
  if (pending) stopAnalysis();
  worker ??= new Worker('./worker.js');
  return new Promise((resolve,reject) => {
    pending = {reject};
    worker.onmessage = ({data}) => {
      pending = null;
      if (data.error) { stopAnalysis(); reject(new Error(data.error)); }
      else resolve(data.result);
    };
    worker.onerror = () => {
      pending = null; stopAnalysis();
      reject(new Error('Could not start the analysis engine. Check your connection and retry.'));
    };
    worker.postMessage(JSON.stringify(payload));
  });
}

function download(content, name) {
  if (window.reviewSaveFile) return window.reviewSaveFile(new Blob([content],{type:'application/json'}),name);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content],{type:'application/json'}));
  a.download = name;
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}

window.reviewApp = (platform = null) => ({
  ...window.insightsPart(), ...syncControls(platform), blankForm:blank, cancelAnalysis:stopAnalysis, normalizePaper: normalize,
  dark:false, ready:false, menu:false, modeMenu:false, modal:'', busy:false, message:'', warning:'',
  virtual:'graph', note:{open:false}, selectedAuthor:null, tagFilter:[], includeSub:false,
  demo:true, samples:[], personal:[], collections:[], facets:{authors:[]}, allTags:[],
  selectedCollectionId:null, query:'', order:'newest', shown:40, current:null, form:blank(), tab:'file', identifier:'',
  revision:0, localError:'', fileCollection:'',
  get items() { return this.mirror ? this.remote : this.demo ? this.samples : this.personal; },
  get libraryName() { return this.mirror ? (this.portable?'File library':this.direct?'Drive library':'Desktop library') : this.demo ? 'Sample library' : 'My library'; },
  get pageName() {
    if (this.virtual==='graph') return this.insightTitle();
    if (this.virtual==='collection') return this.collections.find(c=>c.id===this.selectedCollectionId)?.name;
    return this.virtual==='starred' ? 'Starred' : 'All papers';
  },
  get filtered() {
    const search = this.query.toLowerCase().trim();
    const results = raw(this.items).filter(p=>
      (this.virtual!=='starred'||p.starred) &&
      (this.virtual!=='collection'||p.collections.includes(this.pageName)) &&
      (!search || [p.title,...p.authors,...p.keywords,p.doi,p.journal,p.abstract,p.year,p.note].join(' ').toLowerCase().includes(search)));
    return results.sort((a,b)=>this.order==='title'?a.title.localeCompare(b.title):
      this.order==='oldest'?(a.year||Infinity)-(b.year||Infinity):(b.year||0)-(a.year||0));
  },
  async init() {
    if (!platform && "serviceWorker" in navigator) {
      // A new site version took over a page that was running the previous one: reload once so
      // the page and its cached files match. The first worker to take charge of a page that
      // came straight from the network (a first visit) changes nothing, so it does not reload.
      let controlled = !!navigator.serviceWorker.controller, reloading = false;
      // Never reload behind an open dialog, an import or an edit being sent: wait for it to end.
      const update = () => (this.modal || this.busy || this.sending) ? setTimeout(update,UPDATE_RETRY_MS) : location.reload();
      navigator.serviceWorker.addEventListener('controllerchange',()=>{
        const replaced = controlled;
        controlled = true;
        if (!replaced || reloading) return;
        reloading = true;
        update();
      });
      navigator.serviceWorker.register("./sw.js").catch(()=>this.toast("Offline caching is unavailable."));
    }
    window.api = {get:(url,params)=>this.analyseScope(url.split('/').pop(),params)};
    try {
      const library = await get('state',storage);
      this.revision = library?.revision || 0;
      this.personal = library?.papers || [];
      this.demo = !library || library.demo;
      this.dark = !!library?.dark;
    } catch { this.localError = 'Browser storage is unavailable. Enable site data to save papers.'; }
    if (this.demo) await this.loadSample();
    this.sidebar();
    // A paired browser opens the desktop library directly. Give the first connection a few
    // seconds before showing anything, so the sample library does not flash first.
    await Promise.race([this.initSync(), new Promise(done=>setTimeout(done,PAIRED_BOOT_MS))]);
    this.ready = true;
    // A pairing link that could not open the library yet shows why. "#drive" opens the panel.
    if (this.phoneRequested || (this.pairArrived && !this.mirror) || location.hash==='#drive') this.show('drive');
    // Public links identify a view only. Library IDs and search terms stay local.
    const linkedView=()=>this.insightKinds.find(v=>location.hash==='#insights/'+v.id)?.id;
    window.addEventListener('hashchange',()=>{
      if (linkedView()) this.openInsight(linkedView());
      else if (location.hash==='#drive') this.show('drive');
    });
    if (platform || (this.direct && !linkedView())) this.navigate('all');
    else await this.openInsight(linkedView()||'overview');
    this.$watch('insight.selected', value => {
      if (value) this.$nextTick(()=>this.$refs.rail.querySelector('button')?.focus());
    });
  },
  async loadSample() {
    if (this.samples.length) return;
    try {
      const response = await fetch('./sample.json');
      if (!response.ok) throw new Error();
      const papers = await response.json();
      this.samples = papers.map(p => {
        const text = p.title + ' ' + p.keywords.join(' ');
        const categories = [['Memory consolidation',/consolidation/i],['Sleep deprivation',/deprivation/i],
          ['REM sleep',/\bREM\b/i],['Sleep spindles',/spindle/i]];
        return {...p, collections:categories.filter(([,test])=>test.test(text)).map(([name])=>name)};
      });
    } catch { this.demo=false; this.toast('Sample unavailable. Your library is still accessible.'); }
  },
  sidebar() {
    const papers = raw(this.items);
    this.collections = distinct(papers.flatMap(p=>p.collections)).map((name,i)=>({name,id:i+1,
      count:papers.filter(p=>p.collections.includes(name)).length}));
    this.allTags = distinct(papers.flatMap(p=>p.keywords)).map(name=>({name}));
    this.facets.authors = distinct(papers.flatMap(p=>p.authors)).map(name=>({name}));
  },
  async analyseScope(kind,params) {
    const {inside,outside,label} = selectScope(raw(this.items),params,this.collections);
    const select = papers => papers.slice(0,2001).map(({id,authors,title,year,journal,keywords,abstract,fulltext}) =>
      ({id,authors,title,year,journal,keywords,abstract,fulltext:kind==='concepts'?'':fulltext||''}));
    if (kind==='profile') {
      if (pending) stopAnalysis();
      return {scope:{label,items:inside.length},papers:inside.map(({id,authors,title,year,journal,keywords})=>
        ({id,authors,title,year,journal,keywords}))};
    }
    // Text of the selection for the neural insights (neural.js trains on it in this browser).
    if (kind==='corpus') {
      if (pending) stopAnalysis();
      const papers=inside.slice(0,2000).map(({id,authors,title,year,journal,keywords,abstract})=>
        ({id,authors,title,year,journal,keywords,abstract:String(abstract||'').replace(/\s+/g,' ').trim().slice(0,2400)}));
      return {scope:{label,items:papers.length},papers,
        limits:{no_abstract:papers.filter(p=>!p.abstract).length,scope_capped:inside.length>2000,max_items:2000}};
    }
    return analyse({kind,papers:select(inside),comparison:kind==='words'?select(outside):[],
      label,focus:params.focus,source:params.source});
  },
  formatAuthors(authors) { return authors?.join(', ') || ''; },
  clearItem() { this.current = null; },
  closeContextMenu() { this.menu=false; this.modeMenu=false; this.query=''; },
  toast(message) {
    clearTimeout(toastTimer);
    this.message = message;
    toastTimer = setTimeout(()=>this.message='',4800);
  },
  async persist(papers, demo=this.demo) {
    if (this.localError) throw new Error(this.localError);
    const save = async () => {
      const previous = await get('state',storage);
      if ((previous?.revision || 0)!==this.revision) throw new Error('Your library changed in another tab. Reload this page before saving.');
      const revision = this.revision+1;
      await set('state', {papers:raw(papers),demo,dark:this.dark,revision}, storage);
      this.revision = revision;
      this.personal = papers; this.demo=demo;
      this.sidebar();
    };
    if (navigator.locks) return navigator.locks.request('reviewhunter-save',save);
    return save();
  },
  async switchMode() {
    if (this.mirror) return this.leaveDesktop();
    this.modeMenu=false;
    const target = !this.demo;
    if (target) await this.loadSample();
    if (target && !this.samples.length) return;
    try { await this.persist(this.personal,target); }
    catch (e) { this.toast(e.message); return; }
    this.navigate('all');
    if (!platform && this.items.length) this.openInsight('overview');
  },
  async theme() {
    this.dark=!this.dark;
    this.$nextTick(()=>{ if(this.virtual==='graph' && this.insightHasData()) this.renderInsight(); });
    try { await this.persist(this.personal); } catch(e) { this.toast(e.message); }
  },
  navigate(view, id=null) {
    this.insight.request++;
    if (pending) stopAnalysis();
    this.insight.selected=null;
    this.virtual=view; this.selectedCollectionId=id; this.shown=40;
    this.closeContextMenu();
    document.querySelector('.library-list')?.scrollTo(0,0);
  },
  search(value) {
    if (this.virtual==='graph') this.navigate('all');
    this.query=value; this.shown=40;
  },
  show(name) {
    this.menu=false; this.modeMenu=false; this.warning='';
    this.modal=name;
    if (platform) document.getElementById('library-dialog').scrollTop=0;
    if (name==='drive' && this.driveSession && !this.mirror && !this.driveChoices.length) this.refreshDrive();
    const dialog=document.getElementById('library-dialog');
    if (!dialog.open) dialog.showModal();
    this.$nextTick(()=>dialog.querySelector('h2')?.focus());
  },
  hide() {
    if (this.busy || this.sending) return;
    if (this.modal==='drive' && !this.driveSession) this.closeSource();
    document.getElementById('library-dialog').close(); this.modal='';
    this.current=null;
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
  },
  openItem(id) {
    this.current = this.items.find(p=>p.id===id);
    if (this.current) this.show('paper');
  },
  openPDF() {
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    pdfUrl = URL.createObjectURL(new Blob([this.current.pdf],{type:'application/pdf'}));
    window.open(pdfUrl,'_blank','noopener');
  },
  add() {
    this.current=null; this.form=blank(); this.identifier='';this.tab='file';
    this.fileCollection = (this.mirror || !this.demo) && this.virtual==='collection' ? this.pageName : '';
    this.form.collections = this.fileCollection;
    this.show('add');
  },
  edit() {
    const p = raw(this.current);
    this.form = {...p,authors:p.authors.join('; '), keywords:(p.ownKeywords||p.keywords).join('; '), collections:p.collections.join('; ')};
    this.show('edit');
  },
  async operation(fn) {
    if (this.busy) return;
    this.warning=''; this.busy=true;
    try { await fn(); }
    catch (e) { this.warning=e.message; return; }
    finally { this.busy=false; }
    this.hide();
  },
  async saveBatch(records) {
    if (!this.busy) return;
    const current = raw(this.mirror?this.remote:this.personal);
    const added = uniqueItems(current,records);
    if (!added.length) throw new Error('These references are already in your library.');
    const extra = this.fileCollection.split(';').map(s=>s.trim()).filter(Boolean);
    const entries = added.map(p=>({...p, id:crypto.randomUUID(),collections:distinct([...p.collections,...extra])}));
    if (this.mirror) {
      await this.sendEdits(null,null,entries);
      this.navigate('all');
      return;
    }
    await this.persist([...entries,...current],false);
    this.navigate('all');
    this.toast(`Saved ${added.length} to My library` + (added.length===records.length?'':` · skipped ${records.length-added.length} duplicates`));
  },
  async importFiles(files) {
    if (!files.length) return;
    await this.operation(async()=>{
      const batch = [];
      for (const file of files) {
        if (/\.pdf$/i.test(file.name)) batch.push(await readPDF(file));
        else batch.push(...parseText(file.name,await file.text()));
      }
      await this.saveBatch(batch);
    });
  },
  async submit() {
    await this.operation(async()=>{
      if (this.modal==='edit') {
        const p = normalize(raw(this.form));
        if (this.mirror) {
          const before=raw(this.current);
          // Preserve exact desktop values for untouched fields, including commas in keywords.
          for (const [k,v] of Object.entries({...before,keywords:before.ownKeywords})) {
            if (k in p && this.form[k]===(Array.isArray(v)?v.join('; '):v)) p[k]=v;
          }
          await this.sendEdits(before,p);
          return;
        }
        await this.persist(raw(this.personal).map(item=>item.id===this.current.id?{...p,id:item.id}:item));
        this.navigate('all'); return;
      }
      if (this.tab==='manual') this.fileCollection='';
      await this.saveBatch([this.tab==='doi' ? await fetchDOI(this.identifier) : normalize(raw(this.form))]);
    });
  },
  async star(paper) {
    try {
      if (this.mirror) return await this.sendEdits(raw(paper),{...raw(paper),starred:!paper.starred});
      await this.persist(raw(this.personal).map(p=>p.id===paper.id?{...p,starred:!p.starred}:p));
      if (this.current) this.current = this.personal.find(p=>p.id===paper.id);
    } catch(e) { this.toast(e.message); }
  },
  async removePaper() {
    await this.operation(async()=>{
      if (this.mirror) return this.sendEdits(raw(this.current),null);
      await this.persist(raw(this.personal).filter(item=>item.id!==this.current.id));
      this.navigate('all');
    });
  },
  async copyCitation() {
    const p = this.current;
    try {
      await navigator.clipboard.writeText([this.formatAuthors(p.authors),p.year && '('+p.year+').',p.title,
        p.journal,p.doi && 'https://doi.org/'+p.doi].filter(Boolean).join(' '));
      this.warning='Reference copied.';
    } catch { this.warning='Clipboard access is unavailable in this browser.'; }
  },
  exportLibrary() {
    download(JSON.stringify(raw(this.personal).map(({pdf,...p})=>p),null,2),'ReviewHunter-library.json');
  },
});
