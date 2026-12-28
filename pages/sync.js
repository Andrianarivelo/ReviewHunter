import {resumeImport,selectImport,savedImport,readImport,saveImport,forgetImport,saveCount} from './saved-library.js';
import {journal,peerKey} from './peers.js';
import {openPortable,publish,pull} from './portable.js';
import {addition,change,preview,sign} from './edits.js';
import {AccessLost, LibraryUnavailable, Unpaired, authorize, driveSource, folderSource, paired, readPairing, validClient} from './drive.js';

const localKey = 'reviewhunter-google';
// The pairing code issued by the desktop app: the only credential this site ever stores.
const pairKey = 'reviewhunter-pairing';
const handoffKey = 'reviewhunter-pair-new';   // Written by pair.html, read once here.
const incomplete = 'This pairing link is incomplete. Open it again from the desktop app.';
const configID = typeof GOOGLE_WEB_CLIENT !== 'undefined' ? GOOGLE_WEB_CLIENT : '';
const time = value => new Date(value).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});

// A pairing code comes from the desktop app ("Open my library online") or from its QR code.
// It normally arrives through pair.html, which leaves it in this tab's session storage; a
// link ending in "#pair=<code>" on this page is accepted too. The code leaves the address
// bar and the session at once, is validated, then kept so later visits reconnect with no setup.
function loadPairing() {
  const link = /^#pair=(.*)$/.exec(location.hash);
  let code = null, pair = null;
  if (link) {
    history.replaceState(null,'',location.pathname+location.search);
    code = link[1];
  } else try {
    code = sessionStorage.getItem(handoffKey);
    sessionStorage.removeItem(handoffKey);
  } catch {}
  const arrived = code !== null;
  if (arrived) {
    pair = readPairing(code);
    if (pair) try { localStorage.setItem(pairKey,code); } catch {}
  }
  const broken = arrived && !pair;
  if (!pair) try { pair = readPairing(localStorage.getItem(pairKey) || ''); } catch {}
  return {pair, arrived, broken};
}

