import '../../pages/app.js';
import {platform} from './files.js';
import {phoneRequest} from '../../pages/phone.js';
import jsQR from 'jsqr';

const base = window.reviewApp;
const pairingURL = 'https://andrianarivelo.com/ReviewHunter/pair.html#pair=';
const reader = () => document.getElementById('reader');
window.reviewApp = () => {
  const app = base(platform);
  let request,stream, scanId=0, pdf, task, renderTask, docBlob, drawId=0;
  const {init,hide} = app;
  return Object.assign(app, {
    connectCode:'',connectLink:'',nightPaper:false,
    totals(papers,collections) {
      return papers.toLocaleString()+(papers===1?' paper':' papers')+' · '+collections.toLocaleString()+(collections===1?' collection':' collections');
    },
    async startBrowser() {
      this.stopScan();
      this.driveError='';
      try {
        request=await phoneRequest();
        this.connectLink=request.link;
        this.connectCode=request.code;
      } catch { this.driveError='Update Android System WebView to connect securely.'; }
    },
    scanning:false, pageNumber:0, pageTotal:0, zoom:1, pdfStatus:'',
    headings:{add:'Add papers',edit:'Edit paper',paper:'Paper details',remove:'Remove paper?',
      about:'Library settings',drive:'Library sync',collections:'Collections',insights:'Insights',libraries:'Libraries'},
    async init() {
      window.reviewSession = async data => {
        if (!request || this.driveSession || this.modal!=='drive' || this.syncing) return;
        const pending=request;
        try {
          const session=await pending.accept(data);
          if (request!==pending || this.modal!=='drive' || this.driveSession) return;
          request=null; this.connectLink=this.connectCode='';
          await this.connectDrive(false,null,session);
        } catch(e) {
          if (request===pending) {
            request=null; this.connectLink=this.connectCode='';
            this.driveError=e.message;
          }
        }
      };
      window.reviewBack = () => {
        if (reader().open) this.closeReader();
        else if (this.scanning) this.stopScan();
        else if (this.modal) this.hide();
        else if (this.insight.selected) this.closeInsightEvidence();
        else if (this.insight.collectionPicker) this.insight.collectionPicker=false;
        else if (this.query) this.search('');
        else if (this.virtual!=='all') this.navigate('all');
        else return false;
        return true;
      };
      document.addEventListener('visibilitychange',()=>{ if (document.hidden && stream) this.stopScan(); });
      await init.call(this);
      window.reviewShare = () => {
        if (this.modal || this.busy || this.sending || this.insight.selected) return;
        const doi=ReviewDevice.takeDOI();
        if (!doi) return;
        this.add();
        this.tab='doi';
        this.identifier=doi;
      };
      this.$watch('modal',value=>{ if (!value) this.$nextTick(window.reviewShare); });
      this.$watch('insight.selected',value=>{ if (!value) this.$nextTick(window.reviewShare); });
      window.reviewShare();
    },
    hide() {
      if (reader()?.open) this.closeReader();
      this.stopScan();
      request=null; this.connectLink=this.connectCode='';
      hide.call(this);
    },
    shortAuthors(p) {
      if (p.authors.length>2) return p.authors[0]+' et al.';
      return p.authors.join(' & ');
    },
    async saveSample(p) {
      if (this.busy) return;
      this.busy=true;
      try { this.fileCollection=''; await this.saveBatch([this.normalizePaper(p)]); }
      catch(e) { this.toast(e.message); }
      finally { this.busy=false; }
    },
    async selectLibrary(sample) {
      this.hide();
      if (this.mirror) this.leaveDesktop();
      if (this.demo!==sample) await this.switchMode();
      else this.navigate('all');
    },
    acceptLink(value) {
      this.stopScan();
      this.driveError='';
      const link=value.trim();
      if (!link.startsWith(pairingURL) || !this.pairDevice(link.slice(pairingURL.length))) {
        this.driveError ||= 'Use the private link or QR code from Pair a phone in ReviewHunter.';
      }
    },
    stopScan() {
      scanId++;
      stream?.getTracks().forEach(track=>track.stop());
      stream=null;
      this.scanning=false;
    },
    async scan() {
      this.stopScan();
      const id=scanId;
      this.driveError='';
      this.scanning=true;
      try {
        const source=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:1280}}});
        if (id!==scanId) { source.getTracks().forEach(track=>track.stop()); return; }
        if (document.hidden) {
          source.getTracks().forEach(track=>track.stop());
          this.stopScan();
          return;
        }
        stream=source;
        const video=this.$refs.camera;
        video.srcObject=stream;
        await video.play();
        const canvas=document.createElement('canvas'), ctx=canvas.getContext('2d',{willReadFrequently:true});
        while (id===scanId) {
          const side=Math.min(video.videoWidth,video.videoHeight);
          if (side) {
            const size=Math.min(side,900);
            canvas.width=canvas.height=size;
            ctx.drawImage(video,(video.videoWidth-side)/2,(video.videoHeight-side)/2,side,side,0,0,size,size);
            const qr=jsQR(ctx.getImageData(0,0,size,size).data,size,size,{inversionAttempts:'dontInvert'});
            if (qr) return this.acceptLink(qr.data);
          }
          await new Promise(resolve=>setTimeout(resolve,180));
        }
      } catch {
        if (id===scanId) {
          this.stopScan();
          this.driveError='Camera unavailable. Allow camera access or paste the pairing link.';
        }
      }
    },
    openPDF() { return this.readDocument(this.current.pdf); },
    async readDocument(blob) {
      this.nightPaper=this.dark;
      reader().showModal();
      docBlob=blob;
      this.pdfStatus='Opening PDF…';
      const id=++drawId;
      try {
        const lib=await import('./pdf.mjs');
        lib.GlobalWorkerOptions.workerSrc=new URL('./pdf.worker.mjs',location.href).href;
        const data=await blob.arrayBuffer();
        if (id!==drawId) return;
        task=lib.getDocument({data,isEvalSupported:false});
        const document=await task.promise;
        if (id!==drawId) return;
        pdf=document;
        this.pageTotal=pdf.numPages;
        await this.draw(1,1);
      } catch { if (id===drawId) this.pdfStatus='Cannot display this PDF. Save a copy to open it in another reader.'; }
    },
    async draw(number,zoom=this.zoom) {
      if (!pdf || number<1 || number>this.pageTotal) return;
      renderTask?.cancel();
      const id=++drawId;
      this.pageNumber=number;
      this.zoom=zoom;
      this.pdfStatus='Loading…';
      try {
        const page=await pdf.getPage(number);
        if (id!==drawId) return;
        const canvas=this.$refs.page;
        const width=canvas.parentElement.clientWidth*zoom;
        const points=page.getViewport({scale:1});
        const scale=Math.min(width*devicePixelRatio/points.width,3000/points.width,4800/points.height);
        const viewport=page.getViewport({scale});
        canvas.width=viewport.width;
        canvas.height=viewport.height;
        canvas.style.width=width+'px';
        canvas.parentElement.scrollTo(0,0);
        renderTask=page.render({canvasContext:canvas.getContext('2d'),viewport});
        await renderTask.promise;
        if (id===drawId) this.pdfStatus='';
        page.cleanup();
      } catch { if (id===drawId) this.pdfStatus='Could not display this page.'; }
    },
    closeReader() {
      ++drawId;
      renderTask?.cancel();
      task?.destroy();
      renderTask=pdf=task=docBlob=null;
      this.pageNumber=this.pageTotal=this.$refs.page.width=0;
      reader().close();
    },
    saveDocument() { if (docBlob) window.reviewSaveFile(docBlob,'ReviewHunter-paper.pdf'); },
  });
};
