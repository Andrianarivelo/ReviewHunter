import {decode,manifest,LibraryUnavailable} from '../../pages/drive.js';

// A WebView cannot download blob URLs via DownloadManager. Stream bounded chunks to
// a private staging file, then let the user pick a destination in Android's Files UI.
async function write(blob,name,folder=false) {
  if (!ReviewDevice.begin(name,folder)) throw Error('Finish the previous save and try again.');
  try {
    for (let pos=0;pos<blob.size;pos+=196608) {
      const bytes = new Uint8Array(await blob.slice(pos,pos+196608).arrayBuffer());
      let chunk = '';
      for (let i=0;i<bytes.length;i+=8192) chunk+=String.fromCharCode(...bytes.subarray(i,i+8192));
      if (!ReviewDevice.append(btoa(chunk))) throw Error('Not enough space to save this file.');
    }
    if (!ReviewDevice.finish()) throw Error('Could not write this file. Check folder permissions.');
  } catch (error) {
    ReviewDevice.cancelWrite();
    throw error;
  }
}
window.reviewSaveFile = (blob,name)=>write(blob,name).catch(e=>ReviewDevice.notifyUser(e.message));

async function read(name,type) {
  if (!ReviewDevice.openFile(name)) throw Error('File unavailable. Check your synced folder.');
  const chunks=[];
  try {
    for (;;) {
      const data=ReviewDevice.readChunk();
      if (data===null) throw Error('Could not read the selected file.');
      if (!data) return new Blob(chunks,{type});
      chunks.push(Uint8Array.from(atob(data),c=>c.charCodeAt(0)));
      await new Promise(resolve=>setTimeout(resolve,0));
    }
  } finally { ReviewDevice.closeFile(); }
}

export const platform={
  systemDark:()=>ReviewDevice.systemDark?.(),
  setDark:value=>ReviewDevice.setDark?.(value),
  loadPairing:()=>ReviewDevice.loadPairing(),
  savePairing:code=>ReviewDevice.savePairing(code),
  forgetPairing:()=>ReviewDevice.forgetPairing(),
  async folderSource() {
    const chosen=await new Promise(resolve=>{
      window.folderPicked=resolve;
      ReviewDevice.chooseFolder();
    });
    if (!chosen) throw new DOMException('Folder selection cancelled','AbortError');
    return {
      close:()=>ReviewDevice.closeFolder(),
      async libraries() {
        const version=ReviewDevice.manifestVersion();
        if (!version) throw new LibraryUnavailable('Choose a private ReviewHunter Web folder containing the desktop snapshot.');
        return [{key:'local',label:'Synced folder',version,modified:Number(version.split(':')[0])||Date.now(),
          read:async()=>decode((await read(manifest,'application/gzip')).stream())}];
      },
      async write(_,sync,name,body) { await write(new Blob([body]),name,true); },
      pdf:(_,name)=>read(name,'application/pdf'),
    };
  },
};