export function syncControls(platform = null) {
  let phoneKey='', returnTimer;
  function takePhone() {
    const match=/^#phone=([\w-]{87})$/.exec(location.hash);
    if (!match) return false;
    history.replaceState(null,'',location.pathname+location.search);
    phoneKey=match[1];
    return true;
  }
  let source, expiryTimer, refreshTimer, generation=0, version='', folder='';
  const errorMessage = error => platform && error instanceof Unpaired
    ? 'Pairing expired. Reconnect Google Drive API on desktop and choose “Pair a phone” again.'
    : error.message;
  let {pair, arrived, broken} = platform ? {pair:readPairing(platform.loadPairing())} : loadPairing();
  // The user left the desktop library on this page: do not reopen it uninvited until asked.
  let paused = false;
  let saved, sync, desktop=[], queued=new Map(), book;
  const preference=id=>'reviewhunter-direct:'+id;
  function wantsDirect(id) {
    try { return localStorage.getItem(preference(id))==='1'; } catch { return false; }
  }
  function track() {
    try { localStorage.setItem(sync.inbox,JSON.stringify([...queued.keys()])); } catch {}
  }
  try { saved = JSON.parse(localStorage.getItem(localKey)); } catch {}
  return {
    phoneRequested:!platform && takePhone(),phoneLink:'',phoneError:'',phoneUntil:'',
    keepFile:!!platform,remembered:null,kept:false,fileBusy:false,storageNotice:'',pdfCount:0,
    portable:false,direct:false,canDirect:false,changeCount:0,conflicts:[],pdfLinks:{},transferStatus:'',
    sending:false, pendingEdits:0, syncConflict:false, mirror:false, remote:[], syncing:false, driveError:'', driveChecked:'', driveUpdated:'', driveLabel:'',
    driveSession:'', driveAccount:'', driveSearched:'', pdfsPending:false, waitingFolder:'', latestPdf:'',
    driveClient:saved?.client || configID, driveMode:saved?.mode==='folder'?'folder':'api',
    canPick:!!window.showDirectoryPicker, origin:location.origin, driveChoices:[], driveWaiting:false,
    // paired: this browser holds a desktop pairing. pairArrived: it came with this page load.
    paired:!!pair, pairArrived:arrived,
    driveReady() { return validClient(this.driveClient.trim()); },
    driveStatus() {
      if (this.driveError) return 'Check Drive';
      if (this.portable) return 'File sync';
      if (this.direct && !this.syncing) return 'Web + Android';
      if (this.syncing) return this.driveSession ? 'Checking…' : 'Connecting…';
      if (this.mirror) return this.pendingEdits ? 'Edits pending' : this.pdfsPending ? 'PDFs pending' : 'Library connected';
      if (this.driveChoices.length) return 'Choose library';
      return this.driveSession ? 'Waiting for library' : 'Connect Drive';
    },
    libraryStatus() {
      if (this.syncing) return 'Checking…';
      if (this.driveError && this.driveSession) return 'Needs attention';
      if (this.mirror) return this.paperCount(this.remote.length);
      if (this.driveChoices.length) return 'Choose library';
      if (this.waitingFolder) return 'Folder found';
      return this.driveSession ? 'Waiting for desktop' : 'Not connected';
    },
    // Start following the desktop. Returns a promise that settles after the first attempt,
    // so the app can open straight on the desktop library instead of the sample.
    async initSync() {
      const refresh = () => {
        if (document.hidden) return;
        if (!source) this.followDesktop();
        else if (this.mirror || (this.driveVisible() && !this.driveChoices.length)) this.refreshDrive();
      };
      document.addEventListener('visibilitychange',refresh);
      window.addEventListener('online',refresh);
      window.addEventListener('pagehide',event=>{
        if (source && !(this.portable && event.persisted)) this.disconnected();
      });
      // A page restored from the back/forward cache lost its session in pagehide.
      window.addEventListener('pageshow',event=>{ if (event.persisted) this.followDesktop(); });
      // A pairing link pasted into a tab that is already open: take it and follow the new pairing.
      if (!platform) window.addEventListener('hashchange',()=>{
        if (takePhone()) {
          this.phoneRequested=true; this.phoneLink=this.phoneError='';
          if (!this.modal || this.modal==='drive') this.show('drive');
          return;
        }
        if (!location.hash.startsWith('#pair=')) return;
        const next = loadPairing();
        if (source) this.disconnected();
        if (next.pair) { pair=next.pair; this.paired=true; }
        this.driveError=next.broken?incomplete:'';
        this.show('drive');
        if (!next.broken) this.followDesktop(true);
      });
      if (broken) this.driveError=incomplete;
      const run=generation;
      try { this.remembered=await savedImport(); } catch {}
      if (run!==generation) return;
      if (this.remembered && resumeImport() && !arrived && !this.phoneRequested && !location.hash.startsWith('#pair=')) {
        return this.reopenFile();
      }
      return this.followDesktop();
    },
    // Never switch libraries behind an import or editor. A manual connection searches only
    // while its panel is open. A paired browser also follows when no dialog is open.
    driveVisible() {
      return this.mirror || this.modal==='drive' || (this.driveSession==='paired' && !this.modal);
    },
    // Connect with the stored pairing. Safe to call at any time; does nothing when unpaired or busy.
    // asked: the user requested it, which also ends a pause started by leaveDesktop().
    async followDesktop(asked=false) {
      if (asked) paused=false;
      if (!pair || paused || source || this.syncing || this.mirror) return;
      return this.connectDrive(false,pair);
    },
    // Switch to the browser library for now. The pairing stays, so the next visit follows the desktop again.
    leaveDesktop() {
      if (this.portable) selectImport(false);
      paused=true;
      this.disconnected();
    },
    // Android scans the desktop code in-app. Never put it in a URL or Web Storage.
    pairDevice(code) {
      const next = readPairing(code);
      if (!platform || !next || this.syncing || this.driveSession || pair) return false;
      if (!platform.savePairing(code)) {
        this.driveError = 'Could not protect this pairing on your phone. Check your screen lock and try again.';
        return false;
      }
      pair=next;
      this.paired=true;
      this.followDesktop(true);
      return true;
    },
    forgetPairing() {
      platform?.forgetPairing();
      pair=null; this.paired=false;
      try { localStorage.removeItem(pairKey); } catch {}
    },
    // The user's own decision to stop following the desktop on this browser.
    unpair() {
      this.forgetPairing();
      this.disconnected();
    },
    async sendToPhone(code) {
      if (platform || !phoneKey || !this.direct || this.portable || this.syncing || this.sending) return;
      const run=generation;
      this.phoneLink=this.phoneError='';
      this.sending=true;
      try {
        const link=await source.toPhone(phoneKey,code,folder);
        if (run!==generation) return;
        this.phoneLink=link;
        clearTimeout(returnTimer);
        returnTimer=setTimeout(()=>{ this.phoneLink=''; },120000);
      } catch(e) { if (run===generation) this.phoneError=e.message; }
      finally { if (run===generation) this.sending=false; }
    },
    cancelPhone() {
      this.phoneRequested=false; this.phoneLink=phoneKey=this.phoneError='';
    },
    async connectDrive(local=false, pairing=null, temporary=null) {
      if (this.syncing || this.mirror) return;
      this.closeSource();
      this.driveError=''; this.syncing=true;
      const run = generation;
      try {
        const client = this.driveClient.trim();
        const session = temporary && platform ? driveSource(temporary.token,temporary.expires,fetch,{pinned:temporary.folder}) :
          pairing ? await paired(pairing) : local ? await (platform ? platform.folderSource() : folderSource()) : await authorize(client,this.driveMode);
        if (run!==generation) { session.close(); return; }
        source = session;
        this.driveSession=temporary?'phone':pairing?'paired':local?'local':'google';
        if (temporary) this.phoneUntil=time(temporary.expires);
        // While the library is not there yet, look for it every 15 seconds.
        refreshTimer=setInterval(()=>{
          if (!document.hidden && navigator.onLine && this.driveVisible() && !this.driveChoices.length) this.refreshDrive();
        },15000);
        if (!local) {
          if (!pairing && !temporary) try { localStorage.setItem(localKey,JSON.stringify({client,mode:this.driveMode})); } catch {}
          session.account().then(name=>{ if (run===generation) this.driveAccount=name; }).catch(()=>{});
          // A paired session renews its own access. A manual sign-in ends with its token.
          if (!session.renews) expiryTimer = setTimeout(()=>this.disconnected('Session expired. Sign in again.'),session.expires-Date.now());
        }
      } catch(e) {
        if (run===generation && e.name!=='AbortError') {
          if (e instanceof Unpaired) this.forgetPairing();
          this.driveError=errorMessage(e);
        }
        return;
      } finally { if (run===generation) this.syncing=false; }
      return this.refreshDrive();
    },
    async reopenFile() {
      if (!this.remembered || this.syncing || this.sending) return;
      if (this.mirror) this.leaveDesktop();
      if (this.modal!=='drive' && this.ready) this.show('drive');
      await this.openSnapshot(null,true);
    },
    async removeOfflineCopy() {
      if (this.fileBusy || this.sending || this.syncing) return;
      try {
        await forgetImport();
        this.kept=false; this.remembered=null;
        this.storageNotice='Offline copy removed. Keep your original file to reopen this library.';
      } catch { this.driveError='Could not remove the offline copy. Try again.'; }
    },
    async openSnapshot(file,restore=false) {
      if ((!file && !restore) || this.syncing || this.sending || (source && !this.portable)) return;
      const replacing=this.portable;
      if (!replacing) this.closeSource();
      this.driveError=''; this.syncing=this.fileBusy=true;
      const run=generation;
      try {
        if (restore) file=await readImport();
        const session=await openPortable(file);
        if (run!==generation) return;
        if (replacing && session.book.tag!==book.tag) {
          this.driveError='This file belongs to another library. Close the current library to open it separately.';
          return;
        }
        await pull(session,'',session.book);
        if (run!==generation) return;
        this.storageNotice='';
        let keep=restore || (replacing?this.kept:this.keepFile);
        if (keep && !restore) {
          try { this.remembered=await saveImport(session,file); }
          catch {
            keep=false;
            this.storageNotice='Opened for this session only. Check space and storage permissions to keep a copy.';
          }
        }
        if (run!==generation) return;
        this.kept=keep;
        selectImport(keep);
        paused=true;
        source=session; book=session.book; sync=session.sync; desktop=session.papers;
        this.pdfLinks=session.links; this.portable=this.direct=true;
        this.driveSession='file'; this.driveLabel=file.name; this.driveUpdated=time(file.lastModified||Date.now());
        this.driveChecked=time(Date.now());
        this.transferStatus='';
        this.renderChanges();
        this.fileBusy=false;
        if (!replacing) this.hide();
        if (!restore) this.toast(this.storageNotice || ((replacing?'Refreshed':keep?'Saved offline':'File opened')+' · '+this.paperCount(this.remote.length)));
      } catch {
        if (run!==generation) return;
        if (restore) selectImport(false);
        this.driveError=restore?'Could not restore the saved copy. Reopen the original library file.':
          'Could not open this copy. Select a ReviewHunter .json.gz library and allow site storage.';
      } finally { if (run===generation) this.syncing=this.fileBusy=false; }
    },
    renderChanges() {
      const base=preview(desktop,queued.values());
      const view=book ? book.render(base) : {papers:base,conflicts:[]};
      this.conflicts=view.conflicts;
      this.changeCount=book?.items.size||0;
      const files=new Set();
      let attached=0;
      for (const paper of view.papers) {
        if (paper.pdf) attached++;
        for (const name of paper.pdfs||[]) files.add(name);
      }
      this.pdfCount=attached+files.size;
      if (this.kept && this.remembered && this.remembered.count!==view.papers.length) {
        this.remembered.count=view.papers.length;
        saveCount(book.tag,view.papers.length).catch(()=>{this.storageNotice='Reopen this file to refresh the library count.';});
      }
      this.applyMirror(view.papers);
    },
    async toggleDirect() {
      if (!this.canDirect || this.syncing || this.sending || !sync) return;
      const run=generation;
      this.syncing=true;
      try {
        const next=book?null:await journal(await peerKey(sync.key));
        if (next) await pull(source,folder,next);
        if (run!==generation) return;
        book=next;
        this.phoneLink='';
        this.direct=!!book;
        try { localStorage.setItem(preference(sync.inbox),book?'1':'0'); } catch {}
        this.driveError=this.transferStatus='';
        this.renderChanges();
      } catch(e) { if (run===generation) this.driveError=e.message; }
      finally { if (run===generation) this.syncing=false; }
    },
    saveChanges() {
      if (!book || !book.items.size) return;
      const blob=new Blob([book.export()],{type:'application/json'});
      const name='ReviewHunter-changes-'+Date.now()+'.json';
      if (window.reviewSaveFile) return window.reviewSaveFile(blob,name);
      const a=document.createElement('a');
      a.href=URL.createObjectURL(blob); a.download=name; a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    },
    async mergeChanges(file) {
      if (!book || !file || this.sending || this.syncing) return;
      const run=generation;
      this.sending=true; this.transferStatus='';
      try {
        if (file.size>128*1024*1024) throw Error('This file exceeds 128 MiB.');
        const text=await file.text();
        if (run!==generation) return;
        const incoming=await book.readFile(text);
        if (run!==generation) return;
        await publish(source,folder,sync,book,incoming);
        if (run!==generation) return;
        this.transferStatus=incoming.length?'Merged '+incoming.length+' change set'+(incoming.length===1?'':'s')+'.':'Already up to date.';
        this.driveError='';
      } catch(e) { if (run===generation) this.transferStatus=e.message; }
      finally {
        if (run===generation) {
          this.sending=false;
          this.renderChanges();
        }
      }
    },
    async refreshDrive(choice='') {
      if (!source || this.syncing || this.sending) return;
      const run = generation;
      this.syncing=true;
      try {
        if (this.portable) {
          const count=await pull(source,folder,book);
          if (run!==generation) return;
          if (count) this.renderChanges();
          this.driveError='';
          return;
        }
        const choices = await source.libraries();
        if (run!==generation || !this.driveVisible()) return;
        this.driveSearched=time(Date.now());
        this.waitingFolder=''; this.latestPdf='';
        const key = choice || folder;
        if (!key && choices.length>1) {
          this.driveError='';
          this.driveChoices=choices.map(c=>({key:c.key,label:c.label+' · '+time(c.modified)}));
          return;
        }
        const item = key ? choices.find(c=>c.key===key) : choices[0];
        if (!item || choices.filter(c=>c.key===item.key).length!==1)
          throw new AccessLost('The selected web library is missing or duplicated. Check the folder and reconnect.');
        if (version!==item.version) {
          const copy = await item.read();
          if (run!==generation || this.sending || !this.driveVisible()) return;
          const initial = !this.mirror;
          const available=!!source.changes && copy.sync.mode==='api';
          const direct=available && (initial?(this.driveSession==='phone' || wantsDirect(copy.sync.inbox)):this.direct);
          const next=direct ? (book && sync?.key===copy.sync.key ? book : await journal(await peerKey(copy.sync.key))) : null;
          if (next) await pull(source,item.key,next);
          if (run!==generation || this.sending || !this.driveVisible()) return;
          sync=copy.sync; desktop=copy.papers;
          this.canDirect=available;
          this.direct=!!next; book=next;
          this.pdfsPending=!!sync.pdfsPending;
          try {
            for (const id of JSON.parse(localStorage.getItem(sync.inbox)||'[]'))
              if (!queued.has(id) && /^[a-f0-9]{32}$/.test(id)) queued.set(id,{changes:[]});
          } catch {}
          for (const id of queued.keys()) {
            const result=sync.receipts[id];
            if (!result) continue;
            queued.delete(id);
            if (result==='conflict') this.syncConflict=true;
            else if (!initial) this.toast('Desktop applied your changes.');
          }
          track();
          this.pendingEdits=queued.size;
          this.renderChanges();
          folder=item.key; version=item.version;
          this.driveLabel=item.label; this.driveUpdated=time(item.modified);
          this.driveChoices=[];
          if (initial) {
            if (this.phoneRequested) this.show('drive');
            else this.hide();
            clearInterval(refreshTimer);
            refreshTimer=setInterval(()=>{
              if (!document.hidden && navigator.onLine) this.refreshDrive();
            },60000);
            this.toast((book?'Web + Android · ':'Desktop connected · ')+this.paperCount(this.remote.length));
          }
        } else if (book) {
          const count=await pull(source,folder,book);
          if (run!==generation) return;
          if (count) this.renderChanges();
        }
        this.driveError=''; this.driveChecked=time(Date.now());
      } catch (e) {
        if (run!==generation) return;
        if (e instanceof AccessLost || (e instanceof LibraryUnavailable && this.mirror)) {
          if (e instanceof Unpaired) this.forgetPairing();
          this.disconnected(errorMessage(e) || 'The connected library is no longer available. Check the desktop folder and reconnect.');
        } else if (e instanceof LibraryUnavailable) {
          this.driveSearched=time(Date.now());
          this.waitingFolder=e.folder;
          this.latestPdf=e.latestPdf?time(e.latestPdf):'';
          this.driveChoices=[]; this.driveError=e.message;
        } else this.driveError=(this.mirror?'Showing the last copy. ':'')+e.message;
      } finally { if (run===generation) this.syncing=false; }
    },
    async sendEdits(paper, next, entries=null) {
      if (!sync || this.sending || this.syncing) throw new Error('Sync in progress. Try again in a moment.');
      if (paper?.waiting) throw new Error('Wait for the desktop to apply this edit.');
      const run=generation;
      this.sending=true;
      try {
        const changes=entries?await Promise.all(entries.map(p=>addition(p,sync))):[change(paper,next)];
        if (changes[0].action==='edit' && !Object.keys(changes[0].values).length) return;
        if (run!==generation) throw Error('Session ended. Reconnect and try again.');
        if (book) {
          const batch=await book.prepare(changes,paper);
          if (run!==generation) throw Error('Session ended. Reconnect and try again.');
          await publish(source,folder,sync,book,[batch]);
          if (run!==generation) return;
          this.renderChanges();
          this.transferStatus='';
          this.toast(this.portable?'Saved here · Export changes to share':'Saved to Drive · Web + Android');
          return;
        }
        const batch=await sign(sync,changes);
        if (run!==generation) throw new Error('Session ended. Reconnect and try again.');
        await source.write(folder,sync,batch.name,batch.body);
        if (run!==generation) return;
        // Keep only the preview in memory. Persist random receipt IDs for reloads.
        queued.set(batch.id,{entries,changes:changes.map(({pdf,text,...op})=>op)});
        track();
        this.pendingEdits=queued.size;
        this.renderChanges();
        this.toast('Sent to Drive · Waiting for desktop');
      } finally { if (run===generation) this.sending=false; }
    },
    applyMirror(papers) {
      const first = !this.mirror;
      const collection = this.virtual==='collection' && this.pageName;
      const scope = this.insightCollectionIds().map(id=>this.collections.find(c=>c.id===id)?.name);
      const current = this.current?.id;
      this.remote=papers; this.mirror=true;
      if (first) {
        this.resetLibrary();
        return;
      }
      this.sidebar();
      if (this.modal==='paper') {
        this.current=papers.find(p=>p.id===current);
        if (!this.current) this.hide();
      }
      const idOf = name=>this.collections.find(c=>c.name===name)?.id;
      if (collection) {
        if (idOf(collection)) this.selectedCollectionId=idOf(collection);
        else this.navigate('all');
      }
      if (this.virtual==='graph') {
        const s=this.insight;
        s.collectionPicker=false;
        if (scope.length) {
          s.collectionIds=scope.map(idOf).filter(Boolean);
          s.scope=s.collectionIds.length?'collections':'all';
        }
        const referenceId=s.kind==='similar'?s.data.papers?.[s.seedIndex]?.id:null;
        s.data={}; s.svg=''; s.profileHTML=''; s.actions=[];
        this.loadInsight({referenceId,refresh:true});
      }
    },
    resetLibrary() {
      this.cancelAnalysis();
      this.navigate('all');
      this.insight=window.insightsPart().insight;
      this.current=null;
      this.sidebar();
      // While the app is still starting, init() opens the requested view once it is visible.
      if (!platform && !this.direct && this.items.length && this.ready) this.openInsight('overview');
    },
    closeSource() {
      generation++;
      clearTimeout(returnTimer); this.phoneUntil=this.phoneLink=this.phoneError='';
      clearInterval(refreshTimer); clearTimeout(expiryTimer);
      source?.close(); source=null; folder=''; version='';
      this.driveSession=''; this.driveAccount=''; this.driveSearched=''; this.pdfsPending=false; this.waitingFolder=''; this.latestPdf='';
      this.syncing=false; this.driveWaiting=false; this.driveChoices=[];
      book=null; this.canDirect=this.direct=this.portable=false;
      this.pdfCount=0; this.kept=this.fileBusy=false; this.storageNotice='';
      this.changeCount=0; this.conflicts=[]; this.pdfLinks={}; this.transferStatus='';
      sync=null; desktop=[]; queued.clear(); this.pendingEdits=0; this.syncConflict=false; this.sending=false;
    },
    disconnected(error='') {
      this.closeSource();
      this.driveError=error; this.driveChecked=''; this.driveUpdated=''; this.driveLabel='';
      if (this.mirror) {
        this.busy=false; this.form=this.blankForm(); this.fileCollection=''; this.identifier='';
        this.mirror=false; this.remote=[];
        if (this.modal) this.hide();
        this.resetLibrary();
        if (error) this.show('drive');
        else this.toast('Library closed');
      }
    },
    async drivePDF(name) {
      if (!this.mirror || this.driveWaiting) return;
      const run=generation;
      if (platform) {
        this.driveWaiting=true; this.warning='';
        try {
          const pdf=await source.pdf(folder,name,true);
          if (run===generation && this.modal==='paper' && this.current?.pdfs?.includes(name)) this.readDocument(pdf);
        } catch(e) {
          if (run===generation) {
            if (e instanceof AccessLost) this.disconnected(errorMessage(e));
            else this.warning=e.message;
          }
        } finally { if (run===generation) this.driveWaiting=false; }
        return;
      }
      const tab=window.open('about:blank','_blank');
      if (!tab) { this.warning='Allow pop-ups to open PDFs.'; return; }
      tab.opener=null;
      this.driveWaiting=true; this.warning='';
      try {
        const url = await source.pdf(folder,name);
        if (run===generation) tab.location.replace(url);
        else tab.close();
        if (url.startsWith('blob:')) setTimeout(()=>URL.revokeObjectURL(url),60000);
      } catch (e) {
        tab.close();
        if (run===generation) {
          if (e instanceof AccessLost) this.disconnected(errorMessage(e));
          else this.warning=e.message;
        }
      } finally { if (run===generation) this.driveWaiting=false; }
    },
  };
}
